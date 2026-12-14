/**
 * A fake RevenueCat REST API for local tests: answers
 * GET /v1/subscribers/{app_user_id} in the documented shape
 * (https://www.revenuecat.com/docs/api-v1/customers), with whatever state a
 * test has set for that user. No real RevenueCat account or key is involved.
 *
 * The Edge Functions reach it through REVENUECAT_API_URL
 * (supabase/functions/.env.mock). Start it with `npm run mocks`.
 *
 * Test controls (not part of RevenueCat's API):
 *   PUT  /__subscriber/{id}   body = the `subscriber` object to serve for this user
 *   POST /__fail              body { times: n }: the next n lookups answer HTTP 503
 *   POST /__clock             body { now: ISO } or {}: fixes or frees `request_date`
 *   GET  /__calls             the lookups made so far
 *   POST /__reset             forgets calls and failures (states stay)
 */
import { createServer } from 'node:http';

const PORT = Number(process.env.MOCK_REVENUECAT_PORT ?? 54398);
const API_KEY = 'sk_mock';

const subscribers = new Map();
let calls = [];
let failures = 0;
let fixedNow = null;

const readBody = (req) =>
  new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        resolve({});
      }
    });
  });

const send = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

const emptySubscriber = (id) => ({
  entitlements: {},
  subscriptions: {},
  non_subscriptions: {},
  first_seen: new Date().toISOString(),
  last_seen: new Date().toISOString(),
  management_url: null,
  original_app_user_id: id,
  original_application_version: null,
  original_purchase_date: null,
});

export const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const path = url.pathname;

  if (path === '/__calls') return send(res, 200, { calls });
  if (path === '/__reset' && req.method === 'POST') {
    calls = [];
    failures = 0;
    return send(res, 200, { ok: true });
  }
  if (path === '/__fail' && req.method === 'POST') {
    failures = Number((await readBody(req)).times ?? 1);
    return send(res, 200, { ok: true });
  }
  if (path === '/__clock' && req.method === 'POST') {
    fixedNow = (await readBody(req)).now ?? null;
    return send(res, 200, { ok: true });
  }
  if (path.startsWith('/__subscriber/') && req.method === 'PUT') {
    subscribers.set(decodeURIComponent(path.slice('/__subscriber/'.length)), await readBody(req));
    return send(res, 200, { ok: true });
  }

  const match = path.match(/^\/v1\/subscribers\/([^/]+)$/);
  if (match && req.method === 'GET') {
    const id = decodeURIComponent(match[1]);
    calls.push({ path: '/v1/subscribers', id });
    if (req.headers.authorization !== `Bearer ${API_KEY}`) return send(res, 401, { code: 7225, message: 'Invalid API Key.' });
    if (failures > 0) {
      failures--;
      return send(res, 503, { code: 7000, message: 'Service unavailable (mock).' });
    }
    const now = fixedNow ? new Date(fixedNow) : new Date();
    const known = subscribers.get(id);
    // Like the real endpoint ("Get or Create Customer"): an unknown id is created, 201, with no purchases.
    return send(res, known ? 200 : 201, {
      request_date: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
      request_date_ms: now.getTime(),
      subscriber: { ...emptySubscriber(id), ...(known ?? {}) },
    });
  }

  send(res, 404, { code: 7259, message: `No mock for ${req.method} ${path}` });
});

server.listen(PORT, () => console.log(`Fake RevenueCat listening on http://127.0.0.1:${PORT}/v1`));
