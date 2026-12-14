/**
 * Apple refund requests: App Store Server Notifications in, a prepared
 * "Send Consumption Information" answer out.
 *
 * When a customer asks Apple for a refund, Apple may send the notification
 * CONSUMPTION_REQUEST and wants to know within 12 hours whether the
 * purchase was delivered and what we'd prefer. This module
 *   1. checks that the notification really is from Apple (signature and
 *      certificate chain, pinned to a configured root),
 *   2. stores it once (inbox, primary key = notificationUUID),
 *   3. looks up what the customer got: did they consent to sharing, do they
 *      have the subscription on record, how much did they use the AI since
 *      paying (counts and cost only),
 *   4. prepares the answer and stores it with its deadline,
 *   5. sends it only if sending is switched on (APPLE_SEND_CONSUMPTION=true).
 * Every other notification type is stored and ignored: subscription changes
 * reach us through RevenueCat.
 *
 * Formats verified on 2026-12-14 against Apple's documentation:
 *   notification   https://developer.apple.com/documentation/appstoreservernotifications/responsebodyv2decodedpayload
 *   JWS header     https://developer.apple.com/documentation/appstoreserverapi/jwsdecodedheader
 *                  (x5c = leaf certificate, Apple intermediate, Apple root, in this order)
 *   transaction    https://developer.apple.com/documentation/appstoreserverapi/jwstransactiondecodedpayload
 *   the answer     https://developer.apple.com/documentation/appstoreserverapi/send-consumption-information
 *                  (v2: PUT /inApps/v2/transactions/consumption/{transactionId}, HTTP 202, within 12 hours)
 *   API sign-in    https://developer.apple.com/documentation/appstoreserverapi/generating-json-web-tokens-for-api-requests
 *
 * Secrets and settings:
 *   APPLE_ROOT_CA_SHA256      SHA-256 fingerprint of the root the chain must end in: "Apple Root CA - G3"
 *                             from https://www.apple.com/certificateauthority/ . Without it everything is refused.
 *   APPLE_BUNDLE_ID           optional: notifications for another app are ignored
 *   APPLE_SAMPLE_CONTENT      "false" if there were no free plan to try the app before buying (default true)
 *   APPLE_SEND_CONSUMPTION    "true" to send prepared answers to Apple (default: prepare only)
 *   APPLE_ISSUER_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY   App Store Connect API key (.p8), needed only for sending
 */
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

// ─── Small helpers ───────────────────────────────────────────────────────

const text = new TextEncoder();
const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/').replace(/\s/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
const bytesToBase64Url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const jsonToBase64Url = (value: unknown) => bytesToBase64Url(text.encode(JSON.stringify(value)));

// ─── Reading an X.509 certificate ────────────────────────────────────────
// Only what the chain check needs: the signed part, the signature, the
// public key, the names, the validity dates, and the extensions (is it a CA,
// and which purpose markers does it carry). Certificates are DER: nested
// records of (tag, length, content).

type Der = { tag: number; start: number; contentStart: number; end: number };

function der(bytes: Uint8Array, at: number): Der {
  if (at + 2 > bytes.length) throw new Error('certificate is cut off');
  let length = bytes[at + 1];
  let contentStart = at + 2;
  if (length & 0x80) {
    const n = length & 0x7f;
    if (n === 0 || n > 3) throw new Error('unsupported length in certificate');
    length = 0;
    for (let i = 0; i < n; i++) length = (length << 8) | bytes[contentStart + i];
    contentStart += n;
  }
  const end = contentStart + length;
  if (end > bytes.length) throw new Error('certificate is cut off');
  return { tag: bytes[at], start: at, contentStart, end };
}

function children(bytes: Uint8Array, parent: Der): Der[] {
  const list: Der[] = [];
  for (let at = parent.contentStart; at < parent.end; ) {
    const child = der(bytes, at);
    list.push(child);
    at = child.end;
  }
  return list;
}

