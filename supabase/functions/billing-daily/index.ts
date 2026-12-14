/**
 * billing-daily — the money layer's daily job.
 *
 * Request:  POST { day?: "YYYY-MM-DD", steps?: ["reconciliation", "costs", "revenuecat"] }
 *           (default: yesterday in UTC, all steps)
 *           with `Authorization: Bearer <BILLING_JOB_SECRET>`.
 * Response: { day, reconciliation: [...], costs: {...}, revenuecat: {...} }
 *
 * Called by a scheduler once a day (docs/money-layer.md shows the pg_cron
 * line), not by the app and not by a user: there is no login here
 * (`verify_jwt = false`), the function checks the job secret itself and
 * refuses everything while none is set.
 *
 * What it does:
 *   1. Reconciliation: compares the day's cost log with Langfuse and OpenAI
 *      and stores every number that doesn't match (_shared/billing/reconcile.ts).
 *   2. Cost check: was the day's AI cost unusual (in total, for a feature,
 *      for one user)? Plus a forecast of the month (_shared/billing/anomaly.ts).
 *   3. RevenueCat: handles events that are still open in the inbox, e.g.
 *      because RevenueCat's API was down longer than its own retries last,
 *      and re-reads users whose subscription ran out without an event since
 *      (a lost renewal would otherwise leave a paying user on the free plan).
 * Each step reports its own result; one failing doesn't stop the others.
 * Running it twice for the same day is safe: results are replaced.
 */
import { adminClient } from '../_shared/billing/admin.ts';
import { checkCosts } from '../_shared/billing/anomaly.ts';
import { reconcileConfig, reconcileDay, yesterday } from '../_shared/billing/reconcile.ts';
import { recheckLapsed, retryOpenEvents, revenueCatConfig } from '../_shared/billing/revenuecat.ts';
import { sameString } from '../_shared/billing/secret.ts';

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export default {
  async fetch(req: Request): Promise<Response> {
    if (req.method !== 'POST') return Response.json({ error: 'Use POST.' }, { status: 405 });

    const secret = Deno.env.get('BILLING_JOB_SECRET');
    if (!secret) {
      console.error('billing-daily: BILLING_JOB_SECRET is not set; refusing all requests.');
      return Response.json({ error: 'The job is not configured.' }, { status: 503 });
    }
    if (!sameString(req.headers.get('Authorization') ?? '', `Bearer ${secret}`)) return Response.json({ error: 'Unauthorized.' }, { status: 401 });

    const body = (await req.json().catch(() => ({}))) as { day?: unknown; steps?: unknown };
    const day = body.day === undefined ? yesterday() : body.day;
    if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) {
      return Response.json({ error: 'day must look like 2026-12-13.' }, { status: 400 });
    }

    // Which steps to run; leaving it out runs all of them.
    const wanted = Array.isArray(body.steps) ? body.steps.map(String) : null;
    const runs = (step: string) => !wanted || wanted.includes(step);

    const admin = adminClient();
    const result: Record<string, unknown> = { day };
    let failed = false;

    if (runs('reconciliation')) try {
      result.reconciliation = await reconcileDay(admin, reconcileConfig(), day);
    } catch (err) {
      failed = true;
      result.reconciliation = { error: message(err) };
      console.error('billing-daily: reconciliation failed:', message(err));
    }

    if (runs('costs')) try {
      result.costs = await checkCosts(admin, day, { webhookUrl: Deno.env.get('COST_ALERT_WEBHOOK_URL') || undefined });
    } catch (err) {
      failed = true;
      result.costs = { error: message(err) };
      console.error('billing-daily: the cost check failed:', message(err));
    }

    if (runs('revenuecat')) try {
      const config = revenueCatConfig();
      result.revenuecat = { ...(await retryOpenEvents(admin, config)), lapsed: await recheckLapsed(admin, config) };
    } catch (err) {
      failed = true;
      result.revenuecat = { error: message(err) };
      console.error('billing-daily: retrying RevenueCat events failed:', message(err));
    }

    // 500 tells the scheduler's log that a step didn't run; a difference found is not a failure of the job.
    return Response.json(result, { status: failed ? 500 : 200 });
  },
};
