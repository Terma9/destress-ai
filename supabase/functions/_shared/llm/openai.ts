/**
 * OpenAI adapter: implements LLMProvider with OpenAI's Responses API, and
 * Transcriber with OpenAI's speech-to-text endpoint.
 *
 * Every call is reported to `record` (if given) with its input, output,
 * token usage and timing, so it can be traced and its cost can be logged.
 * Recording never changes the result: a call that fails is reported and then
 * fails as before.
 *
 * Every text call is capped with `max_output_tokens` (llm/limits.ts). A
 * response that hits the cap comes back with `status: "incomplete"`; how
 * that is handled is described at streamChat and generateJson below.
 */
import OpenAI, { toFile } from 'npm:openai@7';
import { type CallLimits, limitsFor, type TaskKey } from './limits.ts';
import {
  type BilledUsage,
  type ChatMessage,
  type ChatTask,
  type Embedder,
  IncompleteResponseError,
  InputTooLargeError,
  type JsonSchema,
  type JsonTask,
  type LLMProvider,
  type RecordCall,
  type Transcriber,
} from './types.ts';

const EXTENSIONS: Record<string, string> = {
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'm4a',
  'audio/webm': 'webm',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/mpeg': 'mp3',
};

/** Options shared by the three adapters. `fetch` and `limits` are only replaced in tests. */
type Common = {
  apiKey: string;
  record?: RecordCall;
  /**
   * Asked before every text call with the size of everything that will be
   * sent, in bytes. Answering false stops the call before it costs anything
   * (billing/meter.ts: the request was admitted for a certain input size).
   */
  admitInput?: (bytes: number) => boolean;
  /** Another API address: the EU data-residency endpoint, a proxy, or the mock used in tests. */
  baseURL?: string;
  fetch?: typeof fetch;
};

const clientOf = (config: Common) =>
  new OpenAI({ apiKey: config.apiKey, ...(config.baseURL ? { baseURL: config.baseURL } : {}), ...(config.fetch ? { fetch: config.fetch } : {}) });

/** The usage block of a Responses API result. */
type ResponsesUsage = {
  input_tokens: number;
  output_tokens: number;
  input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  output_tokens_details?: { reasoning_tokens?: number };
};

/** Token counts in Langfuse's usage names (for tracing). */
function usageOf(usage: ResponsesUsage | null | undefined): Record<string, number> | undefined {
  if (!usage) return undefined;
  return {
    input: usage.input_tokens,
    output: usage.output_tokens,
    // Part of `input` that was cheaper because OpenAI had it cached.
    ...(usage.input_tokens_details?.cached_tokens ? { cache_read_input_tokens: usage.input_tokens_details.cached_tokens } : {}),
  };
}

const NOTHING_BILLED: BilledUsage = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, audioMs: 0 };

/**
 * What OpenAI bills for a text call. `output_tokens` already includes the
 * reasoning tokens (they are billed as output), and `input_tokens` includes
 * the cached ones (billed at the cached-input price).
 */
function billedOf(usage: ResponsesUsage | null | undefined): BilledUsage | undefined {
  if (!usage) return undefined;
  return {
    ...NOTHING_BILLED,
    inputTokens: usage.input_tokens ?? 0,
    cachedInputTokens: usage.input_tokens_details?.cached_tokens ?? 0,
    cacheWriteTokens: usage.input_tokens_details?.cache_write_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
    reasoningTokens: usage.output_tokens_details?.reasoning_tokens ?? 0,
  };
}

/** The request id the SDK attaches to non-streamed results (the `x-request-id` response header). */
const requestIdOf = (result: unknown) => (result as { _request_id?: string | null })?._request_id ?? undefined;

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** `max_output_tokens` and, only if configured, the reasoning effort. */
const limitParams = (limits: CallLimits) => ({
  max_output_tokens: limits.maxOutputTokens,
  ...(limits.reasoningEffort ? { reasoning: { effort: limits.reasoningEffort } } : {}),
});

export function createOpenAIEmbedder(config: Common & { model: string }): Embedder {
  const client = clientOf(config);

  return {
    name: 'openai',
    model: config.model,

    async embed(texts) {
      if (!texts.length) return [];
      const startTime = new Date();
      try {
        // One request for many texts: cheaper and faster than one request each.
        const result = await client.embeddings.create({ model: config.model, input: texts });
        config.record?.({
          name: 'embed',
          kind: 'embedding',
          model: config.model,
          input: texts,
          output: `${result.data.length} vectors`,
          usage: { input: result.usage.prompt_tokens },
          billed: { ...NOTHING_BILLED, inputTokens: result.usage.prompt_tokens },
          providerRequestId: requestIdOf(result),
          startTime,
          endTime: new Date(),
          metadata: { texts: texts.length },
        });
        return result.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
      } catch (err) {
        config.record?.({ name: 'embed', kind: 'embedding', model: config.model, input: texts, output: null, startTime, endTime: new Date(), error: errorText(err) });
        throw err;
      }
    },
  };
}

