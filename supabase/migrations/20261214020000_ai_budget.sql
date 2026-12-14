-- The money layer, part 2: a budget in money instead of a call counter.
--
-- Before: use_ai_quota() allowed 80 AI requests per user and day. But a
-- request can cost $0.0001 or $0.25, so 80 requests bound nothing
-- (docs/cost-report.md, "The abusive case").
-- Now: each user has a budget per calendar month, and all users together a
-- budget per day, both in micro-USD.
--
--   billing_plans      the budget and its thresholds per plan (free, subscriber)
--   billing_settings   the global daily budget
--   ai_budget_periods  one counter row per user and month
--   ai_budget_days     one counter row per day, for all users together
--
-- How a request is counted ("estimate first, correct after", decision 28):
--   1. ai_budget_admit()   before any AI call: checks the limits and adds the
--                          request's WORST-CASE cost to `pending`.
--   2. record_ai_usage()   after each AI call: adds its REAL cost to `spent`
--                          (in the same transaction as the cost-log row).
--   3. ai_budget_release() when the request is over: takes the estimate out
--                          of `pending` again.
-- A request is admitted only if spent + pending + its estimate stays within
-- the limit. Each step is one short transaction that locks the counter row,
-- so any number of parallel requests are checked one after the other and can
-- never get past a limit together. A failed call costs 0, so after step 3 it
-- has used no budget. There are no per-request "hold" records to manage and
-- nothing to expire: two numbers per row.
--
-- Levels for a user (thresholds are per plan):
--   normal    below economy_at_pct of the budget: the configured model
--   economy   from there on: a cheaper model (the Edge Function picks it)
--   paused    at pause_at_pct, or more than burst_per_minute requests in a
--             minute: the request is refused with a clear message
--
-- Server-only, like all money data (decision 26).

-- ─── Plans ───────────────────────────────────────────────────────────────
create table public.billing_plans (
  plan              text primary key,
  -- What a user of this plan is meant to use per calendar month (UTC), in micro-USD.
  budget_micro_usd  bigint  not null check (budget_micro_usd >= 0),
  -- The cheaper model is used from this share of the budget on …
  economy_at_pct    integer not null check (economy_at_pct between 0 and 100),
  -- … and the user is paused at this share (far above the budget: abuse, not normal use).
  pause_at_pct      integer not null check (pause_at_pct >= 100),
  -- More requests than this within one minute are refused (a script, not a person).
  burst_per_minute  integer not null check (burst_per_minute > 0),
  note              text    not null,   -- where the numbers come from
  updated_at        timestamptz not null default now()
);

alter table public.billing_plans enable row level security;
revoke all on public.billing_plans from public, anon, authenticated;
grant select, insert, update on public.billing_plans to service_role;

comment on table public.billing_plans is
  'AI budget per plan and calendar month, in micro-USD, with the thresholds for the cheaper model and for pausing. Server-only.';

-- Chosen from docs/cost-report.md (section 4). Budgets are thought of in EUR
-- and stored in micro-USD at the ECB reference rate of 2026-12-11
-- (1 EUR = 1.0820 USD); `note` records that. To change one:
--   update public.billing_plans set budget_micro_usd = …, note = '…', updated_at = now() where plan = 'free';
insert into public.billing_plans (plan, budget_micro_usd, economy_at_pct, pause_at_pct, burst_per_minute, note) values
  ('free',       1082000, 50, 200, 30, 'EUR 1.00 at 1.0820 USD per EUR (ECB, 2026-12-11). About 7 check-ins at full quality, then the cheaper model.'),
  ('subscriber', 3246000, 80, 200, 30, 'EUR 3.00 at 1.0820 USD per EUR (ECB, 2026-12-11). Above the typical user (EUR 2.06 a month); paused at EUR 6.00, about the proceeds of a EUR 7.99 subscription.');

-- ─── Global settings (one row) ───────────────────────────────────────────
create table public.billing_settings (
  id boolean primary key default true check (id),   -- makes a second row impossible
  -- All users together per day (UTC), in micro-USD. Protects against many accounts at once.
  global_daily_micro_usd bigint not null check (global_daily_micro_usd >= 0),
  -- An estimate that was never released (the function crashed) is dropped once
  -- the counter row has had no admission for this long: nothing can still be running.
  stale_pending_after interval not null default '15 minutes',
  note text not null
);

