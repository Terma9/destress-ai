/**
 * Tests of subscriptions on the local stack: the RevenueCat webhook, the
 * inbox, the entitlements table, and the budget that follows them.
 *
 * Everything is fixtures: webhook events in RevenueCat's documented format
 * are posted to the real Edge Function, which reads the "current state" from
 * a fake RevenueCat API (scripts/mock-revenuecat.mjs). No real purchase, no
 * real credentials.
 *
 * Run: npm run mocks, npm run functions:mock (each in its own terminal), then
 *      npm run test:entitlements
 */
import { asServer, asUser, check, createUser, deleteUser, finish, psql, rpc, section, signUp, URL } from './lib/local.mjs';
import { ENTITLEMENT, noPurchases, subscriber, transfer, webhook } from './fixtures/revenuecat.mjs';

const RC = `http://127.0.0.1:${process.env.MOCK_REVENUECAT_PORT ?? 54398}`;
const AUTH = 'Bearer test-webhook-auth'; // REVENUECAT_WEBHOOK_AUTH in supabase/functions/.env.mock

// ─── Helpers ─────────────────────────────────────────────────────────────

/** What RevenueCat "knows" about a user from now on. */
const setState = (userId, state) => fetch(`${RC}/__subscriber/${encodeURIComponent(userId)}`, { method: 'PUT', body: JSON.stringify(state) });
const rcCalls = async () => (await (await fetch(`${RC}/__calls`)).json()).calls;
const rcReset = () => fetch(`${RC}/__reset`, { method: 'POST' });
const rcFail = (times) => fetch(`${RC}/__fail`, { method: 'POST', body: JSON.stringify({ times }) });