const content = (bytes: Uint8Array, node: Der) => bytes.subarray(node.contentStart, node.end);
const whole = (bytes: Uint8Array, node: Der) => bytes.subarray(node.start, node.end);

// Object identifiers, as the hex of their encoded content.
const CURVES: Record<string, { name: 'P-256' | 'P-384'; size: number }> = {
  '2a8648ce3d030107': { name: 'P-256', size: 32 }, // prime256v1
  '2b81040022': { name: 'P-384', size: 48 }, // secp384r1
};
const SIGNATURE_HASH: Record<string, 'SHA-256' | 'SHA-384'> = {
  '2a8648ce3d040302': 'SHA-256', // ecdsa-with-SHA256
  '2a8648ce3d040303': 'SHA-384', // ecdsa-with-SHA384
};

/**
 * Apple marks what its certificates are for with extensions of its own
 * (checked on 2026-12-14 in Apple's library,
 * https://github.com/apple/app-store-server-library-node/blob/main/jws_verification.ts):
 *   - 1.2.840.113635.100.6.11.1 on the certificate that signs App Store
 *     receipts and server notifications,
 *   - 1.2.840.113635.100.6.2.1 on the intermediate that issues it.
 * The same root also stands above certificates for other purposes; without
 * these markers any of them could sign a "notification".
 */
export const APPLE_OID = { signing: '2a864886f76364060b01', intermediate: '2a864886f76364060201' };
const BASIC_CONSTRAINTS = '551d13'; // 2.5.29.19

/** The extensions of a certificate: which exist, and whether it may issue certificates. */
function extensions(raw: Uint8Array, fields: Der[]): { oids: Set<string>; isCa: boolean } {
  const oids = new Set<string>();
  let isCa = false;
  const wrapper = fields.find((f) => f.tag === 0xa3); // [3] EXPLICIT, version 3 only
  if (!wrapper) return { oids, isCa };
  for (const extension of children(raw, children(raw, wrapper)[0])) {
    const parts = children(raw, extension); // id, optional "critical", value
    const id = parts[0];
    const value = parts[parts.length - 1];
    if (!id || id.tag !== 0x06 || !value || value.tag !== 0x04) throw new Error('unreadable extension in certificate');
    const oid = hex(content(raw, id));
    if (oids.has(oid)) throw new Error('an extension appears twice in a certificate');
    oids.add(oid);
    if (oid === BASIC_CONSTRAINTS) {
      // An OCTET STRING holding SEQUENCE { cA BOOLEAN DEFAULT FALSE, … }.
      const inner = raw.subarray(value.contentStart, value.end);
      const first = children(inner, der(inner, 0))[0];
      isCa = first?.tag === 0x01 && first.end - first.contentStart === 1 && inner[first.contentStart] === 0xff;
    }
  }
  return { oids, isCa };
}

/** "261214120000Z" (two-digit year) or "20261214120000Z" → milliseconds. */
function certTime(bytes: Uint8Array, node: Der): number {
  const value = new TextDecoder().decode(content(bytes, node));
  const digits = node.tag === 0x17 ? `${Number(value.slice(0, 2)) < 50 ? '20' : '19'}${value}` : value;
  const [, y, mo, d, h, mi, s] = digits.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/) ?? [];
  if (!y) throw new Error('unreadable date in certificate');
  return Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
}

type Certificate = {
  raw: Uint8Array<ArrayBuffer>;
  signed: Uint8Array; // the part the issuer signed
  signatureHash: 'SHA-256' | 'SHA-384';
  signature: { r: Uint8Array; s: Uint8Array };
  publicKey: Uint8Array; // SubjectPublicKeyInfo, as WebCrypto imports it
  curve: { name: 'P-256' | 'P-384'; size: number };
  issuer: string;
  subject: string;
  notBefore: number;
  notAfter: number;
  /** May it issue certificates (basicConstraints cA)? */
  isCa: boolean;
  /** The object identifiers of its extensions, as hex. */
  extensions: Set<string>;
};

