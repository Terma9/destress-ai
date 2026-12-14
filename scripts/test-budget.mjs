/**
 * Tests of the AI budget on the local stack.
 *
 * Part 1 talks to the database functions directly (ai_budget_admit,
 * record_ai_usage, ai_budget_release): levels, bursts, failed calls, and the
 * concurrency promise that parallel requests can never get past a limit
 * together. It runs "in the future" (a random month after 2040, passed as
 * p_at), so every run has fresh counters and today's real budget is untouched.
 * Part 2 calls the real Edge Functions (wired to the fake OpenAI): the
 * cheaper model near the budget, the 429 when paused, parallel requests.
 *
 * Costs nothing: no real AI call is made.
 * Run: npm run mocks, npm run functions:mock (each in its own terminal), then
 *      npm run test:budget
 */
import { asServer, asUser, check, createUser, deleteUser, finish, fn, mock, psql, rpc, section, signUp, usageOf, waitFor } from './lib/local.mjs';

const run = crypto.randomUUID().slice(0, 8);
let n = 0;
const requestId = () => `test-budget-${run}-${++n}`;

// A month of our own, far in the future.
const YEAR = 3000 + Math.floor(Math.random() * 5000); // far from every other suite's dates, and from earlier runs
const MONTH = String(1 + Math.floor(Math.random() * 12)).padStart(2, '0');
const PERIOD = `${YEAR}-${MONTH}-01`;
/** A moment in the test month: day 1–28, plus seconds into that day. */
const at = (day, seconds = 0) => new Date(Date.parse(`${YEAR}-${MONTH}-${String(day).padStart(2, '0')}T08:00:00Z`) + seconds * 1000).toISOString();

// The free plan, as seeded. Amounts in micro-USD.
const { data: plans } = await asServer('GET', 'billing_plans?select=*');
const free = plans.find((p) => p.plan === 'free');
const ECONOMY_AT = (free.budget_micro_usd * free.economy_at_pct) / 100;
const PAUSE_AT = (free.budget_micro_usd * free.pause_at_pct) / 100;
const { data: settings } = await asServer('GET', 'billing_settings?select=*');
const GLOBAL = settings[0].global_daily_micro_usd;

// gpt-5.5: 5 micro-USD per input token, 30 per output token. gpt-5.4-mini: 4.5 per output token.
const estimateOf = (outputTokens, level = 'normal') => (level === 'economy' ? outputTokens * 4.5 : outputTokens * 30) + 100;

const admit = async (userId, when, outputTokens = 10_000, extra = {}) =>
  (await rpc('ai_budget_admit', { p_user_id: userId, p_model: 'gpt-5.5', p_economy_model: 'gpt-5.4-mini', p_input_tokens: 0, p_output_tokens: outputTokens, p_at: when, ...extra }))[0];
const release = (userId, admission) =>
  rpc('ai_budget_release', { p_user_id: userId, p_period_start: admission.period_start, p_day: admission.day, p_estimate_micro_usd: admission.estimate_micro_usd });
/** Books a real cost on the user: `micro` must be a multiple of 5 (input tokens of gpt-5.5). */
const spend = async (userId, micro, when, extra = {}) =>
  (await rpc('record_ai_usage', { p_request_id: requestId(), p_user_id: userId, p_feature: 'test', p_task: 'chat', p_model: 'gpt-5.5', p_input_tokens: micro / 5, p_at: when, ...extra }))[0];
const counters = async (userId, period = PERIOD) => (await asServer('GET', `ai_budget_periods?user_id=eq.${userId}&period_start=eq.${period}&select=*`)).data?.[0];
const dayRow = async (day) => (await asServer('GET', `ai_budget_days?day=eq.${day}&select=*`)).data?.[0];

const users = [];
const newUser = async () => {
  const user = await createUser();
  users.push(user.id);
  return user;
};

// ─── Part 1: the database ────────────────────────────────────────────────

section('1) Plans');
check('free plan: €1.00 budget, cheaper model from 50 %, paused at 200 %', free.budget_micro_usd === 1_082_000 && free.economy_at_pct === 50 && free.pause_at_pct === 200);
const subscriber = plans.find((p) => p.plan === 'subscriber');
check('subscriber plan: €3.00 budget, cheaper model from 80 %, paused at 200 %', subscriber?.budget_micro_usd === 3_246_000 && subscriber.economy_at_pct === 80 && subscriber.pause_at_pct === 200);
check('global budget: €25 a day', GLOBAL === 27_050_000);
check('every plan says where its numbers come from', plans.every((p) => p.note.includes('1.0820 USD per EUR')));

