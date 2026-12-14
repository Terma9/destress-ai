/**
 * Unit tests for the OpenAI adapter and the stream helper: output caps,
 * reasoning effort, responses cut off by the cap, and what gets recorded.
 *
 * No network and no API key: the adapter gets a fake `fetch` that answers
 * with canned Responses API payloads (same shapes as the API reference).
 *
 * Run: npm run test:unit
 */
import { assert, assertEquals, assertRejects } from 'jsr:@std/assert@1';
import { limitsFor, MAX_OUTPUT_TOKENS } from '../_shared/llm/limits.ts';
import { createOpenAIEmbedder, createOpenAIProvider, createOpenAITranscriber, promptBytes } from '../_shared/llm/openai.ts';
import { type AICall, IncompleteResponseError, InputTooLargeError } from '../_shared/llm/types.ts';
import { streamText } from '../_shared/stream.ts';

// ─── A fake OpenAI ───────────────────────────────────────────────────────

type Sent = { url: string; body: Record<string, unknown> };

/** A fetch that records what was sent and answers with `reply`. */
function fakeFetch(reply: (sent: Sent) => Response) {
  const sent: Sent[] = [];
  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const raw = init?.body ?? (input instanceof Request ? await input.text() : undefined);
    const body = typeof raw === 'string' ? JSON.parse(raw) : {};
    const call = { url, body };
    sent.push(call);
    return reply(call);
  };
  return { sent, fetch: fetchFn as typeof fetch };
}

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json', 'x-request-id': 'req_test_1' } });

/** A server-sent-events stream, as the Responses API sends it with `stream: true`. */
function sse(events: Record<string, unknown>[]) {
  const text = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  return new Response(text, { headers: { 'Content-Type': 'text/event-stream' } });
}

const USAGE = {
  input_tokens: 1000,
  input_tokens_details: { cached_tokens: 400 },
  output_tokens: 300,
  output_tokens_details: { reasoning_tokens: 250 },
  total_tokens: 1300,
};

const jsonResponse = (overrides: Record<string, unknown> = {}) => ({
  id: 'resp_json_1',
  object: 'response',
  status: 'completed',
  model: 'gpt-test',
  output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '{"ok":true}', annotations: [] }] }],
  usage: USAGE,
  ...overrides,
});

const delta = (text: string, item = 'msg_1') => ({ type: 'response.output_text.delta', item_id: item, output_index: 0, content_index: 0, delta: text });
const ended = (type: string, response: Record<string, unknown>) => ({ type, response: { id: 'resp_stream_1', usage: USAGE, ...response } });

function provider(reply: (sent: Sent) => Response, env: Record<string, string> = {}) {
  const calls: AICall[] = [];
  const fake = fakeFetch(reply);
  const llm = createOpenAIProvider({
    apiKey: 'test',
    chatModel: 'gpt-test',
    extractModel: 'gpt-test',
    analysisModel: 'gpt-test',
    record: (call) => calls.push(call),
    fetch: fake.fetch,
    limits: (task) => limitsFor(task, (name) => env[name]),
  });
  return { llm, calls, sent: fake.sent };
}

const SCHEMA = { type: 'object', additionalProperties: false, required: ['ok'], properties: { ok: { type: 'boolean' } } };
const jsonCall = (llm: ReturnType<typeof provider>['llm'], schemaName = 'checkin') =>
  llm.generateJson<{ ok: boolean }>({ task: 'extract', system: 'sys', messages: [{ role: 'user', content: 'hi' }], schemaName, schema: SCHEMA });

async function readAll(chunks: AsyncIterable<string>): Promise<string> {
  let text = '';
  for await (const chunk of chunks) text += chunk;
  return text;
}

// ─── Limits ──────────────────────────────────────────────────────────────

Deno.test('limits: every task has a cap, and no effort is set by default', () => {
  for (const task of Object.keys(MAX_OUTPUT_TOKENS) as (keyof typeof MAX_OUTPUT_TOKENS)[]) {
    const limits = limitsFor(task, () => undefined);
    assertEquals(limits.maxOutputTokens, MAX_OUTPUT_TOKENS[task]);
    assertEquals(limits.reasoningEffort, undefined);
  }
});

