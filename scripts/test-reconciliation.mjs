/**
 * Tests of the daily job on the local stack: the reconciliation of the cost
 * log with Langfuse and OpenAI, and the retry of open RevenueCat events.
 *
 * Fixtures only: the real Edge Function `billing-daily` reads "their"
 * numbers from a fake OpenAI admin API and a fake Langfuse
 * (scripts/mock-reports.mjs), which serve whatever a test sets.
 *
 * Run: npm run mocks, npm run functions:mock (each in its own terminal), then
 *      npm run test:reconciliation
 */
import { asServer, asUser, check, createUser, deleteUser, finish, fn, psql, rpc, section, signUp } from './lib/local.mjs';
import { subscriber, webhook } from './fixtures/revenuecat.mjs';

const REPORTS = `http://127.0.0.1:${process.env.MOCK_REPORTS_PORT ?? 54397}`;
const RC = `http://127.0.0.1:${process.env.MOCK_REVENUECAT_PORT ?? 54398}`;
const SECRET = 'test-job-secret'; // BILLING_JOB_SECRET in supabase/functions/.env.mock

// ─── Helpers ─────────────────────────────────────────────────────────────

const put = (path, body) => fetch(`${REPORTS}${path}`, { method: 'PUT', body: JSON.stringify(body) });
const reportCalls = async () => (await fetch(`${REPORTS}/__calls`)).json();
const reportsReset = () => fetch(`${REPORTS}/__reset`, { method: 'POST' });
const reportsFail = (what) => fetch(`${REPORTS}/__fail`, { method: 'POST', body: JSON.stringify(what) });

const job = (body = {}, secret = SECRET) => fn(secret, 'billing-daily', body);
const runs = async (day) => Object.fromEntries((await asServer('GET', `reconciliation_runs?day=eq.${day}&select=*`)).data.map((r) => [r.source, r]));
const differences = async (day, source) => (await asServer('GET', `reconciliation_differences?day=eq.${day}&source=eq.${source}&select=model,metric,ours,theirs,difference&order=model,metric`)).data;

/** A day nobody else writes to: a random day far in the future (prices are valid from 2026-12-01 on). */
const randomDay = () => new Date(Date.UTC(2040 + Math.floor(Math.random() * 50), Math.floor(Math.random() * 12), 1 + Math.floor(Math.random() * 28))).toISOString().slice(0, 10);

let n = 0;
const record = (day, model, values = {}) =>
  rpc('record_ai_usage', {
    p_request_id: `test-recon-${day}-${++n}-${crypto.randomUUID().slice(0, 8)}`,
    p_user_id: null,
    p_feature: 'test',
    p_task: 'chat',
    p_model: model,
    p_at: `${day}T12:00:00Z`,
    ...values,
  });

/** What the two fakes must report so that everything matches our log for the day. */
async function matching(day, { datedNames = false } = {}) {
  const ours = await rpc('ai_usage_daily', { p_day: day });
  const text = ours.filter((r) => Number(r.audio_ms) === 0 && !r.model.includes('embedding'));
  const embed = ours.filter((r) => r.model.includes('embedding'));
  const audio = ours.filter((r) => Number(r.audio_ms) > 0);
  const name = (model) => (datedNames ? `${model}-2026-11-20` : model);
  return {
    ours,
    openai: {
      completions: text.map((r) => ({ model: name(r.model), num_model_requests: r.calls_with_usage, input_tokens: r.input_tokens, output_tokens: r.output_tokens, input_cached_tokens: r.cached_input_tokens })),
      embeddings: embed.map((r) => ({ model: r.model, num_model_requests: r.calls_with_usage, input_tokens: r.input_tokens })),
      audio_transcriptions: audio.map((r) => ({ model: r.model, num_model_requests: r.calls_with_usage, seconds: Math.round(r.audio_ms / 1000) })),
      // The bill: one line per model and token type, in dollars.
      costs: ours.map((r) => ({ amount: { value: r.cost_micro_usd / 1_000_000, currency: 'usd' }, line_item: `${r.model}, tokens` })),
    },
    langfuse: {
      rows: [
        ...ours.map((r) => ({ providedModelName: r.model, type: 'GENERATION', count_count: String(r.calls), sum_totalTokens: String(Number(r.input_tokens) + Number(r.output_tokens)), sum_totalCost: r.cost_micro_usd / 1_000_000 })),
        // Steps that aren't AI calls (database work, the budget check) are in Langfuse too, without a model.
        { providedModelName: null, type: 'SPAN', count_count: '250', sum_totalTokens: '0', sum_totalCost: 0 },
      ],
    },
  };
}
const serve = async ({ openai, langfuse }) => {
  await put('/__openai', openai);
  await put('/__langfuse', langfuse);
};

