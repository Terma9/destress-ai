/**
 * Metering: every request is checked against the budget before it may use
 * the AI, and every AI call it makes is written to the cost log.
 *
 *   withSupabase(…, traced('checkin-chat', metered('checkin-chat', handler)))
 *
 * What metered() does around a handler:
 *   1. admit    asks the budget (billing/budget.ts). Paused → 429 with a clear
 *               message, the handler never runs. Otherwise the request's
 *               worst-case cost is reserved and the level (normal / economy)
 *               is known.
 *   2. handler  gets a Meter in place of the trace. A Meter IS a trace (same
 *               id, record, setName), so handlers keep passing it to getLLM /
 *               getEmbedder / getTranscriber as before. getLLM reads its
 *               `level` and picks the cheaper model on "economy". Before a
 *               text call is sent, the adapter asks admitInput() whether the
 *               prompt still fits in the input size the request was admitted
 *               for; if not, the call is not sent.
 *   3. record   each finished AI call goes to Langfuse tracing (unchanged)
 *               and to the cost log, which also adds its real cost to the
 *               budget counters.
 *   4. release  when the response is complete (for a streamed answer: after
 *               its last chunk) and all calls are written, the reservation is
 *               taken out again. A failed call cost 0, so it used no budget.
 *
 * Why here and not inside tracing: traced() hands out a do-nothing recorder
 * whenever the Langfuse keys are missing, and tracing fails open. Money must
 * not depend on a third-party service being configured or reachable. Both
 * hang off the same seam (RecordCall), but neither depends on the other.
 *
 * Writing and releasing happen in the background (EdgeRuntime.waitUntil): the
 * user's answer never waits for them, and a failure is logged, not thrown.
 * Only the admission is awaited, and it fails closed.
 */
import type { SupabaseContext } from 'npm:@supabase/server@1';
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { type AICall, modelNames, type RecordCall } from '../llm/index.ts';
import { span, type Trace } from '../tracing.ts';
import { adminClient } from './admin.ts';
import { type Admission, admit, type Level, type Models, pausedResponse, release, UNAVAILABLE } from './budget.ts';
import { bodyBytes, needOf } from './estimate.ts';
import { type Recorded, recordUsage } from './usage.ts';

export type Meter = Trace & {
  /** The feature the calls are booked on, e.g. "checkin-chat". Follows setName(). */
  readonly feature: string;
  /** "economy" when the user is near their budget: getLLM then uses the cheaper model. */
  readonly level: Level;
  /** May a prompt of this many bytes be sent? Takes it out of the request's input allowance. */
  readonly admitInput: (bytes: number) => boolean;
};

type Background = { EdgeRuntime?: { waitUntil(p: Promise<unknown>): void } };
const inBackground = (work: Promise<unknown>) => (globalThis as Background).EdgeRuntime?.waitUntil(work);

/** Replaced in tests. */
export type MeterDeps = { admin: () => SupabaseClient; models?: () => Models; cancelGraceMs?: number };
const defaults: MeterDeps = { admin: adminClient };

export class RequestMeter implements Meter {
  readonly id: string;
  /** One entry per AI call of this request, resolved once it is written. */
  readonly written: Promise<Recorded>[] = [];
  private name: string;
  private calls = 0;
  private waiting: (() => void)[] = [];

  constructor(
    feature: string,
    private readonly userId: string | null,
    private readonly trace: Trace,
    private readonly deps: MeterDeps = defaults,
    readonly level: Level = 'normal',
    /** Bytes of prompt text the request was admitted for (the estimate's input tokens). */
    private inputLeft = 0,
  ) {
    this.id = trace.id;
    this.name = feature;
  }

  /**
   * The budget reserved the request's worst case with at most this much
   * input. A prompt that needs more is refused before it is sent, so stored
   * text of any size (memory, titles, summaries: rows the user can write)
   * can't make a request cost more than was reserved for it.
   */
  /** Did a prompt of this request not fit? Then the request's error is "too much text", not "AI unavailable". */
  refusedInput = false;

  readonly admitInput = (bytes: number): boolean => {
    if (bytes > this.inputLeft) {
      this.refusedInput = true;
      console.error('ai_input_too_large', JSON.stringify({ feature: this.name, bytes, allowed: this.inputLeft }));
      return false;
    }
    this.inputLeft -= bytes;
    return true;
  };

  get feature() {
    return this.name;
  }

