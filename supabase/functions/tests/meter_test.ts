/**
 * Unit tests for the request wrapper metered(): the budget check before the
 * handler, cost recording during it, and the release after it. Plus what is
 * written for a call, and the worst-case estimate.
 *
 * The database is replaced by a fake; the real functions are tested against
 * the local stack in scripts/test-cost-log.mjs and scripts/test-budget.mjs.
 *
 * Run: npm run test:unit
 */
import { assert, assertEquals } from 'jsr:@std/assert@1';
import { bodyBytes, FEATURES, needOf } from '../_shared/billing/estimate.ts';
import { metered, type MeterDeps, RequestMeter } from '../_shared/billing/meter.ts';
import { recordUsage, usageParams } from '../_shared/billing/usage.ts';
import { MAX_OUTPUT_TOKENS } from '../_shared/llm/limits.ts';
import type { AICall } from '../_shared/llm/types.ts';
import type { Trace } from '../_shared/tracing.ts';

const TRACE_ID = 'a'.repeat(32);
const MODELS = { chat: 'gpt-5.5', extract: 'gpt-5.5', analysis: 'gpt-5.5', economy: 'gpt-5.4-mini', transcribe: 'gpt-transcribe' };

function fakeTrace() {
  const seen: AICall[] = [];
  const names: string[] = [];
  const trace: Trace = { id: TRACE_ID, record: (call) => void seen.push(call), setName: (name) => void names.push(name) };
  return { trace, seen, names };
}

type Answer = { data?: unknown; error?: unknown };
const ADMITTED = { allowed: true, level: 'normal', reason: null, plan: 'free', estimate_micro_usd: 85_100, period_start: '2026-12-01', day: '2026-12-14', retry_after_seconds: null };
const RECORDED = { cost_micro_usd: 12_200, inserted: true };

/**
 * A stand-in for the service-role client: remembers every rpc call and
 * answers per function name. `attempt` counts the calls of that name.
 */
function fakeAdmin(answers: Partial<Record<string, (attempt: number) => Answer | Promise<Answer>>> = {}) {
  const rpcs: { name: string; params: Record<string, unknown> }[] = [];
  const defaults: Record<string, () => Answer> = {
    ai_budget_admit: () => ({ data: [ADMITTED] }),
    record_ai_usage: () => ({ data: [RECORDED] }),
    ai_budget_release: () => ({ data: null }),
  };
  const client = {
    rpc(name: string, params: Record<string, unknown>) {
      rpcs.push({ name, params });
      const attempt = rpcs.filter((r) => r.name === name).length;
      return { abortSignal: () => Promise.resolve().then(() => (answers[name] ?? defaults[name])(attempt)) };
    },
  };
  // deno-lint-ignore no-explicit-any
  const deps: MeterDeps = { admin: () => client as any, models: () => MODELS, cancelGraceMs: 20 };
  return { rpcs, deps, named: (name: string) => rpcs.filter((r) => r.name === name) };
}

const call = (overrides: Partial<AICall> = {}): AICall => ({
  name: 'chat',
  kind: 'generation',
  model: 'gpt-5.5',
  input: { system: 'secret prompt', messages: [{ role: 'user', content: 'private diary text' }] },
  output: 'private reply',
  billed: { inputTokens: 1000, cachedInputTokens: 400, cacheWriteTokens: 0, outputTokens: 300, reasoningTokens: 250, audioMs: 0 },
  providerRequestId: 'resp_1',
  startTime: new Date('2026-12-14T10:00:00Z'),
  endTime: new Date('2026-12-14T10:00:02Z'),
  ...overrides,
});