try {
  await reportsReset();
} catch {
  console.error('The fakes are not running. Start them: npm run mocks');
  process.exit(1);
}

// ─── 1. Who may call ─────────────────────────────────────────────────────

section('1) Only the scheduler may start the job');
const probe = await job({ day: '2026-12-13' }, 'wrong-secret');
if (probe.status === 404 || probe.status === 503) {
  console.error(`billing-daily answered HTTP ${probe.status}. Start the functions with: npm run functions:mock`);
  process.exit(1);
}
check('a wrong secret: 401', probe.status === 401, `HTTP ${probe.status}`);
const someone = await signUp();
check('a user\'s login: 401', (await job({ day: '2026-12-13' }, someone.token)).status === 401);
check('a day that isn\'t a day: 400', (await job({ day: 'yesterday' })).status === 400 && (await job({ day: '2026-13-45' })).status === 400);

// ─── 2. Everything agrees ────────────────────────────────────────────────

section('2) A day on which all three counts agree');
const day = randomDay();
for (let i = 0; i < 3; i++) await record(day, 'gpt-5.5', { p_input_tokens: 12_000, p_cached_input_tokens: 2_000, p_output_tokens: 1_500, p_reasoning_tokens: 600 });
await record(day, 'gpt-5.5', { p_status: 'error' }); // a failed call: no tokens, no cost
for (let i = 0; i < 2; i++) await record(day, 'gpt-5.4-mini', { p_input_tokens: 8_000, p_output_tokens: 900 });
for (let i = 0; i < 4; i++) await record(day, 'text-embedding-3-small', { p_task: 'embed', p_input_tokens: 500 });
for (let i = 0; i < 2; i++) await record(day, 'gpt-transcribe', { p_task: 'transcribe', p_audio_ms: 30_000 });

const truth = await matching(day);
const gpt = truth.ours.find((r) => r.model === 'gpt-5.5');
check('our log for the day: 4 models; gpt-5.5 has 4 calls, 3 of them answered', truth.ours.length === 4 && gpt.calls === 4 && gpt.calls_with_usage === 3 && gpt.input_tokens === 36_000 && gpt.output_tokens === 4_500, JSON.stringify(gpt));
await serve(truth);
await reportsReset();
let run = await job({ day });
check('the job answers 200 with one result per source', run.status === 200 && run.json?.reconciliation?.length === 3, run.text.slice(0, 300));
let stored = await runs(day);
check('Langfuse: ok, 12 numbers compared', stored.langfuse?.status === 'ok' && stored.langfuse.compared === 12 && stored.langfuse.differences === 0, JSON.stringify(stored.langfuse));
check('OpenAI usage: ok', stored.openai_usage?.status === 'ok' && stored.openai_usage.compared === 11 && stored.openai_usage.differences === 0, JSON.stringify(stored.openai_usage));
check('OpenAI costs: ok', stored.openai_costs?.status === 'ok' && stored.openai_costs.compared === 1);
check('no differences are stored', (await differences(day, 'langfuse')).length + (await differences(day, 'openai_usage')).length + (await differences(day, 'openai_costs')).length === 0);

const asked = await reportCalls();
const startS = Date.parse(`${day}T00:00:00Z`) / 1000;
const usageCalls = asked.calls.filter((c) => c.service === 'openai' && c.kind !== 'costs');
check('OpenAI was asked for exactly this UTC day, grouped by model', usageCalls.length === 3 && usageCalls.every((c) => c.start_time === startS && c.end_time === startS + 86_400 && c.group_by[0] === 'model'), JSON.stringify(usageCalls[0]));
const lf = asked.calls.find((c) => c.service === 'langfuse');
check('Langfuse was asked for the same day, per model', lf?.query?.view === 'observations' && lf.query.fromTimestamp === `${day}T00:00:00.000Z` && lf.query.toTimestamp > lf.query.fromTimestamp && lf.query.dimensions.some((d) => d.field === 'providedModelName'), JSON.stringify(lf?.query).slice(0, 200));

