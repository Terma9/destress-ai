/**
 * Tests of the cost log (ai_usage + model_prices) on the local stack.
 *
 * Part 1 talks to the database only: prices, cost arithmetic in whole
 * micro-USD, "stored once", append-only, no client access.
 * Part 2 calls the real Edge Functions (wired to the fake OpenAI) and checks
 * that every AI call lands in the log with the right feature, tokens and cost.
 *
 * Costs nothing: no real AI call is made.
 * Run: npm run mocks, npm run functions:mock (each in its own terminal), then
 *      npm run test:cost-log
 */
import { asServer, asUser, check, createUser, deleteUser, finish, fn, mock, psql, psqlFails, rpc, section, signUp, usageOf, waitFor } from './lib/local.mjs';

const run = crypto.randomUUID().slice(0, 8);
const MODEL = `test-model-${run}`;
const id = (name) => `test-${run}-${name}`;

/** Records one call with the service role, like the Edge Functions do. */
const record = async (args) => (await rpc('record_ai_usage', { p_feature: 'test', p_task: 'chat', p_model: MODEL, ...args }))[0];

// ─── Part 1: the database ────────────────────────────────────────────────

section('1) Prices');
const { data: seeded } = await asServer('GET', 'model_prices?valid_to=is.null&select=model,input_per_mtok,cached_input_per_mtok,output_per_mtok,audio_per_minute,source');
const price = (model) => seeded.find((p) => p.model === model);
check('gpt-5.5 is seeded: $5 input, $0.50 cached, $30 output per 1M tokens',
  price('gpt-5.5')?.input_per_mtok === 5_000_000 && price('gpt-5.5')?.cached_input_per_mtok === 500_000 && price('gpt-5.5')?.output_per_mtok === 30_000_000);
check('text-embedding-3-small is seeded: $0.02 per 1M tokens', price('text-embedding-3-small')?.input_per_mtok === 20_000);
check('gpt-transcribe is seeded: $0.0045 per minute', price('gpt-transcribe')?.audio_per_minute === 4_500);
check('the cheaper model for users near their budget is seeded too (gpt-5.4-mini)', price('gpt-5.4-mini')?.output_per_mtok === 4_500_000);
check('every seeded price names its source',
  ['gpt-5.5', 'gpt-5.4-mini', 'text-embedding-3-small', 'gpt-transcribe'].every((m) => price(m)?.source.startsWith('https://developers.openai.com/')));

// A test model with gpt-5.5's prices, valid since 2020, so the arithmetic below doesn't depend on the seed.
await rpc('set_model_price', {
  p_model: MODEL, p_input_per_mtok: 5_000_000, p_cached_input_per_mtok: 500_000, p_output_per_mtok: 30_000_000,
  p_audio_per_minute: 4_500, p_valid_from: '2020-01-01T00:00:00Z', p_source: 'test',
});

