/**
 * Unit tests for the daily reconciliation: the comparison with its
 * tolerances, reading OpenAI's and Langfuse's answers, and one whole day
 * with a fake database.
 *
 * The real job is tested against the local stack in scripts/test-reconciliation.mjs.
 *
 * Run: npm run test:unit
 */
import { assert, assertEquals, assertRejects, assertThrows } from 'jsr:@std/assert@1';
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import {
  compare,
  dayRange,
  fetchLangfuse,
  fetchOpenAICosts,
  fetchOpenAIUsage,
  modelKey,
  type OurRow,
  oursForLangfuse,
  oursForOpenAICosts,
  oursForOpenAIUsage,
  reconcileConfig,
  reconcileDay,
  yesterday,
} from '../_shared/billing/reconcile.ts';
import { retryOpenEvents } from '../_shared/billing/revenuecat.ts';
import { sameString } from '../_shared/billing/secret.ts';

const DAY = '2026-12-13';
const row = (fields: Partial<OurRow>): OurRow => ({ provider: 'openai', model: 'gpt-5.5', calls: 0, calls_with_usage: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, audio_ms: 0, cost_micro_usd: 0, unpriced_calls: 0, ...fields });
const OURS: OurRow[] = [
  row({ model: 'gpt-5.5', calls: 10, calls_with_usage: 9, input_tokens: 100_000, cached_input_tokens: 20_000, output_tokens: 15_000, cost_micro_usd: 860_000 }),
  row({ model: 'text-embedding-3-small', calls: 20, calls_with_usage: 20, input_tokens: 8_000, cost_micro_usd: 160 }),
  row({ model: 'gpt-transcribe', calls: 2, calls_with_usage: 2, audio_ms: 61_400, cost_micro_usd: 4_605 }),
];

// ─── Comparing ───────────────────────────────────────────────────────────

Deno.test('compare: equal numbers give no differences and count what was compared', () => {
  const result = compare([{ model: 'a', requests: 5, input_tokens: 1000 }], [{ model: 'a', requests: 5, input_tokens: 1000 }], ['requests', 'input_tokens', 'output_tokens']);
  assertEquals(result, { compared: 2, differences: [] });
});

Deno.test('compare: tokens may be off by 200 or 1 %, whichever is larger', () => {
  const tokens = (ours: number, theirs: number) => compare([{ model: 'a', input_tokens: ours }], [{ model: 'a', input_tokens: theirs }], ['input_tokens']).differences.length;
  assertEquals(tokens(1_000, 1_200), 0);
  assertEquals(tokens(1_000, 1_201), 1);
  assertEquals(tokens(1_000_000, 1_010_000), 0);
  assertEquals(tokens(1_000_000, 1_010_300), 1);
  assertEquals(tokens(1_000_000, 989_000), 1);
});

Deno.test('compare: cost may be off by a cent or 2 %; requests by 1 %', () => {
  const cost = (ours: number, theirs: number) => compare([{ model: '*', cost_micro_usd: ours }], [{ model: '*', cost_micro_usd: theirs }], ['cost_micro_usd']).differences.length;
  assertEquals(cost(300_000, 309_000), 0);
  assertEquals(cost(300_000, 311_000), 1);
  assertEquals(cost(10_000_000, 10_190_000), 0);
  assertEquals(cost(10_000_000, 10_210_000), 1);
  const requests = (ours: number, theirs: number) => compare([{ model: 'a', requests: ours }], [{ model: 'a', requests: theirs }], ['requests']).differences.length;
  assertEquals(requests(50, 51), 1);
  assertEquals(requests(1000, 1009), 0);
});

Deno.test('compare: a model only they know is reported against 0; one only we know with theirs = null', () => {
  const result = compare([{ model: 'ours-only', requests: 3 }], [{ model: 'theirs-only', requests: 7 }], ['requests']);
  assertEquals(result.compared, 2);
  assertEquals(result.differences, [
    { model: 'ours-only', metric: 'requests', ours: 3, theirs: null },
    { model: 'theirs-only', metric: 'requests', ours: 0, theirs: 7 },
  ]);
});

