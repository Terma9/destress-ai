/**
 * Cost alerts and a monthly forecast, run by the daily job.
 *
 * Alerts answer "was yesterday unusual?" for three things: the total AI
 * cost, each feature's cost, and single users.
 *
 * The measure is the robust z-score: how far a value is from the median of
 * the comparison values, counted in "usual deviations", where the usual
 * deviation is the median distance from the median (MAD), scaled so that
 * for bell-shaped data it equals the standard deviation:
 *
 *     score = 0.6745 × (value − median) / MAD
 *
 * Why not mean and standard deviation: one earlier spike would raise both
 * and hide the next spike. Median and MAD hardly move when a few values are
 * extreme. 3.5 is the usual threshold for this score (Iglewicz & Hoaglin,
 * "How to Detect and Handle Outliers", 1993).
 *
 * A score alone would also fire on tiny numbers (2 cents instead of half a
 * cent), so every alert also needs a minimum amount.
 *
 * The forecast answers "what will this month cost?": the days so far plus
 * the remaining days, each drawn at random from the days so far, repeated
 * 2,000 times (a bootstrap). The middle of the results is the expectation,
 * the 10th and 90th percentile the range. It assumes the rest of the month
 * looks like its beginning: growth or a weekly rhythm are not modelled, so
 * the range is too narrow when usage is climbing.
 *
 * Settings: COST_ALERT_WEBHOOK_URL (optional): alerts are also posted there
 * as { text } (the format Slack's incoming webhooks take).
 */
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

// ─── The measure ─────────────────────────────────────────────────────────

export function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Robust z-score of `value` against `others`. If more than half of the
 * others are identical the MAD is 0; then the mean distance from the median
 * is used instead (scaled the same way), and if that is 0 too (all others
 * equal) any different value is infinitely unusual.
 */
export function robustScore(value: number, others: number[]): { score: number; median: number } {
  const mid = median(others);
  const distances = others.map((x) => Math.abs(x - mid));
  const mad = median(distances);
  if (mad > 0) return { score: (0.6745 * (value - mid)) / mad, median: mid };
  const meanDistance = distances.reduce((sum, d) => sum + d, 0) / (distances.length || 1);
  if (meanDistance > 0) return { score: (value - mid) / (1.2533 * meanDistance), median: mid };
  return { score: value === mid ? 0 : value > mid ? Infinity : -Infinity, median: mid };
}

export const RULES = {
  /** Robust z-score from which a day or feature counts as unusual. */
  score: 3.5,
  /** Days before the checked day that it is compared with, and how many of them must have usage. */
  windowDays: 28,
  minHistoryDays: 7,
  /** Minimum amount above the usual, in micro-USD, for an alert: $1 for the total, $0.50 for a feature. */
  minExtraTotal: 1_000_000,
  minExtraFeature: 500_000,
  /** A single user: far outside the day's users (score 6), and at least $1 on that day. */
  userScore: 6,
  minUsers: 10,
  minUserCost: 1_000_000,
  maxUserAlerts: 5,
};

export type Alert = { kind: 'daily_total' | 'feature' | 'user'; subject: string; direction: 'high' | 'low'; cost_micro_usd: number; usual_micro_usd: number; score: number; message: string };
export type DayCost = { day: string; cost_micro_usd: number };
export type FeatureDayCost = DayCost & { feature: string };
export type UserCost = { user_id: string; cost_micro_usd: number };

const usd = (micro: number) => `$${(micro / 1e6).toFixed(2)}`;
/** Scores are stored with two decimals; "infinitely unusual" is stored as 9999. */
const stored = (score: number) => (Number.isFinite(score) ? Math.round(score * 100) / 100 : score > 0 ? 9999 : -9999);

/**
 * What stood out on `day`. `totals` and `features` hold the day itself and
 * the days before it; `users` holds the day's cost per user.
 */