section('2) Cost of a call, in whole micro-USD');
const user = await createUser();
// 600 uncached × $5 + 400 cached × $0.50 + 300 output × $30, per 1M tokens = $0.0122
const first = await record({ p_request_id: id('a'), p_user_id: user.id, p_input_tokens: 1000, p_cached_input_tokens: 400, p_output_tokens: 300, p_reasoning_tokens: 250 });
check('1000 input (400 cached) + 300 output tokens cost 12200 micro-USD', first.cost_micro_usd === 12_200 && first.inserted === true, first.cost_micro_usd);
// Reasoning tokens are part of the output tokens: they don't add to the cost a second time.
const noReasoning = await record({ p_request_id: id('a2'), p_user_id: user.id, p_input_tokens: 1000, p_cached_input_tokens: 400, p_output_tokens: 300 });
check('reasoning tokens are already inside the output tokens (same cost with or without)', noReasoning.cost_micro_usd === 12_200);
const tiny = await record({ p_request_id: id('b'), p_user_id: user.id, p_input_tokens: 1 });
check('a call far below 1 micro-USD is rounded up to 1, never down to 0', tiny.cost_micro_usd === 5, tiny.cost_micro_usd);
const tinyEmbed = (await rpc('record_ai_usage', { p_request_id: id('b2'), p_user_id: user.id, p_feature: 'test', p_task: 'embed', p_model: 'text-embedding-3-small', p_input_tokens: 50 }))[0];
check('50 embedding tokens (0.001 micro-USD) are logged as 1 micro-USD', tinyEmbed.cost_micro_usd === 1, tinyEmbed.cost_micro_usd);
const audio = await record({ p_request_id: id('c'), p_user_id: user.id, p_audio_ms: 30_000 });
check('30 seconds of audio at $0.0045 per minute cost 2250 micro-USD', audio.cost_micro_usd === 2_250, audio.cost_micro_usd);
const nothing = await record({ p_request_id: id('d'), p_user_id: user.id, p_status: 'error' });
check('a failed call that used nothing costs 0', nothing.cost_micro_usd === 0, nothing.cost_micro_usd);
const snapshot = (await rpc('record_ai_usage', { p_request_id: id('e'), p_user_id: user.id, p_feature: 'test', p_task: 'chat', p_model: `${MODEL}-2026-04-23`, p_input_tokens: 1000, p_cached_input_tokens: 400, p_output_tokens: 300 }))[0];
check('a dated snapshot name ("…-2026-04-23") is priced like its model', snapshot.cost_micro_usd === 12_200, snapshot.cost_micro_usd);
const unknown = (await rpc('record_ai_usage', { p_request_id: id('f'), p_user_id: user.id, p_feature: 'test', p_task: 'chat', p_model: `unknown-${run}`, p_input_tokens: 1000 }))[0];
check('a model without a price is logged with cost null, not dropped', unknown.cost_micro_usd === null && unknown.inserted === true);
const lookalike = (await rpc('record_ai_usage', { p_request_id: id('f2'), p_user_id: user.id, p_feature: 'test', p_task: 'chat', p_model: `${MODEL}-pro`, p_input_tokens: 1000 }))[0];
check('a different model whose name only starts the same ("…-pro") is NOT priced like it', lookalike.cost_micro_usd === null, lookalike.cost_micro_usd);

// The budget must not depend on somebody remembering to add a price row.
const forgotten = await createUser();
const { data: current } = await asServer('GET', 'model_prices?valid_to=is.null&select=input_per_mtok,output_per_mtok');
const highest = (column) => Math.max(...current.map((p) => p[column]));
const worst = Math.ceil((2000 * highest('input_per_mtok') + 1000 * highest('output_per_mtok')) / 1_000_000);
await rpc('record_ai_usage', { p_request_id: id('f3'), p_user_id: forgotten.id, p_feature: 'test', p_task: 'chat', p_model: `unknown-${run}`, p_input_tokens: 2000, p_output_tokens: 1000 });
const spentOf = async (userId) => (await asServer('GET', `ai_budget_periods?user_id=eq.${userId}&select=spent_micro_usd`)).data?.[0]?.spent_micro_usd;
check('but it still counts against the budget, at the highest current price', (await spentOf(forgotten.id)) === worst && worst > 0, `${await spentOf(forgotten.id)} vs ${worst}`);
await rpc('ai_budget_resync', { p_period_start: `${new Date().toISOString().slice(0, 7)}-01` });
check('and rebuilding the counters from the log counts it the same way', (await spentOf(forgotten.id)) === worst, await spentOf(forgotten.id));
await deleteUser(forgotten.id);

section('3) The same call is stored once');
const again = await record({ p_request_id: id('a'), p_user_id: user.id, p_input_tokens: 999_999, p_output_tokens: 999_999 });
check('recording the same request id again inserts nothing and returns the stored cost', again.inserted === false && again.cost_micro_usd === 12_200);
const burst = await Promise.all(Array.from({ length: 20 }, () => record({ p_request_id: id('g'), p_user_id: user.id, p_input_tokens: 1000 })));
check('20 parallel recordings of one call: exactly one insert', burst.filter((r) => r.inserted).length === 1);
const rows = await usageOf(user.id);
check('one row per request id', rows.filter((r) => r.request_id === id('a')).length === 1 && rows.filter((r) => r.request_id === id('g')).length === 1);