export function parseCertificate(raw: Uint8Array<ArrayBuffer>): Certificate {
  const [tbs, algorithm, signatureBits] = children(raw, der(raw, 0));
  const fields = children(raw, tbs);
  const first = fields[0]?.tag === 0xa0 ? 1 : 0; // an optional version field comes first
  const [issuer, validity, subject, spki] = fields.slice(first + 2, first + 6);
  if (!spki || !signatureBits) throw new Error('not an X.509 certificate');
  const [notBefore, notAfter] = children(raw, validity);
  const signatureHash = SIGNATURE_HASH[hex(content(raw, children(raw, algorithm)[0]))];
  const curve = CURVES[hex(content(raw, children(raw, children(raw, spki)[0])[1] ?? spki))];
  if (!signatureHash || !curve) throw new Error('certificate uses an algorithm other than ECDSA P-256/P-384');
  // The signature is a bit string (one leading byte) holding a record of two integers.
  const signature = raw.subarray(signatureBits.contentStart + 1, signatureBits.end);
  const [r, s] = children(signature, der(signature, 0));
  const { oids, isCa } = extensions(raw, fields);
  return {
    raw,
    signed: whole(raw, tbs),
    signatureHash,
    signature: { r: content(signature, r), s: content(signature, s) },
    publicKey: whole(raw, spki),
    curve,
    issuer: hex(whole(raw, issuer)),
    subject: hex(whole(raw, subject)),
    notBefore: certTime(raw, notBefore),
    notAfter: certTime(raw, notAfter),
    isCa,
    extensions: oids,
  };
}

/** Two integers of any length → the fixed-width form WebCrypto verifies (r then s). */
function fixedWidth(signature: { r: Uint8Array; s: Uint8Array }, size: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(size * 2);
  const put = (value: Uint8Array, end: number) => {
    let start = 0;
    while (start < value.length - 1 && value[start] === 0) start++;
    const trimmed = value.subarray(start);
    if (trimmed.length > size) throw new Error('signature does not fit the key');
    out.set(trimmed, end - trimmed.length);
  };
  put(signature.r, size);
  put(signature.s, size * 2);
  return out;
}

const verifyKey = (cert: Certificate) => crypto.subtle.importKey('spki', cert.publicKey as Uint8Array<ArrayBuffer>, { name: 'ECDSA', namedCurve: cert.curve.name }, false, ['verify']);

/** Did `issuer` sign `cert`? */
async function signedBy(cert: Certificate, issuer: Certificate): Promise<boolean> {
  if (cert.issuer !== issuer.subject) return false;
  return await crypto.subtle.verify({ name: 'ECDSA', hash: cert.signatureHash }, await verifyKey(issuer), fixedWidth(cert.signature, issuer.curve.size), cert.signed as Uint8Array<ArrayBuffer>);
}

export const fingerprint = async (raw: Uint8Array<ArrayBuffer>) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', raw)));
/** "9E:8B:…" or "9e8b…" → "9e8b…". */
export const normalFingerprint = (value: string) => value.replace(/[^0-9a-f]/gi, '').toLowerCase();

// ─── Verifying what Apple signed ─────────────────────────────────────────

/**
 * Verifies a JWS from Apple and returns its payload. Throws unless all of
 * this holds:
 *   - the header says ES256 and carries a chain of exactly three
 *     certificates (x5c): signing certificate, intermediate, root,
 *   - every certificate is valid today and signed by the next one,
 *   - the root signed itself and has the fingerprint we trust,
 *   - the intermediate is a CA and carries Apple's marker for it, and the
 *     signing certificate carries Apple's marker for App Store signing
 *     (APPLE_OID above): other certificates under the same root don't count,
 *   - the signing certificate's key verifies the JWS signature.
 * These are the checks of Apple's own library, except one: revocation
 * (OCSP) is not checked (see docs/decisions.md 35).
 */