  /** Renames the trace and the feature together, e.g. untangle-chat → "calm-now". */
  setName(name: string) {
    this.name = name;
    this.trace.setName(name);
  }

  /** An arrow function, because adapters call it detached (`config.record?.(call)`). */
  readonly record: RecordCall = (call: AICall) => {
    this.trace.record(call);
    try {
      // Unique per call: the trace id is random per request, the counter orders its calls.
      const requestId = `${this.id}-${++this.calls}`;
      const write = recordUsage(this.deps.admin(), call, { requestId, userId: this.userId, feature: this.name, traceId: this.id });
      this.written.push(write);
      // Keep the function alive until the row is written, without delaying the response.
      inBackground(write);
    } catch (err) {
      // recordUsage never throws; this only guards against a broken setup (e.g. a missing secret).
      console.error('Cost recording skipped:', err);
    }
    this.waiting.splice(0).forEach((resolve) => resolve());
  };

  /** Resolves when the next AI call is recorded, or after `ms`. */
  nextCall(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.waiting.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

/** What the app shows when a prompt did not fit the request's input allowance. */
export const TOO_LARGE_MESSAGE = 'That is too much text for the AI to read at once. Shorten it and try again.';

/**
 * Wraps a traced handler: budget check before, cost log during, release
 * after. GET warm-up pings never reach it (traced() answers them).
 */
export function metered(
  feature: string,
  handler: (req: Request, ctx: SupabaseContext, meter: Meter) => Promise<Response>,
  deps: MeterDeps = defaults,
): (req: Request, ctx: SupabaseContext, trace: Trace) => Promise<Response> {
  return async (req, ctx, trace) => {
    const userId = ctx.userClaims?.id ?? null;
    // Anything but POST is answered by the handler with 405 and never reaches the AI.
    if (req.method !== 'POST') return handler(req, ctx, new RequestMeter(feature, userId, trace, deps));
    // withSupabase({ auth: 'user' }) guarantees a user; without one there is nobody to book the cost on.
    if (!userId) return Response.json({ error: 'Sign in first.' }, { status: 401 });

    let admission: Admission;
    let need: ReturnType<typeof needOf>;
    try {
      need = needOf(feature, await bodyBytes(req));
      admission = await span('check-budget', () => admit(deps.admin(), userId, need, (deps.models ?? modelNames)()), {
        output: (a) => (a.allowed ? { allowed: true, level: a.level, plan: a.plan, estimate_micro_usd: a.estimate } : { allowed: false, reason: a.reason, plan: a.plan }),
      });
    } catch (err) {
      // Fail closed: without a working budget, don't spend money.
      console.error('Budget check failed:', err);
      return UNAVAILABLE();
    }
    if (!admission.allowed) return pausedResponse(admission);

    const meter = new RequestMeter(feature, userId, trace, deps, admission.level, need.inputTokens);
    const granted = admission;
    let settled = false;
    /** Runs once, in the background: wait until every call is in the cost log, then drop the estimate. */
    const settle = (cancelled: boolean) => {
      if (settled) return;
      settled = true;
      inBackground(
        (async () => {
          // The app went away mid-reply: the model's answer is still being read
          // to its end (stream.ts), and its cost arrives with the last event.
          if (cancelled) await meter.nextCall(deps.cancelGraceMs ?? 60_000);
          await Promise.allSettled(meter.written);
          await release(deps.admin(), userId, granted);
        })().catch((err) => console.error('Budget release skipped:', err)),
      );
    };

    let response: Response;
    try {
      response = await handler(req, ctx, meter);
    } catch (err) {
      settle(false);
      throw err;
    }

    // The handlers answer any failed AI call with "try again". Here trying
    // again can't help, so the app gets a message that says what would.
    if (meter.refusedInput && response.status >= 500) {
      await response.body?.cancel().catch(() => {});
      settle(false);
      return Response.json({ error: TOO_LARGE_MESSAGE, code: 'ai_input_too_large' }, { status: 413 });
    }

    // A streamed answer is over only after its last chunk.
    if (response.body && (response.headers.get('Content-Type') ?? '').startsWith('text/plain')) {
      const reader = response.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              controller.close();
              settle(false);
            } else {
              controller.enqueue(value);
            }
          } catch (err) {
            controller.error(err);
            settle(false);
          }
        },
        cancel(reason) {
          settle(true);
          return reader.cancel(reason);
        },
      });
      return new Response(body, { status: response.status, headers: response.headers });
    }

    settle(false);
    return response;
  };
}