Deno.test('limits: effort can be set for all tasks, and a task-specific value wins', () => {
  const env: Record<string, string> = { LLM_REASONING_EFFORT: 'low', LLM_REASONING_EFFORT_JSON_DEEP_DIVES: 'high' };
  assertEquals(limitsFor('chat:checkin', (n) => env[n]).reasoningEffort, 'low');
  assertEquals(limitsFor('json:deep_dives', (n) => env[n]).reasoningEffort, 'high');
});

Deno.test('limits: a cap can be overridden per task; nonsense values are ignored', () => {
  assertEquals(limitsFor('json:checkin', (n) => ({ LLM_MAX_OUTPUT_TOKENS_JSON_CHECKIN: '6000' })[n]).maxOutputTokens, 6000);
  assertEquals(limitsFor('json:checkin', (n) => ({ LLM_MAX_OUTPUT_TOKENS_JSON_CHECKIN: 'lots' })[n]).maxOutputTokens, MAX_OUTPUT_TOKENS['json:checkin']);
  assertEquals(limitsFor('json:checkin', (n) => ({ LLM_MAX_OUTPUT_TOKENS_JSON_CHECKIN: '3' })[n]).maxOutputTokens, MAX_OUTPUT_TOKENS['json:checkin']);
  assertEquals(limitsFor('chat:calm', (n) => ({ LLM_REASONING_EFFORT: 'turbo' })[n]).reasoningEffort, undefined);
});

Deno.test('limits: an unknown task still gets a cap', () => {
  assert(limitsFor('json:brand_new' as 'json:checkin', () => undefined).maxOutputTokens > 0);
});

// ─── Structured output ───────────────────────────────────────────────────

Deno.test('json: sends the cap; sends no reasoning effort unless configured', async () => {
  const { llm, sent } = provider(() => json(jsonResponse()));
  assertEquals(await jsonCall(llm), { ok: true });
  assertEquals(sent[0].body.max_output_tokens, MAX_OUTPUT_TOKENS['json:checkin']);
  assertEquals('reasoning' in sent[0].body, false);
});

Deno.test('json: sends the configured reasoning effort', async () => {
  const { llm, sent } = provider(() => json(jsonResponse()), { LLM_REASONING_EFFORT_JSON_CHECKIN: 'low' });
  await jsonCall(llm);
  assertEquals(sent[0].body.reasoning, { effort: 'low' });
});

Deno.test('json: records what is billed, including cached and reasoning tokens', async () => {
  const { llm, calls } = provider(() => json(jsonResponse()));
  await jsonCall(llm);
  assertEquals(calls.length, 1);
  assertEquals(calls[0].billed, { inputTokens: 1000, cachedInputTokens: 400, cacheWriteTokens: 0, outputTokens: 300, reasoningTokens: 250, audioMs: 0 });
  assertEquals(calls[0].providerRequestId, 'resp_json_1');
  assertEquals(calls[0].error, undefined);
});

Deno.test('json: a response cut off by the cap throws, and its cost is still recorded once', async () => {
  const cutOff = jsonResponse({
    status: 'incomplete',
    incomplete_details: { reason: 'max_output_tokens' },
    // The whole cap went into reasoning: no visible output at all.
    output: [{ type: 'reasoning', id: 'rs_1', summary: [] }],
    usage: { ...USAGE, output_tokens: 8000, output_tokens_details: { reasoning_tokens: 8000 } },
  });
  const { llm, calls } = provider(() => json(cutOff));
  const err = await assertRejects(() => jsonCall(llm), IncompleteResponseError);
  assertEquals(err.reason, 'max_output_tokens');
  assertEquals(calls.length, 1);
  assertEquals(calls[0].incomplete, 'max_output_tokens');
  assertEquals(calls[0].billed?.outputTokens, 8000);
  assert(calls[0].error);
});