export async function verifyAppleJws(jws: string, rootSha256: string, now = Date.now()): Promise<Record<string, unknown>> {
  const parts = jws.split('.');
  if (parts.length !== 3) throw new Error('not a JWS');
  let header: { alg?: string; x5c?: string[] };
  try {
    header = JSON.parse(new TextDecoder().decode(base64ToBytes(parts[0])));
  } catch {
    throw new Error('unreadable JWS header');
  }
  if (header.alg !== 'ES256') throw new Error(`unexpected signature algorithm ${header.alg}`);
  if (!Array.isArray(header.x5c) || header.x5c.length === 0) throw new Error('missing certificate chain');
  if (header.x5c.length !== 3 || header.x5c.some((entry) => typeof entry !== 'string')) throw new Error('the certificate chain must be exactly: signing certificate, intermediate, root');

  const chain = header.x5c.map((entry) => parseCertificate(base64ToBytes(entry)));
  for (const cert of chain) if (now < cert.notBefore || now > cert.notAfter) throw new Error('a certificate in the chain is not valid at this time');
  for (let i = 0; i < chain.length - 1; i++) if (!(await signedBy(chain[i], chain[i + 1]))) throw new Error('the certificate chain is broken');
  const root = chain[chain.length - 1];
  if (!(await signedBy(root, root))) throw new Error('the chain does not end in a root certificate');
  if (!normalFingerprint(rootSha256) || (await fingerprint(root.raw)) !== normalFingerprint(rootSha256)) throw new Error('the chain does not end in the trusted root');

  const [leaf, intermediate] = chain;
  if (!root.isCa || !intermediate.isCa) throw new Error('a certificate in the chain may not issue certificates');
  if (!intermediate.extensions.has(APPLE_OID.intermediate)) throw new Error('the intermediate certificate is not the one for App Store signing');
  if (leaf.isCa || !leaf.extensions.has(APPLE_OID.signing)) throw new Error('the signing certificate is not one for App Store notifications');
  if (leaf.curve.name !== 'P-256') throw new Error('the signing key is not a P-256 key');
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, await verifyKey(leaf), base64ToBytes(parts[2]), text.encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw new Error('the signature does not match');
  return JSON.parse(new TextDecoder().decode(base64ToBytes(parts[1])));
}

// ─── The answer ──────────────────────────────────────────────────────────

/** A row of apple_consumption_evidence(). */
export type Evidence = {
  user_id: string;
  consented: boolean;
  entitlement_granted: boolean;
  calls: number;
  failed_calls: number;
  active_days: number;
  cost_micro_usd: number;
  budget_micro_usd: number;
};

/** The body of Send Consumption Information (v2). */
export type ConsumptionBody = {
  customerConsented: true;
  deliveryStatus: 'DELIVERED' | 'UNDELIVERED_QUALITY_ISSUE' | 'UNDELIVERED_WRONG_ITEM' | 'UNDELIVERED_SERVER_OUTAGE' | 'UNDELIVERED_OTHER';
  sampleContentProvided: boolean;
  refundPreference: 'DECLINE' | 'GRANT_FULL' | 'GRANT_PRORATED';
};

export type Answer =
  | { status: 'user_unknown' | 'no_consent'; body: null; reason: string }
  | { status: 'prepared'; body: ConsumptionBody; reason: string };

/** From this share of the subscriber's monthly AI budget on, usage counts as "used it fully". */
export const HEAVY_USE_SHARE = 0.5;

/**
 * What we tell Apple, from what we know. Apple decides; this is our view.
 *
 *   No account for the transaction      → nothing to say (user_unknown).
 *   The user didn't consent             → nothing may be sent (Apple's rule).
 *   We never had the subscription on record, or most of their AI calls failed
 *                                       → not delivered; refund in full.
 *   Delivered but never used            → refund in full.
 *   Used a little                       → refund the unused part.
 *   Used at least half of a month's AI budget → decline.
 *
 * `consumptionPercentage` is left out: for auto-renewable subscriptions
 * Apple requires that and works it out from the elapsed time.
 */