alter table public.billing_settings enable row level security;
revoke all on public.billing_settings from public, anon, authenticated;
grant select, update on public.billing_settings to service_role;

insert into public.billing_settings (global_daily_micro_usd, note) values
  (27050000, 'EUR 25.00 a day at 1.0820 USD per EUR (ECB, 2026-12-11).');

-- ─── Counters ────────────────────────────────────────────────────────────
create table public.ai_budget_periods (
  user_id           uuid not null references auth.users (id) on delete cascade,
  period_start      date not null,                    -- first day of the calendar month (UTC)
  spent_micro_usd   bigint not null default 0 check (spent_micro_usd >= 0),     -- real cost of finished calls
  pending_micro_usd bigint not null default 0 check (pending_micro_usd >= 0),   -- estimates of running requests
  last_admit_at     timestamptz,
  -- The burst check: how many requests arrived in the minute starting at window_start.
  window_start      timestamptz,
  window_count      integer not null default 0,
  primary key (user_id, period_start)
);

create table public.ai_budget_days (
  day               date primary key,                 -- UTC
  spent_micro_usd   bigint not null default 0 check (spent_micro_usd >= 0),
  pending_micro_usd bigint not null default 0 check (pending_micro_usd >= 0),
  last_admit_at     timestamptz
);

alter table public.ai_budget_periods enable row level security;
alter table public.ai_budget_days enable row level security;
revoke all on public.ai_budget_periods, public.ai_budget_days from public, anon, authenticated;
grant select, insert, update on public.ai_budget_periods, public.ai_budget_days to service_role;

comment on table public.ai_budget_periods is
  'AI spending per user and calendar month in micro-USD: spent (finished calls) and pending (estimates of running requests). A running total; the cost log ai_usage is the source of truth. Server-only.';
comment on table public.ai_budget_days is
  'AI spending of all users together per day in micro-USD. Server-only.';

-- ─── Which plan a user is on ─────────────────────────────────────────────
-- Everyone is on the free plan until subscriptions exist; the entitlements
-- migration replaces this function so that subscribers get their plan.
create function public.ai_plan_of(p_user_id uuid, p_at timestamptz)
returns text
language sql stable set search_path = ''
as $$
  select 'free'::text;
$$;

-- ─── 1. Admit a request ──────────────────────────────────────────────────
-- p_input_tokens / p_output_tokens: the most the request's text calls can
-- use (the Edge Function knows the size of the request and the output caps).
-- p_model / p_economy_model: the model at full quality and the cheaper one.
-- The estimate is priced with the model of the level the user is on.
create function public.ai_budget_admit(
  p_user_id uuid,
  p_model text,
  p_economy_model text,
  p_input_tokens bigint,
  p_output_tokens bigint,
  p_audio_ms bigint default 0,
  p_audio_model text default null,
  p_at timestamptz default now()
)
returns table (
  allowed boolean,
  level text,                    -- normal | economy | paused
  reason text,                   -- null | budget | burst | global
  plan text,
  estimate_micro_usd bigint,     -- what was added to pending (0 if not allowed)
  period_start date,
  day date,
  retry_after_seconds integer    -- for burst and global: when it makes sense to try again
)
language plpgsql set search_path = ''
as $$
declare
  v_plan     public.billing_plans;
  v_settings public.billing_settings;
  v_period   date := date_trunc('month', p_at at time zone 'utc')::date;
  v_day      date := (p_at at time zone 'utc')::date;
  v_user     public.ai_budget_periods;
  v_global   public.ai_budget_days;
  v_economy_at bigint;
  v_pause_at   bigint;
  v_level    text;
  v_price    public.model_prices;
  v_estimate bigint;
  v_seconds_to_midnight integer := ceil(extract(epoch from ((v_day + 1)::timestamp - (p_at at time zone 'utc'))))::integer;