export function findAnomalies(day: string, totals: DayCost[], features: FeatureDayCost[], users: UserCost[]): Alert[] {
  const alerts: Alert[] = [];

  // History: the days before `day`, starting with the first day that had any usage
  // (the time before launch is not "usually zero").
  const before = totals.filter((t) => t.day < day).sort((a, b) => a.day.localeCompare(b.day));
  const started = before.findIndex((t) => t.cost_micro_usd > 0);
  const history = started < 0 ? [] : before.slice(started);
  const today = totals.find((t) => t.day === day)?.cost_micro_usd ?? 0;

  if (history.length >= RULES.minHistoryDays) {
    const { score, median: usual } = robustScore(today, history.map((t) => t.cost_micro_usd));
    if (score >= RULES.score && today - usual >= RULES.minExtraTotal) {
      alerts.push({ kind: 'daily_total', subject: 'all', direction: 'high', cost_micro_usd: today, usual_micro_usd: Math.round(usual), score: stored(score), message: `AI cost on ${day} was ${usd(today)}; a usual day is ${usd(usual)}.` });
    } else if (score <= -RULES.score && usual >= RULES.minExtraTotal && today <= usual / 2) {
      alerts.push({ kind: 'daily_total', subject: 'all', direction: 'low', cost_micro_usd: today, usual_micro_usd: Math.round(usual), score: stored(score), message: `AI cost on ${day} was only ${usd(today)}; a usual day is ${usd(usual)}. Is the app working?` });
    }

    // Each feature against its own history (a day without calls of the feature counts as 0).
    const historyDays = history.map((t) => t.day);
    for (const feature of [...new Set(features.map((f) => f.feature))].sort()) {
      const of = new Map(features.filter((f) => f.feature === feature).map((f) => [f.day, f.cost_micro_usd]));
      const value = of.get(day) ?? 0;
      const { score: featureScore, median: featureUsual } = robustScore(value, historyDays.map((d) => of.get(d) ?? 0));
      if (featureScore >= RULES.score && value - featureUsual >= RULES.minExtraFeature) {
        alerts.push({ kind: 'feature', subject: feature, direction: 'high', cost_micro_usd: value, usual_micro_usd: Math.round(featureUsual), score: stored(featureScore), message: `${feature} cost ${usd(value)} on ${day}; a usual day is ${usd(featureUsual)}.` });
      }
    }
  }

  // Single users against the other users of the same day.
  if (users.length >= RULES.minUsers) {
    const flagged: Alert[] = [];
    for (const user of users) {
      if (user.cost_micro_usd < RULES.minUserCost) continue;
      const { score, median: usual } = robustScore(user.cost_micro_usd, users.filter((u) => u.user_id !== user.user_id).map((u) => u.cost_micro_usd));
      if (score >= RULES.userScore) {
        flagged.push({ kind: 'user', subject: user.user_id, direction: 'high', cost_micro_usd: user.cost_micro_usd, usual_micro_usd: Math.round(usual), score: stored(score), message: `One user cost ${usd(user.cost_micro_usd)} on ${day}; the median user of that day cost ${usd(usual)}.` });
      }
    }
    alerts.push(...flagged.sort((a, b) => b.cost_micro_usd - a.cost_micro_usd).slice(0, RULES.maxUserAlerts));
  }
  return alerts;
}

// ─── The forecast ────────────────────────────────────────────────────────

export type Forecast = { days_counted: number; so_far_micro_usd: number; expected_micro_usd: number; low_micro_usd: number | null; high_micro_usd: number | null; note: string | null };

