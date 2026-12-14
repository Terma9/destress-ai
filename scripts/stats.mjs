/**
 * Owner statistics: a short report on AI cost and margin, printed to the
 * terminal. It reads the statistics functions of the database
 * (supabase/migrations/20261214050000_owner_stats.sql) with the service
 * role key, so it only runs where that key is: on the owner's machine.
 * It reads; it changes nothing.
 *
 * Run:  npm run stats                         this month so far, local stack
 *       npm run stats -- --month 2026-11      a whole month
 *       npm run stats -- --from 2026-12-01 --to 2026-12-08   (to is not included)
 *       npm run stats -- --rate 1.09 --top 10
 * Against another project: node --env-file=<file with its URL and service role key> scripts/stats.mjs
 *
 * Money is shown in US dollars (what OpenAI charges) and, for totals, in
 * euros at the given rate (default: ECB reference rate of 2026-12-11).
 */
const URL = process.env.EXPO_PUBLIC_SUPABASE_URL;
const SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!URL || !SERVICE) {
  console.error('EXPO_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set (npm run stats uses .env.stack.local).');
  process.exit(1);
}

// ─── Arguments ───────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const arg = (name) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : undefined);
const iso = (date) => date.toISOString().slice(0, 10);
const today = new Date();
let from = arg('from') ?? iso(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1)));
let to = arg('to') ?? iso(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + 1)));
if (arg('month')) {
  const [y, m] = arg('month').split('-').map(Number);
  from = iso(new Date(Date.UTC(y, m - 1, 1)));
  to = iso(new Date(Date.UTC(y, m, 1)));
}
const USD_PER_EUR = Number(arg('rate') ?? 1.082);
const TOP = Number(arg('top') ?? 5);
if (![from, to].every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)) || !(from < to) || !(USD_PER_EUR > 0)) {
  console.error('Usage: stats.mjs [--month YYYY-MM | --from YYYY-MM-DD --to YYYY-MM-DD] [--rate <USD per EUR>] [--top <n>]');
  process.exit(1);
}

