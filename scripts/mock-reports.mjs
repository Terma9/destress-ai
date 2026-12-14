/**
 * A fake of the two services the daily reconciliation reads, for local tests:
 *
 *   OpenAI's organization API   GET /v1/organization/usage/{completions,embeddings,audio_transcriptions}
 *                               GET /v1/organization/costs
 *   Langfuse                    GET /api/public/v2/metrics?query=…
 *                               POST /api/public/otel/v1/traces   (tracing; accepted and counted)
 *   An alert receiver           POST /hooks/alerts   (what the cost alerts are posted to; kept for the tests)
 *
 * Both answer in the documented shapes with whatever numbers a test has set.
 * No real account or key is involved. The Edge Functions reach it through
 * OPENAI_ADMIN_BASE_URL and LANGFUSE_BASE_URL (supabase/functions/.env.mock).
 *
 * Test controls (not part of the real APIs):
 *   PUT  /__openai     { completions, embeddings, audio_transcriptions, costs, pageSize? }: result rows per endpoint
 *   PUT  /__langfuse   { rows }: the rows of the metrics answer
 *   POST /__fail       { openai?: n, langfuse?: n }: the next n requests answer HTTP 503
 *   GET  /__calls      the requests made so far (and how many traces arrived)
 *   POST /__reset      forgets calls and failures (numbers stay)
 *
 * Run: npm run mocks   (port 54397)
 */
import { createServer } from 'node:http';

const PORT = Number(process.env.MOCK_REPORTS_PORT ?? 54397);
const OPENAI_ADMIN_KEY = 'sk-admin-mock';
const LANGFUSE_BASIC = `Basic ${Buffer.from('pk-lf-mock:sk-lf-mock').toString('base64')}`;

let openai = { completions: [], embeddings: [], audio_transcriptions: [], costs: [], pageSize: 100 };
let langfuse = { rows: [] };
let calls = [];
let traces = 0;
let hooks = [];
let fail = { openai: 0, langfuse: 0 };

const readBody = (req) =>
  new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
const readJson = async (req) => {
  try {
    return JSON.parse((await readBody(req)) || '{}');
  } catch {
    return {};
  }
};
const send = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

const OBJECT = { completions: 'organization.usage.completions.result', embeddings: 'organization.usage.embeddings.result', audio_transcriptions: 'organization.usage.audio_transcriptions.result', costs: 'organization.costs.result' };

createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const path = url.pathname;

  if (path === '/__calls') return send(res, 200, { calls, traces, hooks });
  if (path === '/hooks/alerts' && req.method === 'POST') {
    hooks.push(await readJson(req));
    return send(res, 200, { ok: true });
  }
  if (path === '/__reset' && req.method === 'POST') {
    calls = [];
    traces = 0;
    hooks = [];
    fail = { openai: 0, langfuse: 0 };
    return send(res, 200, { ok: true });
  }
  if (path === '/__fail' && req.method === 'POST') {
    fail = { openai: 0, langfuse: 0, ...(await readJson(req)) };
    return send(res, 200, { ok: true });
  }
  if (path === '/__openai' && req.method === 'PUT') {
    openai = { completions: [], embeddings: [], audio_transcriptions: [], costs: [], pageSize: 100, ...(await readJson(req)) };
    return send(res, 200, { ok: true });
  }
  if (path === '/__langfuse' && req.method === 'PUT') {
    langfuse = { rows: [], ...(await readJson(req)) };
    return send(res, 200, { ok: true });
  }

  // ── Langfuse ──
  if (path === '/api/public/otel/v1/traces' && req.method === 'POST') {
    await readBody(req);
    traces++;
    return send(res, 200, {});
  }
  if (path === '/api/public/v2/metrics' && req.method === 'GET') {
    let query = null;
    try {
      query = JSON.parse(url.searchParams.get('query') ?? '');
    } catch { /* reported below */ }
    calls.push({ service: 'langfuse', path, query });
    if (req.headers.authorization !== LANGFUSE_BASIC) return send(res, 401, { message: 'Invalid credentials.' });
    if (fail.langfuse > 0) {
      fail.langfuse--;
      return send(res, 503, { message: 'Service unavailable (mock).' });
    }
    if (!query?.view || !Array.isArray(query.metrics) || !query.fromTimestamp || !query.toTimestamp) return send(res, 400, { message: 'view, metrics, fromTimestamp and toTimestamp are required.' });
    return send(res, 200, { data: langfuse.rows });
  }

  // ── OpenAI organization API ──
  const match = path.match(/^\/v1\/organization\/(?:usage\/(completions|embeddings|audio_transcriptions)|(costs))$/);
  if (match && req.method === 'GET') {
    const kind = match[1] ?? match[2];
    const start = Number(url.searchParams.get('start_time'));
    const end = Number(url.searchParams.get('end_time'));
    calls.push({ service: 'openai', path, kind, start_time: start, end_time: end, group_by: url.searchParams.getAll('group_by[]'), project_ids: url.searchParams.getAll('project_ids[]'), page: url.searchParams.get('page') });
    if (req.headers.authorization !== `Bearer ${OPENAI_ADMIN_KEY}`) return send(res, 401, { error: { message: 'Incorrect API key provided.' } });
    if (fail.openai > 0) {
      fail.openai--;
      return send(res, 503, { error: { message: 'Service unavailable (mock).' } });
    }
    if (!Number.isFinite(start) || start <= 0) return send(res, 400, { error: { message: 'start_time is required.' } });
    // Results are served in pages of `pageSize`, like the real API when a day has many groups.
    const all = openai[kind] ?? [];
    const from = Number(url.searchParams.get('page')?.replace('page_', '') ?? 0);
    const results = all.slice(from, from + openai.pageSize).map((r) => ({ object: OBJECT[kind], ...r }));
    const more = from + openai.pageSize < all.length;
    return send(res, 200, {
      object: 'page',
      data: [{ object: 'bucket', start_time: start, end_time: end, results }],
      has_more: more,
      next_page: more ? `page_${from + openai.pageSize}` : null,
    });
  }

  send(res, 404, { error: { message: `The mock has no ${req.method} ${path}.` } });
}).listen(PORT, '0.0.0.0', () => console.log(`Fake OpenAI admin API and Langfuse listening on http://127.0.0.1:${PORT}`));