/** A small repeatable random source, so the same day always gives the same forecast. */
function randomSource(seed: number) {
  let state = seed | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Below this many counted days there is an expectation but no range. */
export const MIN_DAYS_FOR_RANGE = 5;
const SIMULATIONS = 2000;

/**
 * Expected cost of the whole month from its first days. `daily` are the
 * costs of the days counted so far, in order.
 */
export function forecastMonth(daily: number[], daysInMonth: number, seed = 1): Forecast {
  const soFar = daily.reduce((sum, x) => sum + x, 0);
  const remaining = Math.max(0, daysInMonth - daily.length);
  if (!daily.length) return { days_counted: 0, so_far_micro_usd: 0, expected_micro_usd: 0, low_micro_usd: null, high_micro_usd: null, note: 'no days counted yet' };
  if (remaining === 0) return { days_counted: daily.length, so_far_micro_usd: soFar, expected_micro_usd: soFar, low_micro_usd: soFar, high_micro_usd: soFar, note: 'the month is complete' };
  if (daily.length < MIN_DAYS_FOR_RANGE) {
    return { days_counted: daily.length, so_far_micro_usd: soFar, expected_micro_usd: Math.round(soFar + (remaining * soFar) / daily.length), low_micro_usd: null, high_micro_usd: null, note: `only ${daily.length} day(s) counted: too few for a range` };
  }
  const random = randomSource(seed);
  const results = new Array<number>(SIMULATIONS);
  for (let i = 0; i < SIMULATIONS; i++) {
    let total = soFar;
    for (let d = 0; d < remaining; d++) total += daily[Math.floor(random() * daily.length)];
    results[i] = total;
  }
  results.sort((a, b) => a - b);
  const at = (q: number) => Math.round(results[Math.min(SIMULATIONS - 1, Math.floor(q * SIMULATIONS))]);
  return { days_counted: daily.length, so_far_micro_usd: soFar, expected_micro_usd: at(0.5), low_micro_usd: at(0.1), high_micro_usd: at(0.9), note: null };
}

// ─── One day ─────────────────────────────────────────────────────────────

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export type CostCheck = { alerts: Alert[]; forecast: Forecast & { as_of: string; month: string }; notified: boolean };

/**
 * Checks `day` for anomalies and forecasts its month, stores both, and
 * posts the alerts to the webhook if one is configured. Checking a day
 * again replaces its earlier result.
 */
export async function checkCosts(admin: SupabaseClient, day: string, options: { webhookUrl?: string; fetch?: typeof fetch } = {}): Promise<CostCheck> {
  const from = addDays(day, -RULES.windowDays);
  const to = addDays(day, 1);
  const month = `${day.slice(0, 7)}-01`;
  const [totals, features, users, monthDays] = await Promise.all([
    admin.rpc('stats_daily_cost', { p_from: from, p_to: to }),
    admin.rpc('stats_daily_cost_by_feature', { p_from: from, p_to: to }),
    admin.rpc('stats_cost_per_user', { p_from: day, p_to: to }),
    admin.rpc('stats_daily_cost', { p_from: month, p_to: to }),
  ]);
  for (const result of [totals, features, users, monthDays]) if (result.error) throw new Error(`reading the cost statistics failed: ${result.error.message}`);

  const alerts = findAnomalies(day, totals.data as DayCost[], features.data as FeatureDayCost[], users.data as UserCost[]);
  const { error: alertError } = await admin.rpc('save_cost_alerts', { p_day: day, p_alerts: alerts });
  if (alertError) throw new Error(`save_cost_alerts failed: ${alertError.message}`);

  const [year, monthNumber] = day.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const seed = Date.parse(`${day}T00:00:00Z`) / 86_400_000;
  const forecast = { as_of: day, month, ...forecastMonth((monthDays.data as DayCost[]).map((d) => Number(d.cost_micro_usd)), daysInMonth, seed) };
  const { error: forecastError } = await admin.from('cost_forecasts').upsert(forecast, { onConflict: 'as_of' });
  if (forecastError) throw new Error(`storing the forecast failed: ${forecastError.message}`);

  let notified = false;
  if (alerts.length) {
    // Always in the function log; additionally to the webhook, if there is one.
    console.error('cost_anomaly', JSON.stringify({ day, alerts: alerts.map((a) => a.message) }));
    if (options.webhookUrl) {
      try {
        const res = await (options.fetch ?? fetch)(options.webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: `Destress AI cost alert for ${day}:\n${alerts.map((a) => `• ${a.message}`).join('\n')}` }),
          signal: AbortSignal.timeout(10_000),
        });
        await res.body?.cancel();
        notified = res.ok;
      } catch (err) {
        console.error('cost alert webhook failed:', err instanceof Error ? err.message : String(err));
      }
    }
  }
  return { alerts, forecast, notified };
}