// ─── Reading ─────────────────────────────────────────────────────────────
const headers = { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, 'Content-Type': 'application/json' };
async function rpc(name, body = { p_from: from, p_to: to }) {
  const res = await fetch(`${URL}/rest/v1/rpc/${name}`, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status} ${await res.text()}`);
  return res.json();
}
async function table(query) {
  const res = await fetch(`${URL}/rest/v1/${query}`, { headers });
  if (!res.ok) throw new Error(`${query}: HTTP ${res.status} ${await res.text()}`);
  return res.json();
}

// ─── Formatting ──────────────────────────────────────────────────────────
const usd = (micro, digits = 2) => `${micro < 0 ? '-' : ''}$${(Math.abs(micro) / 1e6).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
const eur = (micro) => `€${(micro / 1e6 / USD_PER_EUR).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const int = (n) => Number(n).toLocaleString('en-US');
const pad = (text, width) => String(text).padEnd(width);
const padLeft = (text, width) => String(text).padStart(width);
const BARS = ' ▁▂▃▄▅▆▇█';
const bar = (value, max) => (max > 0 ? BARS[Math.round((value / max) * (BARS.length - 1))] : ' ');

// ─── The report ──────────────────────────────────────────────────────────
const [[dist], features, margins, perUserMargin, daily, runs, alerts, forecasts] = await Promise.all([
  rpc('stats_user_distribution'),
  rpc('stats_cost_by_feature'),
  rpc('stats_margin'),
  rpc('stats_margin_per_user'),
  rpc('stats_daily_cost'),
  table(`reconciliation_runs?day=gte.${from}&day=lt.${to}&select=day,source,status`),
  table(`cost_alerts?day=gte.${from}&day=lt.${to}&select=day,message&order=day,kind`),
  table(`cost_forecasts?as_of=gte.${from}&as_of=lt.${to}&select=*&order=as_of.desc&limit=1`),
]);

// Simulated demo rows (scripts/seed-stats-demo.mjs) carry request ids starting with "sim-".
const simulated = await fetch(`${URL}/rest/v1/ai_usage?request_id=like.sim-*&created_at=gte.${from}T00:00:00Z&created_at=lt.${to}T00:00:00Z&select=id&limit=1`, { headers: { ...headers, Prefer: 'count=exact' } });
const simulatedCalls = Number(simulated.headers.get('content-range')?.split('/')[1] ?? 0);

const days = daily.length;
const calls = features.reduce((sum, f) => sum + f.calls, 0);
const local = /127\.0\.0\.1|localhost/.test(URL);
const lines = [];
const out = (line = '') => lines.push(line);

out(`Destress AI: AI cost and margin, ${from} to ${daily.at(-1).day} (${days} day${days === 1 ? '' : 's'})`);
out(`Source: ${local ? 'the local stack' : new globalThis.URL(URL).host}. Dollars are what OpenAI charges; euros at ${USD_PER_EUR} USD per EUR.`);
if (simulatedCalls > 0) out(`NOTE: ${int(simulatedCalls)} of the calls in this period are SIMULATED demo data (npm run seed:stats-demo), not real usage.`);
out();

if (calls === 0) {
  out('No AI calls in this period.');
} else {
  out(`Total AI cost     ${usd(dist.total_cost_micro_usd)} (${eur(dist.total_cost_micro_usd)}) from ${int(calls)} calls of ${int(dist.users)} users, ${usd(dist.total_cost_micro_usd / days)} a day`);
  if (dist.cost_without_user_micro_usd > 0) out(`                  of which ${usd(dist.cost_without_user_micro_usd)} from accounts that were deleted since`);
  out(`Per active user   median ${usd(dist.median_micro_usd)} · average ${usd(dist.mean_micro_usd)} · 90th percentile ${usd(dist.p90_micro_usd)} · most expensive ${usd(dist.max_micro_usd)}`);
  out(`Concentration     the top 10 % of users (${int(dist.top10pct_users)}) cause ${dist.top10pct_share_pct} % of the cost; the single top user ${dist.top_user_share_pct} %`);
  if (dist.median_micro_usd > 0) out(`                  the average user costs ${(dist.mean_micro_usd / dist.median_micro_usd).toFixed(1)}× the median user: a price has to carry the average, not the typical user`);

  out();
  out('Cost per feature');
  const width = Math.max(...features.map((f) => f.feature.length));
  for (const f of features) {
    out(`  ${pad(f.feature, width)}  ${padLeft(usd(f.cost_micro_usd), 9)}  ${padLeft(f.share_pct.toFixed(1), 5)} %  ${padLeft(int(f.calls), 7)} calls  ${padLeft(usd(f.cost_per_call_micro_usd, 4), 8)} per call${f.failed_calls ? `  (${int(f.failed_calls)} failed)` : ''}`);
  }
}

out();
out('Margin after AI cost (payments made in the period; whole months give the true picture)');
if (!margins.length) out('  No usage and no payments.');
for (const m of margins) {
  out(`  ${pad(m.plan === 'subscriber' ? 'subscribers' : 'free users', 11)}  ${padLeft(int(m.users), 5)} users  proceeds ${padLeft(usd(m.proceeds_micro_usd), 10)}  AI cost ${padLeft(usd(m.cost_micro_usd), 9)}  margin ${padLeft(usd(m.margin_micro_usd), 10)}${m.plan === 'subscriber' ? `  (${int(m.users_costing_more_than_they_pay)} cost more than they pay)` : ''}`);
}
const allProceeds = margins.reduce((sum, m) => sum + m.proceeds_micro_usd, 0);
const allCost = margins.reduce((sum, m) => sum + m.cost_micro_usd, 0);
if (margins.length) out(`  ${pad('all', 11)}  ${padLeft(int(margins.reduce((sum, m) => sum + m.users, 0)), 5)} users  proceeds ${padLeft(usd(allProceeds), 10)}  AI cost ${padLeft(usd(allCost), 9)}  margin ${padLeft(usd(allProceeds - allCost), 10)}${allProceeds > 0 ? `  (AI cost is ${((100 * allCost) / allProceeds).toFixed(0)} % of proceeds)` : ''}`);
const worst = perUserMargin.filter((m) => m.margin_micro_usd < 0).slice(0, TOP);
if (worst.length) {
  out(`  The ${worst.length} users with the worst margin:`);
  for (const m of worst) out(`    ${m.user_id.slice(0, 8)}…  ${pad(m.plan, 10)}  paid ${padLeft(usd(m.proceeds_micro_usd), 7)}  cost ${padLeft(usd(m.cost_micro_usd), 7)}  margin ${padLeft(usd(m.margin_micro_usd), 8)}`);
}

if (calls > 0) {
  out();
  out('Cost per day');
  const max = Math.max(...daily.map((d) => d.cost_micro_usd));
  // Up to 31 days are listed; longer periods are shown as one line of bars.
  if (days <= 31) for (const d of daily) out(`  ${d.day}  ${padLeft(usd(d.cost_micro_usd), 8)}  ${padLeft(int(d.users), 4)} users  ${'█'.repeat(Math.round((d.cost_micro_usd / (max || 1)) * 30))}`);
  else out(`  ${daily.map((d) => bar(d.cost_micro_usd, max)).join('')}  (highest day ${usd(max)})`);
}

// The forecast and the alerts are written by the daily job (billing-daily).
const forecast = forecasts[0];
if (forecast) {
  out();
  const range = forecast.low_micro_usd === null ? `no range yet (${forecast.note})` : `8 times out of 10 between ${usd(forecast.low_micro_usd)} and ${usd(forecast.high_micro_usd)}`;
  out(`Forecast          ${forecast.month.slice(0, 7)} will cost about ${usd(forecast.expected_micro_usd)} (${eur(forecast.expected_micro_usd)}): ${range}`);
  out(`                  as of ${forecast.as_of}, ${forecast.days_counted} days counted, ${usd(forecast.so_far_micro_usd)} spent so far; assumes the rest of the month looks like its start`);
}
if (alerts.length) {
  out();
  out(`Alerts            ${alerts.length} in this period`);
  for (const a of alerts.slice(0, 10)) out(`                  ${a.message}`);
}

out();
const checkedDays = new Set(runs.map((r) => r.day)).size;
const bad = runs.filter((r) => r.status === 'differences' || r.status === 'failed');
const skipped = runs.filter((r) => r.status === 'skipped');
if (!runs.length) out('Reconciliation    not run for any day of this period (the daily job billing-daily does it).');
else {
  out(`Reconciliation    ${checkedDays} day${checkedDays === 1 ? '' : 's'} checked against Langfuse and OpenAI: ${bad.length ? `${bad.length} result(s) need a look` : 'no differences'}${skipped.length ? `; ${skipped.length} comparison(s) skipped because a key is missing` : ''}`);
  for (const r of bad.slice(0, 10)) out(`                  ${r.day}  ${r.source}: ${r.status}`);
}

console.log(lines.join('\n'));