Deno.test('compare: dated snapshot names and upper case are the same model; rows of one model are added up', () => {
  assertEquals(modelKey('gpt-5.5-2026-11-20'), 'gpt-5.5');
  assertEquals(modelKey('GPT-5.4-mini'), 'gpt-5.4-mini');
  assertEquals(modelKey('text-embedding-3-small'), 'text-embedding-3-small');
  const result = compare([{ model: 'gpt-5.5', input_tokens: 3000 }], [{ model: 'gpt-5.5-2026-11-20', input_tokens: 1000 }, { model: 'gpt-5.5', input_tokens: 2000 }], ['input_tokens']);
  assertEquals(result.differences, []);
});

Deno.test('compare: what we hand to each source', () => {
  assertEquals(oursForLangfuse(OURS)[0], { model: 'gpt-5.5', requests: 10, total_tokens: 115_000, cost_micro_usd: 860_000 });
  // OpenAI: only answered calls; speech-to-text in seconds instead of tokens.
  assertEquals(oursForOpenAIUsage(OURS)[0], { model: 'gpt-5.5', requests: 9, input_tokens: 100_000, output_tokens: 15_000 });
  assertEquals(oursForOpenAIUsage(OURS)[2], { model: 'gpt-transcribe', requests: 2, audio_seconds: 61 });
  assertEquals(oursForOpenAICosts(OURS), [{ model: '*', cost_micro_usd: 864_765 }]);
  // Another provider's calls are not on OpenAI's bill.
  assertEquals(oursForOpenAICosts([...OURS, row({ provider: 'anthropic', model: 'x', cost_micro_usd: 1_000_000 })]), [{ model: '*', cost_micro_usd: 864_765 }]);
});

Deno.test('day: a UTC day as seconds and ISO strings; anything else throws', () => {
  assertEquals(dayRange('2026-12-13'), { startS: 1797120000, endS: 1797206400, startIso: '2026-12-13T00:00:00.000Z', endIso: '2026-12-14T00:00:00.000Z' });
  assertThrows(() => dayRange('13.12.2026'));
  assertThrows(() => dayRange('2026-13-45'));
  assertEquals(yesterday(new Date('2026-12-14T00:30:00Z')), '2026-12-13');
  assertEquals(yesterday(new Date('2027-01-01T23:59:00Z')), '2026-12-31');
});

// ─── Reading the sources ─────────────────────────────────────────────────

type Seen = { url: URL; headers: Headers };
function fakeFetch(answer: (url: URL, headers: Headers) => Response) {
  const seen: Seen[] = [];
  const fn = ((input: string, init?: RequestInit) => {
    const url = new URL(input);
    const headers = new Headers(init?.headers);
    seen.push({ url, headers });
    return Promise.resolve(answer(url, headers));
  }) as unknown as typeof fetch;
  return { fn, seen };
}
const page = (results: unknown[], next: string | null = null) => Response.json({ object: 'page', data: [{ object: 'bucket', results }], has_more: next !== null, next_page: next });
const OPENAI = { adminKey: 'sk-admin-x', baseUrl: 'https://api.openai.test/v1' };
const LANGFUSE = { publicKey: 'pk-lf-x', secretKey: 'sk-lf-x', baseUrl: 'https://langfuse.test' };

Deno.test('OpenAI usage: three endpoints, one day, grouped by model, with the admin key', async () => {
  const { fn, seen } = fakeFetch((url) => {
    if (url.pathname.endsWith('/completions')) return page([{ model: 'gpt-5.5-2026-11-20', num_model_requests: 9, input_tokens: 100_000, output_tokens: 15_000, input_cached_tokens: 20_000 }]);
    if (url.pathname.endsWith('/embeddings')) return page([{ model: 'text-embedding-3-small', num_model_requests: 20, input_tokens: 8_000 }]);
    return page([{ model: 'gpt-transcribe', num_model_requests: 2, seconds: 61 }]);
  });
  const theirs = await fetchOpenAIUsage({ ...OPENAI, projectId: 'proj_1' }, DAY, fn);
  assertEquals(theirs, [
    { model: 'gpt-5.5-2026-11-20', requests: 9, input_tokens: 100_000, output_tokens: 15_000 },
    { model: 'text-embedding-3-small', requests: 20, input_tokens: 8_000, output_tokens: 0 },
    { model: 'gpt-transcribe', requests: 2, audio_seconds: 61 },
  ]);
  assertEquals(seen.map((s) => s.url.pathname).sort(), ['/v1/organization/usage/audio_transcriptions', '/v1/organization/usage/completions', '/v1/organization/usage/embeddings']);
  for (const { url, headers } of seen) {
    assertEquals(headers.get('Authorization'), 'Bearer sk-admin-x');
    assertEquals([url.searchParams.get('start_time'), url.searchParams.get('end_time'), url.searchParams.get('bucket_width')], ['1797120000', '1797206400', '1d']);
    assertEquals(url.searchParams.getAll('group_by[]'), ['model']);
    assertEquals(url.searchParams.getAll('project_ids[]'), ['proj_1']);
  }
  // And it matches our log.
  assertEquals(compare(oursForOpenAIUsage(OURS), theirs, ['requests', 'input_tokens', 'output_tokens', 'audio_seconds']).differences, []);
});