section('2) Estimate first, correct after');
const a = await newUser();
const first = await admit(a.id, at(1));
check('a new user is admitted at level "normal" on the free plan', first.allowed === true && first.level === 'normal' && first.plan === 'free');
check('the estimate is the worst case at the gpt-5.5 price (10,000 output tokens → 300,100)', first.estimate_micro_usd === estimateOf(10_000), first.estimate_micro_usd);
let row = await counters(a.id);
check('while the request runs, its estimate is in "pending"; nothing is spent yet', row.pending_micro_usd === first.estimate_micro_usd && row.spent_micro_usd === 0);
const real = await spend(a.id, 12_500, at(1, 5));
row = await counters(a.id);
check('each finished call adds its real cost to "spent"', real.cost_micro_usd === 12_500 && row.spent_micro_usd === 12_500);
await release(a.id, first);
row = await counters(a.id);
check('when the request ends the estimate is released: only the real cost remains', row.pending_micro_usd === 0 && row.spent_micro_usd === 12_500);
const today = await dayRow(first.day);
check('the same amounts are on the day counter for all users', today.spent_micro_usd === 12_500 && today.pending_micro_usd === 0);

section('3) Failed calls use no budget');
const b = await newUser();
const failing = await admit(b.id, at(2));
const failed = await rpc('record_ai_usage', { p_request_id: requestId(), p_user_id: b.id, p_feature: 'test', p_task: 'chat', p_model: 'gpt-5.5', p_status: 'error', p_at: at(2, 3) });
await release(b.id, failing);
row = await counters(b.id);
check('admit → the call fails → release: spent 0, pending 0', failed[0].cost_micro_usd === 0 && row.spent_micro_usd === 0 && row.pending_micro_usd === 0);
const cutOff = await rpc('record_ai_usage', { p_request_id: requestId(), p_user_id: b.id, p_feature: 'test', p_task: 'chat', p_model: 'gpt-5.5', p_status: 'incomplete', p_output_tokens: 1500, p_at: at(2, 9) });
row = await counters(b.id);
check('a reply cut off by the cap is billed by OpenAI, so it does count', cutOff[0].cost_micro_usd === 45_000 && row.spent_micro_usd === 45_000);

section('4) The same call is counted once');
const sameId = requestId();
const twice = await Promise.all(Array.from({ length: 20 }, () =>
  rpc('record_ai_usage', { p_request_id: sameId, p_user_id: b.id, p_feature: 'test', p_task: 'chat', p_model: 'gpt-5.5', p_input_tokens: 1000, p_at: at(2, 20) })));
row = await counters(b.id);
check('20 parallel recordings of one call raise "spent" once (by 5,000)', twice.filter((r) => r[0].inserted).length === 1 && row.spent_micro_usd === 50_000, row.spent_micro_usd);

section('5) Levels: normal → cheaper model → paused');
const c = await newUser();
await spend(c.id, ECONOMY_AT - 5, at(3));
let level = await admit(c.id, at(3, 1));
check('just below 50 % of the budget: still "normal"', level.allowed && level.level === 'normal');
await release(c.id, level);
await spend(c.id, 5, at(3, 2));
level = await admit(c.id, at(3, 3));
check('at 50 % of the budget: "economy"', level.allowed && level.level === 'economy');
check('and the estimate is priced with the cheaper model (10,000 output tokens → 45,100)', level.estimate_micro_usd === estimateOf(10_000, 'economy'), level.estimate_micro_usd);
await release(c.id, level);
// 40,000 below the pause point: a request that fits is admitted, one that would cross it is not.
await spend(c.id, PAUSE_AT - ECONOMY_AT - 40_000, at(3, 4));
const small = await admit(c.id, at(3, 5), 1000);
const big = await admit(c.id, at(3, 6), 10_000);
check('near the pause point a small request still fits', small.allowed === true && small.estimate_micro_usd === 4_600);
check('a request whose worst case would cross the pause point is refused', big.allowed === false && big.level === 'paused' && big.reason === 'budget' && big.estimate_micro_usd === 0);
await release(c.id, small);
await spend(c.id, 40_000, at(3, 7));
const paused = await admit(c.id, at(3, 8), 16);
check('at 200 % of the budget: paused, whatever the size', paused.allowed === false && paused.reason === 'budget');
const nextMonth = new Date(Date.parse(PERIOD) + 32 * 86_400_000).toISOString();
const fresh = await admit(c.id, nextMonth);
check('next month the user starts again at "normal"', fresh.allowed === true && fresh.level === 'normal');
await release(c.id, fresh);

