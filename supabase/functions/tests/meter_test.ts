/**
 * Unit tests for cost recording: what is written for a call, that it never
 * breaks or delays the request, and that tracing still gets every call.
 *
 * Run: npm run test:unit
 */
import { assert, assertEquals } from 'jsr:@std/assert@1';
import { metered, RequestMeter } from '../_shared/billing/meter.ts';
import { recordUsage, usageParams } from '../_shared/billing/usage.ts';
import type { AICall } from '../_shared/llm/types.ts';
import type { Trace } from '../_shared/tracing.ts';

const TRACE_ID = 'a'.repeat(32);

function fakeTrace() {
  const seen: AICall[] = [];
  const names: string[] = [];
  const trace: Trace = { id: TRACE_ID, record: (call) => void seen.push(call), setName: (name) => void names.push(name) };
  return { trace, seen, names };
}

/** A stand-in for the service-role client: records rpc calls and answers as told. */
function fakeAdmin(answer: (attempt: number) => { data?: unknown; error?: unknown } | Promise<never>) {
  const rpcs: { name: string; params: Record<string, unknown> }[] = [];
  const client = {
    rpc(name: string, params: Record<string, unknown>) {
      rpcs.push({ name, params });
      const attempt = rpcs.length;
      return { abortSignal: () => Promise.resolve().then(() => answer(attempt)) };
    },
  };
  // deno-lint-ignore no-explicit-any
  return { rpcs, admin: () => client as any };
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
  const { rpcs, admin } = fakeAdmin((attempt) => (attempt === 1 ? { error: { message: 'connection lost' } } : { data: [{ cost_micro_usd: 12200, inserted: true }] }));
  const result = await recordUsage(admin(), call(), { requestId: 'r1', userId: 'u1', feature: 'f', traceId: TRACE_ID });
  assertEquals(result, { ok: true, cost: 12200, inserted: true });
  assertEquals(rpcs.length, 2);
  assertEquals(rpcs[0].params.p_request_id, rpcs[1].params.p_request_id);
});

Deno.test('usage: when the database stays down it gives up quietly (never throws)', async () => {
  const { rpcs, admin } = fakeAdmin(() => Promise.reject(new Error('database down')));
  const result = await recordUsage(admin(), call(), { requestId: 'r1', userId: 'u1', feature: 'f', traceId: TRACE_ID });
  assertEquals(result, { ok: false });
  assertEquals(rpcs.length, 2);
});

Deno.test('meter: each call goes to tracing AND to the cost log, with its own request id', async () => {
  const { trace, seen } = fakeTrace();
  const { rpcs, admin } = fakeAdmin(() => ({ data: [{ cost_micro_usd: 1, inserted: true }] }));
  const meter = new RequestMeter('checkin-chat', 'user-1', trace, { admin });
  meter.record(call({ name: 'embed' }));
  meter.record(call());
  await Promise.all(meter.written);
  assertEquals(seen.length, 2);
  assertEquals(rpcs.map((r) => r.params.p_request_id), [`${TRACE_ID}-1`, `${TRACE_ID}-2`]);
  assertEquals(rpcs.map((r) => r.params.p_task), ['embed', 'chat']);
  assertEquals(rpcs[0].params.p_user_id, 'user-1');
  assertEquals(rpcs[0].params.p_trace_id, TRACE_ID);
});

Deno.test('meter: record() returns at once; the write happens in the background', async () => {
  const { trace } = fakeTrace();
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { admin } = fakeAdmin(() => gate.then(() => ({ data: [{ cost_micro_usd: 1, inserted: true }] })) as Promise<never>);
  const meter = new RequestMeter('checkin-chat', 'user-1', trace, { admin });
  meter.record(call()); // would hang here if recording were awaited
  let settled = false;
  meter.written[0].then(() => (settled = true));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assertEquals(settled, false);
  release();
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
  const { rpcs, admin } = fakeAdmin(() => ({ data: [{ cost_micro_usd: 1, inserted: true }] }));
  const meter = new RequestMeter('untangle-chat', 'user-1', trace, { admin });
  meter.setName('calm-now');
  meter.record(call());
  await Promise.all(meter.written);
  assertEquals(names, ['calm-now']);
  assertEquals(rpcs[0].params.p_feature, 'calm-now');
});

Deno.test('metered: the handler gets a meter that carries the trace id and the user', async () => {
  const { trace } = fakeTrace();
  const { rpcs, admin } = fakeAdmin(() => ({ data: [{ cost_micro_usd: 1, inserted: true }] }));
  let written: Promise<unknown>[] = [];
  const handler = metered('search-checkins', (_req, _ctx, meter) => {
    assertEquals(meter.id, TRACE_ID);
    meter.record(call({ name: 'embed' }));
    written = (meter as RequestMeter).written;
    return Promise.resolve(new Response('ok'));
  }, { admin });
  // deno-lint-ignore no-explicit-any
  const res = await handler(new Request('http://local/', { method: 'POST' }), { userClaims: { id: 'user-9' } } as any, trace);
  assertEquals(await res.text(), 'ok');
  await Promise.all(written);
  assertEquals(rpcs[0].params.p_user_id, 'user-9');
  assertEquals(rpcs[0].params.p_feature, 'search-checkins');
});