// deno-lint-ignore no-explicit-any
const ctx = (id: string | null = 'user-9') => ({ userClaims: id ? { id } : null }) as any;
const post = (body: unknown = { messages: [] }) => new Request('http://local/', { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
/** Background work (recording, release) is not awaited by the request: give it a moment. */
const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

// ─── What is written for a call ──────────────────────────────────────────

Deno.test('usage: a call becomes numbers only, never its text', () => {
  const params = usageParams(call(), { requestId: 'r1', userId: 'u1', feature: 'checkin-chat', traceId: TRACE_ID });
  assertEquals(params.p_input_tokens, 1000);
  assertEquals(params.p_cached_input_tokens, 400);
  assertEquals(params.p_output_tokens, 300);
  assertEquals(params.p_reasoning_tokens, 250);
  assertEquals(params.p_duration_ms, 2000);
  assertEquals(params.p_status, 'ok');
  assertEquals(params.p_at, '2026-12-14T10:00:02.000Z');
  const text = JSON.stringify(params);
  assert(!text.includes('private') && !text.includes('secret'));
});

Deno.test('usage: status is incomplete for a cut-off call, error for a failed one', () => {
  const record = { requestId: 'r1', userId: null, feature: 'f', traceId: TRACE_ID };
  assertEquals(usageParams(call({ incomplete: 'max_output_tokens', error: 'stopped early' }), record).p_status, 'incomplete');
  assertEquals(usageParams(call({ error: 'boom', billed: undefined }), record).p_status, 'error');
  assertEquals(usageParams(call({ error: 'boom', billed: undefined }), record).p_output_tokens, 0);
});

Deno.test('usage: a database error is retried once with the same request id, then succeeds', async () => {
  const { deps, named } = fakeAdmin({ record_ai_usage: (attempt) => (attempt === 1 ? { error: { message: 'connection lost' } } : { data: [RECORDED] }) });
  const result = await recordUsage(deps.admin(), call(), { requestId: 'r1', userId: 'u1', feature: 'f', traceId: TRACE_ID });
  assertEquals(result, { ok: true, cost: 12200, inserted: true });
  assertEquals(named('record_ai_usage').length, 2);
  assertEquals(named('record_ai_usage')[0].params.p_request_id, named('record_ai_usage')[1].params.p_request_id);
});

Deno.test('usage: when the database stays down it gives up quietly (never throws)', async () => {
  const { deps, named } = fakeAdmin({ record_ai_usage: () => Promise.reject(new Error('database down')) });
  const result = await recordUsage(deps.admin(), call(), { requestId: 'r1', userId: 'u1', feature: 'f', traceId: TRACE_ID });
  assertEquals(result, { ok: false });
  assertEquals(named('record_ai_usage').length, 2);
});

// ─── The meter: tracing and cost log side by side ────────────────────────

Deno.test('meter: each call goes to tracing AND to the cost log, with its own request id', async () => {
  const { trace, seen } = fakeTrace();
  const { deps, named } = fakeAdmin();
  const meter = new RequestMeter('checkin-chat', 'user-1', trace, deps);
  meter.record(call({ name: 'embed' }));
  meter.record(call());
  await Promise.all(meter.written);
  assertEquals(seen.length, 2);
  assertEquals(named('record_ai_usage').map((r) => r.params.p_request_id), [`${TRACE_ID}-1`, `${TRACE_ID}-2`]);
  assertEquals(named('record_ai_usage').map((r) => r.params.p_task), ['embed', 'chat']);
  assertEquals(named('record_ai_usage')[0].params.p_user_id, 'user-1');
  assertEquals(named('record_ai_usage')[0].params.p_trace_id, TRACE_ID);
});

Deno.test('meter: record() returns at once; the write happens in the background', async () => {
  const { trace } = fakeTrace();
  let open = () => {};
  const gate = new Promise<void>((resolve) => (open = resolve));
  const { deps } = fakeAdmin({ record_ai_usage: () => gate.then(() => ({ data: [RECORDED] })) });
  const meter = new RequestMeter('checkin-chat', 'user-1', trace, deps);
  meter.record(call()); // would hang here if recording were awaited
  let written = false;
  meter.written[0].then(() => (written = true));
  await settle(10);
  assertEquals(written, false);
  open();
  await meter.written[0];
});

Deno.test('meter: a broken cost log never breaks the request, and tracing still gets the call', async () => {
  const { trace, seen } = fakeTrace();
  const meter = new RequestMeter('checkin-chat', 'user-1', trace, {
    admin: () => {
      throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set');
    },
  });
  meter.record(call()); // must not throw
  assertEquals(seen.length, 1);
  await Promise.all(meter.written);
});

Deno.test('meter: setName renames the trace and the feature of later calls', async () => {
  const { trace, names } = fakeTrace();
  const { deps, named } = fakeAdmin();
  const meter = new RequestMeter('untangle-chat', 'user-1', trace, deps);
  meter.setName('calm-now');
  meter.record(call());
  await Promise.all(meter.written);
  assertEquals(names, ['calm-now']);
  assertEquals(named('record_ai_usage')[0].params.p_feature, 'calm-now');
});

// ─── metered(): budget check, handler, release ───────────────────────────

Deno.test('metered: asks the budget first, with the worst case of this feature and request', async () => {
  const { trace } = fakeTrace();
  const { deps, named } = fakeAdmin();
  const request = post({ messages: [{ role: 'user', content: 'hello' }] });
  const size = (await request.clone().arrayBuffer()).byteLength;
  const handler = metered('checkin-chat', () => Promise.resolve(Response.json({ ok: true })), deps);
  await handler(request, ctx(), trace);
  const params = named('ai_budget_admit')[0].params;
  assertEquals(params.p_user_id, 'user-9');
  assertEquals(params.p_model, 'gpt-5.5');
  assertEquals(params.p_economy_model, 'gpt-5.4-mini');
  assertEquals(params.p_input_tokens, FEATURES['checkin-chat'].context + size);
  assertEquals(params.p_output_tokens, MAX_OUTPUT_TOKENS['chat:checkin']);
  await settle();
});

Deno.test('metered: the handler gets a meter with the trace id, the user and the level', async () => {
  const { trace } = fakeTrace();
  const { deps, named } = fakeAdmin({ ai_budget_admit: () => ({ data: [{ ...ADMITTED, level: 'economy' }] }) });
  let level = '';
  const handler = metered('search-checkins', (_req, _ctx, meter) => {
    assertEquals(meter.id, TRACE_ID);
    level = meter.level;
    meter.record(call({ name: 'embed' }));
    return Promise.resolve(new Response('ok', { headers: { 'Content-Type': 'application/json' } }));
  }, deps);
  const res = await handler(post(), ctx(), trace);
  assertEquals(await res.text(), 'ok');
  assertEquals(level, 'economy');
  await settle();
  assertEquals(named('record_ai_usage')[0].params.p_user_id, 'user-9');
  assertEquals(named('record_ai_usage')[0].params.p_feature, 'search-checkins');
});

Deno.test('metered: a paused user gets 429 with a clear message; the handler never runs', async () => {
  const { trace } = fakeTrace();
  for (const [reason, words, retry] of [['budget', /allowance/, null], ['burst', /Wait a minute/, 42], ['global', /tomorrow/, 3600]] as const) {
    const { deps, named } = fakeAdmin({
      ai_budget_admit: () => ({ data: [{ ...ADMITTED, allowed: false, level: 'paused', reason, estimate_micro_usd: 0, retry_after_seconds: retry }] }),
    });
    let ran = false;
    const handler = metered('checkin-chat', () => {
      ran = true;
      return Promise.resolve(new Response('never'));
    }, deps);
    const res = await handler(post(), ctx(), trace);
    const body = await res.json();
    assertEquals(res.status, 429);
    assertEquals(body.code, 'ai_paused');
    assertEquals(body.reason, reason);
    assert(words.test(body.error), body.error);
    assertEquals(res.headers.get('Retry-After'), retry ? String(retry) : null);
    assertEquals(ran, false);
    await settle();
    assertEquals(named('ai_budget_release').length, 0); // nothing was reserved, nothing to release
  }
});

Deno.test('metered: if the budget cannot be checked, no money is spent (503, fails closed)', async () => {
  const { trace } = fakeTrace();
  for (const answer of [() => ({ error: { message: 'connection refused' } }), () => Promise.reject(new Error('timeout')), () => ({ data: [] })]) {
    const { deps } = fakeAdmin({ ai_budget_admit: answer });
    let ran = false;
    const handler = metered('checkin-chat', () => {
      ran = true;
      return Promise.resolve(new Response('never'));
    }, deps);
    const res = await handler(post(), ctx(), trace);
    assertEquals(res.status, 503);
    assertEquals(typeof (await res.json()).error, 'string');
    assertEquals(ran, false);
  }
});

Deno.test('metered: after the answer, the reservation is released once, and only after the calls are written', async () => {
  const { trace } = fakeTrace();
  let open = () => {};
  const gate = new Promise<void>((resolve) => (open = resolve));
  const { deps, named } = fakeAdmin({ record_ai_usage: () => gate.then(() => ({ data: [RECORDED] })) });
  const handler = metered('checkin-complete', (_req, _ctx, meter) => {
    meter.record(call({ name: 'json:checkin' }));
    return Promise.resolve(Response.json({ saved: true }));
  }, deps);
  const res = await handler(post(), ctx(), trace);
  assertEquals(res.status, 200);
  await settle();
  assertEquals(named('ai_budget_release').length, 0); // the cost row is not written yet
  open();
  await settle();
  assertEquals(named('ai_budget_release').length, 1);
  assertEquals(named('ai_budget_release')[0].params, { p_user_id: 'user-9', p_period_start: '2026-12-01', p_day: '2026-12-14', p_estimate_micro_usd: 85_100 });
});

Deno.test('metered: a streamed answer is released after its last chunk, not before', async () => {
  const { trace } = fakeTrace();
  const { deps, named } = fakeAdmin();
  let push: ReadableStreamDefaultController<Uint8Array>;
  const handler = metered('checkin-chat', (_req, _ctx, meter) => {
    const stream = new ReadableStream<Uint8Array>({ start: (controller) => void (push = controller) });
    setTimeout(() => {
      push.enqueue(new TextEncoder().encode('Hello'));
      meter.record(call());
    }, 5);
    return Promise.resolve(new Response(stream, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } }));
  }, deps);
  const res = await handler(post(), ctx(), trace);
  const reader = res.body!.getReader();
  assertEquals(new TextDecoder().decode((await reader.read()).value), 'Hello');
  await settle();
  assertEquals(named('ai_budget_release').length, 0); // still streaming
  push!.close();
  assertEquals((await reader.read()).done, true);
  await settle();
  assertEquals(named('ai_budget_release').length, 1);
});