section('6) Bursts');
const d = await newUser();
const burst = [];
for (let i = 0; i < 31; i++) burst.push(await admit(d.id, at(4, i), 16));
check('30 requests within a minute are fine', burst.slice(0, 30).every((r) => r.allowed));
check('the 31st is paused as a burst, with the seconds to wait', burst[30].allowed === false && burst[30].reason === 'burst' && burst[30].retry_after_seconds === 30, burst[30].retry_after_seconds);
const afterBurst = await admit(d.id, at(4, 61), 16);
check('a minute later requests are admitted again', afterBurst.allowed === true);

section('7) A crashed request does not block the budget for ever');
const e = await newUser();
const lost = await admit(e.id, at(5));            // never released: the function crashed
const soon = await admit(e.id, at(5, 60));
row = await counters(e.id);
check('while requests keep coming, the lost estimate stays (safe side)', row.pending_micro_usd === lost.estimate_micro_usd + soon.estimate_micro_usd);
const later = await admit(e.id, at(5, 60 + 16 * 60)); // 16 minutes after the last admission
row = await counters(e.id);
check('after 15 quiet minutes nothing can still be running: stale estimates are dropped', row.pending_micro_usd === later.estimate_micro_usd);
await release(e.id, later);

section('8) Concurrency: parallel requests of one user never get past the pause point');
// Four users, each sending 30 requests at the same moment (30 is what the burst rule allows): 120 at once.
// Each request could cost up to 300,100; the pause point is 2,164,000: exactly 7 fit per user.
const stormers = await Promise.all(Array.from({ length: 4 }, () => newUser()));
const storm = await Promise.all(stormers.map((u) => Promise.all(Array.from({ length: 30 }, () => admit(u.id, at(6))))));
const fits = Math.floor(PAUSE_AT / estimateOf(10_000));
check(`of 30 parallel requests per user exactly ${fits} are admitted`, storm.every((own) => own.filter((r) => r.allowed).length === fits), storm.map((own) => own.filter((r) => r.allowed).length).join(', '));
check('all others are refused with reason "budget"', storm.flat().filter((r) => !r.allowed).every((r) => r.reason === 'budget'));
const stormRows = await Promise.all(stormers.map((u) => counters(u.id)));
check('pending equals the admitted estimates and stays within the pause point', stormRows.every((r) => r.pending_micro_usd === fits * estimateOf(10_000) && r.pending_micro_usd <= PAUSE_AT), stormRows[0].pending_micro_usd);

section('9) Concurrency: admit, pay and release in parallel');
const g = await newUser();
let recorded = 0;
let peak = 0;
const lifecycles = [];
// Five waves of 30 whole requests at once, a minute apart on the clock (so the burst rule stays out of it).
for (let wave = 0; wave < 5; wave++) {
  lifecycles.push(...await Promise.all(Array.from({ length: 30 }, async () => {
    const admission = await admit(g.id, at(7, wave * 61));
    if (!admission.allowed) return admission;
    // The real cost is somewhere below the estimate, like for a real request (and often most of it).
    const cost = 5 * Math.max(1, Math.floor((Math.random() * admission.estimate_micro_usd) / 5));
    await spend(g.id, cost, at(7, wave * 61 + 1));
    recorded += cost;
    peak = Math.max(peak, (await counters(g.id)).spent_micro_usd);
    await release(g.id, admission);
    return admission;
  })));
}
row = await counters(g.id);
const logged = (await usageOf(g.id)).reduce((sum, r) => sum + r.cost_micro_usd, 0);
check('some requests were admitted, some refused', lifecycles.some((r) => r.allowed) && lifecycles.some((r) => !r.allowed), `${lifecycles.filter((r) => r.allowed).length} of 150 admitted`);
check('both levels were used on the way up', lifecycles.some((r) => r.level === 'normal') && lifecycles.some((r) => r.level === 'economy'));
check('afterwards nothing is pending', row.pending_micro_usd === 0, row.pending_micro_usd);
check('"spent" equals the sum of the recorded costs, to the micro-USD', row.spent_micro_usd === recorded, `${row.spent_micro_usd} vs ${recorded}`);
check('and equals the sum of the cost log', row.spent_micro_usd === logged);
check('"spent" never went above the pause point', peak <= PAUSE_AT && row.spent_micro_usd <= PAUSE_AT, `peak ${peak} of ${PAUSE_AT}`);

