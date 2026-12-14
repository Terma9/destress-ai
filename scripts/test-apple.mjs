/**
 * Tests of Apple's refund requests on the local stack: notifications in
 * Apple's documented format, signed with a throwaway test chain
 * (scripts/fixtures/apple/), are posted to the real Edge Function
 * `apple-notifications`. Nothing is sent to Apple: sending is off, and no
 * Apple key exists here.
 *
 * Usage for these tests is written into a month far in the future, so it
 * stays out of the statistics of real months.
 *
 * Run: npm run functions:mock (in its own terminal), then npm run test:apple
 */
import { asServer, asUser, check, createUser, deleteUser, finish, psql, rpc, section, signUp, URL } from './lib/local.mjs';
import { notification, signJws, transaction } from './fixtures/apple.mjs';
import { webhook } from './fixtures/revenuecat.mjs';

// The purchase and the usage after it: a random month in the 23rd century.
const base = Date.UTC(2200 + Math.floor(Math.random() * 90), Math.floor(Math.random() * 12), 3);
const purchaseDate = base;
const after = (hours) => new Date(base + hours * 3_600_000).toISOString();

async function post(body, raw) {
  const res = await fetch(`${URL}/functions/v1/apple-notifications`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw ?? JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}
const stored = async (uuid) => (await asServer('GET', `apple_notifications?notification_uuid=eq.${uuid}&select=*`)).data?.[0];
const request = async (uuid) => (await asServer('GET', `apple_consumption_requests?notification_uuid=eq.${uuid}&select=*`)).data?.[0];

let n = 0;
const use = (userId, tokens, hours, values = {}) =>
  rpc('record_ai_usage', { p_request_id: `test-apple-${++n}-${crypto.randomUUID().slice(0, 8)}`, p_user_id: userId, p_feature: 'checkin-chat', p_task: 'chat', p_model: 'gpt-5.5', p_input_tokens: tokens, p_at: after(hours), ...values });
const entitle = (userId) => rpc('apply_entitlement', { p_user_id: userId, p_synced_at: new Date().toISOString(), p_has_entitlement: true, p_product_id: 'destress_monthly' });

const users = [];
const uuids = [];
/** A user as the test needs them: consent given or not, subscription on record or not. */
async function customer({ consent = true, entitled = true } = {}) {
  const user = await signUp();
  users.push(user.id);
  if (consent) await asUser(user.token, 'POST', 'refund_data_consents', {});
  if (entitled) await entitle(user.id);
  return user;
}
/** Posts a CONSUMPTION_REQUEST for a purchase of this user and returns the prepared request. */
async function refundRequest(user, tx = {}) {
  const note = notification('CONSUMPTION_REQUEST', transaction({ appAccountToken: user?.id, purchaseDate, ...tx }));
  uuids.push(note.payload.notificationUUID);
  const res = await post(note.body);
  return { res, note, row: await request(note.payload.notificationUUID) };
}

// ─── 1. Is it from Apple? ────────────────────────────────────────────────

section('1) Only notifications signed by the trusted root are accepted');
const someone = await customer();
const goodTx = transaction({ appAccountToken: someone.id, purchaseDate });
const good = notification('CONSUMPTION_REQUEST', goodTx);
const probe = await post({ signedPayload: 'abc.def.ghi' });
if (probe.status === 404 || probe.status === 503) {
  console.error(`apple-notifications answered HTTP ${probe.status}. Start the functions with: npm run functions:mock`);
  process.exit(1);
}
check('something that isn\'t a signed notification: 401', probe.status === 401, `HTTP ${probe.status}`);
const forged = notification('CONSUMPTION_REQUEST', transaction({ appAccountToken: someone.id }), { chain: 'forged' });
check('a notification with a valid chain under another root: 401', (await post(forged.body)).status === 401);
const otherPurpose = notification('CONSUMPTION_REQUEST', transaction({ appAccountToken: someone.id }), { chain: 'otherPurpose' });
check('a certificate of the trusted root that is not for App Store notifications: 401', (await post(otherPurpose.body)).status === 401);
const wrongKey = notification('CONSUMPTION_REQUEST', transaction({ appAccountToken: someone.id }), { chain: 'wrongKey' });
check('the right certificates but signed with another key: 401', (await post(wrongKey.body)).status === 401);
const [h, p, s] = good.body.signedPayload.split('.');
const changed = Buffer.from(JSON.stringify({ ...good.payload, notificationUUID: crypto.randomUUID() })).toString('base64url');
check('a payload changed after signing: 401', (await post({ signedPayload: `${h}.${changed}.${s}` })).status === 401 && p !== changed);
// A genuine notification that carries a transaction signed by someone else.
const mixed = { ...good.payload, notificationUUID: crypto.randomUUID(), data: { ...good.payload.data, signedTransactionInfo: signJws(transaction({ appAccountToken: someone.id }), 'forged') } };
check('a forged transaction inside a genuine notification: 401', (await post({ signedPayload: signJws(mixed) })).status === 401);
check('nothing of that was stored', (await stored(forged.payload.notificationUUID)) === undefined && (await stored(mixed.notificationUUID)) === undefined);
check('no signedPayload: 400; not JSON: 400; GET: 405', (await post({})).status === 400 && (await post(null, 'x')).status === 400 && (await fetch(`${URL}/functions/v1/apple-notifications`)).status === 405);

// ─── 2. A refund request ─────────────────────────────────────────────────

section('2) A refund request from a user who used the subscription a little');
await use(someone.id, 20_000, 2); // $0.10
await use(someone.id, 20_000, 30); // $0.10, the next day
await use(someone.id, 400_000, -48); // before the purchase: doesn't count
uuids.push(good.payload.notificationUUID);
const first = await post(good.body);
check('Apple gets 200, and the answer says nothing about the account', first.status === 200 && JSON.stringify(first.json) === '{"ok":true}', first.text);
let row = await request(good.payload.notificationUUID);
check('the answer is prepared for the right transaction and user', row?.status === 'prepared' && row.transaction_id === goodTx.transactionId && row.user_id === someone.id && row.product_id === 'destress_monthly' && row.reason === 'UNSATISFIED_WITH_PURCHASE', JSON.stringify(row)?.slice(0, 300));
check('the body is exactly what Apple\'s endpoint takes', Object.keys(row.request_body).sort().join() === 'customerConsented,deliveryStatus,refundPreference,sampleContentProvided' && row.request_body.customerConsented === true && row.request_body.deliveryStatus === 'DELIVERED' && row.request_body.sampleContentProvided === true && row.request_body.refundPreference === 'GRANT_PRORATED', JSON.stringify(row.request_body));
check('no consumptionPercentage (Apple forbids it for auto-renewable subscriptions)', !('consumptionPercentage' in row.request_body));
check('the deadline is 12 hours after Apple signed the notification', Date.parse(row.respond_by) === good.payload.signedDate + 12 * 3_600_000, row.respond_by);
check('the evidence: 2 calls on 2 days, $0.20, since the purchase', row.evidence.calls === 2 && row.evidence.active_days === 2 && row.evidence.cost_micro_usd === 200_000 && row.evidence.failed_calls === 0, JSON.stringify(row.evidence));
check('nothing was sent (sending is off)', row.sent_at === null && row.status === 'prepared');
let inbox = await stored(good.payload.notificationUUID);
check('the notification is in the inbox, decoded, without the signed originals', inbox?.status === 'processed' && inbox.type === 'CONSUMPTION_REQUEST' && inbox.payload.data.transaction.transactionId === row.transaction_id && !JSON.stringify(inbox.payload).includes('signedTransactionInfo'));

section('3) The same notification twice');
const again = await post(good.body);
check('the second delivery answers 200 "duplicate"', again.status === 200 && again.json?.duplicate === true, again.text);
check('it was handled once', (await stored(good.payload.notificationUUID)).attempts === 1);
const racer = notification('CONSUMPTION_REQUEST', transaction({ appAccountToken: someone.id, purchaseDate }));
uuids.push(racer.payload.notificationUUID);
const race = await Promise.all(Array.from({ length: 6 }, () => post(racer.body)));
check('6 deliveries at the same moment: handled once, one prepared answer', race.every((r) => r.status === 200 || r.status === 409) && (await stored(racer.payload.notificationUUID)).attempts === 1 && (await request(racer.payload.notificationUUID))?.status === 'prepared', race.map((r) => r.status).join(' '));

// ─── 4. Consent ──────────────────────────────────────────────────────────

section('4) Without the user\'s consent nothing may be sent');
const silent = await customer({ consent: false });
await use(silent.id, 400_000, 5);
let result = await refundRequest(silent);
check('the request is recorded as no_consent, with no body', result.res.status === 200 && result.row?.status === 'no_consent' && result.row.request_body === null, JSON.stringify(result.row)?.slice(0, 200));
await asUser(silent.token, 'POST', 'refund_data_consents', {});
result = await refundRequest(silent);
check('after the user agrees, the next request is prepared', result.row?.status === 'prepared');
await asUser(silent.token, 'DELETE', `refund_data_consents?user_id=eq.${silent.id}`);
result = await refundRequest(silent);
check('after the user withdraws, it is no_consent again', result.row?.status === 'no_consent');

// ─── 5. What we prefer, by usage ─────────────────────────────────────────

section('5) The refund preference follows the usage');
const unused = await customer();
result = await refundRequest(unused);
check('never used: delivered, refund in full', result.row?.request_body?.deliveryStatus === 'DELIVERED' && result.row.request_body.refundPreference === 'GRANT_FULL', JSON.stringify(result.row?.request_body));

const heavy = await customer();
await use(heavy.id, 400_000, 10); // $2.00 = 62 % of the subscriber's monthly AI budget
result = await refundRequest(heavy);
check('used 62 % of a month\'s AI budget: decline', result.row?.request_body?.refundPreference === 'DECLINE' && /62 %/.test(result.row.note), result.row?.note);

const broken = await customer();
for (let i = 0; i < 5; i++) await use(broken.id, 0, 3 + i, { p_status: 'error' });
await use(broken.id, 10_000, 9);
result = await refundRequest(broken);
check('5 of 6 AI calls failed: not delivered (server outage), refund in full', result.row?.request_body?.deliveryStatus === 'UNDELIVERED_SERVER_OUTAGE' && result.row.request_body.refundPreference === 'GRANT_FULL', JSON.stringify(result.row?.request_body));

const neverGot = await customer({ entitled: false });
await use(neverGot.id, 20_000, 4);
result = await refundRequest(neverGot);
check('paid, but no subscription on record: not delivered, refund in full', result.row?.request_body?.deliveryStatus === 'UNDELIVERED_OTHER' && result.row.request_body.refundPreference === 'GRANT_FULL', JSON.stringify(result.row?.request_body));

// ─── 6. Whose purchase is it? ────────────────────────────────────────────

section('6) Finding the account behind a transaction');
// No appAccountToken on the transaction: the RevenueCat event of the same purchase names the user.
const viaRevenueCat = await customer();
const tx = transaction({ purchaseDate });
const event = webhook('INITIAL_PURCHASE', viaRevenueCat.id, { original_transaction_id: tx.originalTransactionId, transaction_id: tx.transactionId }).event;
await asServer('POST', 'revenuecat_events', { event_id: event.id, type: event.type, app_user_id: event.app_user_id, payload: event, status: 'processed' });
result = await refundRequest(null, tx);
check('without an appAccountToken the RevenueCat event of the purchase identifies the user', result.row?.user_id === viaRevenueCat.id && result.row.status === 'prepared', JSON.stringify(result.row)?.slice(0, 200));
// The appAccountToken is set by the app, so a tampered app could name another account.
// What the server recorded about the purchase wins.
result = await refundRequest(someone, tx);
check('if the token names another account than the purchase was booked on, the purchase\'s account counts', result.row?.user_id === viaRevenueCat.id, result.row?.user_id);
result = await refundRequest(null, {});
check('a transaction nobody knows: user_unknown, nothing prepared', result.res.status === 200 && result.row?.status === 'user_unknown' && result.row.request_body === null && result.row.user_id === null);
result = await refundRequest({ id: crypto.randomUUID() });
check('an appAccountToken without an account: user_unknown', result.row?.status === 'user_unknown');

// ─── 7. Everything else ──────────────────────────────────────────────────

section('7) Other notifications are stored and ignored');
const renewal = notification('DID_RENEW', transaction({ appAccountToken: someone.id }));
uuids.push(renewal.payload.notificationUUID);
const renewed = await post(renewal.body);
inbox = await stored(renewal.payload.notificationUUID);
check('a renewal: 200, ignored (RevenueCat reports those)', renewed.status === 200 && inbox?.status === 'ignored' && /RevenueCat/.test(inbox.note), inbox?.note);
check('and no consumption request', (await request(renewal.payload.notificationUUID)) === undefined);
const otherApp = notification('CONSUMPTION_REQUEST', transaction({ appAccountToken: someone.id }), { data: { bundleId: 'com.example.other' } });
uuids.push(otherApp.payload.notificationUUID);
await post(otherApp.body);
check('a refund request for another app is ignored', (await stored(otherApp.payload.notificationUUID))?.note === 'for another app' && (await request(otherApp.payload.notificationUUID)) === undefined);
// The notification names our app, the transaction inside it another one.
const otherTx = notification('CONSUMPTION_REQUEST', transaction({ appAccountToken: someone.id, bundleId: 'com.example.other' }));
uuids.push(otherTx.payload.notificationUUID);
await post(otherTx.body);
check('and so is one whose transaction belongs to another app', (await stored(otherTx.payload.notificationUUID))?.note === 'for another app' && (await request(otherTx.payload.notificationUUID)) === undefined);

// ─── 8. Clients ──────────────────────────────────────────────────────────

section('8) What users may do');
const mine = await asUser(someone.token, 'GET', 'refund_data_consents?select=user_id');
check('a user sees their own consent and no one else\'s', mine.status === 200 && mine.data.length === 1 && mine.data[0].user_id === someone.id);
const forOther = await asUser(someone.token, 'POST', 'refund_data_consents', { user_id: unused.id });
check('a user cannot consent for someone else', forOther.status >= 400, `HTTP ${forOther.status}`);
check('the notification inbox is not readable', (await asUser(someone.token, 'GET', 'apple_notifications?select=notification_uuid&limit=1')).status >= 400);
check('the prepared answers are not readable', (await asUser(someone.token, 'GET', 'apple_consumption_requests?select=notification_uuid&limit=1')).status >= 400);
check('the evidence function can\'t be called', (await asUser(someone.token, 'POST', 'rpc/apple_consumption_evidence', { p_app_account_token: unused.id, p_original_transaction_id: null, p_since: after(0) })).status >= 400);

// Clean up (as database owner: the server role may not delete inbox rows).
psql(`delete from public.apple_notifications where notification_uuid in (${uuids.map((id) => `'${id}'`).join(',')}); delete from public.revenuecat_events where event_id = '${event.id}'`);
await Promise.all(users.map(deleteUser));
finish();
