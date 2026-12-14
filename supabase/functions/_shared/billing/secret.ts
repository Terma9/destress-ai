/**
 * Comparing a secret a caller sent with the one we expect, for the two
 * endpoints that aren't called by a signed-in user (the RevenueCat webhook
 * and the daily job).
 */
const encoder = new TextEncoder();

/** Compares two strings without leaking, through timing, where they differ. */
export function sameString(a: string, b: string): boolean {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ (y[i % (y.length || 1)] ?? 0);
  return diff === 0;
}
