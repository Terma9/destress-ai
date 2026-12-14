/**
 * Picks the AI providers and models from server secrets, so they can be
 * changed without touching code or shipping an app update:
 *
 *   LLM_PROVIDER         openai (default)
 *   LLM_CHAT_MODEL       model for the check-in conversation
 *   LLM_EXTRACT_MODEL    model for turning a conversation into structured data
 *   LLM_ANALYSIS_MODEL   model for Deep Dives (finding patterns across check-ins)
 *   LLM_ECONOMY_MODEL    cheaper model for all three once a user is near their
 *                        AI budget (default gpt-5.4-mini; billing/budget.ts)
 *   TRANSCRIBE_PROVIDER  openai (default) — set separately, since not every
 *                        chat provider offers speech-to-text
 *   TRANSCRIBE_MODEL     speech-to-text model
 *   EMBED_PROVIDER       openai (default) — for RAG search
 *   EMBED_MODEL          embedding model; its vector size must match the
 *                        database column (1536 for text-embedding-3-small)
 *   OPENAI_API_KEY       required whenever a provider is openai
 *
 * Pass a trace (from _shared/tracing.ts) to record every call it makes.
 */
import { createOpenAIEmbedder, createOpenAIProvider, createOpenAITranscriber } from './openai.ts';
import type { Embedder, LLMProvider, RecordCall, Transcriber } from './types.ts';

export type { AICall, BilledUsage, ChatMessage, ChatTask, Embedder, JsonTask, LLMProvider, ReasoningEffort, RecordCall, Transcriber } from './types.ts';
export { IncompleteResponseError, InputTooLargeError } from './types.ts';

/**
 * Anything that records AI calls, e.g. a Langfuse trace. The meter
 * (billing/meter.ts) also carries the user's budget level: on "economy" the
 * cheaper model answers.
 */
type Recorder = { record: RecordCall; level?: 'normal' | 'economy'; admitInput?: (bytes: number) => boolean };

/** The configured model names, in one place: getLLM uses them, and so does the budget's cost estimate. */
export function modelNames() {
  return {
    chat: Deno.env.get('LLM_CHAT_MODEL') ?? 'gpt-5.5',
    extract: Deno.env.get('LLM_EXTRACT_MODEL') ?? 'gpt-5.5',
    analysis: Deno.env.get('LLM_ANALYSIS_MODEL') ?? 'gpt-5.5',
    economy: Deno.env.get('LLM_ECONOMY_MODEL') ?? 'gpt-5.4-mini',
    transcribe: Deno.env.get('TRANSCRIBE_MODEL') ?? 'gpt-transcribe',
  };
}

function openAIKey(): string {
  const apiKey = Deno.env.get('OPENAI_API_KEY');
  if (!apiKey) throw new Error('OPENAI_API_KEY is not set (Supabase → Edge Functions → Secrets).');
  return apiKey;
}

export function getLLM(trace?: Recorder): LLMProvider {
  const provider = Deno.env.get('LLM_PROVIDER') ?? 'openai';
  const models = modelNames();
  // Near the user's budget every text task moves to the cheaper model.
  const economy = trace?.level === 'economy';

  switch (provider) {
    case 'openai':
      return createOpenAIProvider({
        apiKey: openAIKey(),
        baseURL: Deno.env.get('OPENAI_BASE_URL') || undefined,
        chatModel: economy ? models.economy : models.chat,
        extractModel: economy ? models.economy : models.extract,
        analysisModel: economy ? models.economy : models.analysis,
        record: trace?.record,
        admitInput: trace?.admitInput,
      });
    default:
      throw new Error(`Unknown LLM_PROVIDER "${provider}".`);
  }
}

export function getTranscriber(trace?: Recorder): Transcriber {
  const provider = Deno.env.get('TRANSCRIBE_PROVIDER') ?? 'openai';

  switch (provider) {
    case 'openai':
      return createOpenAITranscriber({
        apiKey: openAIKey(),
        baseURL: Deno.env.get('OPENAI_BASE_URL') || undefined,
        model: Deno.env.get('TRANSCRIBE_MODEL') ?? 'gpt-transcribe',
        record: trace?.record,
      });
    default:
      throw new Error(`Unknown TRANSCRIBE_PROVIDER "${provider}".`);
  }
}

export function getEmbedder(trace?: Recorder): Embedder {
  const provider = Deno.env.get('EMBED_PROVIDER') ?? 'openai';

  switch (provider) {
    case 'openai':
      return createOpenAIEmbedder({
        apiKey: openAIKey(),
        baseURL: Deno.env.get('OPENAI_BASE_URL') || undefined,
        model: Deno.env.get('EMBED_MODEL') ?? 'text-embedding-3-small',
        record: trace?.record,
      });
    default:
      throw new Error(`Unknown EMBED_PROVIDER "${provider}".`);
  }
}
