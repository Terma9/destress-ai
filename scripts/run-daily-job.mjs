/**
 * Runs the daily money job (the Edge Function billing-daily) on the LOCAL
 * stack, for one day or a range of days. In production a scheduler calls
 * the function once a day; this is for trying it out and for filling the
 * local database with alerts and forecasts after `npm run seed:stats-demo`.
 *
 * Run: npm run job:daily                              yesterday, all steps
 *      npm run job:daily -- --day 2026-12-10
 *      npm run job:daily -- --from 2026-12-01 --to 2026-12-13 --steps costs
 * Needs: npm run mocks and npm run functions:mock.
 */
import { fn } from './lib/local.mjs';

const args = process.argv.slice(2);
const arg = (name) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : undefined);
const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
const from = arg('from') ?? arg('day') ?? yesterday;
const to = arg('to') ?? from;
const steps = arg('steps')?.split(',');
const SECRET = 'test-job-secret'; // BILLING_JOB_SECRET in supabase/functions/.env.mock: a test value, local only

for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
  const day = new Date(t).toISOString().slice(0, 10);
  const res = await fn(SECRET, 'billing-daily', { day, ...(steps ? { steps } : {}) });
  if (!res.json) {
    console.error(`${day}: HTTP ${res.status} ${res.text.slice(0, 200)}
Are the functions running? npm run functions:mock`);
    process.exit(1);
  }
  const { reconciliation, costs, revenuecat } = res.json;
  const parts = [];
  if (Array.isArray(reconciliation)) parts.push(`reconciliation ${reconciliation.map((r) => `${r.source}=${r.status}`).join(' ')}`);
  if (costs?.alerts) parts.push(`${costs.alerts.length} alert(s)`);
  if (costs?.forecast) parts.push(`forecast $${(costs.forecast.expected_micro_usd / 1e6).toFixed(2)}`);
  if (revenuecat?.found !== undefined) parts.push(`${revenuecat.found} open RevenueCat event(s)`);
  if (revenuecat?.lapsed?.found) parts.push(`${revenuecat.lapsed.found} lapsed subscription(s) re-read (${revenuecat.lapsed.renewed} renewed)`);
  console.log(`${day}: ${parts.join(' · ') || JSON.stringify(res.json)}`);
  for (const a of costs?.alerts ?? []) console.log(`    ! ${a.message}`);
}
