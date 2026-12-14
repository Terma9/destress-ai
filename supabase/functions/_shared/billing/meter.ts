/**
 * Metering: every AI call a request makes is written to the cost log.
 *
 *   withSupabase(…, traced('checkin-chat', metered('checkin-chat', handler)))
 *
 * metered() hands the handler a Meter in place of the trace. A Meter IS a
 * trace (same id, record, setName), so handlers keep passing it to getLLM /
 * getEmbedder / getTranscriber as before. Its record() does two things with
 * each finished AI call: it forwards it to Langfuse tracing (unchanged), and
 * it writes it to the cost log.
 *
 * Why here and not inside tracing: traced() hands out a do-nothing recorder
 * whenever the Langfuse keys are missing, and tracing fails open. The cost
 * log must not depend on a third-party service being configured or reachable.
 * Both hang off the same seam (RecordCall), but neither depends on the other.
 *
 * Writing happens in the background (EdgeRuntime.waitUntil): the user's
 * answer never waits for it, and a failure is logged, not thrown.
 */
import type { SupabaseContext } from 'npm:@supabase/server@1';
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import type { AICall, RecordCall } from '../llm/index.ts';
import type { Trace } from '../tracing.ts';
import { adminClient } from './admin.ts';
import { type Recorded, recordUsage } from './usage.ts';

export type Meter = Trace & {
  /** The feature the calls are booked on, e.g. "checkin-chat". Follows setName(). */
  readonly feature: string;
};


type Background = { EdgeRuntime?: { waitUntil(p: Promise<unknown>): void } };

/** Replaced in tests. */
export type MeterDeps = { admin: () => SupabaseClient };
const defaults: MeterDeps = { admin: adminClient };

export class RequestMeter implements Meter {
  readonly id: string;
  /** One entry per AI call of this request, resolved once it is written. */
  readonly written: Promise<Recorded>[] = [];
  private name: string;
  private calls = 0;

  constructor(
    feature: string,
    private readonly userId: string | null,
    private readonly trace: Trace,
    private readonly deps: MeterDeps = defaults,
  ) {
    this.id = trace.id;
    this.name = feature;
  }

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
      (globalThis as Background).EdgeRuntime?.waitUntil(write);
    } catch (err) {
      // recordUsage never throws; this only guards against a broken setup (e.g. a missing secret).
      console.error('Cost recording skipped:', err);
    }
  };
}

/**
 * Wraps a traced handler so every AI call it makes is written to the cost
 * log. GET warm-up pings never reach it (traced() answers them).
 */
export function metered(
  feature: string,
  handler: (req: Request, ctx: SupabaseContext, meter: Meter) => Promise<Response>,
  deps: MeterDeps = defaults,
): (req: Request, ctx: SupabaseContext, trace: Trace) => Promise<Response> {
  return (req, ctx, trace) => handler(req, ctx, new RequestMeter(feature, ctx.userClaims?.id ?? null, trace, deps));
}
