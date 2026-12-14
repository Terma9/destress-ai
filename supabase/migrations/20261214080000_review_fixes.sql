-- The money layer, part 8: fixes from an independent review of parts 1–7.
--
--   1. A model without a price row still counts against the budget. Before,
--      such a call was logged with cost null and added nothing to "spent":
--      one forgotten price row and no limit ever tripped. Now the budget is
--      charged at the highest current price of each kind. The log keeps
--      cost null (the cost IS unknown) and reports the call as unpriced.
--   2. A price row matches its model and dated snapshots of it
--      ("gpt-5.5-2026-04-23"), no longer every name that starts with it:
--      "gpt-5.5-pro" was priced as gpt-5.5, at a sixth of its real price.
--   3. The repair function locks the counters while it rebuilds them.
--   4. The cost log also refuses TRUNCATE.
--   5. A refund request is matched to an account by what the server knows
--      (the RevenueCat event of the purchase) before what the app claimed
--      (the appAccountToken, which a tampered app could set to another account).

-- ─── 2. Price lookup: exact name or dated snapshot ───────────────────────
create or replace function public.ai_price_at(p_provider text, p_model text, p_at timestamptz)
returns public.model_prices
language sql stable set search_path = ''
as $$
  select p.*
  from public.model_prices p
  where p.provider = p_provider
    and (p_model = p.model
         or (left(p_model, length(p.model)) = p.model and substr(p_model, length(p.model) + 1) ~ '^-[0-9]{4}-[0-9]{2}-[0-9]{2}$'))
    and p.valid_from <= p_at
    and (p.valid_to is null or p_at < p.valid_to)
  order by length(p.model) desc
  limit 1;
$$;

-- ─── 1. The highest current price, for models without a price row ───────
-- Not a real price row: the highest current input, cached-input, output and
-- audio price of any model, so a cost calculated with it is never too low.
create function public.ai_highest_price(p_at timestamptz)
returns public.model_prices
language sql stable set search_path = ''
as $$
  select row(0, 'any', 'highest current price',
             coalesce(max(m.input_per_mtok), 0), coalesce(max(m.cached_input_per_mtok), 0),
             coalesce(max(m.output_per_mtok), 0), coalesce(max(m.audio_per_minute), 0),
             p_at, null, 'the highest current price of each kind; used when a model has no price row', p_at)::public.model_prices
    from public.model_prices m
   where m.valid_from <= p_at and (m.valid_to is null or p_at < m.valid_to);
$$;

create function public.ai_price_or_highest(p_provider text, p_model text, p_at timestamptz)
returns public.model_prices
language plpgsql stable set search_path = ''
as $$
declare
  p public.model_prices;
begin
  p := public.ai_price_at(p_provider, p_model, p_at);
  if p.id is null then
    p := public.ai_highest_price(p_at);
  end if;
  return p;
end;
$$;

-- What a logged call counts for in the budget: its cost, or for an unpriced
-- call its tokens at the highest price valid when it was made.
create function public.ai_charged_micro_usd(u public.ai_usage)
returns bigint
language sql stable set search_path = ''
as $$
  select coalesce(u.cost_micro_usd,
                  public.ai_cost_micro_usd(public.ai_highest_price(u.created_at), u.input_tokens, u.cached_input_tokens, u.output_tokens, u.audio_ms),
                  0);
$$;

revoke execute on function public.ai_highest_price(timestamptz) from public, anon, authenticated;
revoke execute on function public.ai_price_or_highest(text, text, timestamptz) from public, anon, authenticated;
revoke execute on function public.ai_charged_micro_usd(public.ai_usage) from public, anon, authenticated;
grant execute on function public.ai_highest_price(timestamptz) to service_role;
grant execute on function public.ai_price_or_highest(text, text, timestamptz) to service_role;
grant execute on function public.ai_charged_micro_usd(public.ai_usage) to service_role;

