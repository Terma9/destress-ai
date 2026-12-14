/**
 * Sends a streamed chat reply to the app as plain text.
 *
 * The first chunk is awaited BEFORE the response is returned. Once a streamed
 * response has started, its status is 200 and can't be changed any more, so a
 * failure before the first word (the AI is down, or the output cap was used
 * up by reasoning and there is no text at all) used to reach the app as an
 * empty reply. Waiting for the first chunk turns those cases into a normal
 * JSON error with a message the app shows (src/ai/checkinClient.ts,
 * throwIfFailed). It costs no time: the user sees nothing before the first
 * chunk anyway.
 *
 * If the app goes away mid-reply, the rest of the model's answer is still
 * read to the end in the background. OpenAI bills what it generates either
 * way, and the token counts only arrive with the last event, so stopping
 * early would lose the cost of that call.
 */
import { IncompleteResponseError } from './llm/index.ts';

type Background = { EdgeRuntime?: { waitUntil(p: Promise<unknown>): void } };

export const INCOMPLETE_MESSAGE = "The AI couldn't finish its reply. Please try again.";
export const UNAVAILABLE_MESSAGE = 'The AI is not available right now. Try again in a moment.';

export async function streamText(chunks: AsyncIterable<string>, label = 'chat'): Promise<Response> {
  const iterator = chunks[Symbol.asyncIterator]();

  let first: IteratorResult<string>;
  try {
    first = await iterator.next();
  } catch (err) {
    console.error(`[${label}] failed before the first chunk:`, err);
    const incomplete = err instanceof IncompleteResponseError;
    return Response.json({ error: incomplete ? INCOMPLETE_MESSAGE : UNAVAILABLE_MESSAGE }, { status: incomplete ? 503 : 502 });
  }
  if (first.done) {
    // The model finished without writing anything.
    console.error(`[${label}] empty reply.`);
    return Response.json({ error: INCOMPLETE_MESSAGE }, { status: 502 });
  }

  const encoder = new TextEncoder();
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(first.value));
    },
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (cancelled) return; // the app went away while we waited for this chunk
        if (next.done) controller.close();
        else controller.enqueue(encoder.encode(next.value));
      } catch (err) {
        if (cancelled) return;
        console.error(`[${label}] failed mid-reply:`, err);
        controller.error(err);
      }
    },
    cancel() {
      cancelled = true;
      const drain = (async () => {
        try {
          while (!(await iterator.next()).done) { /* read to the end so the call's usage is recorded */ }
        } catch { /* already reported by the adapter */ }
      })();
      (globalThis as Background).EdgeRuntime?.waitUntil(drain);
    },
  });

  return new Response(stream, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' },
  });
}
