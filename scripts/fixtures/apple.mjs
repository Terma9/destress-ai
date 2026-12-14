/**
 * Apple fixtures for the tests: App Store Server Notifications (version 2)
 * in the documented shape, signed with the throwaway certificate chain in
 * scripts/fixtures/apple/ (see the README there; it is not Apple's).
 *
 * Formats (checked on 2026-12-14):
 *   https://developer.apple.com/documentation/appstoreservernotifications/responsebodyv2decodedpayload
 *   https://developer.apple.com/documentation/appstoreserverapi/jwstransactiondecodedpayload
 */
import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';

const dir = new URL('./apple/', import.meta.url);
const pem = (name) => readFileSync(new URL(name, dir), 'utf8');
const der = (name) => pem(name).replace(/-----[A-Z ]+-----/g, '').replace(/\s/g, '');
const b64url = (value) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

const CHAINS = {
  // Like Apple's: signing certificate, intermediate, root.
  test: { key: 'leaf.key', x5c: ['leaf.pem', 'inter.pem', 'root.pem'] },
  // A valid chain, but under a root we don't trust.
  forged: { key: 'other-leaf.key', x5c: ['other-leaf.pem', 'other-inter.pem', 'other-root.pem'] },
  // Under the trusted root, but a certificate for another purpose (no App Store signing marker).
  otherPurpose: { key: 'unmarked-leaf.key', x5c: ['unmarked-leaf.pem', 'inter.pem', 'root.pem'] },
  // The right certificates, signed with somebody else's key.
  wrongKey: { key: 'other-leaf.key', x5c: ['leaf.pem', 'inter.pem', 'root.pem'] },
};

/** Signs a payload as a JWS (ES256) with one of the test chains. */
export function signJws(payload, chain = 'test') {
  const { key, x5c } = CHAINS[chain];
  const unsigned = `${b64url({ alg: 'ES256', x5c: x5c.map(der) })}.${b64url(payload)}`;
  const signature = sign('sha256', Buffer.from(unsigned), { key: createPrivateKey(pem(key)), dsaEncoding: 'ieee-p1363' });
  return `${unsigned}.${signature.toString('base64url')}`;
}

export const BUNDLE_ID = 'com.example.destress'; // APPLE_BUNDLE_ID in supabase/functions/.env.mock

/** The decoded transaction of a monthly subscription. */
export function transaction(fields = {}) {
  const id = String(2_000_000_000_000_000 + Math.floor(Math.random() * 1e15));
  return {
    transactionId: id,
    originalTransactionId: id,
    bundleId: BUNDLE_ID,
    productId: 'destress_monthly',
    subscriptionGroupIdentifier: '21500000',
    purchaseDate: Date.now() - 5 * 86_400_000,
    originalPurchaseDate: Date.now() - 5 * 86_400_000,
    expiresDate: Date.now() + 25 * 86_400_000,
    quantity: 1,
    type: 'Auto-Renewable Subscription',
    inAppOwnershipType: 'PURCHASED',
    signedDate: Date.now(),
    environment: 'Production',
    transactionReason: 'PURCHASE',
    storefront: 'DEU',
    storefrontId: '143443',
    price: 7990,
    currency: 'EUR',
    ...fields,
  };
}

/**
 * The HTTP body Apple posts: `{ signedPayload }`. `tx` is the decoded
 * transaction (signed separately, as Apple does); `fields` overrides
 * top-level fields, `data` fields inside `data`.
 */
export function notification(type, tx, { fields = {}, data = {}, chain = 'test' } = {}) {
  const payload = {
    notificationType: type,
    notificationUUID: crypto.randomUUID(),
    version: '2.0',
    signedDate: Date.now(),
    data: {
      appAppleId: 6470000000,
      bundleId: BUNDLE_ID,
      bundleVersion: '42',
      environment: 'Production',
      ...(type === 'CONSUMPTION_REQUEST' ? { consumptionRequestReason: 'UNSATISFIED_WITH_PURCHASE' } : {}),
      ...(tx ? { signedTransactionInfo: signJws(tx, chain) } : {}),
      ...data,
    },
    ...fields,
  };
  return { payload, body: { signedPayload: signJws(payload, chain) } };
}