/**
 * The usage block of a transcription. gpt-transcribe is billed per minute of
 * audio and reports `{ type: "duration", seconds }`; token-billed speech
 * models report `{ type: "tokens", input_tokens, output_tokens }`.
 * Source: https://developers.openai.com/api/docs/models/gpt-transcribe
 */
type TranscriptionUsage =
  | { type: 'duration'; seconds: number }
  | { type: 'tokens'; input_tokens: number; output_tokens: number };

function billedAudio(usage: TranscriptionUsage | null | undefined): BilledUsage | undefined {
  if (!usage) return undefined;
  if (usage.type === 'duration') return { ...NOTHING_BILLED, audioMs: Math.ceil(usage.seconds * 1000) };
  if (usage.type === 'tokens') return { ...NOTHING_BILLED, inputTokens: usage.input_tokens ?? 0, outputTokens: usage.output_tokens ?? 0 };
  return undefined;
}

export function createOpenAITranscriber(config: Common & { model: string }): Transcriber {
  const client = clientOf(config);

  return {
    name: 'openai',

    async transcribe({ audio, mimeType, language }) {
      const type = mimeType.split(';')[0];
      const startTime = new Date();
      // Audio isn't sent to tracing, only its size and type.
      const input = { audio: `${Math.round(audio.byteLength / 1024)} KB ${type}`, language: language ?? null };
      try {
        // The API detects the format from the file name, so give it the right extension.
        const file = await toFile(audio, `recording.${EXTENSIONS[type] ?? 'webm'}`, { type });
        // gpt-transcribe takes a list of expected languages; older models take one `language`.
        const languageHint = language
          ? config.model === 'gpt-transcribe'
            ? { languages: [language] }
            : { language }
          : {};
        const result = (await client.audio.transcriptions.create({
          file,
          model: config.model,
          ...languageHint,
        } as Parameters<typeof client.audio.transcriptions.create>[0])) as { text: string; usage?: TranscriptionUsage };
        const text = result.text.trim();
        const billed = billedAudio(result.usage);
        config.record?.({
          name: 'transcribe',
          kind: 'generation',
          model: config.model,
          input,
          output: text,
          billed,
          providerRequestId: requestIdOf(result),
          startTime,
          endTime: new Date(),
          metadata: billed?.audioMs ? { audio_seconds: billed.audioMs / 1000 } : undefined,
        });
        return text;
      } catch (err) {
        config.record?.({ name: 'transcribe', kind: 'generation', model: config.model, input, output: null, startTime, endTime: new Date(), error: errorText(err) });
        throw err;
      }
    },
  };
}

const utf8 = new TextEncoder();
/**
 * The size of a prompt in bytes: instructions, messages and (for structured
 * output) the schema. A token is at least one byte, so this is an upper
 * bound on the input tokens the call can be billed for.
 */
export function promptBytes(system: string, messages: ChatMessage[], schema?: unknown): number {
  let bytes = utf8.encode(system).length;
  for (const m of messages) bytes += utf8.encode(m.content).length;
  if (schema !== undefined) bytes += utf8.encode(JSON.stringify(schema)).length;
  return bytes;
}

