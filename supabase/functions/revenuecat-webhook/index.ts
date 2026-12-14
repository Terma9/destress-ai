/**
 * revenuecat-webhook — RevenueCat tells us that a subscription changed.
 *
 * Request:  POST { api_version: "1.0", event: { id, type, app_user_id, … } }
 *           from RevenueCat's servers, with the Authorization header value
 *           (and, if switched on, the signature) configured in its dashboard.
 * Response: 200 when the event is handled, or was handled before.
 *           Anything else makes RevenueCat send it again.
 *
 * Not called by the app and not by a user: there is no login here
 * (`verify_jwt = false` in supabase/config.toml). The function checks itself
 * that the caller is RevenueCat, and refuses everything if no secret is set.
 *
 * What it does is in _shared/billing/revenuecat.ts: store the event once,
 * read the user's current state from RevenueCat, store it if newer.
 */
import { adminClient } from '../_shared/billing/admin.ts';
import { handleEvent, parseEvent, revenueCatConfig, verifyWebhook } from '../_shared/billing/revenuecat.ts';

/** RevenueCat's events are a few KB. Anything much larger is not from RevenueCat. */
const MAX_BYTES = 256 * 1024;

export default {
  async fetch(req: Request): Promise<Response> {
    if (req.method !== 'POST') return Response.json({ error: 'Use POST.' }, { status: 405 });

    // The signature is calculated over the exact bytes, so read the body as text first.
    const raw = await req.text();
    if (raw.length > MAX_BYTES) return Response.json({ error: 'Too large.' }, { status: 413 });

    const verdict = await verifyWebhook(req.headers, raw, {
      authHeader: Deno.env.get('REVENUECAT_WEBHOOK_AUTH') || undefined,
      signingSecret: Deno.env.get('REVENUECAT_WEBHOOK_SECRET') || undefined,
    });
    if (verdict === 'not-configured') {
      console.error('revenuecat-webhook: neither REVENUECAT_WEBHOOK_AUTH nor REVENUECAT_WEBHOOK_SECRET is set; refusing all events.');
      return Response.json({ error: 'Webhook is not configured.' }, { status: 503 });
    }
    if (verdict !== 'ok') return Response.json({ error: 'Unauthorized.' }, { status: 401 });

    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return Response.json({ error: 'Not JSON.' }, { status: 400 });
    }
    const event = parseEvent(body);
    if (!event) return Response.json({ error: 'Not a RevenueCat event: event.id and event.type are required.' }, { status: 400 });

    const { http, body: answer } = await handleEvent(adminClient(), revenueCatConfig(), event);
    return Response.json(answer, { status: http });
  },
};
