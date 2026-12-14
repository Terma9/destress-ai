/**
 * Tests of the owner statistics on the local stack: known rows go into the
 * cost log and the RevenueCat inbox for one month far in the future, and
 * every statistic is checked against numbers worked out by hand.
 *
 * The numbers: gpt-5.5 input costs 5 micro-USD per token, so 200,000 input
 * tokens are exactly $1.00. A €7.99 purchase arrives as $8.64 with 15.97 %
 * tax and 15 % commission: proceeds 8,640,000 × 0.6903 = 5,964,192 micro-USD.
 *
 * Run: npm run test:stats   (needs only the local stack, no functions)
 */
import { asServer, asUser, check, createUser, deleteUser, finish, psql, rpc, section, signUp } from './lib/local.mjs';
import { webhook } from './fixtures/revenuecat.mjs';

// A month nobody else writes to (the other suites stay below the year 2100).
const year = 2100 + Math.floor(Math.random() * 90);
const month = String(1 + Math.floor(Math.random() * 12)).padStart(2, '0');
const from = `${year}-${month}-01`;
const to = new Date(Date.UTC(year, Number(month), 1)).toISOString().slice(0, 10);
const daysInMonth = (Date.parse(to) - Date.parse(from)) / 86_400_000;
const period = { p_from: from, p_to: to };
const at = (day) => `${year}-${month}-${String(day).padStart(2, '0')}T12:00:00Z`;

const USD = 1_000_000;
const PROCEEDS = 5_964_192;
let n = 0;
const spend = (userId, dollars, day, feature = 'checkin-chat', values = {}) =>
  rpc('record_ai_usage', {
    p_request_id: `test-stats-${from}-${++n}-${crypto.randomUUID().slice(0, 8)}`,
    p_user_id: userId,
    p_feature: feature,
    p_task: 'chat',
    p_model: 'gpt-5.5',
    p_input_tokens: dollars * 200_000,
    p_at: at(day),
    ...values,
  });
const inboxRow = (event, status = 'processed') => ({ event_id: event.id, type: event.type, app_user_id: event.app_user_id, environment: event.environment, event_at: new Date(event.event_timestamp_ms).toISOString(), payload: event, status });
const paid = (userId, day, fields = {}) => inboxRow(webhook('INITIAL_PURCHASE', userId, { event_timestamp_ms: Date.parse(at(day)), ...fields }).event);

// ─── The month ───────────────────────────────────────────────────────────
// Ten users with AI usage: one costs $10, one $2, eight $1 each. Total $20.
const users = [];
for (let i = 0; i < 11; i++) users.push((await createUser()).id);
const [heavy, second, sandboxer, gifted, ...rest] = users;
const payingOnly = rest.pop(); // the 11th user pays and never uses the AI

await spend(heavy, 6, 3);
await spend(heavy, 4, 3, 'deep-dive-generate');
await spend(heavy, 0, 4, 'checkin-chat', { p_status: 'error' }); // a failed call: counted, costs nothing
await spend(second, 2, 10);
for (const id of [sandboxer, gifted, ...rest]) await spend(id, 1, 10);
await spend(null, 0.5, 10, 'transcribe'); // a call whose account was deleted since
await spend(heavy, 50, 3, 'test'); // written by a test suite: must not count
await spend(second, 3, 1, 'checkin-chat', { p_at: `${to}T00:00:00Z` }); // the first moment after the period

// Payments: `second` and `payingOnly` buy a subscription; `heavy` buys one and gets it refunded;
// `sandboxer` "buys" in a test build; `gifted` has a valid entitlement without any payment.
const refund = inboxRow(webhook('CANCELLATION', heavy, { event_timestamp_ms: Date.parse(at(20)), cancel_reason: 'CUSTOMER_SUPPORT', price: -8.64, price_in_purchased_currency: -7.99 }).event);
const events = [paid(second, 5), paid(payingOnly, 7), paid(heavy, 2), refund, paid(sandboxer, 6, { environment: 'SANDBOX' }), paid(second, 1, { event_timestamp_ms: Date.parse(to) + 1000 })];
events.push(inboxRow(webhook('TEST', second, { event_timestamp_ms: Date.parse(at(8)), price: null }).event, 'ignored'));
const inserted = await asServer('POST', 'revenuecat_events', events);
if (inserted.status >= 300) throw new Error(`could not insert the events: ${JSON.stringify(inserted.data)}`);
await rpc('apply_entitlement', { p_user_id: gifted, p_synced_at: new Date().toISOString(), p_has_entitlement: true });