begin
  select * into v_plan from public.billing_plans b where b.plan = public.ai_plan_of(p_user_id, p_at);
  if not found then
    select * into strict v_plan from public.billing_plans b where b.plan = 'free';
  end if;
  select * into strict v_settings from public.billing_settings;
  v_economy_at := v_plan.budget_micro_usd * v_plan.economy_at_pct / 100;
  v_pause_at   := v_plan.budget_micro_usd * v_plan.pause_at_pct / 100;

  -- The user's row for this month. "for update" makes parallel requests of
  -- the same user wait here, one after the other. (Lock order everywhere:
  -- the user's row first, then the day's row.)
  insert into public.ai_budget_periods (user_id, period_start) values (p_user_id, v_period)
  on conflict do nothing;
  select * into strict v_user from public.ai_budget_periods b
   where b.user_id = p_user_id and b.period_start = v_period for update;

  -- Estimates of requests that crashed before they could release them.
  if v_user.last_admit_at is not null and v_user.last_admit_at < p_at - v_settings.stale_pending_after then
    v_user.pending_micro_usd := 0;
  end if;

  -- Burst: count the requests of the current minute (refused ones count too).
  -- (Parallel requests can reach this line in a different order than they
  -- started, so p_at may be slightly before window_start: that is the same minute.)
  if v_user.window_start is null or p_at >= v_user.window_start + interval '1 minute' then
    v_user.window_start := p_at;
    v_user.window_count := 0;
  end if;
  v_user.window_count := v_user.window_count + 1;

  if v_user.window_count > v_plan.burst_per_minute then
    update public.ai_budget_periods b
       set pending_micro_usd = v_user.pending_micro_usd, window_start = v_user.window_start, window_count = v_user.window_count
     where b.user_id = p_user_id and b.period_start = v_period;
    return query select false, 'paused'::text, 'burst'::text, v_plan.plan, 0::bigint, v_period, v_day,
      greatest(1, ceil(extract(epoch from (v_user.window_start + interval '1 minute' - p_at)))::integer);
    return;
  end if;

  -- The level depends on what was really spent, not on estimates of running requests.
  v_level := case when v_user.spent_micro_usd >= v_economy_at then 'economy' else 'normal' end;

  -- Worst case of this request at the price of the model it will use. If that
  -- model has no price row, take the most expensive current price: an
  -- estimate may be too high, never too low.
  v_price := public.ai_price_at('openai', case when v_level = 'economy' then coalesce(p_economy_model, p_model) else p_model end, p_at);
  if v_price.id is null then
    select * into v_price from public.model_prices m
     where m.valid_from <= p_at and (m.valid_to is null or p_at < m.valid_to)
     order by m.output_per_mtok desc limit 1;
  end if;
  v_estimate := coalesce(public.ai_cost_micro_usd(v_price, p_input_tokens, 0, p_output_tokens, 0), 0)
              + coalesce(public.ai_cost_micro_usd(public.ai_price_at('openai', p_audio_model, p_at), 0, 0, 0, p_audio_ms), 0)
              + 100;   -- embeddings and other tiny calls of the request

  -- The user's limit. spent + pending + this request must stay within it, so
  -- the pause point is never crossed, however many requests arrive at once.
  if v_user.spent_micro_usd + v_user.pending_micro_usd + v_estimate > v_pause_at then
    update public.ai_budget_periods b
       set pending_micro_usd = v_user.pending_micro_usd, window_start = v_user.window_start, window_count = v_user.window_count
     where b.user_id = p_user_id and b.period_start = v_period;
    return query select false, 'paused'::text, 'budget'::text, v_plan.plan, 0::bigint, v_period, v_day, null::integer;
    return;
  end if;

  -- The limit for all users together.
  insert into public.ai_budget_days (day) values (v_day) on conflict do nothing;
  select * into strict v_global from public.ai_budget_days g where g.day = v_day for update;
  if v_global.last_admit_at is not null and v_global.last_admit_at < p_at - v_settings.stale_pending_after then
    v_global.pending_micro_usd := 0;
  end if;

  if v_global.spent_micro_usd + v_global.pending_micro_usd + v_estimate > v_settings.global_daily_micro_usd then
    update public.ai_budget_periods b
       set pending_micro_usd = v_user.pending_micro_usd, window_start = v_user.window_start, window_count = v_user.window_count
     where b.user_id = p_user_id and b.period_start = v_period;
    update public.ai_budget_days g set pending_micro_usd = v_global.pending_micro_usd where g.day = v_day;
    return query select false, 'paused'::text, 'global'::text, v_plan.plan, 0::bigint, v_period, v_day, v_seconds_to_midnight;
    return;
  end if;

  update public.ai_budget_periods b
     set pending_micro_usd = v_user.pending_micro_usd + v_estimate,
         last_admit_at = greatest(p_at, coalesce(v_user.last_admit_at, p_at)),
         window_start = v_user.window_start, window_count = v_user.window_count
   where b.user_id = p_user_id and b.period_start = v_period;
  update public.ai_budget_days g
     set pending_micro_usd = v_global.pending_micro_usd + v_estimate,
         last_admit_at = greatest(p_at, coalesce(v_global.last_admit_at, p_at))
   where g.day = v_day;

  return query select true, v_level, null::text, v_plan.plan, v_estimate, v_period, v_day, null::integer;