export function createOpenAIProvider(
  config: Common & {
    chatModel: string;
    extractModel: string;
    analysisModel: string;
    /** Replaced in tests; by default the caps and efforts from llm/limits.ts. */
    limits?: (task: TaskKey) => CallLimits;
  },
): LLMProvider {
  const client = clientOf(config);
  const models = { chat: config.chatModel, extract: config.extractModel, analysis: config.analysisModel };
  const limitsOf = config.limits ?? limitsFor;

  return {
    name: 'openai',
    models,

    /**
     * Streams the reply. Three ways a stream can end:
     *   - response.completed: the normal case.
     *   - response.incomplete: the cap (or a content filter) stopped the model.
     *     If some text was already sent, the reply just ends there. If nothing
     *     was sent (the cap was used up by reasoning), this throws
     *     IncompleteResponseError, so the caller can answer with a real error
     *     instead of an empty reply.
     *   - response.failed / error: throws.
     * The call is recorded exactly once in every case, also when the caller
     * stops reading early, because OpenAI bills what was generated either way.
     */
    async *streamChat({ task, system, messages }: { task: ChatTask; system: string; messages: ChatMessage[] }) {
      const startTime = new Date();
      const input = { system, messages };
      const limits = limitsOf(`chat:${task}`);
      let output = '';
      let usage: ResponsesUsage | null | undefined;
      let responseId: string | undefined;
      let incomplete: string | undefined;
      let firstTokenAt: Date | undefined;
      let error: string | undefined;
      let finished = false;
      try {
        const bytes = promptBytes(system, messages);
        if (config.admitInput && !config.admitInput(bytes)) throw new InputTooLargeError(bytes);
        const stream = await client.responses.create({
          model: models.chat,
          instructions: system,
          input: messages,
          stream: true,
          ...limitParams(limits),
        });
        // A response can contain more than one output item. We seldom saw the
        // model send its reply twice that way, so only the first item's text is used.
        let firstItem: string | null = null;
        for await (const event of stream) {
          if (event.type === 'response.output_text.delta') {
            firstItem ??= event.item_id;
            if (event.item_id !== firstItem) continue;
            firstTokenAt ??= new Date();
            output += event.delta;
            yield event.delta;
          } else if (event.type === 'response.completed') {
            // Token counts only arrive with the last event of a stream.
            usage = event.response.usage;
            responseId = event.response.id;
          } else if (event.type === 'response.incomplete') {
            usage = event.response.usage;
            responseId = event.response.id;
            incomplete = event.response.incomplete_details?.reason ?? 'unknown';
          } else if (event.type === 'response.failed') {
            usage = event.response.usage;
            responseId = event.response.id;
            throw new Error(`OpenAI response failed: ${event.response.error?.message ?? 'unknown error'}`);
          } else if (event.type === 'error') {
            throw new Error(`OpenAI stream error: ${event.message}`);
          }
        }
        finished = true;
        if (incomplete && !output) throw new IncompleteResponseError(incomplete);
      } catch (err) {
        error = errorText(err);
        throw err;
      } finally {
        // Runs on success, on failure, and when the reader gives up mid-reply.
        config.record?.({
          name: 'chat',
          kind: 'generation',
          model: models.chat,
          input,
          output,
          usage: usageOf(usage),
          billed: billedOf(usage),
          providerRequestId: responseId,
          incomplete,
          startTime,
          endTime: new Date(),
          error: error ?? (finished ? undefined : 'The reader stopped before the reply was complete.'),
          metadata: {
            task,
            max_output_tokens: limits.maxOutputTokens,
            ...(limits.reasoningEffort ? { reasoning_effort: limits.reasoningEffort } : {}),
            ...(usage?.output_tokens_details?.reasoning_tokens !== undefined ? { reasoning_tokens: usage.output_tokens_details.reasoning_tokens } : {}),
            ...(incomplete ? { incomplete } : {}),
            // How long the user waited for the first word: what streaming is for.
            ...(firstTokenAt ? { time_to_first_token_ms: firstTokenAt.getTime() - startTime.getTime() } : {}),
          },
        });
      }
    },

    /**
     * A structured answer is only usable when it is complete: JSON cut off by
     * the cap can't be parsed. An incomplete response therefore throws
     * IncompleteResponseError (after recording what it cost). It is not
     * retried here: a retry would cost the same again, and the caps are
     * sized so that this only happens when something is off.
     */
    async generateJson<T>({
      task,
      system,
      messages,
      schemaName,
      schema,
    }: {
      task: JsonTask;
      system: string;
      messages: ChatMessage[];
      schemaName: string;
      schema: JsonSchema;
    }): Promise<T> {
      const startTime = new Date();
      const name = `json:${schemaName}`;
      const input = { system, messages };
      const limits = limitsOf(name as TaskKey);
      let usage: ResponsesUsage | null | undefined;
      let responseId: string | undefined;
      let incomplete: string | undefined;
      const metadata = () => ({
        task,
        schema: schemaName,
        max_output_tokens: limits.maxOutputTokens,
        ...(limits.reasoningEffort ? { reasoning_effort: limits.reasoningEffort } : {}),
        ...(usage?.output_tokens_details?.reasoning_tokens !== undefined ? { reasoning_tokens: usage.output_tokens_details.reasoning_tokens } : {}),
        ...(incomplete ? { incomplete } : {}),
      });
      try {
        const bytes = promptBytes(system, messages, schema);
        if (config.admitInput && !config.admitInput(bytes)) throw new InputTooLargeError(bytes);
        const response = await client.responses.create({
          model: models[task],
          instructions: system,
          input: messages,
          // Structured output: the model must return JSON matching `schema`.
          text: { format: { type: 'json_schema', name: schemaName, schema, strict: true } },
          ...limitParams(limits),
        });
        usage = response.usage;
        responseId = response.id;
        if (response.status === 'incomplete') {
          incomplete = response.incomplete_details?.reason ?? 'unknown';
          throw new IncompleteResponseError(incomplete);
        }
        const result = JSON.parse(response.output_text) as T;
        config.record?.({
          name,
          kind: 'generation',
          model: models[task],
          input,
          output: result,
          usage: usageOf(usage),
          billed: billedOf(usage),
          providerRequestId: responseId,
          startTime,
          endTime: new Date(),
          metadata: metadata(),
        });
        return result;
      } catch (err) {
        config.record?.({
          name,
          kind: 'generation',
          model: models[task],
          input,
          output: null,
          usage: usageOf(usage),
          billed: billedOf(usage),
          providerRequestId: responseId,
          incomplete,
          startTime,
          endTime: new Date(),
          error: errorText(err),
          metadata: metadata(),
        });
        throw err;
      }
    },
  };
}