await serve(await matching(day, { datedNames: true }));
await job({ day });
check('OpenAI\'s dated model names ("gpt-5.5-2026-11-20") are matched to ours', (await runs(day)).openai_usage.status === 'ok');

// ─── 3. Small deviations ─────────────────────────────────────────────────

section('3) Deviations within the tolerance are not reported');
const near = await matching(day);
near.openai.completions[0].input_tokens += 150; // a call counted on the other side of midnight
near.openai.costs[0].amount.value += 0.004; // rounding of a bill
near.langfuse.rows[0].sum_totalCost *= 1.01;
await serve(near);
await job({ day });
stored = await runs(day);
check('150 tokens, 0.4 cents and 1 % of cost: all ok', stored.openai_usage.status === 'ok' && stored.openai_costs.status === 'ok' && stored.langfuse.status === 'ok', JSON.stringify([stored.openai_usage.status, stored.openai_costs.status, stored.langfuse.status]));

// ─── 4. Real differences ─────────────────────────────────────────────────

section('4) Differences are written down');
const off = await matching(day);
// Langfuse missed one gpt-5.5 call (a trace that never arrived).
const lfGpt = off.langfuse.rows.find((r) => r.providedModelName === 'gpt-5.5');
lfGpt.count_count = String(Number(lfGpt.count_count) - 1);
lfGpt.sum_totalTokens = String(Number(lfGpt.sum_totalTokens) - 13_500);
// OpenAI counted 5,000 more output tokens for the small model than we logged.
off.openai.completions.find((r) => r.model === 'gpt-5.4-mini').output_tokens += 5_000;
// OpenAI saw a model we never called: someone else is using the key.
off.openai.completions.push({ model: 'gpt-5.5-pro', num_model_requests: 7, input_tokens: 90_000, output_tokens: 20_000 });
// OpenAI has no transcription at all for the day.
off.openai.audio_transcriptions = [];
// And the bill is 50 cents higher than our log.
off.openai.costs.push({ amount: { value: 0.5, currency: 'usd' }, line_item: 'gpt-5.5-pro, tokens' });
await serve(off);
run = await job({ day });
stored = await runs(day);
check('the job still answers 200: a difference is a finding, not a failure', run.status === 200);
check('all three sources end as "differences"', stored.langfuse.status === 'differences' && stored.openai_usage.status === 'differences' && stored.openai_costs.status === 'differences');

let diff = await differences(day, 'langfuse');
check('Langfuse: one call and 13,500 tokens fewer for gpt-5.5', diff.length === 2 && diff.some((d) => d.model === 'gpt-5.5' && d.metric === 'requests' && d.ours === 4 && d.theirs === 3 && d.difference === -1) && diff.some((d) => d.metric === 'total_tokens' && d.difference === -13_500), JSON.stringify(diff));

diff = await differences(day, 'openai_usage');
const find = (model, metric) => diff.find((d) => d.model === model && d.metric === metric);
check('OpenAI: 5,000 more output tokens for gpt-5.4-mini', find('gpt-5.4-mini', 'output_tokens')?.difference === 5_000, JSON.stringify(find('gpt-5.4-mini', 'output_tokens')));
check('OpenAI: a model we never called shows up with ours = 0', find('gpt-5.5-pro', 'requests')?.ours === 0 && find('gpt-5.5-pro', 'input_tokens')?.theirs === 90_000 && find('gpt-5.5-pro', 'output_tokens')?.theirs === 20_000);
check('OpenAI: our transcription is missing on their side (theirs is empty)', find('gpt-transcribe', 'audio_seconds')?.ours === 60 && find('gpt-transcribe', 'audio_seconds')?.theirs === null && find('gpt-transcribe', 'requests')?.theirs === null);
check('nothing else is reported', diff.length === 6 && stored.openai_usage.differences === 6, `${diff.length} rows`);

diff = await differences(day, 'openai_costs');
check('OpenAI\'s bill is 500,000 micro-USD above our log', diff.length === 1 && diff[0].model === '*' && diff[0].metric === 'cost_micro_usd' && diff[0].difference === 500_000, JSON.stringify(diff));