section('10) Concurrency: all users together never get past the daily budget');
const crowd = await Promise.all(Array.from({ length: 40 }, () => newUser()));
// One request per user, each up to 1,800,100 (within a user's own limit). The day allows 27,050,000: exactly 15.
const rush = await Promise.all(crowd.map((u, i) => admit(u.id, at(8, i), 60_000)));
const through = rush.filter((r) => r.allowed);
const globalFits = Math.floor(GLOBAL / estimateOf(60_000));
const crowded = await dayRow(rush[0].day);
check(`of 40 users at once exactly ${globalFits} are admitted`, through.length === globalFits, through.length);
check('the others are refused with reason "global" and the seconds until midnight', rush.filter((r) => !r.allowed).every((r) => r.reason === 'global' && r.retry_after_seconds > 0));
check('the day counter stays within the daily budget', crowded.pending_micro_usd === globalFits * estimateOf(60_000) && crowded.pending_micro_usd <= GLOBAL, crowded.pending_micro_usd);
const refused = crowd[rush.findIndex((r) => !r.allowed)];
check('a user refused for the global limit has nothing pending', (await counters(refused.id)).pending_micro_usd === 0);

section('11) The cost log is the truth: counters can be rebuilt from it');
await asServer('PATCH', `ai_budget_periods?user_id=eq.${g.id}&period_start=eq.${PERIOD}`, { spent_micro_usd: 1 });
const repaired = await rpc('ai_budget_resync', { p_period_start: PERIOD });
row = await counters(g.id);
check('after a wrong "spent", ai_budget_resync() sets it back to the sum of the log', row.spent_micro_usd === logged && repaired >= 1, row.spent_micro_usd);
check('a second run changes nothing', (await rpc('ai_budget_resync', { p_period_start: PERIOD })) === 0);

section('12) Clients have no access');
const client = await signUp();
for (const table of ['billing_plans', 'billing_settings', 'ai_budget_periods', 'ai_budget_days']) {
  const read = await asUser(client.token, 'GET', `${table}?select=*&limit=1`);
  check(`${table}: a signed-in user reads nothing`, read.status >= 400, `HTTP ${read.status}`);
}
const selfAdmit = await asUser(client.token, 'POST', 'rpc/ai_budget_admit', { p_user_id: client.id, p_model: 'gpt-5.5', p_economy_model: 'gpt-5.4-mini', p_input_tokens: 0, p_output_tokens: 16 });
check('a user cannot call ai_budget_admit', selfAdmit.status >= 400, `HTTP ${selfAdmit.status}`);
const selfRelease = await asUser(client.token, 'POST', 'rpc/ai_budget_release', { p_user_id: client.id, p_period_start: PERIOD, p_day: PERIOD, p_estimate_micro_usd: 1_000_000 });
check('a user cannot release (lower) their own pending amount', selfRelease.status >= 400, `HTTP ${selfRelease.status}`);
const raise = await asUser(client.token, 'PATCH', 'billing_plans?plan=eq.free', { budget_micro_usd: 999_999_999 });
check('a user cannot raise a plan\'s budget', raise.status >= 400, `HTTP ${raise.status}`);
const oldQuota = await asUser(client.token, 'POST', 'rpc/use_ai_quota', { p_user_limit: 80, p_global_limit: 4000 });
check('the old call counter use_ai_quota() is gone', oldQuota.status === 404, `HTTP ${oldQuota.status}`);

// ─── Part 2: through the Edge Functions ──────────────────────────────────

await mock.require();
const thisMonth = `${new Date().toISOString().slice(0, 7)}-01`;
/** Books a cost on the user in the current month, dated on its first day (so today's global counter stays small). */
const spendNow = (userId, micro) => spend(userId, micro, `${thisMonth}T00:00:01Z`);
const settled = (userId) => waitFor(async () => {
  const r = await counters(userId, thisMonth);
  return r && r.pending_micro_usd === 0 ? r : null;
});
const chat = (user, text = 'A long day, but fine.') => fn(user.token, 'checkin-chat', { messages: [{ role: 'user', content: text }] });
// The cost row is written after the reply has ended: wait until the n-th chat call of the user is in the log.
const lastChat = async (userId, n = 1) => (await waitFor(async () => (await usageOf(userId)).filter((r) => r.task === 'chat' && r.feature === 'checkin-chat')[n - 1] ?? null));

