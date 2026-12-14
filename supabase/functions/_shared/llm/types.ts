/**
 * The provider-neutral AI interface. Edge Functions only talk to this
 * interface, never to a vendor SDK directly — so switching from OpenAI to
 * another provider means adding one adapter, not rewriting the functions.
 */

export type ChatMessage = {
  role: 'user' | 'assistant';
  content: string;
};

/** A JSON Schema object describing the shape we want the model to return. */
export type JsonSchema = Record<string, unknown>;

/** What a structured-output call is for; each task can use its own model. */
export type JsonTask = 'extract' | 'analysis';

/** Which conversation a chat reply belongs to; each has its own output cap (llm/limits.ts). */
export type ChatTask = 'checkin' | 'calm' | 'solve';

/** How hard a reasoning model thinks before answering. More effort = more (billed) reasoning tokens. */
export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/**
 * The model stopped before it was done, because it hit the output cap
 * (`max_output_tokens`) or a content filter. The tokens it used are billed anyway.
 */
/**
 * The prompt is larger than the request was admitted for (billing/estimate.ts).
 * Thrown BEFORE the call is sent, so nothing is spent.
 */
export class InputTooLargeError extends Error {
  constructor(readonly bytes: number) {
    super(`This request is too large for the AI (${bytes} bytes of text).`);
    this.name = 'InputTooLargeError';
  }
}

export class IncompleteResponseError extends Error {
  constructor(readonly reason: string) {
    super(`The model stopped early (${reason}).`);
    this.name = 'IncompleteResponseError';
  }
}

export interface LLMProvider {
  /** Provider name, e.g. "openai" — useful in logs. */
  readonly name: string;

  /** The model used per task, e.g. to record which model produced a result. */
  readonly models: { chat: string } & Record<JsonTask, string>;

  /**
   * Stream a chat reply as text chunks, as the model writes it. If the model
   * stops early without having written anything, it throws
   * IncompleteResponseError; a reply cut off mid-way simply ends.
   */
  streamChat(input: { task: ChatTask; system: string; messages: ChatMessage[] }): AsyncIterable<string>;

  /** Ask for an answer that must match `schema`, returned as a parsed object. */
  generateJson<T>(input: {
    task: JsonTask;
    system: string;
    messages: ChatMessage[];
    schemaName: string;
    schema: JsonSchema;
  }): Promise<T>;
}

/**
 * Speech-to-text. Separate from LLMProvider because not every chat provider
 * offers it, so the two can be configured independently.
 */
export interface Transcriber {
  readonly name: string;

  /** Turns recorded speech into text. `language` is an ISO code hint like "de". */
  transcribe(input: { audio: Uint8Array; mimeType: string; language?: string }): Promise<string>;
}

/**
 * Text embeddings: turns texts into vectors that represent their meaning,
 * so similar texts end up close together (used for RAG search).
 * Separate setting again: not every chat provider offers embeddings.
 */
export interface Embedder {
  readonly name: string;
  /** Stored with the vectors' column size in mind: changing it means re-embedding. */
  readonly model: string;

  /** One vector per input text, in the same order. */
  embed(texts: string[]): Promise<number[][]>;
}

/**
 * One finished AI call, as the adapters report it for tracing: what went in,
 * what came out, how many tokens it used and how long it took. Adapters fill
 * it in; what happens with it (e.g. sending it to Langfuse) is not their concern.
 */
export type AICall = {
  /** What the call was, e.g. "chat", "json:plan", "embed", "transcribe". */
  name: string;
  kind: 'generation' | 'embedding';
  model: string;
  input: unknown;
  output: unknown;
  /** Token counts by type, e.g. { input: 812, output: 64 }. */
  usage?: Record<string, number>;
  /**
   * What the provider bills for this call, exactly as it reported it. Used by
   * the cost log (billing/), separate from `usage` so tracing stays unchanged.
   * Missing when the call failed before the provider reported any usage.
   */
  billed?: BilledUsage;
  /** The provider's own id for this call (OpenAI: "resp_…" or the x-request-id), to look it up later. */
  providerRequestId?: string;
  /** Set when the model stopped early, e.g. "max_output_tokens". The call is billed all the same. */
  incomplete?: string;
  startTime: Date;
  endTime: Date;
  /** Set when the call failed. */
  error?: string;
  metadata?: Record<string, string | number | boolean>;
};

/** The billable quantities of one call. Tokens for text models, seconds of audio for speech-to-text. */
export type BilledUsage = {
  /** All input tokens, including the cached ones. */
  inputTokens: number;
  /** The part of `inputTokens` that was read from the provider's prompt cache (cheaper). */
  cachedInputTokens: number;
  /** Tokens written to the prompt cache, where the provider reports them. */
  cacheWriteTokens: number;
  /** All output tokens, including the reasoning tokens. */
  outputTokens: number;
  /** The part of `outputTokens` the model spent thinking; never visible, but billed as output. */
  reasoningTokens: number;
  /** Length of the audio in milliseconds (speech-to-text is billed by duration). */
  audioMs: number;
};

/** Receives each finished AI call. Optional everywhere: without it, nothing is recorded. */
export type RecordCall = (call: AICall) => void;
