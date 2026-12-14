/**
 * Unit tests for the cost alerts (robust z-score) and the monthly forecast.
 * The daily job as a whole is tested against the local stack in
 * scripts/test-alerts.mjs.
 *
 * Run: npm run test:unit
 */
import { assert, assertEquals } from 'jsr:@std/assert@1';
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { checkCosts, findAnomalies, forecastMonth, median, robustScore, RULES } from '../_shared/billing/anomaly.ts';

const USD = 1_000_000;
const day = (n: number) => new Date(Date.UTC(2026, 10, 1) + n * 86_400_000).toISOString().slice(0, 10);
/** `n` days of history around $10 with a little day-to-day variation, then the checked day. */
const totals = (n: number, last: number) => [...Array.from({ length: n }, (_, i) => ({ day: day(i), cost_micro_usd: 10 * USD + ((i * 37) % 11) * 100_000 })), { day: day(n), cost_micro_usd: last }];

// ─── The measure ─────────────────────────────────────────────────────────

Deno.test('median: odd, even, empty', () => {
  assertEquals(median([3, 1, 2]), 2);
  assertEquals(median([4, 1, 3, 2]), 2.5);
  assertEquals(median([]), 0);
});

Deno.test('score: 0.6745 × distance from the median / median distance', () => {
  // Others: 8, 9, 10, 11, 12 → median 10, distances 2, 1, 0, 1, 2 → MAD 1.
  const { score, median: mid } = robustScore(16, [8, 9, 10, 11, 12]);
  assertEquals(mid, 10);
  assertEquals(Math.round(score * 1000) / 1000, 4.047);
  assertEquals(Math.round(robustScore(4, [8, 9, 10, 11, 12]).score * 1000) / 1000, -4.047);
});

Deno.test('score: one earlier spike in the history hardly changes it (the point of using the median)', () => {
  const calm = robustScore(30, [10, 11, 9, 10, 12, 10, 9, 11]).score;
  const withSpike = robustScore(30, [10, 11, 9, 10, 12, 10, 9, 80]).score;
  assert(calm > 10 && withSpike > 10, `${calm} / ${withSpike}`);
  // With mean and standard deviation the same spike would hide the new one:
  const xs = [10, 11, 9, 10, 12, 10, 9, 80];
  const mean = xs.reduce((a, b) => a + b) / xs.length;
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length);
  assert((30 - mean) / sd < 1);
});

Deno.test('score: when most values are identical the mean distance is used; when all are, any other value is unusual', () => {
  const mostlySame = robustScore(20, [10, 10, 10, 10, 10, 10, 14]);
  assert(Number.isFinite(mostlySame.score) && mostlySame.score > 3.5);
  assertEquals(robustScore(10, [10, 10, 10]).score, 0);
  assertEquals(robustScore(11, [10, 10, 10]).score, Infinity);
  assertEquals(robustScore(9, [10, 10, 10]).score, -Infinity);
});

// ─── Alerts ──────────────────────────────────────────────────────────────

Deno.test('alerts: an ordinary day gives none', () => {
  assertEquals(findAnomalies(day(28), totals(28, 10.4 * USD), [], []), []);
});

Deno.test('alerts: a day costing three times the usual is reported with both numbers', () => {
  const [alert] = findAnomalies(day(28), totals(28, 31 * USD), [], []);
  assertEquals([alert.kind, alert.subject, alert.direction, alert.cost_micro_usd], ['daily_total', 'all', 'high', 31 * USD]);
  assert(alert.usual_micro_usd > 10 * USD && alert.usual_micro_usd < 11 * USD);
  assert(alert.score >= RULES.score);
  assert(alert.message.includes('$31.00'));
});

Deno.test('alerts: a high score on small money is not reported', () => {
  // Usual 2 cents a day, today 60 cents: thirty times as much, but under a dollar.
  const tiny = [...Array.from({ length: 20 }, (_, i) => ({ day: day(i), cost_micro_usd: 20_000 + (i % 3) * 1000 })), { day: day(20), cost_micro_usd: 600_000 }];
  assertEquals(findAnomalies(day(20), tiny, [], []), []);
});

Deno.test('alerts: fewer than seven days of history give no alert yet', () => {
  assertEquals(findAnomalies(day(6), totals(6, 50 * USD), [], []), []);
  assertEquals(findAnomalies(day(7), totals(7, 50 * USD), [], []).length, 1);
});

