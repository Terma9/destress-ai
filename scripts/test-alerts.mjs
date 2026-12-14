/**
 * Tests of the cost alerts and the forecast on the local stack: a month of
 * steady usage is written into the cost log (far in the future, where no
 * other data is), followed by a day with a spike, an ordinary day and a day
 * without any usage. The real daily job (`billing-daily`) then checks each
 * of them.
 *
 * Run: npm run mocks, npm run functions:mock (each in its own terminal), then
 *      npm run test:alerts
 */
import { execFileSync } from 'node:child_process';
import { asServer, asUser, check, createUser, deleteUser, finish, fn, section, signUp } from './lib/local.mjs';

const REPORTS = `http://127.0.0.1:${process.env.MOCK_REPORTS_PORT ?? 54397}`;
const SECRET = 'test-job-secret';
const USD = 1_000_000;

// The spike day: the 20th of a random month in the 24th century.
const year = 2300 + Math.floor(Math.random() * 90);
const monthIndex = Math.floor(Math.random() * 12);
const spikeDay = new Date(Date.UTC(year, monthIndex, 20));
const day = (offset) => new Date(spikeDay.getTime() + offset * 86_400_000).toISOString().slice(0, 10);
const [SPIKE, NORMAL, EMPTY] = [day(0), day(1), day(2)];

const job = (d) => fn(SECRET, 'billing-daily', { day: d });
const alerts = async (d) => (await asServer('GET', `cost_alerts?day=eq.${d}&select=*&order=kind,subject`)).data;
const forecast = async (d) => (await asServer('GET', `cost_forecasts?as_of=eq.${d}&select=*`)).data?.[0];
const hooks = async () => (await (await fetch(`${REPORTS}/__calls`)).json()).hooks;

try {
  await fetch(`${REPORTS}/__reset`, { method: 'POST' });
} catch {
  console.error('The fakes are not running. Start them: npm run mocks');
  process.exit(1);
}

// ─── The data ────────────────────────────────────────────────────────────
// Twelve users with different habits ($0.50 to $1.60 a day), two of them with
// Weekly Insights every day: about $13.90 a day, a little different each day.
const users = [];
for (let i = 0; i < 12; i++) users.push((await createUser()).id);
const rows = [];
let n = 0;
const run = crypto.randomUUID().slice(0, 8);
// gpt-5.5 input: 5 micro-USD per token, so 200,000 tokens = $1.
const add = (userIndex, offset, feature, dollars) => rows.push(`('test-alerts-${run}-${++n}', '${users[userIndex]}'::uuid, '${feature}', ${Math.round(dollars * 200_000)}, '${day(offset)}T12:00:00Z'::timestamptz)`);
for (let offset = -28; offset <= 1; offset++) {
  for (let i = 0; i < users.length; i++) {
    add(i, offset, 'checkin-chat', 0.2 + i * 0.1 + (((offset + 40) * 37 + i * 5) % 11) * 0.005);
    add(i, offset, 'checkin-complete', 0.3);
  }
  add(0, offset, 'deep-dive-generate', 0.5);
  add(1, offset, 'deep-dive-generate', 0.5);
}
add(0, 0, 'deep-dive-generate', 25); // the spike: one user, one feature, $25 on the 20th
execFileSync('docker', ['exec', '-i', 'supabase_db_destress-ai', 'psql', '-U', 'postgres', '-d', 'postgres', '-At', '-v', 'ON_ERROR_STOP=1'], {
  input: `select count(*) from (select public.record_ai_usage(p_request_id => v.id, p_user_id => v.user_id, p_feature => v.feature, p_task => 'chat', p_model => 'gpt-5.5', p_input_tokens => v.tokens, p_at => v.at)
            from (values ${rows.join(',\n')}) as v (id, user_id, feature, tokens, at)) x;`,
  stdio: ['pipe', 'ignore', 'inherit'],
});

// ─── 1. The spike ────────────────────────────────────────────────────────