export function consumptionAnswer(evidence: Evidence | null, sampleContentProvided: boolean): Answer {
  if (!evidence) return { status: 'user_unknown', body: null, reason: 'no account matches this transaction' };
  if (!evidence.consented) return { status: 'no_consent', body: null, reason: 'the user has not agreed to share usage data with Apple' };

  const calls = Number(evidence.calls);
  const failed = Number(evidence.failed_calls);
  const answer = (deliveryStatus: ConsumptionBody['deliveryStatus'], refundPreference: ConsumptionBody['refundPreference'], reason: string): Answer => ({
    status: 'prepared',
    body: { customerConsented: true, deliveryStatus, sampleContentProvided, refundPreference },
    reason,
  });

  if (!evidence.entitlement_granted) return answer('UNDELIVERED_OTHER', 'GRANT_FULL', 'no subscription is on record for this account');
  if (calls >= 5 && failed / calls > 0.5) return answer('UNDELIVERED_SERVER_OUTAGE', 'GRANT_FULL', `${failed} of ${calls} AI calls since the purchase failed`);
  if (calls - failed === 0) return answer('DELIVERED', 'GRANT_FULL', 'the subscription was active but never used');
  const share = Number(evidence.budget_micro_usd) > 0 ? Number(evidence.cost_micro_usd) / Number(evidence.budget_micro_usd) : 0;
  if (share >= HEAVY_USE_SHARE) return answer('DELIVERED', 'DECLINE', `used ${Math.round(share * 100)} % of a month's AI budget since the purchase`);
  return answer('DELIVERED', 'GRANT_PRORATED', `used ${Math.round(share * 100)} % of a month's AI budget since the purchase`);
}

// ─── Sending (off by default) ────────────────────────────────────────────

export type AppleApiKey = { issuerId: string; keyId: string; privateKeyPem: string; bundleId: string };

/**
 * The token App Store Server API requests are signed in with: ES256,
 * audience "appstoreconnect-v1", valid for at most 60 minutes (here: 5).
 */
export async function appStoreToken(key: AppleApiKey, now = Date.now()): Promise<string> {
  const pkcs8 = base64ToBytes(key.privateKeyPem.replace(/-----[A-Z ]+-----/g, ''));
  const signingKey = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const iat = Math.floor(now / 1000);
  const unsigned = `${jsonToBase64Url({ alg: 'ES256', kid: key.keyId, typ: 'JWT' })}.${jsonToBase64Url({ iss: key.issuerId, iat, exp: iat + 300, aud: 'appstoreconnect-v1', bid: key.bundleId })}`;
  const signature = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingKey, text.encode(unsigned)));
  return `${unsigned}.${bytesToBase64Url(signature)}`;
}

const API_HOST = { Production: 'https://api.storekit.apple.com', Sandbox: 'https://api.storekit-sandbox.apple.com' };