Deno.test('alerts: the days before the first usage are not history', () => {
  // 25 empty days, then 3 days of usage, then a big day: only 3 days of history.
  const launch = [...Array.from({ length: 25 }, (_, i) => ({ day: day(i), cost_micro_usd: 0 })), { day: day(25), cost_micro_usd: 5 * USD }, { day: day(26), cost_micro_usd: 6 * USD }, { day: day(27), cost_micro_usd: 5 * USD }, { day: day(28), cost_micro_usd: 40 * USD }];
  assertEquals(findAnomalies(day(28), launch, [], []), []);
});

Deno.test('alerts: a day with hardly any cost after steady usage is reported as low', () => {
  const [alert] = findAnomalies(day(28), totals(28, 0), [], []);
  assertEquals([alert.kind, alert.direction, alert.cost_micro_usd], ['daily_total', 'low', 0]);
  assert(alert.message.includes('Is the app working?'));
  // A somewhat cheaper day is not an alert.
  assertEquals(findAnomalies(day(28), totals(28, 8 * USD), [], []), []);
});

Deno.test('alerts: a feature is compared with its own history; days without it count as zero', () => {
  const t = totals(28, 16 * USD);
  const features = [
    ...Array.from({ length: 28 }, (_, i) => ({ day: day(i), feature: 'checkin-chat', cost_micro_usd: 9 * USD + (i % 5) * 100_000 })),
    { day: day(28), feature: 'checkin-chat', cost_micro_usd: 9.2 * USD },
    // Weekly Insights run on few days only; today they cost $6.
    ...[3, 10, 17, 24].map((i) => ({ day: day(i), feature: 'deep-dive-generate', cost_micro_usd: 300_000 })),
    { day: day(28), feature: 'deep-dive-generate', cost_micro_usd: 6 * USD },
  ];
  const alerts = findAnomalies(day(28), t, features, []);
  const feature = alerts.find((a) => a.kind === 'feature')!;
  assertEquals([feature.subject, feature.direction, feature.cost_micro_usd, feature.usual_micro_usd], ['deep-dive-generate', 'high', 6 * USD, 0]);
  assertEquals(alerts.filter((a) => a.kind === 'feature').length, 1);
});

Deno.test('alerts: a user far outside the day\'s users is reported; ordinary heavy users are not', () => {
  const users = Array.from({ length: 30 }, (_, i) => ({ user_id: `user-${i}`, cost_micro_usd: 100_000 + i * 40_000 })); // $0.10 … $1.26
  assertEquals(findAnomalies(day(1), [], [], users), []);
  const alerts = findAnomalies(day(1), [], [], [...users, { user_id: 'runaway', cost_micro_usd: 9 * USD }]);
  assertEquals(alerts.map((a) => [a.kind, a.subject]), [['user', 'runaway']]);
  assert(alerts[0].message.includes('$9.00'));
});

Deno.test('alerts: users are only compared when there are at least ten, and need at least $1', () => {
  const few = [...Array.from({ length: 5 }, (_, i) => ({ user_id: `u${i}`, cost_micro_usd: 100_000 })), { user_id: 'big', cost_micro_usd: 9 * USD }];
  assertEquals(findAnomalies(day(1), [], [], few), []);
  const cheap = [...Array.from({ length: 20 }, (_, i) => ({ user_id: `u${i}`, cost_micro_usd: 1000 + i })), { user_id: 'big', cost_micro_usd: 900_000 }];
  assertEquals(findAnomalies(day(1), [], [], cheap), []);
});

// ─── Forecast ────────────────────────────────────────────────────────────

Deno.test('forecast: a steady month is the daily cost times the days, with a narrow range', () => {
  const f = forecastMonth(Array(10).fill(10 * USD), 30);
  assertEquals([f.so_far_micro_usd, f.expected_micro_usd, f.low_micro_usd, f.high_micro_usd], [100 * USD, 300 * USD, 300 * USD, 300 * USD]);
});

Deno.test('forecast: a varying month gives a range around the expectation; more days make it narrower', () => {
  const days = [8, 12, 9, 15, 7, 11, 10, 13, 6, 14].map((x) => x * USD);
  const early = forecastMonth(days, 30, 7);
  assert(early.low_micro_usd! < early.expected_micro_usd && early.expected_micro_usd < early.high_micro_usd!);
  assert(Math.abs(early.expected_micro_usd - 315 * USD) < 10 * USD, String(early.expected_micro_usd));
  const late = forecastMonth([...days, ...days, ...days.slice(0, 5)], 30, 7);
  assert(late.high_micro_usd! - late.low_micro_usd! < early.high_micro_usd! - early.low_micro_usd!);
  assert(late.low_micro_usd! >= late.so_far_micro_usd);
});