Deno.test('metered: if the app goes away mid-reply, the release waits for the cost of the reply', async () => {
  const { trace } = fakeTrace();
  const { deps, named } = fakeAdmin();
  deps.cancelGraceMs = 5000;
  let late: () => void = () => {};
  const handler = metered('checkin-chat', (_req, _ctx, meter) => {
    late = () => meter.record(call()); // the adapter reports the call once the model's stream has ended
    const stream = new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(new TextEncoder().encode('Hel')) });
    return Promise.resolve(new Response(stream, { headers: { 'Content-Type': 'text/plain' } }));
  }, deps);
  const res = await handler(post(), ctx(), trace);
  const reader = res.body!.getReader();
  await reader.read();
  await reader.cancel(); // the app disconnects
  await settle();
  assertEquals(named('ai_budget_release').length, 0); // the cost is not known yet
  late();
  await settle();
  assertEquals(named('record_ai_usage').length, 1);
  assertEquals(named('ai_budget_release').length, 1);
});

Deno.test('metered: a handler that throws still releases its reservation', async () => {
  const { trace } = fakeTrace();
  const { deps, named } = fakeAdmin();
  const handler = metered('checkin-chat', () => Promise.reject(new Error('bug')), deps);
  let thrown = false;
  await handler(post(), ctx(), trace).catch(() => (thrown = true));
  assertEquals(thrown, true);
  await settle();
  assertEquals(named('ai_budget_release').length, 1);
});