/** PUT the prepared body to Apple. Resolves on HTTP 202, throws otherwise. */
export async function sendConsumption(key: AppleApiKey, environment: string | null, transactionId: string, body: ConsumptionBody, fetchFn: typeof fetch = fetch): Promise<void> {
  const host = environment === 'Sandbox' ? API_HOST.Sandbox : API_HOST.Production;
  const res = await fetchFn(`${host}/inApps/v2/transactions/consumption/${encodeURIComponent(transactionId)}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${await appStoreToken(key)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const answer = await res.text();
  if (res.status !== 202) throw new Error(`Apple answered HTTP ${res.status}${answer ? `: ${answer.slice(0, 200)}` : ''}`);
}

// ─── Handling one notification ───────────────────────────────────────────

export type AppleConfig = {
  rootSha256: string;
  /** Our app. Apple signs notifications for every app with the same certificates, so this is what makes one "ours". */
  bundleId: string;
  sampleContentProvided: boolean;
  /** Set only when sending is switched on and the API key is complete. */
  send?: AppleApiKey;
  fetch?: typeof fetch;
};

export function appleConfig(env: (name: string) => string | undefined = (name) => Deno.env.get(name)): AppleConfig | null {
  const rootSha256 = env('APPLE_ROOT_CA_SHA256');
  const bundleId = env('APPLE_BUNDLE_ID');
  if (!rootSha256 || !bundleId) return null;
  const [issuerId, keyId, privateKeyPem] = [env('APPLE_ISSUER_ID'), env('APPLE_KEY_ID'), env('APPLE_PRIVATE_KEY')];
  const send = env('APPLE_SEND_CONSUMPTION') === 'true' && issuerId && keyId && privateKeyPem ? { issuerId, keyId, privateKeyPem, bundleId } : undefined;
  return { rootSha256, bundleId, sampleContentProvided: env('APPLE_SAMPLE_CONTENT') !== 'false', send };
}

/** Apple wants the answer within 12 hours of the notification. */
export const RESPOND_WITHIN_MS = 12 * 3_600_000;

type Notification = {
  notificationUUID?: string;
  notificationType?: string;
  subtype?: string;
  signedDate?: number;
  data?: { bundleId?: string; environment?: string; consumptionRequestReason?: string; signedTransactionInfo?: string; signedRenewalInfo?: string; [key: string]: unknown };
  [key: string]: unknown;
};
type Transaction = { bundleId?: string; transactionId?: string; originalTransactionId?: string; appAccountToken?: string; productId?: string; purchaseDate?: number; [key: string]: unknown };

const iso = (ms: unknown) => (typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null);

/**
 * Verify → store → claim → prepare → mark. Returns the HTTP status for
 * Apple: 200 when the notification is handled (or was before).
 */
export async function handleNotification(admin: SupabaseClient, config: AppleConfig, signedPayload: string, now = Date.now()): Promise<{ http: number; body: Record<string, unknown> }> {
  // 1. Is it from Apple? The notification and the transaction inside it are signed separately.
  let notification: Notification;
  let transaction: Transaction | null = null;
  try {
    notification = await verifyAppleJws(signedPayload, config.rootSha256, now);
    if (notification.data?.signedTransactionInfo) transaction = await verifyAppleJws(notification.data.signedTransactionInfo, config.rootSha256, now);
  } catch (err) {
    console.warn('apple-notifications: refused:', err instanceof Error ? err.message : String(err));
    return { http: 401, body: { error: 'The signature could not be verified.' } };
  }
  const uuid = notification.notificationUUID;
  const type = notification.notificationType;
  if (typeof uuid !== 'string' || !uuid || typeof type !== 'string' || !type) return { http: 400, body: { error: 'Not a notification: notificationUUID and notificationType are required.' } };

  // 2. Store once. The signed originals are replaced by the decoded transaction.
  const { signedTransactionInfo: _t, signedRenewalInfo: _r, ...data } = notification.data ?? {};
  const { error: insertError } = await admin.from('apple_notifications').upsert(
    { notification_uuid: uuid, type, subtype: notification.subtype ?? null, environment: data.environment ?? null, signed_at: iso(notification.signedDate), payload: { ...notification, data: { ...data, transaction } } },
    { onConflict: 'notification_uuid', ignoreDuplicates: true },
  );
  if (insertError) return { http: 500, body: { error: 'could not store the notification' } };

  // 3. Take it; only one delivery handles it.
  const { data: claimed, error: claimError } = await admin.rpc('apple_claim_notification', { p_notification_uuid: uuid });
  if (claimError) return { http: 500, body: { error: 'could not claim the notification' } };
  if (!claimed) {
    const { data: row } = await admin.from('apple_notifications').select('status').eq('notification_uuid', uuid).maybeSingle();
    if (row?.status === 'processed' || row?.status === 'ignored') return { http: 200, body: { ok: true, duplicate: true } };
    return { http: 409, body: { error: 'this notification is being handled right now' } };
  }

  // 4. Prepare, 5. mark.
  try {
    const outcome = await prepare(admin, config, notification, data, transaction, now);
    await admin.from('apple_notifications').update({ status: outcome.status, note: outcome.note, processed_at: new Date().toISOString() }).eq('notification_uuid', uuid);
    // Apple needs the 200 and nothing else. What was decided stays in our tables:
    // the answer would tell a caller whether an account exists and consented.
    return { http: 200, body: { ok: true } };
  } catch (err) {
    const note = err instanceof Error ? err.message : String(err);
    console.error('Apple notification failed:', uuid, type, note);
    await admin.from('apple_notifications').update({ status: 'failed', note }).eq('notification_uuid', uuid);
    return { http: 500, body: { error: 'the notification is stored and will be tried again' } };
  }
}

async function prepare(
  admin: SupabaseClient,
  config: AppleConfig,
  notification: Notification,
  data: NonNullable<Notification['data']>,
  transaction: Transaction | null,
  now: number,
): Promise<{ status: 'processed' | 'ignored'; note: string | null; request?: string }> {
  // Genuine, but not ours: both the notification and the transaction inside it name their app.
  if (data.bundleId !== config.bundleId || (transaction && transaction.bundleId !== config.bundleId)) return { status: 'ignored', note: 'for another app' };
  if (notification.notificationType !== 'CONSUMPTION_REQUEST') return { status: 'ignored', note: 'subscription changes reach us through RevenueCat' };
  if (!transaction?.transactionId) throw new Error('a CONSUMPTION_REQUEST without a transaction');

  // Usage counts from the purchase on (or, if Apple sent no date, from the last 30 days).
  const since = iso(transaction.purchaseDate) ?? new Date(now - 30 * 86_400_000).toISOString();
  const { data: rows, error } = await admin.rpc('apple_consumption_evidence', {
    p_app_account_token: transaction.appAccountToken ?? null,
    p_original_transaction_id: transaction.originalTransactionId ?? null,
    p_since: since,
  });
  if (error) throw new Error(`apple_consumption_evidence failed: ${error.message}`);
  const evidence = ((rows ?? []) as Evidence[])[0] ?? null;
  const answer = consumptionAnswer(evidence, config.sampleContentProvided);

  const request = {
    notification_uuid: notification.notificationUUID,
    transaction_id: transaction.transactionId,
    original_transaction_id: transaction.originalTransactionId ?? null,
    user_id: evidence?.user_id ?? null,
    product_id: transaction.productId ?? null,
    environment: data.environment ?? null,
    reason: data.consumptionRequestReason ?? null,
    purchased_at: iso(transaction.purchaseDate),
    respond_by: new Date((typeof notification.signedDate === 'number' ? notification.signedDate : now) + RESPOND_WITHIN_MS).toISOString(),
    status: answer.status as string,
    request_body: answer.body,
    evidence: evidence ? { since, calls: evidence.calls, failed_calls: evidence.failed_calls, active_days: evidence.active_days, cost_micro_usd: evidence.cost_micro_usd, budget_micro_usd: evidence.budget_micro_usd, entitlement_granted: evidence.entitlement_granted, consented: evidence.consented } : null,
    note: answer.reason,
    sent_at: null as string | null,
  };

  // Send only if switched on, and never without a prepared (= consented) answer.
  if (answer.status === 'prepared' && config.send) {
    try {
      await sendConsumption(config.send, request.environment, request.transaction_id, answer.body, config.fetch);
      request.status = 'sent';
      request.sent_at = new Date().toISOString();
    } catch (err) {
      request.status = 'send_failed';
      request.note = `${answer.reason}; sending failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  const { error: saveError } = await admin.from('apple_consumption_requests').upsert(request, { onConflict: 'notification_uuid' });
  if (saveError) throw new Error(`storing the consumption request failed: ${saveError.message}`);
  return { status: 'processed', note: request.status, request: request.status };
}