section('5) Running the day again replaces the result');
await serve(await matching(day));
await job({ day });
stored = await runs(day);
check('with matching numbers the day is ok again', stored.langfuse.status === 'ok' && stored.openai_usage.status === 'ok' && stored.openai_costs.status === 'ok');
check('and the old differences are gone', (await asServer('GET', `reconciliation_differences?day=eq.${day}&select=id`)).data.length === 0);
check('there is still one run per source', Object.keys(stored).length === 3);

// ─── 6. A source is down ─────────────────────────────────────────────────

section('6) When a source can\'t be read');
await reportsFail({ langfuse: 1 });
run = await job({ day });
stored = await runs(day);
check('that source is recorded as failed, with the reason', stored.langfuse.status === 'failed' && /503/.test(stored.langfuse.note ?? ''), stored.langfuse.note);
check('the other sources are still compared', stored.openai_usage.status === 'ok' && stored.openai_costs.status === 'ok');
await reportsFail({ openai: 4 });
await job({ day });
stored = await runs(day);
check('OpenAI down: both OpenAI comparisons failed, Langfuse ok', stored.openai_usage.status === 'failed' && stored.openai_costs.status === 'failed' && stored.langfuse.status === 'ok');

// ─── 7. Many models, an empty day, the default day ───────────────────────

section('7) Edge cases');
const big = await matching(day);
await put('/__openai', { ...big.openai, pageSize: 1 }); // every result on its own page
await put('/__langfuse', big.langfuse);
await reportsReset();
await job({ day });
const pages = (await reportCalls()).calls.filter((c) => c.kind === 'completions');
check('OpenAI\'s answer in several pages is read to the end', (await runs(day)).openai_usage.status === 'ok' && pages.length === 2 && pages[1].page === 'page_1', `${pages.length} requests`);

const emptyDay = randomDay();
await serve({ openai: { completions: [], embeddings: [], audio_transcriptions: [], costs: [] }, langfuse: { rows: [] } });
await job({ day: emptyDay });
stored = await runs(emptyDay);
check('a day without any AI call is ok on all sides', stored.langfuse.status === 'ok' && stored.openai_usage.status === 'ok' && stored.openai_costs.status === 'ok');

const quietDay = randomDay();
await serve({ openai: { completions: [{ model: 'gpt-5.5', num_model_requests: 40, input_tokens: 400_000, output_tokens: 60_000 }], embeddings: [], audio_transcriptions: [], costs: [{ amount: { value: 3.8, currency: 'usd' } }] }, langfuse: { rows: [] } });
await job({ day: quietDay });
diff = await differences(quietDay, 'openai_usage');
check('usage at OpenAI on a day our log is empty is reported (a leaked key would look like this)', diff.length === 3 && diff.every((d) => d.ours === 0) && (await differences(quietDay, 'openai_costs'))[0]?.theirs === 3_800_000, JSON.stringify(diff));

await serve({ openai: { completions: [], embeddings: [], audio_transcriptions: [], costs: [] }, langfuse: { rows: [] } });
run = await job();
const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
check('without a day the job takes yesterday (UTC)', run.json?.day === yesterday && Object.keys(await runs(yesterday)).length === 3, run.json?.day);

// ─── 8. The RevenueCat safety net ────────────────────────────────────────

section('8) Open RevenueCat events are handled again');
const user = await createUser();
await fetch(`${RC}/__subscriber/${user.id}`, { method: 'PUT', body: JSON.stringify(subscriber()) });
const lost = webhook('INITIAL_PURCHASE', user.id).event;
const recent = webhook('RENEWAL', user.id).event;
const inboxRow = (event, minutesAgo) => ({ event_id: event.id, type: event.type, app_user_id: event.app_user_id, payload: event, status: 'failed', attempts: 5, note: 'RevenueCat answered HTTP 503 for a subscriber lookup', received_at: new Date(Date.now() - minutesAgo * 60_000).toISOString() });
// An event RevenueCat gave up on three hours ago, and one that failed a minute ago (RevenueCat will retry that itself).
await asServer('POST', 'revenuecat_events', [inboxRow(lost, 180), inboxRow(recent, 1)]);
check('before: the user is on the free plan', (await rpc('ai_plan_of', { p_user_id: user.id, p_at: new Date().toISOString() })) === 'free');
run = await job({ day });
check('the job reports one event handled', run.json?.revenuecat?.processed === 1 && run.json.revenuecat.found === 1, JSON.stringify(run.json?.revenuecat));
const events = Object.fromEntries((await asServer('GET', `revenuecat_events?event_id=in.(${lost.id},${recent.id})&select=event_id,status,attempts`)).data.map((e) => [e.event_id, e]));
check('the old failed event is processed now', events[lost.id]?.status === 'processed' && events[lost.id].attempts === 6);
check('the fresh one is left to RevenueCat\'s own retries', events[recent.id]?.status === 'failed' && events[recent.id].attempts === 5);
check('and the user has their subscription', (await rpc('ai_plan_of', { p_user_id: user.id, p_at: new Date().toISOString() })) === 'subscriber');

