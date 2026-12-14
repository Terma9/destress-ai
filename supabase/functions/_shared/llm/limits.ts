/**
 * An upper bound on what one AI call can cost: every call sends
 * `max_output_tokens`, and may send a reasoning effort.
 *
 * Why a cap: OpenAI bills output tokens at 6× the input price (gpt-5.5:
 * $30 vs $5 per 1M), and without a cap a single runaway reply has no upper
 * cost bound. With a cap, the worst case of a call is known before it starts:
 * input tokens × input price + cap × output price. The budget (billing/) relies
 * on that number.
 *
 * What the cap covers: `max_output_tokens` counts reasoning tokens AND the
 * visible answer together. A reasoning model can spend the whole cap on
 * thinking and return no text at all; the response then has
 * `status: "incomplete"` and `incomplete_details.reason: "max_output_tokens"`,
 * and the tokens are still billed. So a cap must leave room for reasoning,
 * not just for the answer.
 * Source: https://developers.openai.com/api/docs/guides/reasoning
 * (section "Allocating space for reasoning").
 *
 * How the numbers were chosen: about 4× the largest output (reasoning +
 * answer) measured for the task when the demo sessions were replayed with
 * live calls at the default effort, rounded up to the next 500, and never
 * below 1,500. Measured on 2026-12-14 (docs/cost-report/replay-default.json):
 *
 *   task                  calls  largest output  of it reasoning   cap
 *   chat (all three)         28             224              169  1500
 *   json:checkin              3            1169              516  5000
 *   json:deep_dives           1            2125             1552  9000
 *   json:untangle_plan        2             761              443  3500
 *   json:story_review         2             389              194  2000
 *   json:comment_review       1              69               28  1500
 *
 * 4× because the sample is small and reasoning varies from call to call; a
 * cap that turns out too tight shows up as status "incomplete" in ai_usage
 * and is raised with a secret, without a deploy. Raising the reasoning
 * effort above the default needs higher caps too.
 *
 * Reasoning effort: not set by default, so the model's own default applies
 * (gpt-5.5: medium), exactly as before this file existed. It can be set for
 * all tasks or per task with secrets, without a deploy:
 *
 *   LLM_REASONING_EFFORT                 e.g. low   (all tasks)
 *   LLM_REASONING_EFFORT_CHAT_CHECKIN    e.g. low   (one task, wins over the general one)
 *   LLM_MAX_OUTPUT_TOKENS_JSON_CHECKIN   e.g. 6000  (override one cap)
 *
 * The task part is the key below in upper case with ":" and "-" as "_".
 */
import type { ReasoningEffort } from './types.ts';

/** Every kind of text-generating call the app makes. */
export type TaskKey =
  | 'chat:checkin'
  | 'chat:calm'
  | 'chat:solve'
  | 'json:checkin'
  | 'json:deep_dives'
  | 'json:untangle_plan'
  | 'json:story_review'
  | 'json:comment_review';

/** Token cap per task: reasoning + visible answer. */
export const MAX_OUTPUT_TOKENS: Record<TaskKey, number> = {
  // Chat replies are 1–3 sentences by prompt rule (well under 150 tokens visible).
  'chat:checkin': 1500,
  'chat:calm': 1500,
  'chat:solve': 1500,
  // The check-in record: summary, up to 5 topics, plan outcomes, 120-word memory.
  'json:checkin': 5000,
  // Weekly Insights: up to 3 patterns × 3 findings, read from up to 40 entries.
  'json:deep_dives': 9000,
  // A plan: approach, 2–4 steps, up to 3 lessons with citations.
  'json:untangle_plan': 3500,
  // A blog post of 6–12 sentences plus the rule check.
  'json:story_review': 2000,
  // A comment of at most 1000 characters, returned almost unchanged.
  'json:comment_review': 1500,
};

/** For a task that isn't in the table above: no call is ever sent without a cap. */
export const DEFAULT_MAX_OUTPUT_TOKENS = 8000;

/** Allowed values per the Responses API reference (`reasoning.effort`); not every model supports all. */
export const REASONING_EFFORTS: readonly ReasoningEffort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export type CallLimits = {
  maxOutputTokens: number;
  /** Undefined = don't send it; the model's default applies. */
  reasoningEffort?: ReasoningEffort;
};

const envName = (prefix: string, task: TaskKey) => `${prefix}_${task.toUpperCase().replace(/[:-]/g, '_')}`;

/** The limits for one task, with overrides from secrets. `env` is injectable for tests. */
export function limitsFor(task: TaskKey, env: (name: string) => string | undefined = (name) => Deno.env.get(name)): CallLimits {
  const cap = Number(env(envName('LLM_MAX_OUTPUT_TOKENS', task)));
  // A cap below 16 tokens is rejected by the API; ignore nonsense overrides instead of breaking the feature.
  // A task missing from the table (a new schema someone forgot to add) still gets a cap.
  const maxOutputTokens = Number.isInteger(cap) && cap >= 16 ? cap : (MAX_OUTPUT_TOKENS[task] ?? DEFAULT_MAX_OUTPUT_TOKENS);

  const effort = (env(envName('LLM_REASONING_EFFORT', task)) ?? env('LLM_REASONING_EFFORT'))?.trim().toLowerCase();
  const reasoningEffort = REASONING_EFFORTS.find((e) => e === effort);
  if (effort && !reasoningEffort) console.warn(`Ignoring unknown reasoning effort "${effort}" for ${task}.`);

  return { maxOutputTokens, ...(reasoningEffort ? { reasoningEffort } : {}) };
}