// ─── 1. Per feature ──────────────────────────────────────────────────────

section('1) Cost per feature');
const features = Object.fromEntries((await rpc('stats_cost_by_feature', period)).map((f) => [f.feature, f]));
check('three features; test rows and rows outside the period are left out', Object.keys(features).length === 3 && !features.test, Object.keys(features).join(', '));
check('checkin-chat: $16 from 11 calls of 10 users, one of them failed', features['checkin-chat']?.cost_micro_usd === 16 * USD && features['checkin-chat'].calls === 11 && features['checkin-chat'].users === 10 && features['checkin-chat'].failed_calls === 1, JSON.stringify(features['checkin-chat']));
check('deep-dive-generate: $4 from one call', features['deep-dive-generate']?.cost_micro_usd === 4 * USD && features['deep-dive-generate'].cost_per_call_micro_usd === 4 * USD);
check('shares of the total ($20.50): 78.0 %, 19.5 %, 2.4 %', features['checkin-chat'].share_pct === 78 && features['deep-dive-generate'].share_pct === 19.5 && features.transcribe.share_pct === 2.4, [features['checkin-chat'].share_pct, features['deep-dive-generate'].share_pct, features.transcribe.share_pct].join(' / '));
check('tokens are added up', features['checkin-chat'].input_tokens === 16 * 200_000);

// ─── 2. Per user and the distribution ────────────────────────────────────

section('2) How cost is spread across users');
const perUser = await rpc('stats_cost_per_user', period);
check('ten users, most expensive first', perUser.length === 10 && perUser[0].user_id === heavy && perUser[0].cost_micro_usd === 10 * USD && perUser[0].rank === 1 && perUser[1].user_id === second);
check('the heavy user was active on two days with three calls', perUser[0].active_days === 2 && perUser[0].calls === 3);
const [dist] = await rpc('stats_user_distribution', period);
check('10 users, $20.50 in total, of which $0.50 without an account', dist.users === 10 && dist.total_cost_micro_usd === 20.5 * USD && dist.cost_without_user_micro_usd === 0.5 * USD, JSON.stringify(dist));
check('the median user costs $1.00, the average user $2.00', dist.median_micro_usd === 1 * USD && dist.mean_micro_usd === 2 * USD);
check('90th percentile $2.80, maximum $10.00', dist.p90_micro_usd === 2.8 * USD && dist.max_micro_usd === 10 * USD, `${dist.p90_micro_usd}`);
check('the top 10 % (one user) cause 50 % of the cost', dist.top10pct_users === 1 && dist.top10pct_cost_micro_usd === 10 * USD && dist.top10pct_share_pct === 50 && dist.top_user_share_pct === 50);

// ─── 3. Revenue and margin ───────────────────────────────────────────────

section('3) Revenue and margin per user');
const revenue = (await asServer('GET', `revenuecat_revenue?user_id=in.(${users.join(',')})&select=*&order=event_at`)).data;
check('a €7.99 purchase is $8.64, of which $5.964192 reach us after 15.97 % tax and 15 % commission', revenue.find((r) => r.user_id === second)?.price_micro_usd === 8_640_000 && revenue.find((r) => r.user_id === second).proceeds_micro_usd === PROCEEDS, JSON.stringify(revenue.find((r) => r.user_id === second)));
check('a refund is negative revenue', revenue.some((r) => r.user_id === heavy && r.type === 'CANCELLATION' && r.proceeds_micro_usd === -PROCEEDS));
check('sandbox purchases and events without a price are not revenue', !revenue.some((r) => r.user_id === sandboxer) && !revenue.some((r) => r.type === 'TEST'));

const margin = Object.fromEntries((await rpc('stats_margin_per_user', period)).map((m) => [m.user_id, m]));
check('eleven users: ten with usage, one who only paid', Object.keys(margin).length === 11);
check('a subscriber who costs $2: margin $3.96', margin[second]?.plan === 'subscriber' && margin[second].proceeds_micro_usd === PROCEEDS && margin[second].cost_micro_usd === 2 * USD && margin[second].margin_micro_usd === PROCEEDS - 2 * USD, JSON.stringify(margin[second]));
check('a subscriber who never uses the AI: the full proceeds', margin[payingOnly]?.margin_micro_usd === PROCEEDS && margin[payingOnly].cost_micro_usd === 0);
check('bought and refunded: no revenue, $10 cost, counted as free', margin[heavy]?.plan === 'free' && margin[heavy].proceeds_micro_usd === 0 && margin[heavy].margin_micro_usd === -10 * USD, JSON.stringify(margin[heavy]));
check('a valid entitlement without payment (a gift) is a subscriber with a negative margin', margin[gifted]?.plan === 'subscriber' && margin[gifted].margin_micro_usd === -1 * USD);
check('a sandbox buyer is a free user', margin[sandboxer]?.plan === 'free' && margin[sandboxer].proceeds_micro_usd === 0);
check('the worst margin comes first', (await rpc('stats_margin_per_user', period))[0].user_id === heavy);

