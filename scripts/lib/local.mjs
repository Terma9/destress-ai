/**
 * Shared helpers for the money-layer tests. They run against the LOCAL
 * Supabase stack only and refuse any other address, so a test can never
 * touch the real project or its data.
 *
 * Setup once:   npx supabase start && npm run stack:env
 * For tests that call Edge Functions:  npm run mocks  and  npm run functions:mock
 */
import { execFileSync } from 'node:child_process';

export const URL = process.env.EXPO_PUBLIC_SUPABASE_URL;
export const KEY = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
export const SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY;
export const MOCK = `http://127.0.0.1:${process.env.MOCK_OPENAI_PORT ?? 54399}`;

if (!URL || !KEY || !SERVICE) {
  console.error('Missing local stack config. Run: npx supabase start && npm run stack:env');
  process.exit(1);
}
if (!/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(URL)) {
  console.error(`These tests only run against the local stack, not ${URL}.`);
  process.exit(1);
}

// ─── Reporting ───────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

export function section(title) {
  console.log(`\n${title}`);
}

export function check(label, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail !== '' ? `  (${detail})` : ''}`);
  ok ? passed++ : failed++;
  return ok;
}

export function finish() {
  console.log(`\n${passed}/${passed + failed} checks passed`);
  process.exit(failed === 0 ? 0 : 1);
}

// ─── HTTP ────────────────────────────────────────────────────────────────

/**
 * fetch, tried once more if the connection was dropped before an answer came.
 * The local gateway now and then closes a kept-alive connection at the very
 * moment it is reused, mostly when a suite sends 100+ requests at once.
 */
async function send(url, init) {
  try {
    return await fetch(url, init);
  } catch (err) {
    if (!['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE'].includes(err?.cause?.code)) throw err;
    return await fetch(url, init);
  }
}

async function parse(res) {
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

/** A request as an app user (or as nobody, without a token): exactly what a client can do. */
export async function asUser(token, method, path, body, prefer) {
  const headers = { apikey: KEY, 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (prefer) headers.Prefer = prefer;
  return parse(await send(`${URL}/rest/v1/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }));
}

/** A request with the server-only service role, like the Edge Functions' billing code. */
export async function asServer(method, path, body, prefer = 'return=representation') {
  const headers = { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, 'Content-Type': 'application/json', Prefer: prefer };
  return parse(await send(`${URL}/rest/v1/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }));
}

/** Calls a database function with the service role. Throws on an error, so tests stay short. */
export async function rpc(name, args = {}) {
  const { status, data } = await asServer('POST', `rpc/${name}`, args);
  if (status >= 300) throw new Error(`${name} failed: HTTP ${status} ${JSON.stringify(data)}`);
  return data;
}

/** Calls an Edge Function as a user. Returns { status, text, json }. */
export async function fn(token, name, body, options = {}) {
  const res = await fetch(`${URL}/functions/v1/${name}${options.query ?? ''}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': options.contentType ?? 'application/json', ...(options.headers ?? {}) },
    body: options.raw ?? JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* a streamed plain-text reply */
  }
  return { status: res.status, text, json };
}

// ─── Users ───────────────────────────────────────────────────────────────

/** A fresh anonymous user, like the app creates on first start. (Rate-limited: 30 per hour.) */
export async function signUp() {
  const res = await send(`${URL}/auth/v1/signup`, { method: 'POST', headers: { apikey: KEY, 'Content-Type': 'application/json' }, body: '{}' });
  const data = await res.json();
  if (!data.access_token) throw new Error(`Anonymous sign-in failed: ${JSON.stringify(data)}`);
  return { token: data.access_token, id: data.user.id };
}

/** A user created by the server, without a login: for tests that need many accounts. */
export async function createUser() {
  const email = `test-${crypto.randomUUID()}@example.test`;
  const res = await send(`${URL}/auth/v1/admin/users`, {
    method: 'POST',
    headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, email_confirm: true }),
  });
  const data = await res.json();
  if (!data.id) throw new Error(`Creating a user failed: ${JSON.stringify(data)}`);
  return { id: data.id };
}

export async function deleteUser(id) {
  await send(`${URL}/auth/v1/admin/users/${id}`, { method: 'DELETE', headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` } });
}

// ─── The database, directly ──────────────────────────────────────────────

/**
 * Runs SQL as the database owner inside the local database container. Only
 * for what can't be tested through the API, e.g. that a trigger also stops
 * the owner. Returns the output as text; throws if the statement fails.
 */
export function psql(sql) {
  return execFileSync('docker', ['exec', '-i', 'supabase_db_destress-ai', 'psql', '-U', 'postgres', '-d', 'postgres', '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/** True if the statement is rejected; `pattern` must appear in the error. */
export function psqlFails(sql, pattern) {
  try {
    psql(sql);
    return false;
  } catch (err) {
    return pattern.test(String(err.stderr ?? err.message));
  }
}

// ─── The fake OpenAI ─────────────────────────────────────────────────────

export const mock = {
  async reset() {
    await send(`${MOCK}/__reset`, { method: 'POST' });
  },
  async calls() {
    return (await (await send(`${MOCK}/__calls`)).json()).calls;
  },
  /** Stops the test early with instructions when the functions aren't wired to the mock. */
  async require() {
    try {
      await this.reset();
    } catch {
      console.error('The fake OpenAI is not running. Start it: npm run mocks');
      process.exit(1);
    }
  },
};

/** Polls until `probe` returns something truthy: cost rows are written in the background. */
export async function waitFor(probe, { timeout = 8000, every = 150 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > end) return value;
    await new Promise((resolve) => setTimeout(resolve, every));
  }
}

/** The cost-log rows of one user, oldest first. */
export async function usageOf(userId) {
  return (await asServer('GET', `ai_usage?user_id=eq.${userId}&order=id.asc`)).data ?? [];
}
