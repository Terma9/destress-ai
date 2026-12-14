/**
 * A fake OpenAI API for local tests: same endpoints and response shapes as
 * the real one (Responses API incl. streaming, embeddings, transcriptions),
 * but free, instant and predictable. The Edge Functions talk to it when they
 * are started with `npm run functions:mock` (OPENAI_BASE_URL points here).
 *
 * It lets the tests exercise what would be expensive or impossible to trigger
 * with the real API: a reply cut off by the output cap, an outage, a very
 * expensive call. A test triggers those with a marker in the user's text:
 *
 *   [[mock:incomplete]]  the cap was used up by reasoning: no text at all
 *   [[mock:cutoff]]      a streamed reply that stops mid-sentence
 *   [[mock:error]]       HTTP 500 from "OpenAI"
 *   [[mock:big]]         a call that uses many output tokens
 *   [[mock:slow]]        answers after 1.5 s
 *
 * Token counts are derived from the text length (about 4 characters per
 * token), so they are stable from run to run.
 *
 *   GET  /__calls   what was called since the last reset (for assertions)
 *   POST /__reset   forget the calls
 *
 * Run: npm run mocks   (port 54399)
 */
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

const PORT = Number(process.env.MOCK_OPENAI_PORT ?? 54399);
const REASONING_TOKENS = 120;

let calls = [];
let ids = 0;

const tokens = (text) => Math.ceil(String(text ?? '').length / 4);
const marker = (body, name) => JSON.stringify(body).includes(`[[mock:${name}]]`);

// ─── Structured output: a valid object for any JSON schema ───────────────

const HINTS = {
  evidence: () => ['E1', 'E2'],
  messages: () => ['U1'],
  questions: () => ['What helped most this week?', 'What would you repeat?'],
  personal_details: () => [],
  plan_outcomes: () => [],
  allowed: () => true,
  crisis: () => false,
  reason: () => '',
  plan: () => 'P1',
};

function fromSchema(schema, name = 'value') {
  if (name in HINTS) return HINTS[name]();
  const type = Array.isArray(schema.type) ? schema.type.find((t) => t !== 'null') : schema.type;
  if (schema.enum) return schema.enum[0];
  if (type === 'object') return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([key, s]) => [key, fromSchema(s, key)]));
  if (type === 'array') return name === 'steps' ? [fromSchema(schema.items, name), fromSchema(schema.items, name)] : [fromSchema(schema.items, name)];
  if (type === 'integer' || type === 'number') return 5;
  if (type === 'boolean') return false;
  return `Mock ${name}.`;
}

function structuredOutput(body) {
  const format = body.text?.format;
  const output = fromSchema(format.schema, format.name);
  // A moderated comment comes back unchanged, like the real check does for a harmless one.
  if (format.name === 'comment_review') output.text = lastUserText(body).replace(/\[\[mock:\w+\]\]/g, '').trim();
  return JSON.stringify(output);
}

function lastUserText(body) {
  const input = Array.isArray(body.input) ? body.input : [{ role: 'user', content: String(body.input ?? '') }];
  const last = [...input].reverse().find((m) => m.role === 'user');
  return typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? '');
}

// ─── /v1/responses ───────────────────────────────────────────────────────

function usageOf(body, outputTokens, reasoningTokens) {
  const input = tokens(body.instructions) + tokens(JSON.stringify(body.input));
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: marker(body, 'cached') ? Math.floor(input / 2) : 0 },
    output_tokens: outputTokens,
    output_tokens_details: { reasoning_tokens: reasoningTokens },
    total_tokens: input + outputTokens,
  };
}

