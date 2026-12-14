/**
 * Unit tests for the RevenueCat webhook logic: who may call, which users an
 * event is about, how RevenueCat's answer becomes our row, and the
 * store → claim → handle → mark sequence.
 *
 * The database and RevenueCat's API are replaced by fakes; the real function
 * is tested against the local stack in scripts/test-entitlements.mjs.
 *
 * Run: npm run test:unit
 */
import { assert, assertEquals, assertRejects } from 'jsr:@std/assert@1';
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import {
  entitlementFrom,
  fetchSubscriber,
  handleEvent,
  inboxRow,
  parseEvent,
  type RevenueCatConfig,
  type RevenueCatEvent,
  revenueCatConfig,
  type SubscriberResponse,
  userIdsOf,
  verifyWebhook,
  verifyWebhookHeaders,
} from '../_shared/billing/revenuecat.ts';
import { readLimited } from '../_shared/billing/body.ts';

const USER = '0b9f6c2e-7d1a-4c3b-9e8f-1a2b3c4d5e6f';
const OTHER = '7c8d9e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f';
const NOW = Date.parse('2026-12-14T10:00:00Z');

// ─── Who is calling ──────────────────────────────────────────────────────

async function sign(secret: string, timestamp: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${timestamp}.${body}`)));
  return `t=${timestamp},v1=${Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

Deno.test('auth: with no secret configured every request is refused', async () => {
  assertEquals(await verifyWebhook(new Headers({ Authorization: 'anything' }), '{}', {}), 'not-configured');
});

Deno.test('auth: the Authorization header must equal the configured value exactly', async () => {
  const secrets = { authHeader: 'Bearer abc123' };
  assertEquals(await verifyWebhook(new Headers({ Authorization: 'Bearer abc123' }), '{}', secrets), 'ok');
  assertEquals(await verifyWebhook(new Headers({ Authorization: 'Bearer abc124' }), '{}', secrets), 'unauthorized');
  assertEquals(await verifyWebhook(new Headers({ Authorization: 'Bearer abc1234' }), '{}', secrets), 'unauthorized');
  assertEquals(await verifyWebhook(new Headers({ Authorization: 'Bearer abc12' }), '{}', secrets), 'unauthorized');
  assertEquals(await verifyWebhook(new Headers(), '{}', secrets), 'unauthorized');
});

Deno.test('auth: a valid signature over "<timestamp>.<raw body>" is accepted', async () => {
  const body = '{"api_version":"1.0","event":{"id":"E1","type":"RENEWAL"}}';
  const t = Math.floor(NOW / 1000);
  const headers = new Headers({ 'X-RevenueCat-Webhook-Signature': await sign('whsec_test', t, body) });
  assertEquals(await verifyWebhook(headers, body, { signingSecret: 'whsec_test' }, NOW), 'ok');
});

Deno.test('auth: a changed body, a wrong secret, an old timestamp or a missing signature are refused', async () => {
  const body = '{"event":{"id":"E1","type":"RENEWAL"}}';
  const t = Math.floor(NOW / 1000);
  const secrets = { signingSecret: 'whsec_test' };
  const good = await sign('whsec_test', t, body);
  assertEquals(await verifyWebhook(new Headers({ 'X-RevenueCat-Webhook-Signature': good }), body.replace('RENEWAL', 'INITIAL_PURCHASE'), secrets, NOW), 'unauthorized');
  assertEquals(await verifyWebhook(new Headers({ 'X-RevenueCat-Webhook-Signature': await sign('other', t, body) }), body, secrets, NOW), 'unauthorized');
  // The same valid request, replayed ten minutes later.
  assertEquals(await verifyWebhook(new Headers({ 'X-RevenueCat-Webhook-Signature': good }), body, secrets, NOW + 600_000), 'unauthorized');
  assertEquals(await verifyWebhook(new Headers(), body, secrets, NOW), 'unauthorized');
  assertEquals(await verifyWebhook(new Headers({ 'X-RevenueCat-Webhook-Signature': 'garbage' }), body, secrets, NOW), 'unauthorized');
});

Deno.test('auth: when both are configured, both must pass', async () => {
  const body = '{}';
  const t = Math.floor(NOW / 1000);
  const secrets = { authHeader: 'Bearer abc', signingSecret: 'whsec_test' };
  const signature = await sign('whsec_test', t, body);
  assertEquals(await verifyWebhook(new Headers({ Authorization: 'Bearer abc', 'X-RevenueCat-Webhook-Signature': signature }), body, secrets, NOW), 'ok');
  assertEquals(await verifyWebhook(new Headers({ Authorization: 'Bearer abc' }), body, secrets, NOW), 'unauthorized');
  assertEquals(await verifyWebhook(new Headers({ 'X-RevenueCat-Webhook-Signature': signature }), body, secrets, NOW), 'unauthorized');
});

// ─── The event ───────────────────────────────────────────────────────────

Deno.test('event: needs an id and a type; everything else is optional', () => {
  assertEquals(parseEvent({ api_version: '1.0', event: { id: 'E1', type: 'RENEWAL' } })?.id, 'E1');
  assertEquals(parseEvent({ event: { type: 'RENEWAL' } }), null);
  assertEquals(parseEvent({ event: { id: 'E1' } }), null);
  assertEquals(parseEvent({ id: 'E1', type: 'RENEWAL' }), null);
  assertEquals(parseEvent(null), null);
  assertEquals(parseEvent('text'), null);
});

Deno.test('event: our users are the UUIDs among app user id, first id, aliases and both sides of a transfer', () => {
  const anonymous = '$RCAnonymousID:8d6f0a3c1b2e4f5a9c7d6e5f4a3b2c1d';
  assertEquals(userIdsOf({ id: 'E', type: 'RENEWAL', app_user_id: USER, original_app_user_id: USER, aliases: [USER] }), [USER]);
  assertEquals(userIdsOf({ id: 'E', type: 'RENEWAL', app_user_id: anonymous, original_app_user_id: anonymous, aliases: [anonymous] }), []);
  assertEquals(userIdsOf({ id: 'E', type: 'RENEWAL', app_user_id: anonymous, aliases: [anonymous, USER.toUpperCase()] }), [USER]);
  assertEquals(userIdsOf({ id: 'E', type: 'TRANSFER', transferred_from: [USER], transferred_to: [OTHER, anonymous] }), [USER, OTHER]);
  assertEquals(userIdsOf({ id: 'E', type: 'TEST' }), []);
});

Deno.test('event: the inbox row keeps the event but not subscriber_attributes', () => {
  const row = inboxRow({ id: 'E1', type: 'RENEWAL', app_user_id: USER, environment: 'PRODUCTION', event_timestamp_ms: NOW, product_id: 'p', subscriber_attributes: { $email: { value: 'a@b.test' } } });
  assertEquals(row.event_id, 'E1');
  assertEquals(row.event_at, '2026-12-14T10:00:00.000Z');
  assertEquals((row.payload as Record<string, unknown>).product_id, 'p');
  assert(!('subscriber_attributes' in row.payload));
  // A TRANSFER has no app_user_id.
  assertEquals(inboxRow({ id: 'E2', type: 'TRANSFER' }).app_user_id, null);
});

// ─── RevenueCat's answer → our row ───────────────────────────────────────

function answer(entitlements: Record<string, unknown>, subscriptions: Record<string, unknown> = {}): SubscriberResponse {
  return { request_date: '2026-12-14T10:00:00Z', request_date_ms: NOW, subscriber: { entitlements, subscriptions } } as SubscriberResponse;
}
const SUB = { expires_date: '2027-01-14T10:00:00Z', period_type: 'normal', store: 'app_store', is_sandbox: false, unsubscribe_detected_at: null, billing_issues_detected_at: null, refunded_at: null };
const PRO = { expires_date: '2027-01-14T10:00:00Z', grace_period_expires_date: null, product_identifier: 'monthly', purchase_date: '2026-12-14T09:00:00Z' };

Deno.test('state: an active subscription', () => {
  const state = entitlementFrom(answer({ pro: PRO }, { monthly: SUB }), { allowSandbox: false });
  assertEquals(state, {
    syncedAt: '2026-12-14T10:00:00.000Z', hasEntitlement: true, entitlementId: 'pro', productId: 'monthly', store: 'app_store', sandbox: false,
    periodType: 'normal', purchasedAt: '2026-12-14T09:00:00.000Z', expiresAt: '2027-01-14T10:00:00.000Z', graceExpiresAt: null,
    unsubscribeDetectedAt: null, billingIssuesDetectedAt: null, refundedAt: null,
  });
});

Deno.test('state: no entitlement at all', () => {
  const state = entitlementFrom(answer({}), { allowSandbox: false });
  assertEquals(state.hasEntitlement, false);
  assertEquals(state.syncedAt, '2026-12-14T10:00:00.000Z');
  assertEquals(state.expiresAt, null);
});

Deno.test('state: an expired entitlement is stored with its dates; the database decides what is active', () => {
  const state = entitlementFrom(answer({ pro: { ...PRO, expires_date: '2026-11-01T00:00:00Z' } }, { monthly: { ...SUB, expires_date: '2026-11-01T00:00:00Z', unsubscribe_detected_at: '2026-10-20T00:00:00Z' } }), { allowSandbox: false });
  assertEquals(state.hasEntitlement, true);
  assertEquals(state.expiresAt, '2026-11-01T00:00:00.000Z');
  assertEquals(state.unsubscribeDetectedAt, '2026-10-20T00:00:00.000Z');
});

Deno.test('state: cancellation, billing issue with grace period and refund are carried over', () => {
  const state = entitlementFrom(
    answer(
      { pro: { ...PRO, grace_period_expires_date: '2027-01-20T10:00:00Z' } },
      { monthly: { ...SUB, billing_issues_detected_at: '2027-01-14T10:00:00Z', refunded_at: '2026-12-14T09:59:00Z' } },
    ),
    { allowSandbox: false },
  );
  assertEquals(state.graceExpiresAt, '2027-01-20T10:00:00.000Z');
  assertEquals(state.billingIssuesDetectedAt, '2027-01-14T10:00:00.000Z');
  assertEquals(state.refundedAt, '2026-12-14T09:59:00.000Z');
});

Deno.test('state: with several entitlements the one that lasts longest counts; lifetime beats any date', () => {
  const two = answer(
    { basic: { ...PRO, product_identifier: 'a', expires_date: '2027-01-01T00:00:00Z' }, pro: { ...PRO, product_identifier: 'b', expires_date: '2027-06-01T00:00:00Z' } },
    { a: SUB, b: SUB },
  );
  assertEquals(entitlementFrom(two, { allowSandbox: false }).entitlementId, 'pro');
  const withLifetime = answer({ pro: PRO, forever: { ...PRO, product_identifier: 'lifetime', expires_date: null } }, { monthly: SUB });
  const state = entitlementFrom(withLifetime, { allowSandbox: false });
  assertEquals(state.entitlementId, 'forever');
  assertEquals(state.expiresAt, null);
  assertEquals(state.hasEntitlement, true);
});

Deno.test('state: only the configured entitlement counts, if one is configured', () => {
  const response = answer({ other: PRO }, { monthly: SUB });
  assertEquals(entitlementFrom(response, { allowSandbox: false, entitlementId: 'pro' }).hasEntitlement, false);
  assertEquals(entitlementFrom(response, { allowSandbox: false, entitlementId: 'other' }).hasEntitlement, true);
});

Deno.test('state: a sandbox purchase counts only when sandbox is allowed', () => {
  const response = answer({ pro: PRO }, { monthly: { ...SUB, is_sandbox: true } });
  assertEquals(entitlementFrom(response, { allowSandbox: false }).hasEntitlement, false);
  const allowed = entitlementFrom(response, { allowSandbox: true });
  assertEquals(allowed.hasEntitlement, true);
  assertEquals(allowed.sandbox, true);
});

Deno.test('state: a one-time purchase (lifetime) is checked for sandbox too', () => {
  const LIFETIME = { expires_date: null, product_identifier: 'lifetime', purchase_date: '2026-12-01T09:00:00Z' };
  const bought = (is_sandbox: boolean) => ({
    request_date: '2026-12-14T10:00:00Z', request_date_ms: NOW,
    subscriber: { entitlements: { pro: LIFETIME }, subscriptions: {}, non_subscriptions: { lifetime: [{ id: 'a1', is_sandbox, purchase_date: '2026-12-01T09:00:00Z', store: 'app_store' }] } },
  }) as SubscriberResponse;
  const real = entitlementFrom(bought(false), { allowSandbox: false });
  assertEquals([real.hasEntitlement, real.expiresAt, real.store, real.sandbox], [true, null, 'app_store', false]);
  // The same from a test build: no access in production.
  assertEquals(entitlementFrom(bought(true), { allowSandbox: false }).hasEntitlement, false);
  assertEquals(entitlementFrom(bought(true), { allowSandbox: true }).sandbox, true);
});

Deno.test('auth: what the headers alone can tell, before the body is read', () => {
  const headers = (h: Record<string, string>) => new Headers(h);
  assertEquals(verifyWebhookHeaders(headers({}), {}), 'not-configured');
  assertEquals(verifyWebhookHeaders(headers({}), { authHeader: 'Bearer s' }), 'unauthorized');
  assertEquals(verifyWebhookHeaders(headers({ Authorization: 'Bearer x' }), { authHeader: 'Bearer s' }), 'unauthorized');
  assertEquals(verifyWebhookHeaders(headers({ Authorization: 'Bearer s' }), { authHeader: 'Bearer s' }), 'ok');
  assertEquals(verifyWebhookHeaders(headers({ Authorization: 'Bearer s' }), { authHeader: 'Bearer s', signingSecret: 'k' }), 'unauthorized');
  assertEquals(verifyWebhookHeaders(headers({ 'X-RevenueCat-Webhook-Signature': 't=1,v1=ab' }), { signingSecret: 'k' }), 'ok'); // the value is checked with the body
});

Deno.test('body: a request body is read only up to the limit', async () => {
  const request = (body: BodyInit, headers: Record<string, string> = {}) => new Request('http://local/', { method: 'POST', body, headers });
  assertEquals(await readLimited(request('{"a":1}'), 100), '{"a":1}');
  assertEquals(await readLimited(request('x'.repeat(101)), 100), null);
  assertEquals(await readLimited(request('ä'.repeat(60)), 100), null); // bytes, not characters
  // A stream without a declared length is stopped as soon as it is too long.
  let pulled = 0;
  const endless = new ReadableStream<Uint8Array>({ pull(controller) { pulled++; controller.enqueue(new Uint8Array(64)); } });
  assertEquals(await readLimited(request(endless), 1000), null);
  assert(pulled < 40, `read ${pulled} chunks`);
  assertEquals(await readLimited(new Request('http://local/', { method: 'POST' }), 100), '');
});

// ─── The lookup ──────────────────────────────────────────────────────────

const config = (fetchFn: typeof fetch): RevenueCatConfig => ({ apiKey: 'sk_test', apiUrl: 'https://rc.test/v1/', allowSandbox: false, fetch: fetchFn });

Deno.test('lookup: GET /subscribers/{id} with the key as Bearer token; the id is URL-encoded', async () => {
  const seen: { url: string; auth: string | null }[] = [];
  const fake = ((url: string, init: RequestInit) => {
    seen.push({ url, auth: new Headers(init.headers).get('Authorization') });
    return Promise.resolve(Response.json(answer({})));
  }) as unknown as typeof fetch;
  await fetchSubscriber('a b/c', config(fake));
  assertEquals(seen, [{ url: 'https://rc.test/v1/subscribers/a%20b%2Fc', auth: 'Bearer sk_test' }]);
});

Deno.test('lookup: 201 (customer just created) is fine; an error status or an odd body throws', async () => {
  const respond = (res: () => Response) => config((() => Promise.resolve(res())) as unknown as typeof fetch);
  await fetchSubscriber(USER, respond(() => Response.json(answer({}), { status: 201 })));
  await assertRejects(() => fetchSubscriber(USER, respond(() => Response.json({ code: 7225 }, { status: 401 }))), Error, 'HTTP 401');
  await assertRejects(() => fetchSubscriber(USER, respond(() => Response.json({ message: 'down' }, { status: 503 }))), Error, 'HTTP 503');
  await assertRejects(() => fetchSubscriber(USER, respond(() => Response.json({ hello: 'world' }))), Error, 'unexpected');
});

Deno.test('config: no API key means no config; defaults are production-only and the public API', () => {
  assertEquals(revenueCatConfig(() => undefined), null);
  const env: Record<string, string> = { REVENUECAT_API_KEY: 'sk_x' };
  assertEquals(revenueCatConfig((name) => env[name]), { apiKey: 'sk_x', apiUrl: 'https://api.revenuecat.com/v1', entitlementId: undefined, allowSandbox: false });
  env.REVENUECAT_ALLOW_SANDBOX = 'true';
  env.REVENUECAT_ENTITLEMENT_ID = 'pro';
  const custom = revenueCatConfig((name) => env[name])!;
  assertEquals([custom.allowSandbox, custom.entitlementId], [true, 'pro']);
});

// ─── Store → claim → handle → mark ───────────────────────────────────────

/** A fake database: one inbox, the calls to apply_entitlement, and which accounts exist. */
function fakeDb(options: { accounts?: string[]; failInsert?: boolean } = {}) {
  const inbox = new Map<string, { status: string; attempts: number; note: string | null }>();
  const applied: Record<string, unknown>[] = [];
  const admin = {
    from: () => ({
      upsert: (row: { event_id: string }) => {
        if (options.failInsert) return Promise.resolve({ error: { message: 'db down' } });
        if (!inbox.has(row.event_id)) inbox.set(row.event_id, { status: 'received', attempts: 0, note: null });
        return Promise.resolve({ error: null });
      },
      update: (values: { status: string; note?: string | null }) => ({
        eq: (_column: string, id: string) => {
          Object.assign(inbox.get(id)!, values);
          return Promise.resolve({ error: null });
        },
      }),
      select: () => ({ eq: (_column: string, id: string) => ({ maybeSingle: () => Promise.resolve({ data: inbox.get(id) ?? null }) }) }),
    }),
    rpc: (name: string, params: Record<string, unknown>) => {
      if (name === 'revenuecat_claim_event') {
        const row = inbox.get(params.p_event_id as string)!;
        if (row.status !== 'received' && row.status !== 'failed') return Promise.resolve({ data: false, error: null });
        row.status = 'processing';
        row.attempts++;
        return Promise.resolve({ data: true, error: null });
      }
      if (name === 'existing_user_ids') return Promise.resolve({ data: (params.p_ids as string[]).filter((id) => (options.accounts ?? [USER, OTHER]).includes(id)), error: null });
      if (name === 'apply_entitlement') {
        applied.push(params);
        return Promise.resolve({ data: true, error: null });
      }
      return Promise.resolve({ data: null, error: { message: `unexpected rpc ${name}` } });
    },
  } as unknown as SupabaseClient;
  return { admin, inbox, applied };
}

function fakeRevenueCat(response: () => Response = () => Response.json(answer({ pro: PRO }, { monthly: SUB }))) {
  const lookups: string[] = [];
  const cfg = config(((url: string) => {
    lookups.push(decodeURIComponent(url.split('/subscribers/')[1]));
    return Promise.resolve(response());
  }) as unknown as typeof fetch);
  return { cfg, lookups };
}

const event = (fields: Partial<RevenueCatEvent> = {}): RevenueCatEvent => ({ id: 'EVT-1', type: 'INITIAL_PURCHASE', app_user_id: USER, original_app_user_id: USER, aliases: [USER], ...fields });

Deno.test('handle: a new event is stored, the user looked up, the state applied, the event marked processed', async () => {
  const db = fakeDb();
  const rc = fakeRevenueCat();
  const result = await handleEvent(db.admin, rc.cfg, event());
  assertEquals(result, { http: 200, body: { ok: true, status: 'processed', users: 1 } });
  assertEquals(rc.lookups, [USER]);
  assertEquals(db.applied.length, 1);
  assertEquals([db.applied[0].p_user_id, db.applied[0].p_has_entitlement, db.applied[0].p_expires_at, db.applied[0].p_event_id], [USER, true, '2027-01-14T10:00:00.000Z', 'EVT-1']);
  assertEquals(db.inbox.get('EVT-1')!.status, 'processed');
});

Deno.test('handle: the same event again does nothing and answers 200', async () => {
  const db = fakeDb();
  const rc = fakeRevenueCat();
  await handleEvent(db.admin, rc.cfg, event());
  const again = await handleEvent(db.admin, rc.cfg, event());
  assertEquals(again, { http: 200, body: { ok: true, duplicate: true, status: 'processed' } });
  assertEquals(rc.lookups.length, 1);
  assertEquals(db.applied.length, 1);
  assertEquals(db.inbox.get('EVT-1')!.attempts, 1);
});

Deno.test('handle: an event that another delivery is handling right now answers 409, so RevenueCat comes back', async () => {
  const db = fakeDb();
  db.inbox.set('EVT-1', { status: 'processing', attempts: 1, note: null });
  const result = await handleEvent(db.admin, fakeRevenueCat().cfg, event());
  assertEquals(result.http, 409);
  assertEquals(db.applied.length, 0);
});

Deno.test('handle: if RevenueCat cannot be reached the event is marked failed and answered 500; the retry succeeds', async () => {
  const db = fakeDb();
  let down = true;
  const rc = fakeRevenueCat(() => (down ? Response.json({}, { status: 503 }) : Response.json(answer({ pro: PRO }, { monthly: SUB }))));
  const first = await handleEvent(db.admin, rc.cfg, event());
  assertEquals(first.http, 500);
  assertEquals(db.inbox.get('EVT-1')!.status, 'failed');
  assert(db.inbox.get('EVT-1')!.note!.includes('503'));
  assertEquals(db.applied.length, 0);
  down = false;
  const second = await handleEvent(db.admin, rc.cfg, event());
  assertEquals(second.http, 200);
  assertEquals(db.inbox.get('EVT-1')!.status, 'processed');
  assertEquals(db.inbox.get('EVT-1')!.attempts, 2);
});

Deno.test('handle: if the event cannot even be stored the answer is 500 and nothing else happens', async () => {
  const db = fakeDb({ failInsert: true });
  const rc = fakeRevenueCat();
  assertEquals((await handleEvent(db.admin, rc.cfg, event())).http, 500);
  assertEquals(rc.lookups.length, 0);
});

Deno.test('handle: without an API key a real event fails (and is retried later); a TEST event still works', async () => {
  const db = fakeDb();
  assertEquals((await handleEvent(db.admin, null, event())).http, 500);
  assertEquals(db.inbox.get('EVT-1')!.status, 'failed');
  assertEquals(await handleEvent(db.admin, null, event({ id: 'EVT-T', type: 'TEST' })), { http: 200, body: { ok: true, status: 'ignored', users: 0 } });
});

Deno.test('handle: an unknown event type is treated like any other: the user is synced', async () => {
  const db = fakeDb();
  const rc = fakeRevenueCat();
  const result = await handleEvent(db.admin, rc.cfg, event({ type: 'A_TYPE_FROM_THE_FUTURE' }));
  assertEquals(result.body.status, 'processed');
  assertEquals(rc.lookups, [USER]);
});

Deno.test('handle: a TRANSFER syncs both accounts; ids without an account are skipped', async () => {
  const db = fakeDb({ accounts: [USER, OTHER] });
  const rc = fakeRevenueCat();
  const ghost = '11111111-2222-4333-8444-555555555555';
  const result = await handleEvent(db.admin, rc.cfg, { id: 'EVT-2', type: 'TRANSFER', transferred_from: [USER, ghost], transferred_to: [OTHER] });
  assertEquals(result.body, { ok: true, status: 'processed', users: 2 });
  assertEquals(rc.lookups, [USER, OTHER]);
});

Deno.test('handle: an event for RevenueCat\'s anonymous id, or for an id without an account, is stored and ignored', async () => {
  const db = fakeDb({ accounts: [] });
  const rc = fakeRevenueCat();
  const anonymous = await handleEvent(db.admin, rc.cfg, event({ id: 'EVT-3', app_user_id: '$RCAnonymousID:abc', original_app_user_id: '$RCAnonymousID:abc', aliases: ['$RCAnonymousID:abc'] }));
  assertEquals(anonymous.body.status, 'ignored');
  const unknown = await handleEvent(db.admin, rc.cfg, event({ id: 'EVT-4' }));
  assertEquals(unknown.body.status, 'ignored');
  assertEquals(rc.lookups.length, 0);
  assertEquals([db.inbox.get('EVT-3')!.status, db.inbox.get('EVT-4')!.status], ['ignored', 'ignored']);
});
