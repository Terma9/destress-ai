/**
 * Daily reconciliation: does our cost log agree with the two others who
 * count the same AI calls?
 *
 *   Langfuse       receives a trace of every call (tokens, and a cost it works out itself)
 *   OpenAI usage   what OpenAI counted: requests and tokens per model
 *   OpenAI costs   what OpenAI charges for the day, in dollars
 *
 * For one UTC day the job reads our totals per model (ai_usage_daily) and
 * each source's totals, compares number by number, and stores every pair
 * that differs by more than a small tolerance. Nothing is corrected
 * automatically: a difference is a question for a person.
 *
 * API formats verified on 2026-12-14 (documentation only, no request sent):
 *   OpenAI   https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/completions
 *            https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs
 *   Langfuse https://langfuse.com/docs/metrics/features/metrics-api  (v2; the old /metrics/daily was removed in November 2026)
 *
 * Secrets:
 *   OPENAI_ADMIN_KEY      an Admin API key (the normal key can't read usage). Optional.
 *   OPENAI_PROJECT_ID     optional: only this project's usage, if the organization has several
 *   OPENAI_ADMIN_BASE_URL optional, default https://api.openai.com/v1
 *   LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY, LANGFUSE_BASE_URL   the same ones tracing uses
 *   LANGFUSE_PROJECT_ID   optional, see fetchLangfuse()
 * A source without its secret is recorded as "skipped".
 */
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

export type Source = 'langfuse' | 'openai_usage' | 'openai_costs';
export type Metric = 'requests' | 'input_tokens' | 'output_tokens' | 'total_tokens' | 'audio_seconds' | 'cost_micro_usd';

/** One model's numbers for one day. A number a source doesn't have is left out. */
export type Totals = { model: string } & Partial<Record<Metric, number>>;
export type Difference = { model: string; metric: Metric; ours: number; theirs: number | null };
export type Comparison = { compared: number; differences: Difference[] };

/** A row of ai_usage_daily(). */
export type OurRow = {
  provider: string;
  model: string;
  calls: number;
  calls_with_usage: number;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  audio_ms: number;
  cost_micro_usd: number;
  unpriced_calls: number;
};

// ─── Comparing ───────────────────────────────────────────────────────────

/**
 * How far two counts of the same thing may be apart before it is worth a
 * person's attention: the larger of an absolute and a relative margin.
 * Why not zero: a call that runs across midnight can be counted on
 * different days by different systems, and costs are rounded differently
 * (we round every call up to a whole micro-dollar; a bill rounds the total).
 */
export const TOLERANCE: Record<Metric, { absolute: number; relative: number }> = {
  requests: { absolute: 0, relative: 0.01 },
  input_tokens: { absolute: 200, relative: 0.01 },
  output_tokens: { absolute: 200, relative: 0.01 },
  total_tokens: { absolute: 400, relative: 0.01 },
  audio_seconds: { absolute: 5, relative: 0.02 },
  cost_micro_usd: { absolute: 10_000, relative: 0.02 }, // 1 cent or 2 %
};

/** "gpt-5.5-2026-11-20" and "gpt-5.5" are the same model: OpenAI reports the dated snapshot. */
export const modelKey = (model: string) => model.trim().toLowerCase().replace(/-\d{4}-\d{2}-\d{2}$/, '');

const within = (metric: Metric, a: number, b: number) => Math.abs(a - b) <= Math.max(TOLERANCE[metric].absolute, TOLERANCE[metric].relative * Math.max(Math.abs(a), Math.abs(b)));

/**
 * Compares two lists of per-model totals on the given metrics. A model that
 * only one side knows is compared against zero (ours) or reported with
 * `theirs: null` (they have nothing), unless the numbers are negligible.
 */
export function compare(ours: Totals[], theirs: Totals[], metrics: Metric[]): Comparison {
  const sum = (rows: Totals[]) => {
    const byModel = new Map<string, Totals>();
    for (const row of rows) {
      const key = modelKey(row.model);
      const total = byModel.get(key) ?? { model: key };
      for (const metric of metrics) if (row[metric] !== undefined) total[metric] = (total[metric] ?? 0) + row[metric]!;
      byModel.set(key, total);
    }
    return byModel;
  };
  const a = sum(ours);
  const b = sum(theirs);
  const differences: Difference[] = [];
  let compared = 0;
  for (const model of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    for (const metric of metrics) {
      const mine = a.get(model)?.[metric] ?? 0;
      const other = b.get(model)?.[metric];
      // A number neither side has (e.g. audio seconds of a text model) isn't a comparison.
      if (a.get(model)?.[metric] === undefined && other === undefined) continue;
      compared++;
      if (!within(metric, mine, other ?? 0)) differences.push({ model, metric, ours: mine, theirs: other ?? null });
    }
  }
  return { compared, differences };
}