// A renewal whose event never arrived: our row says the subscription ran out yesterday.
section('9) Subscriptions that ran out without an event are read again');
const DAY_MS = 86_400_000;
const lapsedRow = (userId) => rpc('apply_entitlement', {
  p_user_id: userId, p_synced_at: new Date(Date.now() - 3 * DAY_MS).toISOString(), p_has_entitlement: true, p_entitlement_id: 'pro', p_product_id: 'destress_monthly',
  p_store: 'app_store', p_sandbox: false, p_period_type: 'normal', p_purchased_at: new Date(Date.now() - 31 * DAY_MS).toISOString(),
  p_expires_at: new Date(Date.now() - DAY_MS).toISOString(), p_grace_expires_at: null, p_unsubscribe_detected_at: null, p_billing_issues_detected_at: null, p_refunded_at: null, p_event_id: null,
});
const [renewer, leaver] = await Promise.all([createUser(), createUser()]);
await Promise.all([lapsedRow(renewer.id), lapsedRow(leaver.id)]);
const setRc = (id, state) => fetch(`${RC}/__subscriber/${id}`, { method: 'PUT', body: JSON.stringify(state) });
await setRc(renewer.id, subscriber({ expiresInDays: 29 }));   // RevenueCat knows the renewal
await setRc(leaver.id, subscriber({ expiresInDays: -1 }));    // really ended
const planNow = (id) => rpc('ai_plan_of', { p_user_id: id, p_at: new Date().toISOString() });
check('before: both are on the free plan', (await planNow(renewer.id)) === 'free' && (await planNow(leaver.id)) === 'free');
const listed = async () => (await rpc('entitlements_to_recheck', { p_limit: 1000 })).map((r) => r.user_id);
const due = await listed();
check('both are due for a re-read', due.includes(renewer.id) && due.includes(leaver.id));
run = await job({ day, steps: ['revenuecat'] });
const lapsed = run.json?.revenuecat?.lapsed;
check('the job reports who renewed and who ended', lapsed?.renewed >= 1 && lapsed.ended >= 1 && lapsed.failed === 0, JSON.stringify(lapsed));
check('the user who had renewed is a subscriber again', (await planNow(renewer.id)) === 'subscriber');
check('the one who left stays on the free plan', (await planNow(leaver.id)) === 'free');
const after = await listed();
check('neither is read a second time', !after.includes(renewer.id) && !after.includes(leaver.id));
check('clients can\'t call the list', (await asUser(someone.token, 'POST', 'rpc/entitlements_to_recheck', {})).status >= 400);
await Promise.all([renewer, leaver].map((u) => deleteUser(u.id)));

// ─── 10. Clients ─────────────────────────────────────────────────────────

section('10) Clients see none of it');
check('reconciliation_runs is not readable', (await asUser(someone.token, 'GET', 'reconciliation_runs?select=day&limit=1')).status >= 400);
check('reconciliation_differences is not readable', (await asUser(someone.token, 'GET', 'reconciliation_differences?select=id&limit=1')).status >= 400);
check('ai_usage_daily can\'t be called', (await asUser(someone.token, 'POST', 'rpc/ai_usage_daily', { p_day: day })).status >= 400);
check('save_reconciliation can\'t be called', (await asUser(someone.token, 'POST', 'rpc/save_reconciliation', { p_day: day, p_source: 'langfuse', p_status: 'ok' })).status >= 400);

// Clean up what can be cleaned up (the cost log is append-only; its test rows are on days nobody uses).
for (const d of [day, emptyDay, quietDay, yesterday]) await asServer('DELETE', `reconciliation_runs?day=eq.${d}`);
psql(`delete from public.revenuecat_events where event_id in ('${lost.id}', '${recent.id}')`); // as database owner: the server role may not delete events
await Promise.all([deleteUser(user.id), deleteUser(someone.id)]);
finish();