section('4) Prices with validity dates');
const oldPriceId = rows.find((r) => r.request_id === id('a')).price_id;
// The price doubles from 1 June 2026 on.
const newPriceId = await rpc('set_model_price', {
  p_model: MODEL, p_input_per_mtok: 10_000_000, p_cached_input_per_mtok: 1_000_000, p_output_per_mtok: 60_000_000,
  p_audio_per_minute: 9_000, p_valid_from: '2026-06-01T00:00:00Z', p_source: 'test: price change',
});
const before = await record({ p_request_id: id('h'), p_user_id: user.id, p_input_tokens: 1000, p_cached_input_tokens: 400, p_output_tokens: 300, p_at: '2026-05-31T23:59:59Z' });
const after = await record({ p_request_id: id('i'), p_user_id: user.id, p_input_tokens: 1000, p_cached_input_tokens: 400, p_output_tokens: 300, p_at: '2026-06-01T00:00:00Z' });
check('a call before the change uses the old price', before.cost_micro_usd === 12_200, before.cost_micro_usd);
check('a call from the change on uses the new price', after.cost_micro_usd === 24_400, after.cost_micro_usd);
const priced = await usageOf(user.id);
check('each row points to the price row it was calculated with',
  priced.find((r) => r.request_id === id('h')).price_id === oldPriceId && priced.find((r) => r.request_id === id('i')).price_id === newPriceId);
check('the entry recorded before the change still shows its old cost', priced.find((r) => r.request_id === id('a')).cost_micro_usd === 12_200);
const overlap = await asServer('POST', 'model_prices', { model: MODEL, input_per_mtok: 1, valid_from: '2026-03-01T00:00:00Z', valid_to: '2026-09-01T00:00:00Z', source: 'test: overlap' });
check('two prices for one model can never be valid at the same time', overlap.status === 409 || overlap.status === 400, `HTTP ${overlap.status}`);

section('5) Append-only');
const update = await asServer('PATCH', `ai_usage?request_id=eq.${id('a')}`, { cost_micro_usd: 0 });
check('the server role cannot change a row', update.status === 403 || update.status === 401, `HTTP ${update.status}`);
const del = await asServer('DELETE', `ai_usage?request_id=eq.${id('a')}`);
check('the server role cannot delete a row', del.status === 403 || del.status === 401, `HTTP ${del.status}`);
check('not even the database owner can change a row (trigger)', psqlFails(`update public.ai_usage set cost_micro_usd = 0 where request_id = '${id('a')}'`, /append-only/));
check('not even the database owner can delete a row (trigger)', psqlFails(`delete from public.ai_usage where request_id = '${id('a')}'`, /append-only/));
check('nor empty the table (TRUNCATE)', psqlFails('truncate public.ai_usage', /append-only/));
check('the row is unchanged', (await usageOf(user.id)).find((r) => r.request_id === id('a')).cost_micro_usd === 12_200);

section('6) Deleting an account keeps the cost, without the person');
const leaving = await createUser();
await record({ p_request_id: id('leaving'), p_user_id: leaving.id, p_input_tokens: 1000 });
await deleteUser(leaving.id);
const { data: orphan } = await asServer('GET', `ai_usage?request_id=eq.${id('leaving')}&select=user_id,cost_micro_usd`);
// 1000 input tokens at the price valid today (the doubled one from section 4): $10 per 1M.
check('the row stays with its cost, user_id is cleared', orphan.length === 1 && orphan[0].user_id === null && orphan[0].cost_micro_usd === 10_000, JSON.stringify(orphan[0]));
const late = await record({ p_request_id: id('late'), p_user_id: leaving.id, p_input_tokens: 1000 });
check('a call that finishes after the account is gone is still logged', late.inserted === true);

