/**
 * Unit tests for Apple's refund requests: the signature and certificate
 * chain check, the answer we prepare from the usage, and the (switched-off)
 * sending. Fixtures are signed with the throwaway chain in
 * scripts/fixtures/apple/ (not Apple's).
 *
 * The real function is tested against the local stack in scripts/test-apple.mjs.
 *
 * Run: npm run test:unit
 */
import { assert, assertEquals, assertRejects } from 'jsr:@std/assert@1';
import {
  appleConfig,
  APPLE_OID,
  appStoreToken,
  consumptionAnswer,
  type Evidence,
  fingerprint,
  normalFingerprint,
  parseCertificate,
  sendConsumption,
  verifyAppleJws,
} from '../_shared/billing/apple.ts';

const dir = new URL('../../../scripts/fixtures/apple/', import.meta.url);
const pem = (name: string) => Deno.readTextFileSync(new URL(name, dir));
const b64 = (name: string) => pem(name).replace(/-----[A-Z ]+-----/g, '').replace(/\s/g, '');
const bytes = (value: string) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
const b64url = (value: Uint8Array | string) => btoa(typeof value === 'string' ? value : String.fromCharCode(...value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const ROOT = await fingerprint(bytes(b64('root.pem')));

async function sign(payload: unknown, key = 'leaf.key', chain = ['leaf.pem', 'inter.pem', 'root.pem'], alg = 'ES256'): Promise<string> {
  const unsigned = `${b64url(JSON.stringify({ alg, x5c: chain.map(b64) }))}.${b64url(new TextEncoder().encode(JSON.stringify(payload)))}`;
  const signingKey = await crypto.subtle.importKey('pkcs8', bytes(b64(key)), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingKey, new TextEncoder().encode(unsigned)));
  return `${unsigned}.${b64url(signature)}`;
}

// ─── Certificates and signatures ─────────────────────────────────────────

Deno.test('certificate: the fields the chain check needs are read from the DER', () => {
  const leaf = parseCertificate(bytes(b64('leaf.pem')));
  const inter = parseCertificate(bytes(b64('inter.pem')));
  const root = parseCertificate(bytes(b64('root.pem')));
  assertEquals([leaf.curve.name, inter.curve.name, root.curve.name], ['P-256', 'P-384', 'P-384']);
  assertEquals(leaf.signatureHash, 'SHA-384');
  assertEquals(leaf.issuer, inter.subject);
  assertEquals(inter.issuer, root.subject);
  assertEquals(root.issuer, root.subject);
  assert(leaf.notBefore < Date.now() && leaf.notAfter > Date.now());
  // Who may issue certificates, and Apple's purpose markers.
  assertEquals([leaf.isCa, inter.isCa, root.isCa], [false, true, true]);
  assert(leaf.extensions.has(APPLE_OID.signing) && !leaf.extensions.has(APPLE_OID.intermediate));
  assert(inter.extensions.has(APPLE_OID.intermediate) && !inter.extensions.has(APPLE_OID.signing));
  assert(!parseCertificate(bytes(b64('unmarked-leaf.pem'))).extensions.has(APPLE_OID.signing));
  assertEquals(parseCertificate(bytes(b64('not-a-ca.pem'))).isCa, false);
});

Deno.test('JWS: only certificates made for App Store signing count, not every certificate of the root', async () => {
  // Each of these chains is correctly signed all the way up to the trusted root.
  // A certificate of the same CA for another purpose:
  await assertRejects(async () => verifyAppleJws(await sign({ a: 1 }, 'unmarked-leaf.key', ['unmarked-leaf.pem', 'inter.pem', 'root.pem']), ROOT), Error, 'not one for App Store notifications');
  // The right kind of signing certificate, issued by an intermediate for another purpose:
  await assertRejects(async () => verifyAppleJws(await sign({ a: 1 }, 'under-unmarked-leaf.key', ['under-unmarked-leaf.pem', 'unmarked-inter.pem', 'root.pem']), ROOT), Error, 'intermediate certificate is not the one');
  // Issued by a certificate that may not issue certificates at all:
  await assertRejects(async () => verifyAppleJws(await sign({ a: 1 }, 'under-not-a-ca-leaf.key', ['under-not-a-ca-leaf.pem', 'not-a-ca.pem', 'root.pem']), ROOT), Error, 'may not issue certificates');
});

Deno.test('JWS: the chain is exactly signing certificate, intermediate, root', async () => {
  await assertRejects(async () => verifyAppleJws(await sign({ a: 1 }, 'leaf.key', ['leaf.pem', 'inter.pem']), ROOT), Error, 'exactly');
  await assertRejects(async () => verifyAppleJws(await sign({ a: 1 }, 'leaf.key', ['leaf.pem', 'inter.pem', 'root.pem', 'root.pem']), ROOT), Error, 'exactly');
  await assertRejects(async () => verifyAppleJws(await sign({ a: 1 }, 'leaf.key', ['leaf.pem']), ROOT), Error, 'exactly');
});

Deno.test('JWS: a payload signed with the trusted chain is returned', async () => {
  const payload = await verifyAppleJws(await sign({ notificationType: 'TEST', n: 1 }), ROOT);
  assertEquals(payload, { notificationType: 'TEST', n: 1 });
  // The fingerprint may be written with colons and in upper case, as tools print it.
  const printed = ROOT.toUpperCase().match(/.{2}/g)!.join(':');
  assertEquals(normalFingerprint(printed), ROOT);
  assertEquals(await verifyAppleJws(await sign({ ok: true }), printed), { ok: true });
});

Deno.test('JWS: another root, another key, a changed payload or a changed signature are refused', async () => {
  const forged = await sign({ a: 1 }, 'other-leaf.key', ['other-leaf.pem', 'other-inter.pem', 'other-root.pem']);
  await assertRejects(() => verifyAppleJws(forged, ROOT), Error, 'trusted root');
  const wrongKey = await sign({ a: 1 }, 'other-leaf.key');
  await assertRejects(() => verifyAppleJws(wrongKey, ROOT), Error, 'signature does not match');
  const [h, , s] = (await sign({ a: 1 })).split('.');
  await assertRejects(() => verifyAppleJws(`${h}.${b64url(new TextEncoder().encode('{"a":2}'))}.${s}`, ROOT), Error, 'signature does not match');
  await assertRejects(() => verifyAppleJws(`${h}.${b64url(new TextEncoder().encode('{"a":1}'))}.${b64url(new Uint8Array(64))}`, ROOT), Error, 'signature does not match');
});

Deno.test('JWS: a chain whose links did not sign each other is refused', async () => {
  // The intermediate replaced by the root: the root did not sign the leaf.
  await assertRejects(async () => verifyAppleJws(await sign({ a: 1 }, 'leaf.key', ['leaf.pem', 'root.pem', 'root.pem']), ROOT), Error, 'chain is broken');
  // A foreign leaf under our intermediate and root.
  await assertRejects(async () => verifyAppleJws(await sign({ a: 1 }, 'other-leaf.key', ['other-leaf.pem', 'inter.pem', 'root.pem']), ROOT), Error, 'chain is broken');
  // A chain that ends in an intermediate: not a root.
  await assertRejects(async () => verifyAppleJws(await sign({ a: 1 }, 'leaf.key', ['leaf.pem', 'inter.pem', 'inter.pem']), ROOT), Error, 'chain is broken');
  // A foreign chain with our root appended would need our root's signature on their intermediate.
  await assertRejects(async () => verifyAppleJws(await sign({ a: 1 }, 'other-leaf.key', ['other-leaf.pem', 'other-inter.pem', 'root.pem']), ROOT), Error, 'chain is broken');
});

Deno.test('JWS: certificates must be valid at the time of the check', async () => {
  const jws = await sign({ a: 1 });
  const leaf = parseCertificate(bytes(b64('leaf.pem')));
  await assertRejects(() => verifyAppleJws(jws, ROOT, leaf.notAfter + 1000), Error, 'not valid at this time');
  await assertRejects(() => verifyAppleJws(jws, ROOT, leaf.notBefore - 1000), Error, 'not valid at this time');
});

Deno.test('JWS: no chain, another algorithm, no trusted root configured, or garbage are refused', async () => {
  const none = `${b64url(JSON.stringify({ alg: 'ES256' }))}.${b64url('{}')}.${b64url(new Uint8Array(64))}`;
  await assertRejects(() => verifyAppleJws(none, ROOT), Error, 'certificate chain');
  // "alg: none" and symmetric algorithms are the classic ways to forge a token.
  await assertRejects(async () => verifyAppleJws(await sign({ a: 1 }, 'leaf.key', ['leaf.pem', 'inter.pem', 'root.pem'], 'none'), ROOT), Error, 'algorithm');
  await assertRejects(async () => verifyAppleJws(await sign({ a: 1 }, 'leaf.key', ['leaf.pem', 'inter.pem', 'root.pem'], 'HS256'), ROOT), Error, 'algorithm');
  await assertRejects(async () => verifyAppleJws(await sign({ a: 1 }), ''), Error, 'trusted root');
  await assertRejects(() => verifyAppleJws('abc.def.ghi', ROOT), Error);
  await assertRejects(() => verifyAppleJws('not a token', ROOT), Error, 'not a JWS');
});

// ─── The answer ──────────────────────────────────────────────────────────

const evidence = (fields: Partial<Evidence> = {}): Evidence => ({ user_id: 'u', consented: true, entitlement_granted: true, calls: 10, failed_calls: 0, active_days: 3, cost_micro_usd: 300_000, budget_micro_usd: 3_246_000, ...fields });

Deno.test('answer: nobody we know, or no consent → nothing to send', () => {
  assertEquals(consumptionAnswer(null, true).status, 'user_unknown');
  const silent = consumptionAnswer(evidence({ consented: false }), true);
  assertEquals([silent.status, silent.body], ['no_consent', null]);
});

Deno.test('answer: delivered and used a little → refund the unused part', () => {
  const answer = consumptionAnswer(evidence(), true);
  assertEquals(answer.body, { customerConsented: true, deliveryStatus: 'DELIVERED', sampleContentProvided: true, refundPreference: 'GRANT_PRORATED' });
  assert(answer.reason.includes('9 %'));
});

Deno.test('answer: from half a month\'s AI budget on → decline', () => {
  assertEquals(consumptionAnswer(evidence({ cost_micro_usd: 1_622_999 }), true).body?.refundPreference, 'GRANT_PRORATED');
  assertEquals(consumptionAnswer(evidence({ cost_micro_usd: 1_623_000 }), true).body?.refundPreference, 'DECLINE');
});

Deno.test('answer: never used, never granted, or mostly failing → refund in full', () => {
  assertEquals(consumptionAnswer(evidence({ calls: 0, cost_micro_usd: 0 }), true).body, { customerConsented: true, deliveryStatus: 'DELIVERED', sampleContentProvided: true, refundPreference: 'GRANT_FULL' });
  assertEquals(consumptionAnswer(evidence({ calls: 3, failed_calls: 3, cost_micro_usd: 0 }), true).body?.refundPreference, 'GRANT_FULL');
  const notGranted = consumptionAnswer(evidence({ entitlement_granted: false }), true).body!;
  assertEquals([notGranted.deliveryStatus, notGranted.refundPreference], ['UNDELIVERED_OTHER', 'GRANT_FULL']);
  const outage = consumptionAnswer(evidence({ calls: 10, failed_calls: 6 }), true).body!;
  assertEquals([outage.deliveryStatus, outage.refundPreference], ['UNDELIVERED_SERVER_OUTAGE', 'GRANT_FULL']);
  // Half of the calls failing, or too few calls to judge, is not an outage.
  assertEquals(consumptionAnswer(evidence({ calls: 10, failed_calls: 5 }), true).body?.deliveryStatus, 'DELIVERED');
  assertEquals(consumptionAnswer(evidence({ calls: 4, failed_calls: 3 }), true).body?.deliveryStatus, 'DELIVERED');
});

Deno.test('answer: sampleContentProvided follows the setting; the body never has a consumption percentage', () => {
  const body = consumptionAnswer(evidence(), false).body!;
  assertEquals(body.sampleContentProvided, false);
  assert(!('consumptionPercentage' in body));
});

// ─── Sending ─────────────────────────────────────────────────────────────

async function apiKey() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  const privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...pkcs8))}\n-----END PRIVATE KEY-----`;
  return { key: { issuerId: 'issuer-1', keyId: 'KEY123', privateKeyPem, bundleId: 'com.example.destress' }, publicKey: pair.publicKey };
}
const fromB64url = (value: string) => bytes(value.replace(/-/g, '+').replace(/_/g, '/'));

Deno.test('token: ES256, audience appstoreconnect-v1, five minutes, signed with the API key', async () => {
  const { key, publicKey } = await apiKey();
  const now = Date.parse('2026-12-14T10:00:00Z');
  const [h, p, s] = (await appStoreToken(key, now)).split('.');
  assertEquals(JSON.parse(new TextDecoder().decode(fromB64url(h))), { alg: 'ES256', kid: 'KEY123', typ: 'JWT' });
  assertEquals(JSON.parse(new TextDecoder().decode(fromB64url(p))), { iss: 'issuer-1', iat: now / 1000, exp: now / 1000 + 300, aud: 'appstoreconnect-v1', bid: 'com.example.destress' });
  assert(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, fromB64url(s), new TextEncoder().encode(`${h}.${p}`)));
});

Deno.test('send: PUT to the v2 consumption endpoint of the right environment; 202 is success', async () => {
  const { key } = await apiKey();
  const seen: { url: string; method?: string; auth: string | null; body: unknown }[] = [];
  const fake = ((url: string, init: RequestInit) => {
    seen.push({ url, method: init.method, auth: new Headers(init.headers).get('Authorization'), body: JSON.parse(init.body as string) });
    return Promise.resolve(new Response(null, { status: 202 }));
  }) as unknown as typeof fetch;
  const body = consumptionAnswer(evidence(), true).body!;
  await sendConsumption(key, 'Production', '2000000123', body, fake);
  await sendConsumption(key, 'Sandbox', '2000000123', body, fake);
  assertEquals(seen[0].url, 'https://api.storekit.apple.com/inApps/v2/transactions/consumption/2000000123');
  assertEquals(seen[1].url, 'https://api.storekit-sandbox.apple.com/inApps/v2/transactions/consumption/2000000123');
  assertEquals(seen[0].method, 'PUT');
  assert(seen[0].auth!.startsWith('Bearer ey'));
  assertEquals(seen[0].body, body);
});

Deno.test('send: anything but 202 throws with Apple\'s answer', async () => {
  const { key } = await apiKey();
  const refuse = (() => Promise.resolve(Response.json({ errorCode: 4000033, errorMessage: 'Invalid request. The customer consented field is invalid.' }, { status: 400 }))) as unknown as typeof fetch;
  await assertRejects(() => sendConsumption(key, 'Production', '1', consumptionAnswer(evidence(), true).body!, refuse), Error, 'HTTP 400');
});

Deno.test('config: nothing without a trusted root AND our bundle id; sending only with the switch and a complete key', () => {
  assertEquals(appleConfig(() => undefined), null);
  assertEquals(appleConfig((name) => (name === 'APPLE_ROOT_CA_SHA256' ? 'AB:CD' : undefined)), null);
  assertEquals(appleConfig((name) => (name === 'APPLE_BUNDLE_ID' ? 'com.example.destress' : undefined)), null);
  const env: Record<string, string> = { APPLE_ROOT_CA_SHA256: 'AB:CD', APPLE_BUNDLE_ID: 'com.example.destress', APPLE_ISSUER_ID: 'i', APPLE_KEY_ID: 'k', APPLE_PRIVATE_KEY: 'pem' };
  const off = appleConfig((name) => env[name])!;
  assertEquals([off.rootSha256, off.bundleId, off.sampleContentProvided, off.send], ['AB:CD', 'com.example.destress', true, undefined]);
  env.APPLE_SEND_CONSUMPTION = 'true';
  assertEquals(appleConfig((name) => env[name])!.send, { issuerId: 'i', keyId: 'k', privateKeyPem: 'pem', bundleId: 'com.example.destress' });
  delete env.APPLE_PRIVATE_KEY;
  assertEquals(appleConfig((name) => env[name])!.send, undefined);
  env.APPLE_SAMPLE_CONTENT = 'false';
  assertEquals(appleConfig((name) => env[name])!.sampleContentProvided, false);
});