section('1) A day that costs three times the usual');
let res = await job(SPIKE);
if (res.status === 404 || res.status === 503) {
  console.error(`billing-daily answered HTTP ${res.status}. Start the functions with: npm run functions:mock`);
  process.exit(1);
}
check('the job answers 200 and reports the cost check', res.status === 200 && Array.isArray(res.json?.costs?.alerts), res.text.slice(0, 300));
let found = await alerts(SPIKE);
const byKind = (kind) => found.filter((a) => a.kind === kind);
check('three alerts: the total, the feature, the user', found.length === 3 && byKind('daily_total').length === 1 && byKind('feature').length === 1 && byKind('user').length === 1, found.map((a) => `${a.kind}:${a.subject}`).join(', '));
const total = byKind('daily_total')[0];
check('the total: about $38.9 against a usual $13.9', total?.direction === 'high' && Math.abs(total.cost_micro_usd - 38.9 * USD) < 0.5 * USD && Math.abs(total.usual_micro_usd - 13.9 * USD) < 0.5 * USD && total.score >= 3.5, JSON.stringify(total));
const feature = byKind('feature')[0];
check('the feature: deep-dive-generate, $26 against a usual $1', feature?.subject === 'deep-dive-generate' && feature.cost_micro_usd === 26 * USD && feature.usual_micro_usd === 1 * USD, JSON.stringify(feature));
const user = byKind('user')[0];
check('the user: the one who caused it, about $26 against a median user of about $1', user?.subject === users[0] && user.cost_micro_usd > 26 * USD && user.usual_micro_usd < 1.5 * USD, JSON.stringify(user));
check('each alert has a sentence a person can read', found.every((a) => /\$\d/.test(a.message) && a.message.includes(SPIKE)), total?.message);
const posted = await hooks();
check('the alerts were posted to the webhook, all three in one message', posted.length === 1 && posted[0].text.includes(SPIKE) && posted[0].text.split('•').length === 4, posted[0]?.text);

section('2) The forecast for the month');
const f = await forecast(SPIKE);
check('20 days counted; the spike is part of what was spent so far', f?.days_counted === 20 && f.month === `${SPIKE.slice(0, 7)}-01` && Math.abs(f.so_far_micro_usd - (19 * 13.9 + 38.9) * USD) < 2 * USD, JSON.stringify(f));
const daysInMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
const naive = f.so_far_micro_usd + (daysInMonth - 20) * 13.9 * USD;
check('the expectation is the days so far plus the remaining days at the usual rate (within 15 %)', Math.abs(f.expected_micro_usd - naive) / naive < 0.15, `${f.expected_micro_usd} vs ${Math.round(naive)}`);
check('the range lies around it: low ≤ expected ≤ high, and above what is already spent', f.low_micro_usd <= f.expected_micro_usd && f.expected_micro_usd <= f.high_micro_usd && f.low_micro_usd > f.so_far_micro_usd && f.high_micro_usd > f.low_micro_usd, `${f.low_micro_usd} / ${f.expected_micro_usd} / ${f.high_micro_usd}`);

section('3) Checking the same day again');
await job(SPIKE);
found = await alerts(SPIKE);
check('still three alerts, not six', found.length === 3);
check('and one forecast row for the day', (await asServer('GET', `cost_forecasts?as_of=eq.${SPIKE}&select=as_of`)).data.length === 1);

// ─── 2. The days after ───────────────────────────────────────────────────

section('4) An ordinary day after the spike');
await fetch(`${REPORTS}/__reset`, { method: 'POST' });
res = await job(NORMAL);
check('no alert, although yesterday\'s spike is now part of the history', (await alerts(NORMAL)).length === 0 && res.json?.costs?.alerts?.length === 0, JSON.stringify(await alerts(NORMAL)));
check('nothing was posted to the webhook', (await hooks()).length === 0);
const next = await forecast(NORMAL);
check('the forecast moves on by a day', next?.days_counted === 21 && next.so_far_micro_usd > f.so_far_micro_usd);

section('5) A day without any usage');
await job(EMPTY);
found = await alerts(EMPTY);
check('one alert: the cost is far below usual (is the app working?)', found.length === 1 && found[0].kind === 'daily_total' && found[0].direction === 'low' && found[0].cost_micro_usd === 0 && /working/.test(found[0].message), JSON.stringify(found));

// ─── 3. Clients ──────────────────────────────────────────────────────────

section('6) Clients see none of it');
const client = await signUp();
check('cost_alerts is not readable', (await asUser(client.token, 'GET', 'cost_alerts?select=id&limit=1')).status >= 400);
check('cost_forecasts is not readable', (await asUser(client.token, 'GET', 'cost_forecasts?select=as_of&limit=1')).status >= 400);
check('the per-feature statistics can\'t be called', (await asUser(client.token, 'POST', 'rpc/stats_daily_cost_by_feature', { p_from: SPIKE, p_to: NORMAL })).status >= 400);
check('save_cost_alerts can\'t be called', (await asUser(client.token, 'POST', 'rpc/save_cost_alerts', { p_day: SPIKE, p_alerts: [] })).status >= 400);

// Clean up what can be cleaned up (the cost log itself is append-only).
for (const d of [SPIKE, NORMAL, EMPTY]) {
  await asServer('DELETE', `cost_alerts?day=eq.${d}`);
  await asServer('DELETE', `cost_forecasts?as_of=eq.${d}`);
  await asServer('DELETE', `reconciliation_runs?day=eq.${d}`);
}
await Promise.all([...users, client.id].map(deleteUser));
finish();