section('7) Clients have no access to money data');
const client = await signUp();
for (const table of ['ai_usage', 'model_prices']) {
  const read = await asUser(client.token, 'GET', `${table}?select=*&limit=1`);
  check(`${table}: a signed-in user reads nothing`, read.status >= 400 || (Array.isArray(read.data) && read.data.length === 0), `HTTP ${read.status}`);
  const anon = await asUser(null, 'GET', `${table}?select=*&limit=1`);
  check(`${table}: no access without a login`, anon.status >= 400, `HTTP ${anon.status}`);
}
const insert = await asUser(client.token, 'POST', 'ai_usage', { request_id: id('client'), feature: 'x', task: 'x', model: 'x', user_id: client.id });
check('a user cannot insert a cost row', insert.status === 401 || insert.status === 403, `HTTP ${insert.status}`);
const viaFunction = await asUser(client.token, 'POST', 'rpc/record_ai_usage', { p_request_id: id('client2'), p_user_id: client.id, p_feature: 'x', p_task: 'x', p_model: 'x' });
check('a user cannot call record_ai_usage', viaFunction.status >= 400, `HTTP ${viaFunction.status}`);
const setPrice = await asUser(client.token, 'POST', 'rpc/set_model_price', {
  p_model: 'gpt-5.5', p_input_per_mtok: 0, p_cached_input_per_mtok: 0, p_output_per_mtok: 0, p_audio_per_minute: 0, p_valid_from: new Date().toISOString(), p_source: 'client',
});
check('a user cannot change a price', setPrice.status >= 400, `HTTP ${setPrice.status}`);

// ─── Part 2: through the Edge Functions ──────────────────────────────────

section('8) Every AI call of a request is logged (functions → fake OpenAI → cost log)');
await mock.require();
const chatter = await signUp();
// Right after the functions start, the first call can fail while the runtime
// is still loading: give it a few tries before giving up.
let opening = await fn(chatter.token, 'checkin-chat', { messages: [] });
for (let attempt = 0; opening.status !== 200 && attempt < 5; attempt++) {
  await new Promise((resolve) => setTimeout(resolve, 3000));
  await mock.reset?.();
  opening = await fn(chatter.token, 'checkin-chat', { messages: [] });
}
if (opening.status !== 200) {
  console.error(`checkin-chat answered HTTP ${opening.status}: ${opening.text}\nAre the functions running against the mock? Start them: npm run functions:mock`);
  process.exit(1);
}
const calls = await mock.calls();
if (!calls.some((c) => c.path === '/v1/responses')) {
  console.error('The functions did not call the fake OpenAI. Start them with: npm run functions:mock');
  process.exit(1);
}
check('the chat call was sent with an output cap', calls.find((c) => c.path === '/v1/responses')?.max_output_tokens > 0);
check('no reasoning effort is sent by default', calls.find((c) => c.path === '/v1/responses')?.reasoning === null);

const reply = await fn(chatter.token, 'checkin-chat', { messages: [{ role: 'assistant', content: opening.text }, { role: 'user', content: 'A long day at work, but fine.' }] });
check('a chat turn streams a reply', reply.status === 200 && reply.text.length > 0);
let log = await waitFor(async () => {
  const r = await usageOf(chatter.id);
  return r.filter((x) => x.task === 'chat').length >= 2 && r.some((x) => x.task === 'embed') ? r : null;
});
log ??= await usageOf(chatter.id);
const chats = log.filter((r) => r.task === 'chat');
check('both chat calls are in the cost log', chats.length === 2, `${chats.length} rows`);
check('booked on the feature "checkin-chat", model gpt-5.5', chats.every((r) => r.feature === 'checkin-chat' && r.model === 'gpt-5.5'));
check('with input, output and reasoning tokens', chats.every((r) => r.input_tokens > 0 && r.output_tokens > r.reasoning_tokens && r.reasoning_tokens === 120));
const expected = (r) => Math.ceil(((r.input_tokens - r.cached_input_tokens) * 5_000_000 + r.cached_input_tokens * 500_000 + r.output_tokens * 30_000_000) / 1_000_000);
check('the cost matches tokens × the gpt-5.5 price', chats.every((r) => r.cost_micro_usd === expected(r)), chats.map((r) => r.cost_micro_usd).join(', '));
check('the embedding call of the RAG lookup is logged too', log.some((r) => r.task === 'embed' && r.model === 'text-embedding-3-small' && r.cost_micro_usd >= 1));
check('each row carries the trace id and OpenAI\'s request id', chats.every((r) => /^[0-9a-f]{32}$/.test(r.trace_id) && r.provider_request_id?.startsWith('resp_')));
check('calls of one request share the trace id', new Set(log.map((r) => r.trace_id)).size === 2);
check('request ids are unique', new Set(log.map((r) => r.request_id)).size === log.length);
check('no conversation text is stored', !JSON.stringify(log).includes('long day at work'));