// What we compare with each source, from our rows.

/** Langfuse sees every call we record, failed ones too; it reports one token total per call. */
export const oursForLangfuse = (rows: OurRow[]): Totals[] =>
  rows.map((r) => ({ model: r.model, requests: Number(r.calls), total_tokens: Number(r.input_tokens) + Number(r.output_tokens), cost_micro_usd: Number(r.cost_micro_usd) }));

/** OpenAI counts the requests it answered, with input tokens (cached included) and output tokens (reasoning included). */
export const oursForOpenAIUsage = (rows: OurRow[]): Totals[] =>
  rows
    .filter((r) => r.provider === 'openai')
    .map((r) => ({
      model: r.model,
      requests: Number(r.calls_with_usage),
      ...(Number(r.audio_ms) > 0 ? { audio_seconds: Math.round(Number(r.audio_ms) / 1000) } : { input_tokens: Number(r.input_tokens), output_tokens: Number(r.output_tokens) }),
    }));

/** OpenAI's bill for the day is one amount; so is ours. */
export const oursForOpenAICosts = (rows: OurRow[]): Totals[] => [
  { model: '*', cost_micro_usd: rows.filter((r) => r.provider === 'openai').reduce((sum, r) => sum + Number(r.cost_micro_usd), 0) },
];

// ─── Reading the sources ─────────────────────────────────────────────────

export type ReconcileConfig = {
  openai?: { adminKey: string; baseUrl: string; projectId?: string };
  langfuse?: { publicKey: string; secretKey: string; baseUrl: string; projectId?: string };
  fetch?: typeof fetch;
};

export function reconcileConfig(env: (name: string) => string | undefined = (name) => Deno.env.get(name)): ReconcileConfig {
  const adminKey = env('OPENAI_ADMIN_KEY');
  const publicKey = env('LANGFUSE_PUBLIC_KEY');
  const secretKey = env('LANGFUSE_SECRET_KEY');
  return {
    openai: adminKey ? { adminKey, baseUrl: (env('OPENAI_ADMIN_BASE_URL') || 'https://api.openai.com/v1').replace(/\/$/, ''), projectId: env('OPENAI_PROJECT_ID') || undefined } : undefined,
    langfuse: publicKey && secretKey ? { publicKey, secretKey, baseUrl: (env('LANGFUSE_BASE_URL') || 'https://cloud.langfuse.com').replace(/\/$/, ''), projectId: env('LANGFUSE_PROJECT_ID') || undefined } : undefined,
  };
}