Deno.test('OpenAI usage: follows next_page until has_more is false', async () => {
  const { fn, seen } = fakeFetch((url) => {
    if (!url.pathname.endsWith('/completions')) return page([]);
    const p = url.searchParams.get('page');
    if (!p) return page([{ model: 'a', num_model_requests: 1, input_tokens: 10, output_tokens: 1 }], 'p2');
    if (p === 'p2') return page([{ model: 'b', num_model_requests: 2, input_tokens: 20, output_tokens: 2 }], 'p3');
    return page([{ model: 'c', num_model_requests: 3, input_tokens: 30, output_tokens: 3 }]);
  });
  const theirs = await fetchOpenAIUsage(OPENAI, DAY, fn);
  assertEquals(theirs.map((t) => t.model), ['a', 'b', 'c']);
  assertEquals(seen.filter((s) => s.url.pathname.endsWith('/completions')).length, 3);
});

Deno.test('OpenAI costs: all line items of the day added up, in micro-USD; another currency is refused', async () => {
  const usd = fakeFetch(() => page([{ amount: { value: 0.86, currency: 'usd' }, line_item: 'gpt-5.5, input' }, { amount: { value: 0.004765, currency: 'usd' }, line_item: 'other' }]));
  assertEquals(await fetchOpenAICosts(OPENAI, DAY, usd.fn), [{ model: '*', cost_micro_usd: 864_765 }]);
  assertEquals(usd.seen[0].url.pathname, '/v1/organization/costs');
  assertEquals(usd.seen[0].url.searchParams.getAll('group_by[]'), []);
  const eur = fakeFetch(() => page([{ amount: { value: 1, currency: 'eur' } }]));
  await assertRejects(() => fetchOpenAICosts(OPENAI, DAY, eur.fn), Error, 'eur');
});

Deno.test('OpenAI: an error status throws with the status in the message', async () => {
  const { fn } = fakeFetch(() => Response.json({ error: { message: 'nope' } }, { status: 401 }));
  await assertRejects(() => fetchOpenAIUsage(OPENAI, DAY, fn), Error, 'HTTP 401');
});

const LANGFUSE_ROWS = {
  data: [
    { providedModelName: 'gpt-5.5', type: 'GENERATION', count_count: '10', sum_totalTokens: '115000', sum_totalCost: 0.86 },
    { providedModelName: 'text-embedding-3-small', type: 'GENERATION', count_count: '20', sum_totalTokens: '8000', sum_totalCost: 0.00016 },
    { providedModelName: 'gpt-transcribe', type: 'GENERATION', count_count: '2', sum_totalTokens: '0', sum_totalCost: 0.004605 },
    { providedModelName: null, type: 'SPAN', count_count: '400', sum_totalTokens: '0', sum_totalCost: 0 },
    { providedModelName: 'gpt-5.5', type: 'EVENT', count_count: '3', sum_totalTokens: '0', sum_totalCost: 0 },
  ],
};