Deno.test('metered: a release the database refused is retried once and then left to the database (never throws)', async () => {
  const { trace } = fakeTrace();
  // "40001": two transactions got in each other's way; the statement was rolled back.
  const { deps, named } = fakeAdmin({ ai_budget_release: () => ({ error: { message: 'could not serialize access', code: '40001' } }) });
  const handler = metered('checkin-chat', () => Promise.resolve(Response.json({ ok: true })), deps);
  assertEquals((await handler(post(), ctx(), trace)).status, 200);
  await settle();
  assertEquals(named('ai_budget_release').length, 2);
});

Deno.test('metered: a release that may or may not have arrived is NOT sent again (it would release twice)', async () => {
  for (const answer of [() => ({ error: { message: 'TypeError: fetch failed', code: '' } }), () => Promise.reject(new Error('The operation timed out'))]) {
    const { trace } = fakeTrace();
    const { deps, named } = fakeAdmin({ ai_budget_release: answer });
    const handler = metered('checkin-chat', () => Promise.resolve(Response.json({ ok: true })), deps);
    assertEquals((await handler(post(), ctx(), trace)).status, 200);
    await settle();
    assertEquals(named('ai_budget_release').length, 1);
  }
});

Deno.test('metered: anything but POST goes straight to the handler (405), without a budget check', async () => {
  const { trace } = fakeTrace();
  const { deps, rpcs } = fakeAdmin();
  const handler = metered('checkin-chat', () => Promise.resolve(Response.json({ error: 'Use POST.' }, { status: 405 })), deps);
  const res = await handler(new Request('http://local/', { method: 'DELETE' }), ctx(), trace);
  assertEquals(res.status, 405);
  assertEquals(rpcs.length, 0);
});

