/**
 * The AI budget: may this request run, and on which model?
 *
 * Replaces the old limit of 80 requests a day (quota.ts). A request can cost
 * $0.0001 or $0.25, so the limit is now in money: per user and calendar
 * month, and for all users together per day.
 *
 *   admit()    before the first AI call. One database call that checks both
 *              limits and reserves the request's worst-case cost, atomically.
 *   release()  when the request is over. Takes the estimate out again; the
 *              real cost was added call by call (record_ai_usage).
 *
 * Levels (thresholds per plan, table billing_plans):
 *   normal    the configured model
 *   economy   near the budget: a cheaper model, the user notices nothing else
 *   paused    far above the budget, or a burst of requests: a clear message
 *
 * Fails closed: if the budget can't be checked, no money is spent (503).
 */
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import type { Need } from './estimate.ts';

export type Level = 'normal' | 'economy';
export type PauseReason = 'budget' | 'burst' | 'global';

export type Admission =
  | { allowed: true; level: Level; plan: string; estimate: number; periodStart: string; day: string }
  | { allowed: false; reason: PauseReason; plan: string; retryAfter: number | null };

/** The models in use, from the same secrets llm/index.ts reads. */
export type Models = { chat: string; extract: string; analysis: string; economy: string; transcribe: string };

const TIMEOUT_MS = 5000;

type AdmitRow = {
  allowed: boolean;
  level: string;
  reason: string | null;
  plan: string;
  estimate_micro_usd: number;
  period_start: string;
  day: string;
  retry_after_seconds: number | null;
};

/**
 * An answer from the database itself: a Postgres error code ("40001") or a
 * PostgREST one ("PGRST…"). The statement was rolled back. A timeout or a
 * network failure has no such code.
 */
const refusedByDatabase = (error: { code?: string }) => /^(PGRSTd+|[0-9A-Z]{5})$/.test(error.code ?? '');

/** Throws if the database can't be reached: the caller then refuses the request. */
export async function admit(admin: SupabaseClient, userId: string, need: Need, models: Models): Promise<Admission> {
  const { data, error } = await admin
    .rpc('ai_budget_admit', {
      p_user_id: userId,
      p_model: need.model ? models[need.model] : models.chat,
      p_economy_model: models.economy,
      p_input_tokens: need.inputTokens,
      p_output_tokens: need.outputTokens,
      p_audio_ms: need.audioMs,
      p_audio_model: models.transcribe,
    })
    .abortSignal(AbortSignal.timeout(TIMEOUT_MS));
  if (error) throw error;
  const row = (Array.isArray(data) ? data[0] : data) as AdmitRow | null;
  if (!row) throw new Error('ai_budget_admit returned nothing');
  if (!row.allowed) {
    return { allowed: false, reason: (row.reason ?? 'budget') as PauseReason, plan: row.plan, retryAfter: row.retry_after_seconds };
  }
  return {
    allowed: true,
    level: row.level === 'economy' ? 'economy' : 'normal',
    plan: row.plan,
    estimate: row.estimate_micro_usd,
    periodStart: row.period_start,
    day: row.day,
  };
}

/**
 * Never throws. If it fails, the estimate stays in `pending` (the safe
 * side: the user has a little less room) until the database drops it as
 * stale, 15 minutes after the row's last admission.
 *
 * It is tried a second time only when the database answered with an error:
 * then the first try changed nothing. After a timeout or a lost connection
 * nobody knows whether it arrived, and releasing twice would take another
 * running request's reservation away, so it is left reserved.
 */
export async function release(admin: SupabaseClient, userId: string, admission: Extract<Admission, { allowed: true }>): Promise<boolean> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { error } = await admin
        .rpc('ai_budget_release', {
          p_user_id: userId,
          p_period_start: admission.periodStart,
          p_day: admission.day,
          p_estimate_micro_usd: admission.estimate,
        })
        .abortSignal(AbortSignal.timeout(TIMEOUT_MS));
      if (!error) return true;
      lastError = error;
      if (!refusedByDatabase(error)) break;
    } catch (err) {
      lastError = err; // thrown = never answered
      break;
    }
  }
  console.error('ai_budget_not_released', JSON.stringify({ estimate: admission.estimate, day: admission.day, reason: String((lastError as Error)?.message ?? lastError) }));
  return false;
}

const MESSAGES: Record<PauseReason, string> = {
  budget: "You've used up this month's AI allowance. It starts again on the 1st of next month.",
  burst: 'That was a lot of requests in a short time. Wait a minute, then try again.',
  global: 'The AI has reached its limit for today. Please try again tomorrow.',
};

/** The answer for a paused request. The app shows `error` as it is (src/ai/*Client.ts). */
export function pausedResponse(denied: Extract<Admission, { allowed: false }>): Response {
  return Response.json(
    { error: MESSAGES[denied.reason], code: 'ai_paused', reason: denied.reason },
    { status: 429, headers: denied.retryAfter ? { 'Retry-After': String(denied.retryAfter) } : {} },
  );
}

export const UNAVAILABLE = () => Response.json({ error: 'The AI is not available right now. Try again later.' }, { status: 503 });
