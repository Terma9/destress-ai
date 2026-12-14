/**
 * Writes one finished AI call to the cost log (table ai_usage).
 *
 * The cost itself is calculated in the database (record_ai_usage looks up the
 * price row that was valid when the call finished), so prices live in one
 * place and the same numbers are used everywhere.
 *
 * Two promises this file keeps:
 *   - It never throws and is never awaited by the request: the user's answer
 *     doesn't wait for bookkeeping, and a database hiccup can't break it.
 *   - The same call is stored once: every call has a unique request id, the
 *     table has a unique constraint on it, and a retry with the same id is a
 *     no-op. That makes the one retry below safe.
 *
 * Only numbers are stored (tokens, milliseconds, cost), never the
 * conversation: `call.input` and `call.output` are not read here.
 */
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import type { AICall } from '../llm/index.ts';

export type UsageRecord = {
  requestId: string;
  userId: string | null;
  feature: string;
  traceId: string;
};

/** What record_ai_usage answered. `cost` is null when no price row matched the model. */
export type Recorded = { ok: true; cost: number | null; inserted: boolean } | { ok: false };

const TIMEOUT_MS = 5000;

/** The call as the database function's arguments. Exported for tests. */
export function usageParams(call: AICall, record: UsageRecord) {
  const b = call.billed;
  return {
    p_request_id: record.requestId,
    p_user_id: record.userId,
    p_feature: record.feature,
    p_task: call.name,
    p_model: call.model,
    p_input_tokens: b?.inputTokens ?? 0,
    p_cached_input_tokens: b?.cachedInputTokens ?? 0,
    p_cache_write_tokens: b?.cacheWriteTokens ?? 0,
    p_output_tokens: b?.outputTokens ?? 0,
    p_reasoning_tokens: b?.reasoningTokens ?? 0,
    p_audio_ms: b?.audioMs ?? 0,
    // A cut-off response is billed, so it is its own status, not an error.
    p_status: call.incomplete ? 'incomplete' : call.error ? 'error' : 'ok',
    p_duration_ms: call.endTime.getTime() - call.startTime.getTime(),
    p_trace_id: record.traceId,
    p_provider_request_id: call.providerRequestId ?? null,
    p_at: call.endTime.toISOString(),
  };
}

export async function recordUsage(admin: SupabaseClient, call: AICall, record: UsageRecord): Promise<Recorded> {
  const params = usageParams(call, record);
  let lastError: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { data, error } = await admin.rpc('record_ai_usage', params).abortSignal(AbortSignal.timeout(TIMEOUT_MS));
      if (error) throw error;
      const row = (Array.isArray(data) ? data[0] : data) as { cost_micro_usd: number | null; inserted: boolean } | null;
      if (row && row.cost_micro_usd === null) console.warn(`No price for model "${call.model}": the call is logged without a cost.`);
      return { ok: true, cost: row?.cost_micro_usd ?? null, inserted: row?.inserted ?? false };
    } catch (err) {
      lastError = err;
    }
  }
  // Last resort: the numbers go to the function log, so the row can be added by hand.
  // (The daily reconciliation would also show the gap against Langfuse and OpenAI.)
  const { p_request_id, p_user_id: _user, ...numbers } = params;
  console.error('ai_usage_not_recorded', JSON.stringify({ request_id: p_request_id, ...numbers, reason: errorText(lastError) }));
  return { ok: false };
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : typeof err === 'object' && err ? JSON.stringify(err) : String(err));