function responseObject(body, text, overrides = {}) {
  const visible = marker(body, 'big') ? 2000 : tokens(text);
  return {
    id: `resp_mock_${++ids}`,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: 'completed',
    model: body.model,
    output: text
      ? [{ type: 'message', id: `msg_mock_${ids}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }]
      : [{ type: 'reasoning', id: `rs_mock_${ids}`, summary: [] }],
    usage: usageOf(body, visible + REASONING_TOKENS, REASONING_TOKENS),
    incomplete_details: null,
    error: null,
    ...overrides,
  };
}

/** The whole cap went into reasoning: billed in full, nothing to show. */
const incomplete = (body, text = '') => {
  const cap = body.max_output_tokens ?? 1000;
  return responseObject(body, text, {
    status: 'incomplete',
    incomplete_details: { reason: 'max_output_tokens' },
    usage: usageOf(body, cap, cap - tokens(text)),
  });
};

async function responses(body, res) {
  if (marker(body, 'slow')) await new Promise((resolve) => setTimeout(resolve, 1500));
  if (marker(body, 'error')) return json(res, 500, { error: { message: 'The mock server had an (intended) error.', type: 'server_error' } });

  if (!body.stream) {
    if (marker(body, 'incomplete')) return json(res, 200, incomplete(body));
    return json(res, 200, responseObject(body, body.text?.format?.type === 'json_schema' ? structuredOutput(body) : 'Mock reply.'));
  }

  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const send = (event) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  const delta = (text) => send({ type: 'response.output_text.delta', item_id: 'msg_mock', output_index: 0, content_index: 0, delta: text });

  if (marker(body, 'incomplete')) {
    send({ type: 'response.incomplete', response: incomplete(body) });
  } else if (marker(body, 'cutoff')) {
    delta('This reply stops in the mid');
    send({ type: 'response.incomplete', response: incomplete(body, 'This reply stops in the mid') });
  } else {
    const text = `Thanks for telling me. (mock reply to: ${lastUserText(body).replace(/\[\[mock:\w+\]\]/g, '').slice(0, 60).trim()})`;
    const half = Math.ceil(text.length / 2);
    delta(text.slice(0, half));
    delta(text.slice(half));
    send({ type: 'response.completed', response: responseObject(body, text) });
  }
  res.end();
}

// ─── /v1/embeddings ──────────────────────────────────────────────────────

/** A stable unit vector per text: the same text always gets the same vector. */
function vectorOf(text, size = 1536) {
  const values = new Float32Array(size);
  let seed = createHash('sha256').update(text).digest();
  for (let i = 0; i < size; i++) {
    if (i % 32 === 0 && i > 0) seed = createHash('sha256').update(seed).digest();
    values[i] = seed[i % 32] / 127.5 - 1;
  }
  const norm = Math.hypot(...values);
  return values.map((v) => v / norm);
}

function embeddings(body, res) {
  if (marker(body, 'error')) return json(res, 500, { error: { message: 'The mock server had an (intended) error.', type: 'server_error' } });
  const inputs = Array.isArray(body.input) ? body.input : [body.input];
  const data = inputs.map((text, index) => {
    const vector = vectorOf(String(text));
    const embedding = body.encoding_format === 'base64' ? Buffer.from(vector.buffer).toString('base64') : Array.from(vector);
    return { object: 'embedding', index, embedding };
  });
  const used = inputs.reduce((sum, text) => sum + tokens(text), 0);
  json(res, 200, { object: 'list', model: body.model, data, usage: { prompt_tokens: used, total_tokens: used } });
}

// ─── Server ──────────────────────────────────────────────────────────────

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'x-request-id': `req_mock_${++ids}` });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

const server = createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://mock').pathname;
    if (path === '/__calls') return json(res, 200, { calls });
    if (path === '/__reset') {
      calls = [];
      return json(res, 200, { ok: true });
    }
    const raw = await readBody(req);

    if (path === '/v1/audio/transcriptions') {
      calls.push({ path, model: 'transcription' });
      // 30 seconds of audio, billed by duration.
      return json(res, 200, { text: 'This is a mock transcript.', usage: { type: 'duration', seconds: 30 } });
    }

    const body = JSON.parse(raw.toString('utf8') || '{}');
    // input_bytes: the size of everything that counts as input (instructions, messages, schema).
    const texts = [body.instructions ?? '', ...(Array.isArray(body.input) ? body.input.map((m) => m.content ?? '') : [body.input ?? '']), body.text?.format?.schema ? JSON.stringify(body.text.format.schema) : ''];
    const inputBytes = texts.reduce((sum, text) => sum + Buffer.byteLength(typeof text === 'string' ? text : JSON.stringify(text)), 0);
    calls.push({ path, model: body.model, max_output_tokens: body.max_output_tokens ?? null, reasoning: body.reasoning ?? null, stream: body.stream === true, input_bytes: inputBytes });
    if (path === '/v1/responses') return await responses(body, res);
    if (path === '/v1/embeddings') return embeddings(body, res);
    json(res, 404, { error: { message: `The mock has no ${path}.` } });
  } catch (err) {
    console.error(err);
    if (!res.headersSent) json(res, 500, { error: { message: String(err) } });
    else res.end();
  }
});

server.listen(PORT, '0.0.0.0', () => console.log(`Mock OpenAI listening on http://127.0.0.1:${PORT}/v1`));