section('13) A request through the functions: checked, logged, released');
const h = await signUp();
const normal = await chat(h);
if (normal.status !== 200) {
  console.error(`checkin-chat answered HTTP ${normal.status}: ${normal.text}\nAre the functions running against the mock? Start them: npm run functions:mock`);
  process.exit(1);
}
check('a new user gets an answer from the configured model (gpt-5.5)', (await lastChat(h.id))?.model === 'gpt-5.5');
row = await settled(h.id);
const hLog = (await usageOf(h.id)).reduce((sum, r) => sum + r.cost_micro_usd, 0);
check('after the reply nothing is pending, and "spent" is the sum of the cost log', row?.pending_micro_usd === 0 && row.spent_micro_usd === hLog && hLog > 0, JSON.stringify(row));

section('14) Near the budget: the cheaper model, without the user noticing');
await spendNow(h.id, ECONOMY_AT);
await mock.reset();
const economy = await chat(h);
check('the request is answered as usual', economy.status === 200 && economy.text.length > 0);
check('by gpt-5.4-mini, as the cost log shows', (await lastChat(h.id, 2))?.model === 'gpt-5.4-mini');
check('and as the model provider saw', (await mock.calls()).some((call) => call.path === '/v1/responses' && call.model === 'gpt-5.4-mini'));
await settled(h.id);

section('15) Far above the budget: paused with a clear message, no AI call');
await spendNow(h.id, PAUSE_AT - ECONOMY_AT);
await mock.reset();
const refusedChat = await chat(h);
check('HTTP 429 with a message the app can show', refusedChat.status === 429 && /allowance/.test(refusedChat.json?.error ?? ''), refusedChat.json?.error);
check('machine-readable too: code "ai_paused", reason "budget"', refusedChat.json?.code === 'ai_paused' && refusedChat.json?.reason === 'budget');
check('no AI call was made', (await mock.calls()).length === 0);
for (const name of ['checkin-complete', 'untangle-chat', 'untangle-plan', 'deep-dive-generate', 'search-checkins', 'community-comment']) {
  const res = await fn(h.token, name, { messages: [{ role: 'user', content: 'x' }], intensity: 5, query: 'x', storyId: crypto.randomUUID(), text: 'x' });
  check(`${name} is paused too`, res.status === 429 && res.json?.code === 'ai_paused', `HTTP ${res.status}`);
}
const voice = await fn(h.token, 'transcribe', null, { raw: new Uint8Array([1, 2, 3, 4]), contentType: 'audio/webm' });
check('transcribe is paused too', voice.status === 429, `HTTP ${voice.status}`);
check('still no AI call', (await mock.calls()).length === 0);

section('16) Parallel requests through the functions stay within the limit');
const k = await signUp();
// In economy a chat request is estimated at about 30,900 micro-USD (32,000 bytes of context
// + the message as input, 1,500 tokens of output, at the cheaper model's price). With 100,000 left, 3 fit.
await spendNow(k.id, PAUSE_AT - 100_000);
const parallel = await Promise.all(Array.from({ length: 12 }, () => chat(k, 'Tell me more. [[mock:slow]]')));
const ok = parallel.filter((r) => r.status === 200).length;
check('of 12 parallel requests 3 are answered, 9 paused', ok === 3 && parallel.filter((r) => r.status === 429).length === 9, `${ok} answered`);
row = await settled(k.id);
check('afterwards nothing is pending and "spent" is within the pause point', row?.pending_micro_usd === 0 && row.spent_micro_usd <= PAUSE_AT, JSON.stringify(row));
check('the burst counter saw all 12, although they arrived at the same moment', row?.window_count === 12, row?.window_count);

section('17) A failed AI call uses no budget');
const m = await signUp();
const brokenChat = await chat(m, 'Hello [[mock:error]]');
row = await settled(m.id);
const embedCost = (await usageOf(m.id)).filter((r) => r.task === 'embed').reduce((sum, r) => sum + r.cost_micro_usd, 0);
check('the request fails with 502', brokenChat.status === 502);
check('the failed chat call cost 0: "spent" holds only what succeeded, nothing is pending', row?.spent_micro_usd === embedCost && row.pending_micro_usd === 0, JSON.stringify(row));