/** The UTC day as [start, end) in Unix seconds and as ISO strings. */
export function dayRange(day: string) {
  const start = Date.parse(`${day}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(start)) throw new Error(`Not a day: ${day}`);
  const end = start + 86_400_000;
  return { startS: start / 1000, endS: end / 1000, startIso: new Date(start).toISOString(), endIso: new Date(end).toISOString() };
}

async function getJson(fetchFn: typeof fetch, url: string, headers: Record<string, string>, what: string): Promise<unknown> {
  const res = await fetchFn(url, { headers: { Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) {
    await res.body?.cancel();
    throw new HttpError(res.status, `${what} answered HTTP ${res.status}`);
  }
  return await res.json();
}
class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

type OpenAIPage = { data?: { results?: Record<string, unknown>[] }[]; has_more?: boolean; next_page?: string | null };

/** Reads one of OpenAI's organization endpoints for the day and returns all result rows of all pages. */
async function openaiResults(config: NonNullable<ReconcileConfig['openai']>, fetchFn: typeof fetch, path: string, day: string, groupBy: string | null): Promise<Record<string, unknown>[]> {
  const { startS, endS } = dayRange(day);
  const results: Record<string, unknown>[] = [];
  let page: string | null = null;
  for (let i = 0; i < 20; i++) {
    const query = new URLSearchParams({ start_time: String(startS), end_time: String(endS), bucket_width: '1d', limit: '1' });
    if (groupBy) query.append('group_by[]', groupBy);
    if (config.projectId) query.append('project_ids[]', config.projectId);
    if (page) query.set('page', page);
    const body = (await getJson(fetchFn, `${config.baseUrl}${path}?${query}`, { Authorization: `Bearer ${config.adminKey}` }, `OpenAI ${path}`)) as OpenAIPage;
    for (const bucket of body.data ?? []) results.push(...(bucket.results ?? []));
    if (!body.has_more || !body.next_page) break;
    page = body.next_page;
  }
  return results;
}

const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

/**
 * What OpenAI counted for the day, per model: text models and embeddings in
 * tokens, speech-to-text in seconds. Three endpoints with the same shape.
 */
export async function fetchOpenAIUsage(config: NonNullable<ReconcileConfig['openai']>, day: string, fetchFn: typeof fetch = fetch): Promise<Totals[]> {
  const [completions, embeddings, audio] = await Promise.all([
    openaiResults(config, fetchFn, '/organization/usage/completions', day, 'model'),
    openaiResults(config, fetchFn, '/organization/usage/embeddings', day, 'model'),
    openaiResults(config, fetchFn, '/organization/usage/audio_transcriptions', day, 'model'),
  ]);
  return [
    ...completions.map((r) => ({ model: String(r.model ?? 'unknown'), requests: num(r.num_model_requests), input_tokens: num(r.input_tokens), output_tokens: num(r.output_tokens) })),
    ...embeddings.map((r) => ({ model: String(r.model ?? 'unknown'), requests: num(r.num_model_requests), input_tokens: num(r.input_tokens), output_tokens: 0 })),
    ...audio.map((r) => ({ model: String(r.model ?? 'unknown'), requests: num(r.num_model_requests), audio_seconds: num(r.seconds) })),
  ];
}

/** What OpenAI charges for the day: all line items added up, in micro-USD. */
export async function fetchOpenAICosts(config: NonNullable<ReconcileConfig['openai']>, day: string, fetchFn: typeof fetch = fetch): Promise<Totals[]> {
  const results = await openaiResults(config, fetchFn, '/organization/costs', day, null);
  let usd = 0;
  for (const r of results) {
    const amount = r.amount as { value?: unknown; currency?: unknown } | undefined;
    if (amount?.currency && String(amount.currency).toLowerCase() !== 'usd') throw new Error(`OpenAI reported costs in ${amount.currency}, expected usd`);
    usd += num(amount?.value);
  }
  return [{ model: '*', cost_micro_usd: Math.round(usd * 1_000_000) }];
}

/**
 * What Langfuse recorded for the day, per model: number of AI calls
 * ("generations"), their tokens, and the cost Langfuse worked out from its
 * own price list.
 *
 * Only the token total is compared, not input and output separately:
 * Langfuse's documentation doesn't say whether its input measure includes
 * cached input tokens.
 *
 * Sign-in: Langfuse's own pages disagree. The API reference says Basic auth
 * (public key : secret key), which is also what the tracing endpoint takes;
 * the metrics guide says "Bearer <secret key>" plus a `langfuse-project-id`
 * header. Basic is tried first; if it is refused and LANGFUSE_PROJECT_ID is
 * set, the second form is tried.
 */
export async function fetchLangfuse(config: NonNullable<ReconcileConfig['langfuse']>, day: string, fetchFn: typeof fetch = fetch): Promise<Totals[]> {
  const { startIso, endIso } = dayRange(day);
  const query = {
    view: 'observations',
    metrics: [
      { measure: 'count', aggregation: 'count' },
      { measure: 'totalTokens', aggregation: 'sum' },
      { measure: 'totalCost', aggregation: 'sum' },
    ],
    dimensions: [{ field: 'providedModelName' }, { field: 'type' }],
    filters: [],
    fromTimestamp: startIso,
    toTimestamp: endIso,
    config: { row_limit: 1000 },
  };
  const url = `${config.baseUrl}/api/public/v2/metrics?query=${encodeURIComponent(JSON.stringify(query))}`;
  let body: unknown;
  try {
    body = await getJson(fetchFn, url, { Authorization: `Basic ${btoa(`${config.publicKey}:${config.secretKey}`)}` }, 'Langfuse metrics');
  } catch (err) {
    if (!(err instanceof HttpError) || (err.status !== 401 && err.status !== 403) || !config.projectId) throw err;
    body = await getJson(fetchFn, url, { Authorization: `Bearer ${config.secretKey}`, 'langfuse-project-id': config.projectId }, 'Langfuse metrics');
  }
  const rows = ((body as { data?: Record<string, unknown>[] })?.data ?? []) as Record<string, unknown>[];
  return rows
    // AI calls only: spans (database steps, the budget check) have no model.
    .filter((r) => typeof r.providedModelName === 'string' && r.providedModelName && (r.type === undefined || r.type === null || String(r.type).toUpperCase() === 'GENERATION'))
    .map((r) => ({
      model: r.providedModelName as string,
      requests: Number(r.count_count ?? 0),
      total_tokens: Number(r.sum_totalTokens ?? 0),
      cost_micro_usd: Math.round(Number(r.sum_totalCost ?? 0) * 1_000_000),
    }));
}

// ─── One day, all sources ────────────────────────────────────────────────

export type RunResult = { source: Source; status: 'ok' | 'differences' | 'failed' | 'skipped'; compared: number; differences: number; note: string | null };

/**
 * Reconciles one UTC day against every source and stores the results
 * (one row per source; a repeated run replaces the earlier one). A source
 * that fails doesn't stop the others.
 */
export async function reconcileDay(admin: SupabaseClient, config: ReconcileConfig, day: string): Promise<RunResult[]> {
  dayRange(day); // throws on a malformed day before anything is stored
  const fetchFn = config.fetch ?? fetch;
  const { data, error } = await admin.rpc('ai_usage_daily', { p_day: day });
  if (error) throw new Error(`ai_usage_daily failed: ${error.message}`);
  const ours = (data ?? []) as OurRow[];
  const unpriced = ours.reduce((sum, r) => sum + Number(r.unpriced_calls), 0);

  const sources: { source: Source; configured: boolean; missing: string; run: () => Promise<Comparison> }[] = [
    {
      source: 'langfuse',
      configured: !!config.langfuse,
      missing: 'LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY are not set',
      run: async () => compare(oursForLangfuse(ours), await fetchLangfuse(config.langfuse!, day, fetchFn), ['requests', 'total_tokens', 'cost_micro_usd']),
    },
    {
      source: 'openai_usage',
      configured: !!config.openai,
      missing: 'OPENAI_ADMIN_KEY is not set',
      run: async () => compare(oursForOpenAIUsage(ours), await fetchOpenAIUsage(config.openai!, day, fetchFn), ['requests', 'input_tokens', 'output_tokens', 'audio_seconds']),
    },
    {
      source: 'openai_costs',
      configured: !!config.openai,
      missing: 'OPENAI_ADMIN_KEY is not set',
      run: async () => compare(oursForOpenAICosts(ours), await fetchOpenAICosts(config.openai!, day, fetchFn), ['cost_micro_usd']),
    },
  ];

  const results: RunResult[] = [];
  for (const { source, configured, missing, run } of sources) {
    let result: RunResult;
    let differences: Difference[] = [];
    if (!configured) {
      result = { source, status: 'skipped', compared: 0, differences: 0, note: missing };
    } else {
      try {
        const comparison = await run();
        differences = comparison.differences;
        result = {
          source,
          status: differences.length ? 'differences' : 'ok',
          compared: comparison.compared,
          differences: differences.length,
          // A call without a price is in our log with cost unknown, so our cost total is too low by design.
          note: unpriced > 0 ? `${unpriced} call(s) in our log have no price; our cost is too low by their cost` : null,
        };
      } catch (err) {
        result = { source, status: 'failed', compared: 0, differences: 0, note: err instanceof Error ? err.message : String(err) };
      }
    }
    const { error: saveError } = await admin.rpc('save_reconciliation', {
      p_day: day,
      p_source: source,
      p_status: result.status,
      p_compared: result.compared,
      p_note: result.note,
      p_differences: differences,
    });
    if (saveError) throw new Error(`save_reconciliation failed: ${saveError.message}`);
    results.push(result);
  }
  return results;
}

/** Yesterday in UTC: the last day that is complete. */
export const yesterday = (now = new Date()) => new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);
