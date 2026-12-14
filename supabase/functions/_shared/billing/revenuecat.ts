/**
 * RevenueCat: webhook events in, the user's subscription state out.
 *
 * RevenueCat handles the payment with the stores. We only consume its
 * webhooks and keep one row per user in `entitlements`.
 *
 * The idea in three lines:
 *   1. Store every event once (inbox table, primary key = event id).
 *   2. Don't trust an event's content or its order: an event only says "this
 *      user changed". Ask RevenueCat for the user's current state.
 *   3. Store that state only if it is newer than what we have.
 * RevenueCat recommends exactly this: "we recommend calling the
 * GET /subscribers REST API endpoint after receiving any webhook".
 *
 * Formats verified on 2026-12-14 against RevenueCat's documentation:
 *   webhooks    https://www.revenuecat.com/docs/integrations/webhooks
 *   event types https://www.revenuecat.com/docs/integrations/webhooks/event-types-and-fields
 *   subscribers https://www.revenuecat.com/docs/api-v1/customers
 *   user ids    https://www.revenuecat.com/docs/customers/user-ids
 *
 * Secrets:
 *   REVENUECAT_WEBHOOK_AUTH     the Authorization header value set in RevenueCat's dashboard
 *   REVENUECAT_WEBHOOK_SECRET   the signing secret, if webhook signing is switched on (stronger)
 *   REVENUECAT_API_KEY          secret API key (sk_…) for GET /subscribers
 *   REVENUECAT_API_URL          optional, default https://api.revenuecat.com/v1 (tests point it at a mock)
 *   REVENUECAT_ENTITLEMENT_ID   optional: only this entitlement counts (default: any)
 *   REVENUECAT_ALLOW_SANDBOX    "true" to accept sandbox purchases (test builds); default: production only
 */
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { sameString } from './secret.ts';

// ─── Who is calling ──────────────────────────────────────────────────────

export type WebhookSecrets = { authHeader?: string; signingSecret?: string };