Deno.test('metered: without a user there is nobody to book the cost on (401)', async () => {
  const { trace } = fakeTrace();
  const { deps, rpcs } = fakeAdmin();
  const handler = metered('checkin-chat', () => Promise.resolve(new Response('never')), deps);
  assertEquals((await handler(post(), ctx(null), trace)).status, 401);
  assertEquals(rpcs.length, 0);
});

// ─── The worst-case estimate ─────────────────────────────────────────────

Deno.test("estimate: input = the feature's context allowance + the request size; output = the caps", () => {
  assertEquals(needOf('checkin-chat', 500), { model: 'chat', inputTokens: 32_500, outputTokens: MAX_OUTPUT_TOKENS['chat:checkin'], audioMs: 0 });
  assertEquals(needOf('deep-dive-generate', 2), { model: 'analysis', inputTokens: 120_002, outputTokens: MAX_OUTPUT_TOKENS['json:deep_dives'], audioMs: 0 });
});

Deno.test('estimate: a raised output cap raises the estimate with it', () => {
  const env = (name: string) => ({ LLM_MAX_OUTPUT_TOKENS_CHAT_CHECKIN: '4000' })[name];
  assertEquals(needOf('checkin-chat', 0, env).outputTokens, 4000);
});

Deno.test('estimate: a voice recording is bounded by its size (1 byte = at most 2 ms)', () => {
  assertEquals(needOf('transcribe', 120_000), { model: null, inputTokens: 0, outputTokens: 0, audioMs: 240_000 });
});

Deno.test('estimate: features without a text call need no token estimate', () => {
  assertEquals(needOf('search-checkins', 40), { model: null, inputTokens: 0, outputTokens: 0, audioMs: 0 });
});