/** Posts a webhook like RevenueCat does. */
const posted = [];
async function post(body, { auth = AUTH, raw } = {}) {
  if (body?.event?.id) posted.push(body.event.id);
  const res = await fetch(`${URL}/functions/v1/revenuecat-webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) },
    body: raw ?? JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}

const entitlement = async (userId) => (await asServer('GET', `entitlements?user_id=eq.${userId}&select=*`)).data?.[0];
const inbox = async (eventId) => (await asServer('GET', `revenuecat_events?event_id=eq.${eventId}&select=*`)).data?.[0];
const planOf = (userId) => rpc('ai_plan_of', { p_user_id: userId, p_at: new Date().toISOString() });
const inFuture = (iso) => Date.parse(iso) > Date.now();

try {
  await rcReset();
} catch {
  console.error('The fake RevenueCat is not running. Start it: npm run mocks');
  process.exit(1);
}

const users = [];
const newUser = async () => {
  const user = await createUser();
  users.push(user.id);
  return user;
};

// ─── 1. Who may call ─────────────────────────────────────────────────────

section('1) Only RevenueCat may call the webhook');
const stranger = await newUser();
const probe = webhook('INITIAL_PURCHASE', stranger.id);
const noAuth = await post(probe, { auth: null });
if (noAuth.status === 404 || noAuth.status === 503) {
  console.error(`revenuecat-webhook answered HTTP ${noAuth.status}. Start the functions with: npm run functions:mock`);
  process.exit(1);
}
check('without the Authorization value: 401', noAuth.status === 401, `HTTP ${noAuth.status}`);
check('with a wrong value: 401', (await post(probe, { auth: 'Bearer guess' })).status === 401);
check('with a user\'s login instead: 401', (await post(probe, { auth: `Bearer ${(await signUp()).token}` })).status === 401);
check('nothing was stored and no state changed', (await inbox(probe.event.id)) === undefined && (await entitlement(stranger.id)) === undefined);
check('GET is refused', (await fetch(`${URL}/functions/v1/revenuecat-webhook`, { headers: { Authorization: AUTH } })).status === 405);
const huge = JSON.stringify({ ...probe, padding: 'x'.repeat(300_000) });
check('a body far larger than any event: 413', (await post(null, { raw: huge })).status === 413);
check('and from a stranger it is refused before it is read: 401', (await post(null, { raw: huge, auth: 'Bearer guess' })).status === 401);
check('a body that isn\'t JSON: 400', (await post(null, { raw: 'not json' })).status === 400);
check('JSON that isn\'t an event: 400', (await post({ api_version: '1.0', event: { type: 'RENEWAL' } })).status === 400);

// ─── 2. A purchase ───────────────────────────────────────────────────────

section('2) A purchase makes the user a subscriber');
const a = await newUser();
check('before: the free plan', (await planOf(a.id)) === 'free');
await setState(a.id, subscriber({ expiresInDays: 30 }));
const purchase = webhook('INITIAL_PURCHASE', a.id);
const bought = await post(purchase);
check('the webhook answers 200', bought.status === 200 && bought.json?.status === 'processed', bought.text);
let row = await entitlement(a.id);
check('the entitlement is stored: product, store, expiry in 30 days', row?.has_entitlement === true && row.product_id === 'destress_monthly' && row.store === 'app_store' && inFuture(row.expires_at));
check('it remembers which event triggered it', row?.last_event_id === purchase.event.id);
check('the user is now on the subscriber plan', (await planOf(a.id)) === 'subscriber');
let stored = await inbox(purchase.event.id);
check('the event is in the inbox as processed', stored?.status === 'processed' && stored.type === 'INITIAL_PURCHASE' && stored.attempts === 1);
check('subscriber_attributes (e.g. an email) are not stored', !JSON.stringify(stored.payload).includes('must-not-be-stored') && stored.payload.product_id === 'destress_monthly');

// ─── 3. Exactly once ─────────────────────────────────────────────────────

section('3) The same event twice is handled once');
await rcReset();
const again = await post(purchase);
check('the second delivery answers 200 "duplicate"', again.status === 200 && again.json?.duplicate === true, again.text);
check('RevenueCat was not asked again', (await rcCalls()).length === 0);
check('the inbox still has one row with one attempt', (await inbox(purchase.event.id))?.attempts === 1);
const b = await newUser();
await setState(b.id, subscriber());
const racing = webhook('INITIAL_PURCHASE', b.id);
const race = await Promise.all(Array.from({ length: 8 }, () => post(racing)));
check('8 deliveries of one event at the same moment: all answered, none failed', race.every((r) => r.status === 200 || r.status === 409), race.map((r) => r.status).join(' '));
check('it was handled exactly once', (await inbox(racing.event.id))?.attempts === 1 && (await rcCalls()).filter((c) => c.id === b.id).length === 1);
check('and the user is a subscriber', (await planOf(b.id)) === 'subscriber');

// ─── 4. Order doesn't matter ─────────────────────────────────────────────

section('4) Events in the wrong order');
const c = await newUser();
// Reality: the subscription expired, then the user resubscribed. RevenueCat's state: active.
await setState(c.id, subscriber({ expiresInDays: 30 }));
const renewal = webhook('RENEWAL', c.id, { event_timestamp_ms: Date.now() });
const expiration = webhook('EXPIRATION', c.id, { event_timestamp_ms: Date.now() - 3_600_000, expiration_reason: 'UNSUBSCRIBE' });
check('the RENEWAL arrives first', (await post(renewal)).status === 200);
check('the older EXPIRATION arrives afterwards', (await post(expiration)).status === 200);
check('the user is still a subscriber: the state was read fresh, not taken from the late event', (await planOf(c.id)) === 'subscriber' && (await entitlement(c.id)).has_entitlement === true);

row = await entitlement(c.id);
const older = await rpc('apply_entitlement', { p_user_id: c.id, p_synced_at: new Date(Date.parse(row.synced_at) - 60_000).toISOString(), p_has_entitlement: false });
check('a state older than the stored one is refused by the database', older === false && (await entitlement(c.id)).has_entitlement === true);
const newer = await rpc('apply_entitlement', { p_user_id: c.id, p_synced_at: new Date(Date.parse(row.synced_at) + 60_000).toISOString(), p_has_entitlement: false });
check('a newer state is stored', newer === true && (await planOf(c.id)) === 'free');

// ─── 5. The ways a subscription ends or wobbles ──────────────────────────

section('5) Cancellation, expiry, failed payment, refund');
const d = await newUser();
await setState(d.id, subscriber({ expiresInDays: 12, unsubscribed: true }));
await post(webhook('CANCELLATION', d.id, { cancel_reason: 'UNSUBSCRIBE' }));
row = await entitlement(d.id);
check('cancelled: still a subscriber until the paid period ends', (await planOf(d.id)) === 'subscriber' && row.unsubscribe_detected_at !== null);

await setState(d.id, subscriber({ expiresInDays: -1, unsubscribed: true }));
await post(webhook('EXPIRATION', d.id, { expiration_reason: 'UNSUBSCRIBE' }));
row = await entitlement(d.id);
check('expired: back on the free plan; the row stays, with its dates', (await planOf(d.id)) === 'free' && row.has_entitlement === true && !inFuture(row.expires_at));

const e = await newUser();
await setState(e.id, subscriber({ expiresInDays: -1, graceInDays: 5, billingIssue: true }));
await post(webhook('BILLING_ISSUE', e.id, { grace_period_expiration_at_ms: Date.now() + 5 * 86_400_000 }));
row = await entitlement(e.id);
check('failed payment with a grace period: access continues until the grace period ends', (await planOf(e.id)) === 'subscriber' && row.billing_issues_detected_at !== null && inFuture(row.grace_expires_at));

const f = await newUser();
await setState(f.id, subscriber({ expiresInDays: 20 }));
await post(webhook('INITIAL_PURCHASE', f.id));
// The paid period would run 20 more days; the refund alone must end access.
await setState(f.id, subscriber({ expiresInDays: 20, refunded: true }));
const refund = await post(webhook('CANCELLATION', f.id, { cancel_reason: 'CUSTOMER_SUPPORT', price: -8.64, price_in_purchased_currency: -7.99 }));
row = await entitlement(f.id);
check('refund (CANCELLATION with CUSTOMER_SUPPORT): access ends at once', refund.status === 200 && (await planOf(f.id)) === 'free' && row.refunded_at !== null);

const repurchase = await rpc('apply_entitlement', { p_user_id: f.id, p_synced_at: new Date(Date.now() + 5000).toISOString(), p_has_entitlement: true, p_purchased_at: new Date().toISOString(), p_expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(), p_refunded_at: row.refunded_at });
check('a new purchase after a refund counts again', repurchase === true && (await planOf(f.id)) === 'subscriber');

const g = await newUser();
await setState(g.id, subscriber({ lifetime: true }));
await post(webhook('NON_RENEWING_PURCHASE', g.id, { expiration_at_ms: null }));
check('a lifetime purchase has no expiry and stays active', (await entitlement(g.id)).expires_at === null && (await planOf(g.id)) === 'subscriber');

const h = await newUser();
await setState(h.id, subscriber({ sandbox: true }));
await post(webhook('INITIAL_PURCHASE', h.id, { environment: 'SANDBOX' }));
check('a sandbox purchase (a test build) gives no subscription in production', (await planOf(h.id)) === 'free' && (await entitlement(h.id)).has_entitlement === false);

// ─── 6. Events we don't know, and events without one of our users ────────

// A one-time purchase (a lifetime product) has no subscription record: it is listed under non_subscriptions.
const lifetime = (sandbox) => ({
  entitlements: { [ENTITLEMENT]: { expires_date: null, grace_period_expires_date: null, product_identifier: 'destress_lifetime', purchase_date: new Date(Date.now() - 86_400_000).toISOString() } },
  subscriptions: {},
  non_subscriptions: { destress_lifetime: [{ id: 'abc123', is_sandbox: sandbox, purchase_date: new Date(Date.now() - 86_400_000).toISOString(), store: 'app_store' }] },
});
const once = await newUser();
await setState(once.id, lifetime(true));
await post(webhook('NON_RENEWING_PURCHASE', once.id));
check('a one-time purchase from a test build (sandbox) gives no access in production', (await planOf(once.id)) === 'free' && (await entitlement(once.id))?.has_entitlement === false);
await setState(once.id, lifetime(false));
await post(webhook('NON_RENEWING_PURCHASE', once.id));
row = await entitlement(once.id);
check('a real one-time purchase does: subscriber without an end date', (await planOf(once.id)) === 'subscriber' && row.expires_at === null && row.store === 'app_store');

section('6) Unknown and unusable events');
const i = await newUser();
await setState(i.id, subscriber());
const future = await post(webhook('SOMETHING_REVENUECAT_ADDS_NEXT_YEAR', i.id));
check('an event type we have never heard of still syncs the user', future.status === 200 && (await planOf(i.id)) === 'subscriber');
const test = webhook('TEST', i.id);
check('a TEST event from the dashboard is acknowledged and ignored', (await post(test)).json?.status === 'ignored' && (await inbox(test.event.id)).note === 'test event');
const anonymous = webhook('INITIAL_PURCHASE', '$RCAnonymousID:8d6f0a3c1b2e4f5a9c7d6e5f4a3b2c1d');
const anon = await post(anonymous);
check('a purchase under RevenueCat\'s anonymous id can\'t be matched to an account: stored, ignored', anon.status === 200 && (await inbox(anonymous.event.id)).status === 'ignored', (await inbox(anonymous.event.id))?.note);
const ghost = webhook('RENEWAL', crypto.randomUUID());
check('an id that looks like ours but has no account: stored, ignored', (await post(ghost)).json?.status === 'ignored');
// The app identified the user after the purchase: RevenueCat reports our id as an alias.
const j = await newUser();
await setState(j.id, subscriber());
await post(webhook('RENEWAL', '$RCAnonymousID:1f2e3d4c5b6a79880f1e2d3c4b5a6978', { original_app_user_id: '$RCAnonymousID:1f2e3d4c5b6a79880f1e2d3c4b5a6978', aliases: ['$RCAnonymousID:1f2e3d4c5b6a79880f1e2d3c4b5a6978', j.id] }));
check('our id among the aliases is enough to find the account', (await planOf(j.id)) === 'subscriber');

// ─── 7. Transfer ─────────────────────────────────────────────────────────

section('7) A subscription moves to another account (restore on a new install)');
const oldAccount = await newUser();
const newAccount = await newUser();
await setState(oldAccount.id, subscriber({ expiresInDays: 25 }));
await post(webhook('INITIAL_PURCHASE', oldAccount.id));
check('the old account is a subscriber', (await planOf(oldAccount.id)) === 'subscriber');
// "Restore purchases" on a fresh install: RevenueCat moves the entitlement.
await setState(oldAccount.id, noPurchases());
await setState(newAccount.id, subscriber({ expiresInDays: 25 }));
const moved = await post(transfer(oldAccount.id, newAccount.id));
check('the TRANSFER event is processed for both accounts', moved.status === 200 && moved.json?.users === 2, moved.text);
check('the new account is the subscriber now', (await planOf(newAccount.id)) === 'subscriber');
check('the old account is not', (await planOf(oldAccount.id)) === 'free' && (await entitlement(oldAccount.id)).has_entitlement === false);

// ─── 8. RevenueCat is down ───────────────────────────────────────────────

section('8) When RevenueCat\'s API is down');
const k = await newUser();
await setState(k.id, subscriber());
const unlucky = webhook('INITIAL_PURCHASE', k.id);
await rcFail(1);
const down = await post(unlucky);
stored = await inbox(unlucky.event.id);
check('the webhook answers 500, so RevenueCat will deliver the event again', down.status === 500, down.text);
check('the event is kept in the inbox as failed, with the reason', stored?.status === 'failed' && /503/.test(stored.note ?? ''), stored?.note);
check('the user is not a subscriber yet', (await planOf(k.id)) === 'free');
const retry = await post(unlucky);
stored = await inbox(unlucky.event.id);
check('the next delivery of the same event succeeds', retry.status === 200 && retry.json?.status === 'processed' && stored.status === 'processed' && stored.attempts === 2);
check('now the user is a subscriber', (await planOf(k.id)) === 'subscriber');

// ─── 9. The budget follows the entitlement ───────────────────────────────

section('9) Subscribers get the subscriber budget');
const admit = async (userId) => (await rpc('ai_budget_admit', { p_user_id: userId, p_model: 'gpt-5.5', p_economy_model: 'gpt-5.4-mini', p_input_tokens: 0, p_output_tokens: 100 }))[0];
const release = (userId, x) => rpc('ai_budget_release', { p_user_id: userId, p_period_start: x.period_start, p_day: x.day, p_estimate_micro_usd: x.estimate_micro_usd });
const month = `${new Date().toISOString().slice(0, 7)}-01`;
// 2,300,000 micro-USD this month: above the free plan's pause point (2,164,000), below the subscriber's economy point (2,596,800).
const spend = (userId) => rpc('record_ai_usage', { p_request_id: `test-ent-${crypto.randomUUID()}`, p_user_id: userId, p_feature: 'test', p_task: 'chat', p_model: 'gpt-5.5', p_input_tokens: 460_000, p_at: `${month}T00:00:01Z` });
const m = await newUser();
await spend(m.id);
let verdict = await admit(m.id);
check('a free user who spent $2.30 this month is paused', verdict.allowed === false && verdict.plan === 'free' && verdict.reason === 'budget');
await setState(m.id, subscriber());
await post(webhook('INITIAL_PURCHASE', m.id));
verdict = await admit(m.id);
check('right after subscribing the same user is admitted, at full quality', verdict.allowed === true && verdict.plan === 'subscriber' && verdict.level === 'normal');
await release(m.id, verdict);
await setState(m.id, subscriber({ expiresInDays: -1 }));
await post(webhook('EXPIRATION', m.id, { expiration_reason: 'BILLING_ERROR' }));
verdict = await admit(m.id);
check('when the subscription expires the free limits apply again', verdict.allowed === false && verdict.plan === 'free');

// ─── 10. What the app may see ────────────────────────────────────────────

section('10) Clients');
const me = await signUp();
const other = await signUp();
users.push(me.id, other.id);
await setState(me.id, subscriber());
await setState(other.id, subscriber());
await post(webhook('INITIAL_PURCHASE', me.id));
await post(webhook('INITIAL_PURCHASE', other.id));
const mine = await asUser(me.token, 'GET', 'entitlements?select=user_id,has_entitlement,expires_at');
check('a user can read their own entitlement (the app shows "subscribed until …")', mine.status === 200 && mine.data.length === 1 && mine.data[0].user_id === me.id);
check('and nobody else\'s', (await asUser(me.token, 'GET', `entitlements?user_id=eq.${other.id}&select=user_id`)).data.length === 0);
const selfGrant = await asUser(me.token, 'PATCH', `entitlements?user_id=eq.${me.id}`, { expires_at: '2099-01-01T00:00:00Z' });
check('a user cannot extend their own subscription', selfGrant.status >= 400, `HTTP ${selfGrant.status}`);
const fresh = await signUp();
users.push(fresh.id);
const selfInsert = await asUser(fresh.token, 'POST', 'entitlements', { user_id: fresh.id, has_entitlement: true, synced_at: new Date().toISOString() });
check('or create one', selfInsert.status >= 400 && (await planOf(fresh.id)) === 'free', `HTTP ${selfInsert.status}`);
const selfApply = await asUser(fresh.token, 'POST', 'rpc/apply_entitlement', { p_user_id: fresh.id, p_synced_at: new Date().toISOString(), p_has_entitlement: true });
check('or call apply_entitlement', selfApply.status >= 400, `HTTP ${selfApply.status}`);
check('the inbox is not readable', (await asUser(me.token, 'GET', 'revenuecat_events?select=event_id&limit=1')).status >= 400);
check('without a login nothing is readable', (await asUser(null, 'GET', 'entitlements?select=user_id&limit=1')).status >= 400);

section('11) Deleting an account');
await deleteUser(me.id);
check('removes its entitlement row', (await entitlement(me.id)) === undefined);

// Clean up: this run's inbox rows (as database owner; the server role may not delete events) and users.
psql(`delete from public.revenuecat_events where event_id in (${posted.map((id) => `'${id}'`).join(',')})`);
await Promise.all(users.filter((id) => id !== me.id).map(deleteUser));
finish();