Deno.test('Langfuse: the v2 metrics query for one day; only AI calls are kept', async () => {
  const { fn, seen } = fakeFetch(() => Response.json(LANGFUSE_ROWS));
  const theirs = await fetchLangfuse(LANGFUSE, DAY, fn);
  assertEquals(theirs, [
    { model: 'gpt-5.5', requests: 10, total_tokens: 115_000, cost_micro_usd: 860_000 },
    { model: 'text-embedding-3-small', requests: 20, total_tokens: 8_000, cost_micro_usd: 160 },
    { model: 'gpt-transcribe', requests: 2, total_tokens: 0, cost_micro_usd: 4_605 },
  ]);
  const { url, headers } = seen[0];
  assertEquals(url.pathname, '/api/public/v2/metrics');
  assertEquals(headers.get('Authorization'), `Basic ${btoa('pk-lf-x:sk-lf-x')}`);
  const query = JSON.parse(url.searchParams.get('query')!);
  assertEquals(query.view, 'observations');
  assertEquals([query.fromTimestamp, query.toTimestamp], ['2026-12-13T00:00:00.000Z', '2026-12-14T00:00:00.000Z']);
  assertEquals(query.metrics, [{ measure: 'count', aggregation: 'count' }, { measure: 'totalTokens', aggregation: 'sum' }, { measure: 'totalCost', aggregation: 'sum' }]);
  assertEquals(compare(oursForLangfuse(OURS), theirs, ['requests', 'total_tokens', 'cost_micro_usd']).differences, []);
});

Deno.test('Langfuse: if Basic sign-in is refused and a project id is set, Bearer + project header is tried', async () => {
  const { fn, seen } = fakeFetch((_url, headers) => (headers.get('Authorization')?.startsWith('Basic') ? Response.json({}, { status: 401 }) : Response.json(LANGFUSE_ROWS)));
  const theirs = await fetchLangfuse({ ...LANGFUSE, projectId: 'proj-lf' }, DAY, fn);
  assertEquals(theirs.length, 3);
  assertEquals([seen[1].headers.get('Authorization'), seen[1].headers.get('langfuse-project-id')], ['Bearer sk-lf-x', 'proj-lf']);
  // Without a project id there is nothing else to try.
  const refused = fakeFetch(() => Response.json({}, { status: 401 }));
  await assertRejects(() => fetchLangfuse(LANGFUSE, DAY, refused.fn), Error, 'HTTP 401');
  assertEquals(refused.seen.length, 1);
});

Deno.test('config: a source is only configured when its secret is set', () => {
  assertEquals(reconcileConfig(() => undefined), { openai: undefined, langfuse: undefined });
  const env: Record<string, string> = { OPENAI_ADMIN_KEY: 'sk-admin-x', LANGFUSE_PUBLIC_KEY: 'pk', LANGFUSE_BASE_URL: 'https://us.cloud.langfuse.com/' };
  const half = reconcileConfig((name) => env[name]);
  assertEquals(half.openai, { adminKey: 'sk-admin-x', baseUrl: 'https://api.openai.com/v1', projectId: undefined });
  assertEquals(half.langfuse, undefined); // the secret key is missing
  env.LANGFUSE_SECRET_KEY = 'sk';
  assertEquals(reconcileConfig((name) => env[name]).langfuse, { publicKey: 'pk', secretKey: 'sk', baseUrl: 'https://us.cloud.langfuse.com', projectId: undefined });
});

// ─── One whole day ───────────────────────────────────────────────────────

function fakeDb(ours: OurRow[]) {
  const saved: Record<string, unknown>[] = [];
  const admin = {
    rpc: (name: string, params: Record<string, unknown>) => {
      if (name === 'ai_usage_daily') return Promise.resolve({ data: ours, error: null });
      if (name === 'save_reconciliation') {
        saved.push(params);
        return Promise.resolve({ data: 0, error: null });
      }
      return Promise.resolve({ data: null, error: { message: `unexpected rpc ${name}` } });
    },
  } as unknown as SupabaseClient;
  return { admin, saved };
}

const allGood = (url: URL) => {
  if (url.pathname.endsWith('/metrics')) return Response.json(LANGFUSE_ROWS);
  if (url.pathname.endsWith('/completions')) return page([{ model: 'gpt-5.5', num_model_requests: 9, input_tokens: 100_000, output_tokens: 15_000 }]);
  if (url.pathname.endsWith('/embeddings')) return page([{ model: 'text-embedding-3-small', num_model_requests: 20, input_tokens: 8_000 }]);
  if (url.pathname.endsWith('/audio_transcriptions')) return page([{ model: 'gpt-transcribe', num_model_requests: 2, seconds: 61 }]);
  return page([{ amount: { value: 0.864765, currency: 'usd' } }]);
};