Deno.test('estimate: a function missing from the table is treated like the most expensive one', () => {
  const need = needOf('brand-new-function', 100);
  assertEquals(need.model, 'analysis');
  assert(need.inputTokens >= 30_000 && need.outputTokens > 0);
});

Deno.test('estimate: every Edge Function that uses metered() is in the table', async () => {
  for await (const entry of Deno.readDir(new URL('../', import.meta.url))) {
    if (!entry.isDirectory || entry.name.startsWith('_') || entry.name === 'tests') continue;
    const source = await Deno.readTextFile(new URL(`../${entry.name}/index.ts`, import.meta.url)).catch(() => '');
    const name = source.match(/metered\('([^']+)'/)?.[1];
    if (name) assert(FEATURES[name], `${name} is missing in billing/estimate.ts`);
  }
});

Deno.test('estimate: the body size comes from Content-Length, or from the body itself', async () => {
  assertEquals(await bodyBytes(new Request('http://local/', { method: 'POST', body: 'abc', headers: { 'Content-Length': '3' } })), 3);
  const chunked = new Request('http://local/', { method: 'POST', body: new Blob(['héllo']).stream(), duplex: 'half' } as RequestInit);
  assertEquals(await bodyBytes(chunked), 6);
  assertEquals(await chunked.text(), 'héllo'); // the handler can still read it
});

Deno.test('estimate: a function that makes one of two kinds of call is estimated with the larger cap', () => {
  // untangle-chat answers as Calm Now or as Stress Solving; raising one cap must raise the estimate.
  assertEquals(needOf('untangle-chat', 0).outputTokens, Math.max(MAX_OUTPUT_TOKENS['chat:solve'], MAX_OUTPUT_TOKENS['chat:calm']));
  const env = (name: string) => (name === 'LLM_MAX_OUTPUT_TOKENS_CHAT_CALM' ? '4000' : undefined);
  assertEquals(needOf('untangle-chat', 0, env).outputTokens, 4000);
});

// ─── The input allowance ─────────────────────────────────────────────────

Deno.test('input: a request may send as many bytes of prompt as it was admitted for, in total', () => {
  // deno-lint-ignore no-explicit-any
  const meter = new RequestMeter('checkin-chat', 'user-9', { id: 't', record() {}, setName() {} } as any, fakeAdmin().deps, 'normal', 10_000);
  assert(meter.admitInput(6_000));
  assert(meter.admitInput(4_000));
  assert(!meter.admitInput(1)); // used up
});

Deno.test('input: when a prompt did not fit, the handler answer "try again" becomes a clear 413', async () => {
  const fake = fakeAdmin();
  const handler = metered('checkin-chat', (_req, _ctx, meter) => {
    meter.admitInput(10_000_000);
    return Promise.resolve(Response.json({ error: 'The AI is not available right now. Try again in a moment.' }, { status: 502 }));
  }, fake.deps);
  const res = await handler(post(), ctx(), { id: 't', record() {}, setName() {} } as never);
  assertEquals(res.status, 413);
  assertEquals((await res.json()).code, 'ai_input_too_large');
  await settle();
  assertEquals(fake.named('ai_budget_release').length, 1); // the reservation is given back
});

Deno.test('input: the allowance handed to the handler is the estimate: context + request size', async () => {
  const fake = fakeAdmin();
  const size = JSON.stringify({ messages: [] }).length;
  let answers: boolean[] = [];
  const handler = metered('checkin-chat', (_req, _ctx, meter) => {
    answers = [meter.admitInput(FEATURES['checkin-chat'].context), meter.admitInput(size), meter.admitInput(1)];
    return Promise.resolve(Response.json({ ok: true }));
  }, fake.deps);
  await handler(post(), ctx(), { id: 't', record() {}, setName() {} } as never);
  assertEquals(answers, [true, true, false]);
  assertEquals(fake.named('ai_budget_admit')[0].params.p_input_tokens, FEATURES['checkin-chat'].context + size);
  await settle();
});