const encoder = new TextEncoder();

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
  return Array.from(signature, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** How old a signed request may be. RevenueCat suggests five minutes. */
const SIGNATURE_TOLERANCE_S = 300;

/**
 * Is this request really from RevenueCat? Every configured check must pass.
 * With nothing configured the answer is "not-configured": a money endpoint
 * never accepts unauthenticated requests.
 *
 *   Authorization header: must equal the value set in the dashboard.
 *   Signature: `X-RevenueCat-Webhook-Signature: t=<unix seconds>,v1=<hex>`,
 *     where v1 = HMAC-SHA256("<t>.<raw body>") with the signing secret.
 */
export async function verifyWebhook(headers: Headers, rawBody: string, secrets: WebhookSecrets, now = Date.now()): Promise<'ok' | 'unauthorized' | 'not-configured'> {
  const early = verifyWebhookHeaders(headers, secrets);
  if (early !== 'ok') return early;

  if (secrets.signingSecret) {
    const parts = Object.fromEntries((headers.get('X-RevenueCat-Webhook-Signature') ?? '').split(',').map((p) => p.trim().split('=') as [string, string]));
    const timestamp = Number(parts.t);
    if (!parts.v1 || !Number.isFinite(timestamp)) return 'unauthorized';
    if (Math.abs(now / 1000 - timestamp) > SIGNATURE_TOLERANCE_S) return 'unauthorized'; // a replayed old request
    if (!sameString(parts.v1.toLowerCase(), await hmacHex(secrets.signingSecret, `${parts.t}.${rawBody}`))) return 'unauthorized';
  }
  return 'ok';
}

/**
 * The part of the check that needs no body, so a caller without the secret
 * is turned away before anything of their request is read.
 */
export function verifyWebhookHeaders(headers: Headers, secrets: WebhookSecrets): 'ok' | 'unauthorized' | 'not-configured' {
  if (!secrets.authHeader && !secrets.signingSecret) return 'not-configured';
  if (secrets.authHeader && !sameString(headers.get('Authorization') ?? '', secrets.authHeader)) return 'unauthorized';
  if (secrets.signingSecret && !headers.get('X-RevenueCat-Webhook-Signature')) return 'unauthorized';
  return 'ok';
}

// ─── The event ───────────────────────────────────────────────────────────

/** The fields we read. Everything else in the event is kept in the inbox, unread. */
export type RevenueCatEvent = {
  id: string;
  type: string;
  app_user_id?: string | null;
  original_app_user_id?: string | null;
  aliases?: string[] | null;
  transferred_from?: string[] | null;
  transferred_to?: string[] | null;
  environment?: string | null;
  event_timestamp_ms?: number | null;
  [key: string]: unknown;
};

/** `{ api_version: "1.0", event: { id, type, … } }` → the event, or null if it isn't one. */
export function parseEvent(body: unknown): RevenueCatEvent | null {
  const event = (body as { event?: unknown } | null)?.event;
  if (!event || typeof event !== 'object') return null;
  const { id, type } = event as Record<string, unknown>;
  if (typeof id !== 'string' || !id || typeof type !== 'string' || !type) return null;
  return event as RevenueCatEvent;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The Supabase user ids an event is about. The app configures RevenueCat
 * with the Supabase user id as app user id, so those are the UUIDs among:
 * the current id, the first id, all aliases, and for a TRANSFER both sides
 * (one loses the subscription, the other gains it). RevenueCat's own
 * anonymous ids ("$RCAnonymousID:…") are not accounts of ours and are skipped.
 */
export function userIdsOf(event: RevenueCatEvent): string[] {
  const ids = [event.app_user_id, event.original_app_user_id, ...(event.aliases ?? []), ...(event.transferred_from ?? []), ...(event.transferred_to ?? [])];
  return [...new Set(ids.filter((id): id is string => typeof id === 'string' && UUID.test(id)).map((id) => id.toLowerCase()))];
}

// ─── The user's current state, from RevenueCat ───────────────────────────

export type RevenueCatConfig = { apiKey: string; apiUrl: string; entitlementId?: string; allowSandbox: boolean; fetch?: typeof fetch };

type SubscriberEntitlement = { expires_date: string | null; grace_period_expires_date?: string | null; product_identifier: string; purchase_date?: string | null };
type SubscriberSubscription = {
  expires_date?: string | null;
  period_type?: string | null;
  store?: string | null;
  is_sandbox?: boolean | null;
  unsubscribe_detected_at?: string | null;
  billing_issues_detected_at?: string | null;
  grace_period_expires_date?: string | null;
  refunded_at?: string | null;
};
export type SubscriberResponse = {
  request_date: string;
  request_date_ms?: number;
  subscriber: {
    entitlements?: Record<string, SubscriberEntitlement>;
    subscriptions?: Record<string, SubscriberSubscription>;
    /** One-time purchases: per product, one record per purchase. */
    non_subscriptions?: Record<string, { id?: string; is_sandbox?: boolean | null; store?: string | null; purchase_date?: string | null }[]>;
  };
};

/** What we store per user. Dates are ISO strings; null expires_at with hasEntitlement = lifetime. */
export type EntitlementState = {
  syncedAt: string;
  hasEntitlement: boolean;
  entitlementId: string | null;
  productId: string | null;
  store: string | null;
  sandbox: boolean;
  periodType: string | null;
  purchasedAt: string | null;
  expiresAt: string | null;
  graceExpiresAt: string | null;
  unsubscribeDetectedAt: string | null;
  billingIssuesDetectedAt: string | null;
  refundedAt: string | null;
};

const time = (value: string | null | undefined) => (value ? Date.parse(value) : null);
/** When access through this entitlement ends: the paid period or the grace period, whichever is later. Null = never. */
const accessEnd = (e: SubscriberEntitlement) => (e.expires_date === null ? null : Math.max(time(e.expires_date) ?? 0, time(e.grace_period_expires_date) ?? 0));

/**
 * RevenueCat's answer → our row. The answer lists expired entitlements too,
 * so nothing here decides "active or not": we store the dates, and the
 * database compares them with the clock whenever it is asked.
 * If the user has several entitlements, the one that lasts longest counts.
 * A sandbox purchase (a test build) counts only if allowed. Whether it was
 * one is on the purchase behind the entitlement: a subscription, or a
 * one-time purchase (`non_subscriptions`, e.g. a lifetime product).
 */
export function entitlementFrom(response: SubscriberResponse, options: { entitlementId?: string; allowSandbox: boolean }): EntitlementState {
  const syncedAt = new Date(response.request_date_ms ?? response.request_date).toISOString();
  const none: EntitlementState = {
    syncedAt, hasEntitlement: false, entitlementId: null, productId: null, store: null, sandbox: false, periodType: null,
    purchasedAt: null, expiresAt: null, graceExpiresAt: null, unsubscribeDetectedAt: null, billingIssuesDetectedAt: null, refundedAt: null,
  };
  const subscriptions = response.subscriber?.subscriptions ?? {};
  const oneTime = response.subscriber?.non_subscriptions ?? {};
  const candidates = Object.entries(response.subscriber?.entitlements ?? {})
    .filter(([id]) => !options.entitlementId || id === options.entitlementId)
    .map(([id, entitlement]) => {
      const subscription: SubscriberSubscription | undefined = subscriptions[entitlement.product_identifier];
      // The one-time purchase that granted it: the latest of that product.
      const purchase = [...(oneTime[entitlement.product_identifier] ?? [])].sort((a, b) => (time(b.purchase_date) ?? 0) - (time(a.purchase_date) ?? 0))[0];
      return { id, entitlement, subscription: subscription ?? (purchase ? { store: purchase.store, is_sandbox: purchase.is_sandbox } : {}) };
    })
    .filter(({ subscription }) => options.allowSandbox || subscription.is_sandbox !== true)
    // Lifetime first, then the latest end.
    .sort((a, b) => (accessEnd(b.entitlement) ?? Infinity) - (accessEnd(a.entitlement) ?? Infinity));
  const best = candidates[0];
  if (!best) return none;
  const { id, entitlement, subscription } = best;
  const iso = (value: string | null | undefined) => (value ? new Date(value).toISOString() : null);
  return {
    syncedAt,
    hasEntitlement: true,
    entitlementId: id,
    productId: entitlement.product_identifier,
    store: subscription.store ?? null,
    sandbox: subscription.is_sandbox === true,
    periodType: subscription.period_type ?? null,
    purchasedAt: iso(entitlement.purchase_date),
    expiresAt: iso(entitlement.expires_date),
    graceExpiresAt: iso(entitlement.grace_period_expires_date ?? subscription.grace_period_expires_date),
    unsubscribeDetectedAt: iso(subscription.unsubscribe_detected_at),
    billingIssuesDetectedAt: iso(subscription.billing_issues_detected_at),
    refundedAt: iso(subscription.refunded_at),
  };
}

/** GET /v1/subscribers/{app_user_id}. Throws if RevenueCat can't be reached or refuses. */
export async function fetchSubscriber(appUserId: string, config: RevenueCatConfig): Promise<SubscriberResponse> {
  const res = await (config.fetch ?? fetch)(`${config.apiUrl.replace(/\/$/, '')}/subscribers/${encodeURIComponent(appUserId)}`, {
    headers: { Authorization: `Bearer ${config.apiKey}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  // 200 = known customer, 201 = RevenueCat created the customer just now (no purchases).
  if (res.status !== 200 && res.status !== 201) {
    await res.body?.cancel();
    throw new Error(`RevenueCat answered HTTP ${res.status} for a subscriber lookup`);
  }
  const body = (await res.json()) as SubscriberResponse;
  if (!body?.request_date || !body.subscriber) throw new Error('RevenueCat sent an unexpected subscriber response');
  return body;
}

export function revenueCatConfig(env: (name: string) => string | undefined = (name) => Deno.env.get(name)): RevenueCatConfig | null {
  const apiKey = env('REVENUECAT_API_KEY');
  if (!apiKey) return null;
  return {
    apiKey,
    apiUrl: env('REVENUECAT_API_URL') || 'https://api.revenuecat.com/v1',
    entitlementId: env('REVENUECAT_ENTITLEMENT_ID') || undefined,
    allowSandbox: env('REVENUECAT_ALLOW_SANDBOX') === 'true',
  };
}

/**
 * Reads one user's state from RevenueCat and stores it (if newer than what
 * we have). Returns whether it was stored. Used by the webhook and by the
 * daily job (recheckLapsed below).
 */
export async function syncUser(admin: SupabaseClient, config: RevenueCatConfig, userId: string, eventId: string | null): Promise<{ stored: boolean; state: EntitlementState }> {
  const state = entitlementFrom(await fetchSubscriber(userId, config), config);
  const { data, error } = await admin.rpc('apply_entitlement', {
    p_user_id: userId,
    p_synced_at: state.syncedAt,
    p_has_entitlement: state.hasEntitlement,
    p_entitlement_id: state.entitlementId,
    p_product_id: state.productId,
    p_store: state.store,
    p_sandbox: state.sandbox,
    p_period_type: state.periodType,
    p_purchased_at: state.purchasedAt,
    p_expires_at: state.expiresAt,
    p_grace_expires_at: state.graceExpiresAt,
    p_unsubscribe_detected_at: state.unsubscribeDetectedAt,
    p_billing_issues_detected_at: state.billingIssuesDetectedAt,
    p_refunded_at: state.refundedAt,
    p_event_id: eventId,
  });
  if (error) throw new Error(`apply_entitlement failed: ${error.message}`);
  return { stored: data === true, state };
}

// ─── Handling one event from the inbox ───────────────────────────────────

export type Outcome = { status: 'processed' | 'ignored'; note: string | null; users: number };

/**
 * Handles an event that is already stored and claimed. Throws on failure;
 * the caller marks the event as failed, so it is tried again.
 */
export async function processEvent(admin: SupabaseClient, config: RevenueCatConfig | null, event: RevenueCatEvent): Promise<Outcome> {
  // A test event from the dashboard carries no customer.
  if (event.type === 'TEST') return { status: 'ignored', note: 'test event', users: 0 };

  const candidates = userIdsOf(event);
  if (!candidates.length) {
    // E.g. a purchase made before the app told RevenueCat who the user is.
    return { status: 'ignored', note: 'no Supabase user id among the app user ids', users: 0 };
  }
  // Ids that look like ours but have no account (deleted, or another project's).
  const { data: known, error } = await admin.rpc('existing_user_ids', { p_ids: candidates });
  if (error) throw new Error(`existing_user_ids failed: ${error.message}`);
  const users = (known ?? []) as string[];
  if (!users.length) return { status: 'ignored', note: 'no account with these app user ids', users: 0 };

  if (!config) throw new Error('REVENUECAT_API_KEY is not set');
  // Any event type, also one we have never heard of: the user's state is read fresh.
  for (const userId of users) await syncUser(admin, config, userId, event.id);
  return { status: 'processed', note: null, users: users.length };
}

/** The inbox row for an event. subscriber_attributes are not stored. */
export function inboxRow(event: RevenueCatEvent) {
  const { subscriber_attributes: _dropped, ...payload } = event;
  return {
    event_id: event.id,
    type: event.type,
    app_user_id: typeof event.app_user_id === 'string' ? event.app_user_id : null,
    environment: typeof event.environment === 'string' ? event.environment : null,
    event_at: typeof event.event_timestamp_ms === 'number' ? new Date(event.event_timestamp_ms).toISOString() : null,
    payload,
  };
}

/**
 * Store → claim → handle → mark. Returns the HTTP status for RevenueCat:
 * 200 only when the event is fully handled (or was before); anything else
 * makes RevenueCat deliver it again (up to five times over about 80 minutes).
 */
export async function handleEvent(admin: SupabaseClient, config: RevenueCatConfig | null, event: RevenueCatEvent): Promise<{ http: number; body: Record<string, unknown> }> {
  // 1. Store once. A repeated delivery hits the primary key and inserts nothing.
  const { error: insertError } = await admin.from('revenuecat_events').upsert(inboxRow(event), { onConflict: 'event_id', ignoreDuplicates: true });
  if (insertError) return { http: 500, body: { error: 'could not store the event' } };
  return await claimAndProcess(admin, config, event);
}

/** Steps 2 to 4 for an event that is in the inbox: claim → handle → mark. */
async function claimAndProcess(admin: SupabaseClient, config: RevenueCatConfig | null, event: RevenueCatEvent): Promise<{ http: number; body: Record<string, unknown> }> {
  // 2. Take it for handling. Only one caller gets it; a handled event is never taken again.
  const { data: claimed, error: claimError } = await admin.rpc('revenuecat_claim_event', { p_event_id: event.id });
  if (claimError) return { http: 500, body: { error: 'could not claim the event' } };
  if (!claimed) {
    const { data: row } = await admin.from('revenuecat_events').select('status').eq('event_id', event.id).maybeSingle();
    // Already done: tell RevenueCat so. Still being handled by another delivery: ask it to come back.
    if (row?.status === 'processed' || row?.status === 'ignored') return { http: 200, body: { ok: true, duplicate: true, status: row.status } };
    return { http: 409, body: { error: 'this event is being handled right now' } };
  }

  // 3. Handle, 4. mark.
  try {
    const outcome = await processEvent(admin, config, event);
    await admin.from('revenuecat_events').update({ status: outcome.status, note: outcome.note, processed_at: new Date().toISOString() }).eq('event_id', event.id);
    return { http: 200, body: { ok: true, status: outcome.status, users: outcome.users } };
  } catch (err) {
    const note = err instanceof Error ? err.message : String(err);
    console.error('RevenueCat event failed:', event.id, event.type, note);
    await admin.from('revenuecat_events').update({ status: 'failed', note }).eq('event_id', event.id);
    return { http: 500, body: { error: 'the event is stored and will be tried again' } };
  }
}

/**
 * The safety net behind RevenueCat's own retries, run by the daily job:
 * events that are still open in the inbox (failed, or never finished) are
 * handled again from their stored copy. RevenueCat gives up after five
 * attempts in about 80 minutes; an outage longer than that would otherwise
 * leave a paying user without their subscription.
 */
export async function retryOpenEvents(
  admin: SupabaseClient,
  config: RevenueCatConfig | null,
  options: { olderThanMs?: number; maxAttempts?: number; limit?: number; now?: number } = {},
): Promise<{ found: number; processed: number; ignored: number; failed: number }> {
  const { olderThanMs = 10 * 60_000, maxAttempts = 20, limit = 100, now = Date.now() } = options;
  const { data, error } = await admin
    .from('revenuecat_events')
    .select('event_id, payload')
    .in('status', ['received', 'failed', 'processing'])
    .lt('received_at', new Date(now - olderThanMs).toISOString())
    .lt('attempts', maxAttempts)
    .order('received_at', { ascending: true })
    .limit(limit);
  if (error) throw new Error(`reading open RevenueCat events failed: ${error.message}`);
  const summary = { found: data?.length ?? 0, processed: 0, ignored: 0, failed: 0 };
  for (const row of data ?? []) {
    const event = parseEvent({ event: row.payload });
    if (!event) continue;
    const { http, body } = await claimAndProcess(admin, config, event);
    if (http === 200 && body.status === 'processed') summary.processed++;
    else if (http === 200) summary.ignored++;
    else summary.failed++;
  }
  return summary;
}

/**
 * The second safety net, run by the daily job: users whose subscription ran
 * out according to our row, and who were not read from RevenueCat since
 * then. Usually they simply didn't renew, and the re-read confirms it. But
 * if a renewal's event never reached us, our row says "ran out" for someone
 * who paid: the re-read finds the new period. Each user is read once per
 * lapse: after it, the row's synced_at is later than the end.
 */
export async function recheckLapsed(
  admin: SupabaseClient,
  config: RevenueCatConfig | null,
  options: { limit?: number; now?: number } = {},
): Promise<{ found: number; renewed: number; ended: number; failed: number } | { skipped: string }> {
  if (!config) return { skipped: 'REVENUECAT_API_KEY is not set' };
  const { data, error } = await admin.rpc('entitlements_to_recheck', { p_limit: options.limit ?? 200, p_now: new Date(options.now ?? Date.now()).toISOString() });
  if (error) throw new Error(`entitlements_to_recheck failed: ${error.message}`);
  const summary = { found: (data ?? []).length, renewed: 0, ended: 0, failed: 0 };
  for (const row of (data ?? []) as { user_id: string }[]) {
    try {
      const { state } = await syncUser(admin, config, row.user_id, null);
      const end = state.hasEntitlement ? (state.expiresAt === null ? Infinity : Math.max(Date.parse(state.expiresAt), state.graceExpiresAt ? Date.parse(state.graceExpiresAt) : 0)) : 0;
      if (end > (options.now ?? Date.now())) summary.renewed++;
      else summary.ended++;
    } catch (err) {
      summary.failed++;
      console.error('recheckLapsed: reading a user failed:', err instanceof Error ? err.message : String(err));
    }
  }
  return summary;
}
