/**
 * The most a request can cost, known before its first AI call.
 *
 * The budget admits a request only if this worst case still fits
 * (billing/budget.ts). So the number must never be too low; being too high
 * only matters for a moment, because the estimate is taken out again when
 * the request ends and only the real cost stays.
 *
 * Input tokens = what the app sent + what the server adds:
 *   - What the app sent is bounded exactly by the size of the request body:
 *     a token is at least one byte of text, so tokens <= bytes. (For normal
 *     text it is about a quarter of that.)
 *   - What the server adds (system prompt, memory, past entries, metrics) is
 *     bounded by `context` per feature: about 4x what was measured in the
 *     replayed demo sessions (docs/cost-report.md), rounded up.
 * Output tokens = the output caps of the calls the feature makes
 *   (llm/limits.ts); a call can't produce more than its cap.
 * Audio = the recording's size: at 8 kbit/s or more, one byte is at most one
 *   millisecond. Real recordings use far more bytes per second.
 * Embedding calls cost fractions of a micro-USD; the database adds a small
 * flat amount for them.
 */
import { DEFAULT_MAX_OUTPUT_TOKENS, limitsFor, type TaskKey } from '../llm/limits.ts';

type FeatureNeed = {
  /** Which configured model the feature's text call uses; null = no text call. */
  model: 'chat' | 'extract' | 'analysis' | null;
  /** Allowance for the input tokens the server adds to the request. */
  context: number;
  /** The text calls of one request, by their output cap. */
  outputs: TaskKey[];
  /** The request body is a voice recording. */
  audio?: boolean;
};

/** Keyed by Edge Function name. Measured input per call in brackets (demo replay, 2026-12-14). */
export const FEATURES: Record<string, FeatureNeed> = {
  'checkin-chat': { model: 'chat', context: 8_000, outputs: ['chat:checkin'] }, // [1,170–2,100 incl. the conversation]
  'untangle-chat': { model: 'chat', context: 8_000, outputs: ['chat:solve'] }, // [1,400–2,300]
  'checkin-complete': { model: 'extract', context: 8_000, outputs: ['json:checkin'] }, // [1,550–2,100]
  'untangle-plan': { model: 'analysis', context: 10_000, outputs: ['json:untangle_plan'] }, // [2,300]
  'deep-dive-generate': { model: 'analysis', context: 30_000, outputs: ['json:deep_dives'] }, // [4,200 for 22 entries; at most 40 are read]
  'community-publish': { model: 'analysis', context: 6_000, outputs: ['json:story_review'] }, // [810]
  'community-comment': { model: 'extract', context: 3_000, outputs: ['json:comment_review'] }, // [290]
  'search-checkins': { model: null, context: 0, outputs: [] }, // one embedding
  'seed-demo': { model: null, context: 0, outputs: [] }, // embeddings of the demo fixture
  transcribe: { model: null, context: 0, outputs: [], audio: true },
};

/** A function that isn't in the table yet is treated like the most expensive one: never unbounded. */
const UNKNOWN: FeatureNeed = { model: 'analysis', context: 30_000, outputs: [] };

export type Need = {
  model: 'chat' | 'extract' | 'analysis' | null;
  inputTokens: number;
  outputTokens: number;
  audioMs: number;
};

export function needOf(feature: string, bodyBytes: number, env?: (name: string) => string | undefined): Need {
  const known = FEATURES[feature];
  const need = known ?? UNKNOWN;
  if (need.audio) return { model: null, inputTokens: 0, outputTokens: 0, audioMs: bodyBytes };
  if (!need.model) return { model: null, inputTokens: 0, outputTokens: 0, audioMs: 0 };
  const outputTokens = known
    ? need.outputs.reduce((sum, task) => sum + limitsFor(task, env).maxOutputTokens, 0)
    : DEFAULT_MAX_OUTPUT_TOKENS;
  return { model: need.model, inputTokens: need.context + bodyBytes, outputTokens, audioMs: 0 };
}

/** The size of the request body in bytes, without consuming it. */
export async function bodyBytes(req: Request): Promise<number> {
  const declared = Number(req.headers.get('content-length'));
  if (req.headers.has('content-length') && Number.isInteger(declared) && declared >= 0) return declared;
  if (!req.body) return 0;
  return (await req.clone().arrayBuffer()).byteLength;
}
