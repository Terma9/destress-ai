-- The money layer, part 4: daily reconciliation.
--
-- Our cost log says what the AI cost. Two others count the same calls
-- independently: Langfuse (it receives a trace of every call) and OpenAI
-- (it sends the bill). Once a day a job compares yesterday's totals and
-- writes down every number that doesn't match. An empty differences table
-- means: three independent counts agree.
--
--   ai_usage_daily()             our totals for one day, per model
--   reconciliation_runs          one row per day and source: did it run, and how did it end
--   reconciliation_differences   one row per number that doesn't match
--
-- The comparison itself (tolerances, formats of the two APIs) is in
-- supabase/functions/_shared/billing/reconcile.ts. Server-only, like all money data.

-- ─── Our side ────────────────────────────────────────────────────────────
-- One day of the cost log, per model. Days are UTC days, as in OpenAI's and
-- Langfuse's reports.
create function public.ai_usage_daily(p_day date)
returns table (
  provider text,
  model text,
  calls bigint,               -- every recorded call, failed ones too (Langfuse sees those as well)
  calls_with_usage bigint,    -- calls the provider answered (ok or cut off): what the provider counts
  input_tokens bigint,        -- cached ones included, as OpenAI reports them
  cached_input_tokens bigint,
  output_tokens bigint,       -- reasoning included
  audio_ms bigint,
  cost_micro_usd bigint,
  unpriced_calls bigint       -- calls logged without a cost because no price matched
)
language sql stable set search_path = ''
as $$
  select u.provider, u.model,
         count(*),
         count(*) filter (where u.status <> 'error'),
         coalesce(sum(u.input_tokens), 0)::bigint,
         coalesce(sum(u.cached_input_tokens), 0)::bigint,
         coalesce(sum(u.output_tokens), 0)::bigint,
         coalesce(sum(u.audio_ms), 0)::bigint,
         coalesce(sum(u.cost_micro_usd), 0)::bigint,
         count(*) filter (where u.cost_micro_usd is null and u.status <> 'error')
    from public.ai_usage u
   where u.created_at >= (p_day::timestamp at time zone 'UTC')
     and u.created_at <  ((p_day + 1)::timestamp at time zone 'UTC')
   group by u.provider, u.model
   order by u.provider, u.model;
$$;

-- ─── Results ─────────────────────────────────────────────────────────────
create table public.reconciliation_runs (
  day         date not null,
  source      text not null check (source in ('langfuse', 'openai_usage', 'openai_costs')),
  -- ok: everything compared matches.   differences: see reconciliation_differences.
  -- failed: the source couldn't be read (note says why).   skipped: the source isn't configured.
  status      text not null check (status in ('ok', 'differences', 'failed', 'skipped')),
  compared    integer not null default 0,   -- how many numbers were compared
  differences integer not null default 0,
  note        text,
  ran_at      timestamptz not null default now(),
  primary key (day, source)
);

create table public.reconciliation_differences (
  id          bigint generated always as identity primary key,
  day         date not null,
  source      text not null,
  model       text not null,                -- '*' = all models together (OpenAI's bill has no model)
  metric      text not null check (metric in ('requests', 'input_tokens', 'output_tokens', 'total_tokens', 'audio_seconds', 'cost_micro_usd')),
  ours        numeric not null,
  theirs      numeric,                      -- null: the other side has no number for this
  difference  numeric generated always as (coalesce(theirs, 0) - ours) stored,
  foreign key (day, source) references public.reconciliation_runs (day, source) on delete cascade
);

create index reconciliation_differences_day_idx on public.reconciliation_differences (day, source);

alter table public.reconciliation_runs enable row level security;
alter table public.reconciliation_differences enable row level security;
revoke all on public.reconciliation_runs, public.reconciliation_differences from public, anon, authenticated;
grant select, insert, update, delete on public.reconciliation_runs, public.reconciliation_differences to service_role;

comment on table public.reconciliation_runs is
  'Daily comparison of the cost log with Langfuse and OpenAI: one row per day and source. Server-only.';
comment on table public.reconciliation_differences is
  'Numbers that did not match in a reconciliation run. Empty = our cost log agrees with the other counts. Server-only.';

-- Stores the result of one run. Running a day again replaces its earlier
-- result: the run row and its differences change together or not at all.
create function public.save_reconciliation(
  p_day date,
  p_source text,
  p_status text,
  p_compared integer default 0,
  p_note text default null,
  p_differences jsonb default '[]'::jsonb   -- [{ model, metric, ours, theirs }]
)
returns integer
language plpgsql set search_path = ''
as $$
declare
  n integer;
begin
  delete from public.reconciliation_runs r where r.day = p_day and r.source = p_source;  -- its differences go with it
  insert into public.reconciliation_runs (day, source, status, compared, differences, note)
  values (p_day, p_source, p_status, p_compared, jsonb_array_length(p_differences), p_note);
  insert into public.reconciliation_differences (day, source, model, metric, ours, theirs)
  select p_day, p_source, d.model, d.metric, d.ours, d.theirs
    from jsonb_to_recordset(p_differences) as d (model text, metric text, ours numeric, theirs numeric);
  get diagnostics n = row_count;
  return n;
end;
$$;

revoke execute on function public.ai_usage_daily(date) from public, anon, authenticated;
revoke execute on function public.save_reconciliation(date, text, text, integer, text, jsonb) from public, anon, authenticated;
grant execute on function public.ai_usage_daily(date) to service_role;
grant execute on function public.save_reconciliation(date, text, text, integer, text, jsonb) to service_role;