section('9) Each feature is booked under its own name');
const calm = await fn(chatter.token, 'untangle-chat', { messages: [{ role: 'user', content: 'My heart is racing before the meeting.' }], intensity: 8, mode: 'calm' });
const solve = await fn(chatter.token, 'untangle-chat', { messages: [{ role: 'user', content: 'My boss keeps sending tasks at 6 pm.' }], intensity: 6, mode: 'plan' });
const done = await fn(chatter.token, 'checkin-complete', { messages: [{ role: 'assistant', content: 'How was your day?' }, { role: 'user', content: 'Stressful, I slept five hours.' }] });
const voice = await fn(chatter.token, 'transcribe', null, { raw: new Uint8Array([1, 2, 3, 4]), contentType: 'audio/webm' });
check('Calm Now, Stress Solving, finishing a check-in and voice input all answer', [calm, solve, done, voice].every((r) => r.status === 200), [calm, solve, done, voice].map((r) => r.status).join(', '));
log = await waitFor(async () => {
  const r = await usageOf(chatter.id);
  return ['calm-now', 'stress-solving', 'checkin-complete', 'transcribe'].every((f) => r.some((x) => x.feature === f)) ? r : null;
}) ?? await usageOf(chatter.id);
const of = (feature, task) => log.find((r) => r.feature === feature && r.task === task);
check('Calm Now is booked as "calm-now"', !!of('calm-now', 'chat'));
check('Stress Solving is booked as "stress-solving"', !!of('stress-solving', 'chat'));
check('the check-in record is booked as checkin-complete / json:checkin', of('checkin-complete', 'json:checkin')?.cost_micro_usd > 0);
check('voice input is billed by duration: 30 s → 2250 micro-USD', of('transcribe', 'transcribe')?.audio_ms === 30_000 && of('transcribe', 'transcribe')?.cost_micro_usd === 2_250, of('transcribe', 'transcribe')?.cost_micro_usd);

section('10) Replies cut off by the output cap, and failures');
const empty = await fn(chatter.token, 'checkin-chat', { messages: [{ role: 'user', content: 'Hello [[mock:incomplete]]' }] });
check('cut off before the first word: a JSON error with a message, not an empty reply', empty.status === 503 && typeof empty.json?.error === 'string', `HTTP ${empty.status}`);
const half = await fn(chatter.token, 'checkin-chat', { messages: [{ role: 'user', content: 'Hello [[mock:cutoff]]' }] });
check('cut off mid-reply: the text so far is delivered', half.status === 200 && half.text === 'This reply stops in the mid', half.text);
const broken = await fn(chatter.token, 'checkin-chat', { messages: [{ role: 'user', content: 'Hello [[mock:error]]' }] });
check('an OpenAI outage is a JSON error with a message', broken.status === 502 && typeof broken.json?.error === 'string', `HTTP ${broken.status}`);
const badJson = await fn(chatter.token, 'checkin-complete', { messages: [{ role: 'user', content: 'Day was fine [[mock:incomplete]]' }] });
check('a cut-off structured answer is an error for the app, nothing half-saved', badJson.status === 502 && typeof badJson.json?.error === 'string', `HTTP ${badJson.status}`);

log = await waitFor(async () => {
  const r = await usageOf(chatter.id);
  return r.filter((x) => x.status === 'incomplete').length >= 3 && r.some((x) => x.status === 'error' && x.task === 'chat') ? r : null;
}) ?? await usageOf(chatter.id);
const cut = log.filter((r) => r.status === 'incomplete');
check('cut-off calls are logged as "incomplete" (3 of them)', cut.length === 3, `${cut.length}`);
check('and they are billed: the whole cap was used', cut.every((r) => r.cost_micro_usd > 0 && r.output_tokens >= 1500), cut.map((r) => r.output_tokens).join(', '));
const failedCall = log.find((r) => r.status === 'error' && r.task === 'chat');
check('the failed call is logged as "error" and costs 0', failedCall?.cost_micro_usd === 0, failedCall?.cost_micro_usd);

// The price rows of the test model stay (prices are never deleted); they are
// named after this run and don't match any real model.
await deleteUser(user.id);
finish();