Deno.test('day: all sources agree → three ok runs are stored, without differences', async () => {
  const db = fakeDb(OURS);
  const results = await reconcileDay(db.admin, { openai: OPENAI, langfuse: LANGFUSE, fetch: fakeFetch(allGood).fn }, DAY);
  assertEquals(results.map((r) => [r.source, r.status, r.differences]), [['langfuse', 'ok', 0], ['openai_usage', 'ok', 0], ['openai_costs', 'ok', 0]]);
  assertEquals(db.saved.map((s) => [s.p_day, s.p_source, s.p_status, (s.p_differences as unknown[]).length]), [[DAY, 'langfuse', 'ok', 0], [DAY, 'openai_usage', 'ok', 0], [DAY, 'openai_costs', 'ok', 0]]);
});

Deno.test('day: a source without its secret is stored as skipped, with the reason', async () => {
  const db = fakeDb(OURS);
  const results = await reconcileDay(db.admin, { langfuse: LANGFUSE, fetch: fakeFetch(allGood).fn }, DAY);
  assertEquals(results.map((r) => r.status), ['ok', 'skipped', 'skipped']);
  assert(results[1].note!.includes('OPENAI_ADMIN_KEY'));
  assertEquals(db.saved.length, 3);
});

Deno.test('day: one source failing is stored as failed and doesn\'t stop the others', async () => {
  const db = fakeDb(OURS);
  const { fn } = fakeFetch((url) => (url.pathname.endsWith('/metrics') ? Response.json({}, { status: 500 }) : allGood(url)));
  const results = await reconcileDay(db.admin, { openai: OPENAI, langfuse: LANGFUSE, fetch: fn }, DAY);
  assertEquals(results.map((r) => r.status), ['failed', 'ok', 'ok']);
  assert(results[0].note!.includes('HTTP 500'));
});

Deno.test('day: differences are stored with both numbers', async () => {
  const db = fakeDb(OURS);
  const { fn } = fakeFetch((url) => (url.pathname.endsWith('/costs') ? page([{ amount: { value: 2.5, currency: 'usd' } }]) : allGood(url)));
  const results = await reconcileDay(db.admin, { openai: OPENAI, langfuse: LANGFUSE, fetch: fn }, DAY);
  assertEquals(results[2].status, 'differences');
  assertEquals(db.saved[2].p_differences, [{ model: '*', metric: 'cost_micro_usd', ours: 864_765, theirs: 2_500_000 }]);
});

Deno.test('day: calls without a price are mentioned, because our cost total is then too low', async () => {
  const db = fakeDb([...OURS, row({ model: 'brand-new-model', calls: 2, calls_with_usage: 2, input_tokens: 100, unpriced_calls: 2 })]);
  const results = await reconcileDay(db.admin, { langfuse: LANGFUSE, fetch: fakeFetch(allGood).fn }, DAY);
  assert(results[0].note!.includes('2 call(s)'));
});

Deno.test('day: a malformed day throws before anything is stored', async () => {
  const db = fakeDb(OURS);
  await assertRejects(() => reconcileDay(db.admin, {}, 'tomorrow'));
  assertEquals(db.saved.length, 0);
});

// ─── The job's other parts ───────────────────────────────────────────────

Deno.test('secret: equal strings only; length and content both count', () => {
  assert(sameString('Bearer abc', 'Bearer abc'));
  assert(!sameString('Bearer abc', 'Bearer abd'));
  assert(!sameString('Bearer abc', 'Bearer abcd'));
  assert(!sameString('', 'x'));
  assert(!sameString('x', ''));
  assert(sameString('', ''));
});

Deno.test('RevenueCat retry: asks for open events that are old enough and not tried too often', async () => {
  const filters: unknown[][] = [];
  const builder: Record<string, unknown> = {};
  for (const method of ['select', 'in', 'lt', 'order']) builder[method] = (...args: unknown[]) => (filters.push([method, ...args]), builder);
  builder.limit = (n: number) => (filters.push(['limit', n]), Promise.resolve({ data: [], error: null }));
  const admin = { from: () => builder } as unknown as SupabaseClient;
  const summary = await retryOpenEvents(admin, null, { now: Date.parse('2026-12-14T10:00:00Z') });
  assertEquals(summary, { found: 0, processed: 0, ignored: 0, failed: 0 });
  assertEquals(filters[1], ['in', 'status', ['received', 'failed', 'processing']]);
  assertEquals(filters[2], ['lt', 'received_at', '2026-12-14T09:50:00.000Z']);
  assertEquals(filters[3], ['lt', 'attempts', 20]);
});
