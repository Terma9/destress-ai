/**
 * apple-notifications — App Store Server Notifications (version 2).
 *
 * Request:  POST { signedPayload: "<JWS signed by Apple>" } from Apple's
 *           servers (or forwarded by RevenueCat, which usually owns the
 *           one notification URL an app can have).
 * Response: 200 when the notification is handled, or was handled before.
 *
 * Not called by the app and not by a user: there is no login here
 * (`verify_jwt = false`). The proof of origin is Apple's signature, checked
 * against the root certificate configured in APPLE_ROOT_CA_SHA256; without
 * that setting everything is refused.
 *
 * Only CONSUMPTION_REQUEST leads to work: the answer Apple asks for within
 * 12 hours is prepared and stored (_shared/billing/apple.ts). It is sent
 * only if APPLE_SEND_CONSUMPTION=true.
 */
import { adminClient } from '../_shared/billing/admin.ts';
import { appleConfig, handleNotification } from '../_shared/billing/apple.ts';

/** A notification is a few KB of signed text. */
const MAX_BYTES = 256 * 1024;

export default {
  async fetch(req: Request): Promise<Response> {
    if (req.method !== 'POST') return Response.json({ error: 'Use POST.' }, { status: 405 });

    const config = appleConfig();
    if (!config) {
      console.error('apple-notifications: APPLE_ROOT_CA_SHA256 is not set; refusing all notifications.');
      return Response.json({ error: 'Notifications are not configured.' }, { status: 503 });
    }

    const raw = await req.text();
    if (raw.length > MAX_BYTES) return Response.json({ error: 'Too large.' }, { status: 413 });
    let signedPayload: unknown;
    try {
      signedPayload = (JSON.parse(raw) as { signedPayload?: unknown })?.signedPayload;
    } catch {
      return Response.json({ error: 'Not JSON.' }, { status: 400 });
    }
    if (typeof signedPayload !== 'string' || !signedPayload) return Response.json({ error: 'signedPayload is required.' }, { status: 400 });

    const { http, body } = await handleNotification(adminClient(), config, signedPayload);
    return Response.json(body, { status: http });
  },
};