end;
$$;

-- ─── 3. Release the estimate when the request is over ────────────────────
-- Takes exactly what ai_budget_admit() added out of `pending` again. By then
-- the real cost of each call is already in `spent` (step 2, below).
create function public.ai_budget_release(p_user_id uuid, p_period_start date, p_day date, p_estimate_micro_usd bigint)
returns void
language plpgsql set search_path = ''
as $$
begin
  update public.ai_budget_periods b
     set pending_micro_usd = greatest(b.pending_micro_usd - p_estimate_micro_usd, 0)
   where b.user_id = p_user_id and b.period_start = p_period_start;
  update public.ai_budget_days g
     set pending_micro_usd = greatest(g.pending_micro_usd - p_estimate_micro_usd, 0)
   where g.day = p_day;
end;
$$;

-- ─── 2. The real cost goes into `spent` with the cost-log row ────────────
-- Same function as before, plus the two counter updates. They happen in the
-- same transaction as the insert and only when the row was really inserted,
-- so a call is counted exactly once, however often it is recorded.
create or replace function public.record_ai_usage(
  p_request_id text,
  p_user_id uuid,
  p_feature text,
  p_task text,
  p_model text,
  p_input_tokens integer default 0,
  p_cached_input_tokens integer default 0,
  p_cache_write_tokens integer default 0,
  p_output_tokens integer default 0,
  p_reasoning_tokens integer default 0,
  p_audio_ms integer default 0,
  p_status text default 'ok',
  p_duration_ms integer default null,
  p_trace_id text default null,
  p_provider_request_id text default null,
  p_provider text default 'openai',
  p_at timestamptz default now()
)
returns table (cost_micro_usd bigint, inserted boolean)
language plpgsql set search_path = ''
as $$
declare
  price  public.model_prices;
  cost   bigint;
  new_id bigint;
  owner  uuid := p_user_id;
begin
  price := public.ai_price_at(p_provider, p_model, p_at);
  cost  := public.ai_cost_micro_usd(price, p_input_tokens, p_cached_input_tokens, p_output_tokens, p_audio_ms);

  loop
    begin
      insert into public.ai_usage as u (
        request_id, created_at, user_id, feature, task, provider, model,
        input_tokens, cached_input_tokens, cache_write_tokens, output_tokens, reasoning_tokens, audio_ms,
        cost_micro_usd, price_id, status, duration_ms, trace_id, provider_request_id
      ) values (
        p_request_id, p_at, owner, p_feature, p_task, p_provider, p_model,
        p_input_tokens, p_cached_input_tokens, p_cache_write_tokens, p_output_tokens, p_reasoning_tokens, p_audio_ms,
        cost, price.id, p_status, p_duration_ms, p_trace_id, p_provider_request_id
      )
      on conflict (request_id) do nothing
      returning u.id into new_id;
      exit;
    exception when foreign_key_violation then
      -- The account was deleted while the call was running: keep the cost, drop the link.
      if owner is null then raise; end if;
      owner := null;
    end;
  end loop;

  if new_id is null then
    return query select u.cost_micro_usd, false from public.ai_usage u where u.request_id = p_request_id;
    return;
  end if;

  if cost > 0 then
    if owner is not null then
      begin
        insert into public.ai_budget_periods as b (user_id, period_start, spent_micro_usd)
        values (owner, date_trunc('month', p_at at time zone 'utc')::date, cost)
        on conflict (user_id, period_start) do update set spent_micro_usd = b.spent_micro_usd + excluded.spent_micro_usd;
      exception when foreign_key_violation then
        null;   -- the account was deleted just now; its counters are gone with it
      end;
    end if;
    insert into public.ai_budget_days as g (day, spent_micro_usd)
    values ((p_at at time zone 'utc')::date, cost)
    on conflict (day) do update set spent_micro_usd = g.spent_micro_usd + excluded.spent_micro_usd;
  end if;

  return query select cost, true;