const byPlan = Object.fromEntries((await rpc('stats_margin', period)).map((m) => [m.plan, m]));
check('subscribers: 3 users, $11.93 proceeds, $3 cost, one of them costs more than they pay', byPlan.subscriber?.users === 3 && byPlan.subscriber.proceeds_micro_usd === 2 * PROCEEDS && byPlan.subscriber.cost_micro_usd === 3 * USD && byPlan.subscriber.margin_micro_usd === 2 * PROCEEDS - 3 * USD && byPlan.subscriber.users_costing_more_than_they_pay === 1, JSON.stringify(byPlan.subscriber));
check('free users: 8 users, no proceeds, $17 cost', byPlan.free?.users === 8 && byPlan.free.proceeds_micro_usd === 0 && byPlan.free.cost_micro_usd === 17 * USD && byPlan.free.users_costing_more_than_they_pay === 8, JSON.stringify(byPlan.free));

// ─── 4. Per day ──────────────────────────────────────────────────────────

section('4) Cost per day');
const daily = await rpc('stats_daily_cost', period);
const dayRow = (d) => daily.find((r) => r.day === at(d).slice(0, 10));
check('one row for every day of the month, also the empty ones', daily.length === daysInMonth && daily[0].day === from && dayRow(15).calls === 0 && dayRow(15).cost_micro_usd === 0, `${daily.length} rows`);
check('day 3: $10 from one user; day 4: a failed call, no cost', dayRow(3).cost_micro_usd === 10 * USD && dayRow(3).users === 1 && dayRow(3).calls === 2 && dayRow(4).calls === 1 && dayRow(4).cost_micro_usd === 0);
check('day 10: $10.50 from nine users and one call without an account', dayRow(10).cost_micro_usd === 10.5 * USD && dayRow(10).users === 9 && dayRow(10).calls === 10, JSON.stringify(dayRow(10)));
check('the days add up to the total', daily.reduce((sum, r) => sum + r.cost_micro_usd, 0) === dist.total_cost_micro_usd);

// ─── 5. An empty period ──────────────────────────────────────────────────

section('5) A period without any data');
const empty = { p_from: '2099-01-01', p_to: '2099-02-01' };
const [none] = await rpc('stats_user_distribution', empty);
check('the distribution is one row of zeros, not an error', none.users === 0 && none.total_cost_micro_usd === 0 && none.median_micro_usd === 0 && none.top10pct_users === 0 && none.top10pct_share_pct === 0, JSON.stringify(none));
check('no features, no users, no margin rows; 31 empty days', (await rpc('stats_cost_by_feature', empty)).length === 0 && (await rpc('stats_margin', empty)).length === 0 && (await rpc('stats_daily_cost', empty)).length === 31);

// ─── 6. Clients ──────────────────────────────────────────────────────────

section('6) Only the server may read statistics');
const client = await signUp();
for (const name of ['stats_usage', 'stats_cost_by_feature', 'stats_cost_per_user', 'stats_user_distribution', 'stats_margin_per_user', 'stats_margin', 'stats_daily_cost']) {
  const asClient = await asUser(client.token, 'POST', `rpc/${name}`, period);
  const anonymous = await asUser(null, 'POST', `rpc/${name}`, period);
  check(`${name}: refused for a signed-in user and without a login`, asClient.status >= 400 && anonymous.status >= 400, `HTTP ${asClient.status} / ${anonymous.status}`);
}
check('the revenue view is not readable', (await asUser(client.token, 'GET', 'revenuecat_revenue?select=event_id&limit=1')).status >= 400);

// Clean up: the test's inbox rows (as database owner; the server role may not delete events) and users.
psql(`delete from public.revenuecat_events where event_id in (${events.map((e) => `'${e.event_id}'`).join(',')})`);
await Promise.all([...users, client.id].map(deleteUser));
finish();