Deno.test('json: an API error is recorded without usage and passed on', async () => {
  const { llm, calls } = provider(() => new Response(JSON.stringify({ error: { message: 'bad key', type: 'invalid_request_error' } }), { status: 401, headers: { 'Content-Type': 'application/json' } }));
  await assertRejects(() => jsonCall(llm));
  assertEquals(calls.length, 1);
  assertEquals(calls[0].billed, undefined);
});

// ─── Streamed chat ───────────────────────────────────────────────────────

const chat = (llm: ReturnType<typeof provider>['llm']) => llm.streamChat({ task: 'checkin', system: 'sys', messages: [{ role: 'user', content: 'hi' }] });

Deno.test('chat: streams the text, sends the cap, records the usage', async () => {
  const { llm, calls, sent } = provider(() => sse([delta('Hello '), delta('there.'), ended('response.completed', { status: 'completed' })]));
  assertEquals(await readAll(chat(llm)), 'Hello there.');
  assertEquals(sent[0].body.max_output_tokens, MAX_OUTPUT_TOKENS['chat:checkin']);
  assertEquals(sent[0].body.stream, true);
  assertEquals(calls.length, 1);
  assertEquals(calls[0].billed?.reasoningTokens, 250);
  assertEquals(calls[0].providerRequestId, 'resp_stream_1');
  assertEquals(calls[0].incomplete, undefined);
});

Deno.test('chat: cut off before any text throws IncompleteResponseError, cost recorded', async () => {
  const { llm, calls } = provider(() => sse([ended('response.incomplete', { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } })]));
  await assertRejects(() => readAll(chat(llm)), IncompleteResponseError);
  assertEquals(calls.length, 1);
  assertEquals(calls[0].incomplete, 'max_output_tokens');
  assertEquals(calls[0].billed?.outputTokens, 300);
});

Deno.test('chat: cut off mid-reply ends the stream normally, marked incomplete', async () => {
  const { llm, calls } = provider(() => sse([delta('Half a sent'), ended('response.incomplete', { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } })]));
  assertEquals(await readAll(chat(llm)), 'Half a sent');
  assertEquals(calls[0].incomplete, 'max_output_tokens');
  assertEquals(calls[0].error, undefined);
});

Deno.test('chat: a failed response throws', async () => {
  const { llm, calls } = provider(() => sse([ended('response.failed', { status: 'failed', error: { code: 'server_error', message: 'boom' } })]));
  await assertRejects(() => readAll(chat(llm)), Error, 'boom');
  assertEquals(calls.length, 1);
});

Deno.test('chat: only the first output item is used', async () => {
  const { llm } = provider(() => sse([delta('Once.'), delta('Once.', 'msg_2'), ended('response.completed', { status: 'completed' })]));
  assertEquals(await readAll(chat(llm)), 'Once.');
});

// ─── The stream helper used by the chat functions ────────────────────────

async function* chunksOf(...parts: (string | Error)[]) {
  for (const part of parts) {
    if (part instanceof Error) throw part;
    yield part;
  }
}

Deno.test('streamText: a normal reply is streamed as plain text', async () => {
  const res = await streamText(chunksOf('Hi ', 'there.'));
  assertEquals(res.status, 200);
  assert(res.headers.get('Content-Type')!.startsWith('text/plain'));
  assertEquals(await res.text(), 'Hi there.');
});

Deno.test('streamText: cut off before the first word becomes a JSON error the app can show', async () => {
  const res = await streamText(chunksOf(new IncompleteResponseError('max_output_tokens')));
  assertEquals(res.status, 503);
  assert((await res.json()).error.includes("couldn't finish"));
});

Deno.test('streamText: any other failure before the first word is a 502 with a message', async () => {
  const res = await streamText(chunksOf(new Error('connection reset')));
  assertEquals(res.status, 502);
  assert(typeof (await res.json()).error === 'string');
});