section('18) A burst through the functions');
const s = await signUp();
const searches = [];
for (let i = 0; i < 32; i++) searches.push(await fn(s.token, 'search-checkins', { query: 'sleep' }));
const tooFast = searches.find((r) => r.status === 429);
check('after 30 requests in a minute the next is paused as a burst', searches.slice(0, 30).every((r) => r.status === 200) && tooFast?.json?.reason === 'burst', searches.map((r) => r.status).join(''));
check('the message asks to wait a minute', /Wait a minute/.test(tooFast?.json?.error ?? ''), tooFast?.json?.error);

section('19) The demo persona fits the input allowances');
// The estimate reserves a fixed number of bytes for what the server adds to a
// prompt (billing/estimate.ts). A real, full account must fit comfortably.
const p = await signUp();
await fn(p.token, 'seed-demo', {});
// The demo comes with last Sunday's analysis; move it back so that a new one is due.
psql(`update public.analyses set created_at = created_at - interval '8 days' where user_id = '${p.id}'`); // as database owner: the server role has no access to app tables
await mock.reset();
const talk = [{ role: 'user', content: 'Work was a lot again today, Markus asked for the report at five.' }];
const demoCalls = {
  'checkin-chat': await fn(p.token, 'checkin-chat', { messages: talk }),
  'untangle-chat': await fn(p.token, 'untangle-chat', { messages: talk, intensity: 6 }),
  'checkin-complete': await fn(p.token, 'checkin-complete', { messages: [{ role: 'assistant', content: 'How was your day?' }, ...talk] }),
  'untangle-plan': await fn(p.token, 'untangle-plan', { messages: talk, intensity: 6 }),
  'deep-dive-generate': await fn(p.token, 'deep-dive-generate', {}),
};
const sentDemo = (await mock.calls()).filter((c) => c.path === '/v1/responses');
check('five features of a full demo account each sent their prompt', sentDemo.length === 5, `${sentDemo.length} calls; HTTP ${Object.values(demoCalls).map((r) => r.status).join(', ')}`);
// In the order of the calls above; the last is the analysis of all entries (allowance 120,000 bytes).
const allowances = [32_000, 32_000, 32_000, 40_000, 120_000];
check('every prompt uses less than half of the allowance of its feature', sentDemo.every((c, i) => c.input_bytes > 1000 && c.input_bytes < allowances[i] / 2), `${sentDemo.map((c) => c.input_bytes).join(', ')} bytes`);

section('20) Stored text cannot make a request cost more than was reserved');
// A user can write their own profile row. 200,000 characters of "memory" would
// be 50,000 or more input tokens in every chat request, far above the estimate.
const q = await signUp();
const stuffed = await asUser(q.token, 'PATCH', `profiles?id=eq.${q.id}`, { memory: 'remember this. '.repeat(14_000) });
check('(a user can write a huge memory into their own profile)', stuffed.status < 300, `HTTP ${stuffed.status}`);
await mock.reset();
const tooLarge = await chat(q);
check('the chat request is refused with a clear error (413)', tooLarge.status === 413 && tooLarge.json?.code === 'ai_input_too_large' && /too much text/i.test(tooLarge.json.error), `HTTP ${tooLarge.status} ${tooLarge.text.slice(0, 120)}`);
check('the prompt was never sent to the model', !(await mock.calls()).some((c) => c.path === '/v1/responses'));
row = await settled(q.id);
const refusedCall = (await usageOf(q.id)).find((r) => r.task === 'chat');
check('it is logged as a failed call that cost 0', refusedCall?.status === 'error' && refusedCall.cost_micro_usd === 0, JSON.stringify(refusedCall ?? null).slice(0, 160));
check('and nothing stays reserved', row?.pending_micro_usd === 0, JSON.stringify(row));

section('21) Deleting an account');
await deleteUser(g.id);
check('removes the user\'s counters', (await counters(g.id)) === undefined);
check('but keeps the cost rows, without the person', (await asServer('GET', `ai_usage?request_id=like.test-budget-${run}-*&user_id=is.null&select=id`)).data.length > 0);

await Promise.all(users.filter((id) => id !== g.id).map(deleteUser));
finish();