end;
$$;

-- ─── Repair: rebuild the counters from the cost log ──────────────────────
-- `spent` is a running total kept for speed; ai_usage is the truth. If they
-- ever differ (a manual fix, a restored backup), this sets `spent` of one
-- month back to the sum of the log. Returns how many rows it changed.
create function public.ai_budget_resync(p_period_start date)
returns integer
language plpgsql set search_path = ''
as $$
declare
  v_from timestamptz := (p_period_start::timestamp at time zone 'utc');
  v_to   timestamptz := ((p_period_start + interval '1 month')::timestamp at time zone 'utc');
  changed integer := 0;
  n integer;
begin
  with truth as (
    select u.user_id, coalesce(sum(u.cost_micro_usd), 0)::bigint as cost
      from public.ai_usage u
     where u.created_at >= v_from and u.created_at < v_to and u.user_id is not null
     group by u.user_id
  ), upserted as (
    insert into public.ai_budget_periods as b (user_id, period_start, spent_micro_usd)
    select t.user_id, p_period_start, t.cost from truth t
    on conflict (user_id, period_start) do update set spent_micro_usd = excluded.spent_micro_usd
      where b.spent_micro_usd <> excluded.spent_micro_usd
    returning 1
  )
  select count(*) into n from upserted;
  changed := changed + n;

  update public.ai_budget_periods b set spent_micro_usd = 0
   where b.period_start = p_period_start and b.spent_micro_usd <> 0
     and not exists (select 1 from public.ai_usage u where u.user_id = b.user_id and u.created_at >= v_from and u.created_at < v_to);
  get diagnostics n = row_count;
  changed := changed + n;

  with truth as (
    select (u.created_at at time zone 'utc')::date as day, coalesce(sum(u.cost_micro_usd), 0)::bigint as cost
      from public.ai_usage u
     where u.created_at >= v_from and u.created_at < v_to
     group by 1
  ), upserted as (
    insert into public.ai_budget_days as g (day, spent_micro_usd)
    select t.day, t.cost from truth t
    on conflict (day) do update set spent_micro_usd = excluded.spent_micro_usd
      where g.spent_micro_usd <> excluded.spent_micro_usd
    returning 1
  )
  select count(*) into n from upserted;
  return changed + n;
end;
$$;

-- ─── The call counter is no longer used ──────────────────────────────────
-- Its table ai_daily_calls stays, with its data; nothing writes to it any more.
drop function public.use_ai_quota(int, int);
comment on table public.ai_daily_calls is
  'No longer written. The per-day call counter of the old limit (use_ai_quota), replaced by the budget in ai_budget_periods / ai_budget_days.';

-- Server-only.
revoke execute on function public.ai_plan_of(uuid, timestamptz) from public, anon, authenticated;
revoke execute on function public.ai_budget_admit(uuid, text, text, bigint, bigint, bigint, text, timestamptz) from public, anon, authenticated;
revoke execute on function public.ai_budget_release(uuid, date, date, bigint) from public, anon, authenticated;
revoke execute on function public.ai_budget_resync(date) from public, anon, authenticated;
grant execute on function public.ai_plan_of(uuid, timestamptz) to service_role;
grant execute on function public.ai_budget_admit(uuid, text, text, bigint, bigint, bigint, text, timestamptz) to service_role;
grant execute on function public.ai_budget_release(uuid, date, date, bigint) to service_role;
grant execute on function public.ai_budget_resync(date) to service_role;