Deno.test('streamText: an empty reply is an error, not an empty 200', async () => {
  const res = await streamText(chunksOf());
  assertEquals(res.status, 502);
  await res.body?.cancel();
});

Deno.test('streamText: when the app stops reading, the rest is still read so the call gets recorded', async () => {
  let finished = false;
  async function* slow() {
    yield 'a';
    yield 'b';
    yield 'c';
    finished = true;
  }
  const res = await streamText(slow());
  const reader = res.body!.getReader();
  await reader.read();
  await reader.cancel();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert(finished);
});

// ─── Embeddings and speech-to-text ───────────────────────────────────────

Deno.test('embed: records the input tokens', async () => {
  const calls: AICall[] = [];
  const fake = fakeFetch(() => json({ object: 'list', model: 'embed-test', data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }], usage: { prompt_tokens: 42, total_tokens: 42 } }));
  const embedder = createOpenAIEmbedder({ apiKey: 'test', model: 'embed-test', record: (c) => calls.push(c), fetch: fake.fetch });
  // The SDK asks for base64 by default and decodes it; a plain array works too.
  await embedder.embed(['hello']);
  assertEquals(calls[0].billed?.inputTokens, 42);
  assertEquals(calls[0].billed?.outputTokens, 0);
});

Deno.test('transcribe: records the audio duration it is billed by', async () => {
  const calls: AICall[] = [];
  const fake = { fetch: (async () => json({ text: ' Hello. ', usage: { type: 'duration', seconds: 12.4 } })) as typeof fetch };
  const transcriber = createOpenAITranscriber({ apiKey: 'test', model: 'gpt-transcribe', record: (c) => calls.push(c), fetch: fake.fetch });
  assertEquals(await transcriber.transcribe({ audio: new Uint8Array([1, 2, 3]), mimeType: 'audio/webm' }), 'Hello.');
  assertEquals(calls[0].billed?.audioMs, 12400);
});

// ─── The prompt size ─────────────────────────────────────────────────────

Deno.test('prompt size: bytes of instructions, messages and schema (an upper bound on the input tokens)', () => {
  assertEquals(promptBytes('abc', [{ role: 'user', content: 'de' }]), 5);
  assertEquals(promptBytes('ä', [{ role: 'user', content: '😀' }]), 2 + 4); // UTF-8 bytes, not characters
  assertEquals(promptBytes('', [], { type: 'object' }), JSON.stringify({ type: 'object' }).length);
});

Deno.test('prompt size: a prompt that is not admitted is never sent, and is recorded as a failed call that cost nothing', async () => {
  const asked: number[] = [];
  const calls: AICall[] = [];
  const fake = fakeFetch(() => json(jsonResponse()));
  const llm = createOpenAIProvider({
    apiKey: 'test', chatModel: 'gpt-test', extractModel: 'gpt-test', analysisModel: 'gpt-test',
    record: (call) => calls.push(call),
    fetch: fake.fetch,
    admitInput: (bytes) => (asked.push(bytes), bytes <= 1000),
  });
  const huge = 'x'.repeat(5000);
  await assertRejects(() => llm.generateJson({ task: 'extract', system: huge, messages: [{ role: 'user', content: 'hi' }], schemaName: 'checkin', schema: { type: 'object' } }), InputTooLargeError);
  await assertRejects(async () => {
    for await (const _ of llm.streamChat({ task: 'checkin', system: huge, messages: [{ role: 'user', content: 'hi' }] })) { /* nothing arrives */ }
  }, InputTooLargeError);
  assertEquals(fake.sent.length, 0);
  assertEquals(asked, [5002 + JSON.stringify({ type: 'object' }).length, 5002]);
  assertEquals(calls.length, 2);
  assert(calls.every((c) => c.error?.includes('too large') && !c.billed));

  // A prompt that fits is sent as before.
  await llm.generateJson({ task: 'extract', system: 'short', messages: [{ role: 'user', content: 'hi' }], schemaName: 'checkin', schema: { type: 'object' } });
  assertEquals(fake.sent.length, 1);
});