Deno.test('forecast: the same day always gives the same numbers', () => {
  const days = [8, 12, 9, 15, 7, 11].map((x) => x * USD);
  assertEquals(forecastMonth(days, 31, 42), forecastMonth(days, 31, 42));
});

Deno.test('forecast: too few days give an expectation without a range; a complete month is exact', () => {
  const early = forecastMonth([10 * USD, 14 * USD], 30);
  assertEquals([early.expected_micro_usd, early.low_micro_usd, early.high_micro_usd], [360 * USD, null, null]);
  assert(early.note!.includes('too few'));
  const done = forecastMonth(Array(30).fill(2 * USD), 30);
  assertEquals([done.expected_micro_usd, done.low_micro_usd, done.high_micro_usd], [60 * USD, 60 * USD, 60 * USD]);
  assertEquals(forecastMonth([], 30).expected_micro_usd, 0);
});

// ─── The job step ────────────────────────────────────────────────────────

function fakeDb() {
  const saved: { alerts?: unknown[]; forecast?: Record<string, unknown> } = {};
  const windows: string[] = [];
  const admin = {
    rpc: (name: string, params: Record<string, unknown>) => {
      if (name === 'stats_daily_cost') {
        windows.push(`${params.p_from}..${params.p_to}`);
        // The month so far: 13 days of $10. The comparison window: 28 days of about $10, then $31.
        if (params.p_from === '2026-11-01') return Promise.resolve({ data: Array.from({ length: 13 }, (_, i) => ({ day: day(i), cost_micro_usd: 10 * USD })), error: null });
        return Promise.resolve({ data: [...Array.from({ length: 28 }, (_, i) => ({ day: day(i - 16), cost_micro_usd: 10 * USD + ((i * 37) % 11) * 100_000 })), { day: day(12), cost_micro_usd: 31 * USD }], error: null });
      }
      if (name === 'stats_daily_cost_by_feature' || name === 'stats_cost_per_user') return Promise.resolve({ data: [], error: null });
      if (name === 'save_cost_alerts') {
        saved.alerts = params.p_alerts as unknown[];
        return Promise.resolve({ data: (params.p_alerts as unknown[]).length, error: null });
      }
      return Promise.resolve({ data: null, error: { message: `unexpected rpc ${name}` } });
    },
    from: () => ({ upsert: (row: Record<string, unknown>) => ((saved.forecast = row), Promise.resolve({ error: null })) }),
  } as unknown as SupabaseClient;
  return { admin, saved, windows };
}

Deno.test('job: alerts and the forecast are stored; alerts are posted to the webhook', async () => {
  const db = fakeDb();
  const posted: { url: string; body: { text: string } }[] = [];
  const fetchFn = ((url: string, init: RequestInit) => (posted.push({ url, body: JSON.parse(init.body as string) }), Promise.resolve(new Response('ok')))) as unknown as typeof fetch;
  const result = await checkCosts(db.admin, day(12), { webhookUrl: 'https://hooks.test/abc', fetch: fetchFn });
  assertEquals(db.windows.sort(), ['2026-10-16..2026-11-14', '2026-11-01..2026-11-14']);
  assertEquals(result.alerts.length, 1);
  assertEquals(db.saved.alerts, result.alerts);
  assertEquals([db.saved.forecast!.as_of, db.saved.forecast!.month, db.saved.forecast!.days_counted, db.saved.forecast!.expected_micro_usd], [day(12), '2026-11-01', 13, 300 * USD]);
  assertEquals(result.notified, true);
  assertEquals(posted[0].url, 'https://hooks.test/abc');
  assert(posted[0].body.text.includes('$31.00'));
});

Deno.test('job: without a webhook, or when it fails, the alerts are still stored', async () => {
  const none = await checkCosts(fakeDb().admin, day(12));
  assertEquals([none.alerts.length, none.notified], [1, false]);
  const db = fakeDb();
  const broken = (() => Promise.reject(new Error('network down'))) as unknown as typeof fetch;
  const result = await checkCosts(db.admin, day(12), { webhookUrl: 'https://hooks.test/abc', fetch: broken });
  assertEquals([result.alerts.length, result.notified, (db.saved.alerts as unknown[]).length], [1, false, 1]);
});