-- The estimate: the same fallback for the text model and now also for the audio model.
create or replace function public.ai_budget_admit(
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
  v_price := public.ai_price_or_highest('openai', case when v_level = 'economy' then coalesce(p_economy_model, p_model) else p_model end, p_at);
  v_estimate := coalesce(public.ai_cost_micro_usd(v_price, p_input_tokens, 0, p_output_tokens, 0), 0)
              + coalesce(public.ai_cost_micro_usd(public.ai_price_or_highest('openai', p_audio_model, p_at), 0, 0, 0, p_audio_ms), 0)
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

-- Recording: an unpriced call is charged to the budget at the highest price.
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
  charged bigint;   -- what the budget is charged: the cost, or the highest price if the model has none
  new_id bigint;
  owner  uuid := p_user_id;
begin
  price := public.ai_price_at(p_provider, p_model, p_at);
  cost  := public.ai_cost_micro_usd(price, p_input_tokens, p_cached_input_tokens, p_output_tokens, p_audio_ms);
  charged := coalesce(cost, public.ai_cost_micro_usd(public.ai_highest_price(p_at), p_input_tokens, p_cached_input_tokens, p_output_tokens, p_audio_ms), 0);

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

  if charged > 0 then
    if owner is not null then
      begin
        insert into public.ai_budget_periods as b (user_id, period_start, spent_micro_usd)
        values (owner, date_trunc('month', p_at at time zone 'utc')::date, charged)
        on conflict (user_id, period_start) do update set spent_micro_usd = b.spent_micro_usd + excluded.spent_micro_usd;
      exception when foreign_key_violation then
        null;   -- the account was deleted just now; its counters are gone with it
      end;
    end if;
    insert into public.ai_budget_days as g (day, spent_micro_usd)
    values ((p_at at time zone 'utc')::date, charged)
    on conflict (day) do update set spent_micro_usd = g.spent_micro_usd + excluded.spent_micro_usd;
  end if;

  return query select cost, true;
end;
$$;

-- ─── 3. Repair, with a lock ──────────────────────────────────────────────
create or replace function public.ai_budget_resync(p_period_start date)
returns integer
language plpgsql set search_path = ''
as $$
declare
  v_from timestamptz := (p_period_start::timestamp at time zone 'utc');
  v_to   timestamptz := ((p_period_start + interval '1 month')::timestamp at time zone 'utc');
  changed integer := 0;
  n integer;
begin
  -- Nothing may be admitted or recorded while the counters are rebuilt:
  -- otherwise a cost recorded between reading the log and writing the
  -- counter would be overwritten. The lock is held for milliseconds.
  lock table public.ai_budget_periods, public.ai_budget_days in exclusive mode;

  with truth as (
    select u.user_id, coalesce(sum(public.ai_charged_micro_usd(u)), 0)::bigint as cost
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
    select (u.created_at at time zone 'utc')::date as day, coalesce(sum(public.ai_charged_micro_usd(u)), 0)::bigint as cost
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

-- ─── 4. No TRUNCATE on the cost log ──────────────────────────────────────
create trigger ai_usage_no_truncate
  before truncate on public.ai_usage
  for each statement execute function public.ai_usage_append_only();

-- ─── 5. Refund requests: the server's record of the purchase comes first ─
create or replace function public.apple_consumption_evidence(p_app_account_token text, p_original_transaction_id text, p_since timestamptz)
returns table (
  user_id uuid,
  consented boolean,
  entitlement_granted boolean,    -- we have (or had) a subscription on record for the account
  calls bigint,                   -- AI calls since the purchase
  failed_calls bigint,
  active_days bigint,
  cost_micro_usd bigint,
  budget_micro_usd bigint         -- the subscriber plan's monthly AI budget, to judge "how much is much"
)
language plpgsql stable security definer set search_path = ''
as $$
declare
  uid uuid;
  uuid_pattern constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
begin
  -- First what the server knows: the account RevenueCat booked this purchase on.
  if p_original_transaction_id is not null then
    select u.id into uid
      from public.revenuecat_events e
      join auth.users u on u.id = e.app_user_id::uuid
     where e.app_user_id ~* uuid_pattern
       and e.payload ->> 'original_transaction_id' = p_original_transaction_id
     order by e.received_at desc
     limit 1;
  end if;
  -- Only if the purchase is unknown there: the token the app attached to it.
  if uid is null and p_app_account_token ~* uuid_pattern then
    select u.id into uid from auth.users u where u.id = p_app_account_token::uuid;
  end if;
  if uid is null then
    return;  -- no row: nobody we know
  end if;

  return query
  select uid,
         exists (select 1 from public.refund_data_consents c where c.user_id = uid),
         exists (select 1 from public.entitlements e where e.user_id = uid and e.has_entitlement),
         count(a.id),
         count(a.id) filter (where a.status = 'error'),
         count(distinct (a.created_at at time zone 'UTC')::date),
         coalesce(sum(a.cost_micro_usd), 0)::bigint,
         (select p.budget_micro_usd from public.billing_plans p where p.plan = 'subscriber')
    from (select 1) one
    left join public.ai_usage a on a.user_id = uid and a.created_at >= p_since and a.feature <> 'test';
end;
$$;

-- ─── 6. Subscriptions that ran out without a word from RevenueCat ────────
-- The daily job reads these users from RevenueCat again (revenuecat.ts,
-- recheckLapsed): if the event of a renewal was lost, our row says "ran out"
-- for someone who paid. Once read, synced_at is later than the end and the
-- user is not listed again.
create function public.entitlements_to_recheck(p_limit integer default 200, p_now timestamptz default now())
returns table (user_id uuid)
language sql stable set search_path = ''
as $$
  select e.user_id
    from public.entitlements e
   where e.has_entitlement
     and e.expires_at is not null
     and greatest(e.expires_at, coalesce(e.grace_expires_at, e.expires_at)) < p_now
     and e.synced_at < greatest(e.expires_at, coalesce(e.grace_expires_at, e.expires_at))
   order by greatest(e.expires_at, coalesce(e.grace_expires_at, e.expires_at))
   limit greatest(p_limit, 0);
$$;

revoke execute on function public.entitlements_to_recheck(integer, timestamptz) from public, anon, authenticated;
grant execute on function public.entitlements_to_recheck(integer, timestamptz) to service_role;
