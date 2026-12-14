-- The money layer, part 5: statistics for the owner.
--
-- Questions the owner needs answered before and after setting a price:
--   Which feature costs what?                       stats_cost_by_feature()
--   How is cost spread across users?                stats_user_distribution(), stats_cost_per_user()
--   How much of the total do the top users cause?   stats_user_distribution()
--   Does a user bring in more than they cost?       stats_margin_per_user(), stats_margin()
--   How does cost develop day by day?               stats_daily_cost()
--
-- All of them read the cost log (ai_usage) and, for revenue, the RevenueCat
-- inbox. They use counts, tokens and money only: no conversation content is
-- stored in those tables, so none can appear here.
--
-- A period is [p_from, p_to): from the first day up to, not including, the
-- last, in UTC. Rows the test suites write (feature = 'test') are left out.
-- Server-only: only the service role may call them (scripts/stats.mjs prints
-- a report from them).

-- The rows of a period. Internal building block of the functions below.
create function public.stats_usage(p_from date, p_to date)
returns setof public.ai_usage
language sql stable set search_path = ''
as $$
  select u.*
    from public.ai_usage u
   where u.created_at >= (p_from::timestamp at time zone 'UTC')
     and u.created_at <  (p_to::timestamp at time zone 'UTC')
     and u.feature <> 'test';
$$;

-- ─── Cost per feature ────────────────────────────────────────────────────
create function public.stats_cost_by_feature(p_from date, p_to date)
returns table (
  feature text,
  calls bigint,
  failed_calls bigint,
  users bigint,
  input_tokens bigint,
  output_tokens bigint,
  cost_micro_usd bigint,
  share_pct numeric,              -- of the period's total cost
  cost_per_call_micro_usd bigint
)
language sql stable set search_path = ''
as $$
  with rows as (select * from public.stats_usage(p_from, p_to)),
       total as (select coalesce(sum(cost_micro_usd), 0) as cost from rows)
  select r.feature,
         count(*),
         count(*) filter (where r.status = 'error'),
         count(distinct r.user_id),
         coalesce(sum(r.input_tokens), 0)::bigint,
         coalesce(sum(r.output_tokens), 0)::bigint,
         coalesce(sum(r.cost_micro_usd), 0)::bigint,
         case when t.cost > 0 then round(100.0 * coalesce(sum(r.cost_micro_usd), 0) / t.cost, 1) else 0 end,
         (coalesce(sum(r.cost_micro_usd), 0) / count(*))::bigint
    from rows r cross join total t
   group by r.feature, t.cost
   order by 7 desc, r.feature;
$$;

-- ─── Cost per user ───────────────────────────────────────────────────────
-- Most expensive first. Calls of deleted accounts have no user and are not listed.
create function public.stats_cost_per_user(p_from date, p_to date)
returns table (user_id uuid, calls bigint, active_days bigint, cost_micro_usd bigint, rank bigint)
language sql stable set search_path = ''
as $$
  select u.user_id,
         count(*),
         count(distinct (u.created_at at time zone 'UTC')::date),
         coalesce(sum(u.cost_micro_usd), 0)::bigint,
         row_number() over (order by coalesce(sum(u.cost_micro_usd), 0) desc, u.user_id)
    from public.stats_usage(p_from, p_to) u
   where u.user_id is not null
   group by u.user_id
   order by 4 desc, u.user_id;
$$;

-- ─── How cost is spread across users ─────────────────────────────────────
-- One row. "Top 10 %" are the most expensive tenth of the users who used
-- the AI in the period (at least one user).
create function public.stats_user_distribution(p_from date, p_to date)
returns table (
  users bigint,
  total_cost_micro_usd bigint,      -- all calls of the period
  cost_without_user_micro_usd bigint, -- of which: calls of deleted accounts
  mean_micro_usd bigint,
  median_micro_usd bigint,
  p90_micro_usd bigint,
  p99_micro_usd bigint,
  max_micro_usd bigint,
  top10pct_users bigint,
  top10pct_cost_micro_usd bigint,
  top10pct_share_pct numeric,       -- share of the users' total that the top 10 % cause
  top_user_share_pct numeric        -- share of the single most expensive user
)
language sql stable set search_path = ''
as $$
  with per_user as (select * from public.stats_cost_per_user(p_from, p_to)),
       n as (select count(*) as users, coalesce(sum(cost_micro_usd), 0) as cost from per_user),
       top as (select count(*) as users, coalesce(sum(p.cost_micro_usd), 0) as cost
                 from per_user p, n where p.rank <= greatest(1, ceil(n.users * 0.1))),
       everything as (select coalesce(sum(cost_micro_usd), 0) as cost,
                             coalesce(sum(cost_micro_usd) filter (where user_id is null), 0) as orphan
                        from public.stats_usage(p_from, p_to))
  select n.users,
         e.cost::bigint,
         e.orphan::bigint,
         (select coalesce(avg(cost_micro_usd), 0)::bigint from per_user),
         (select coalesce(percentile_cont(0.5) within group (order by cost_micro_usd), 0)::bigint from per_user),
         (select coalesce(percentile_cont(0.9) within group (order by cost_micro_usd), 0)::bigint from per_user),
         (select coalesce(percentile_cont(0.99) within group (order by cost_micro_usd), 0)::bigint from per_user),
         (select coalesce(max(cost_micro_usd), 0)::bigint from per_user),
         case when n.users > 0 then top.users else 0 end,
         top.cost::bigint,
         case when n.cost > 0 then round(100.0 * top.cost / n.cost, 1) else 0 end,
         case when n.cost > 0 then round(100.0 * (select max(cost_micro_usd) from per_user) / n.cost, 1) else 0 end
    from n, top, everything e;
$$;

-- ─── Revenue ─────────────────────────────────────────────────────────────
-- What RevenueCat's events say was paid, one row per event with a price.
-- `price` is in USD (0 for a free trial, negative for a refund). What
-- reaches us is estimated as price × (1 − tax − commission): RevenueCat
-- calls both percentages estimates and sends them as fractions (0.15).
-- Sandbox purchases (test builds) are not revenue.
-- Source of the fields: https://www.revenuecat.com/docs/integrations/webhooks/event-types-and-fields
create view public.revenuecat_revenue
with (security_invoker = true)
as
  select e.event_id,
         case when e.app_user_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then e.app_user_id::uuid end as user_id,
         e.event_at,
         e.type,
         e.payload ->> 'product_id' as product_id,
         round((e.payload ->> 'price')::numeric * 1000000)::bigint as price_micro_usd,
         round((e.payload ->> 'price')::numeric * 1000000
               * (1 - coalesce((e.payload ->> 'tax_percentage')::numeric, 0) - coalesce((e.payload ->> 'commission_percentage')::numeric, 0)))::bigint as proceeds_micro_usd
    from public.revenuecat_events e
   where jsonb_typeof(e.payload -> 'price') = 'number'
     and coalesce(e.environment, 'PRODUCTION') <> 'SANDBOX'
     and e.event_at is not null;

revoke all on public.revenuecat_revenue from public, anon, authenticated;
grant select on public.revenuecat_revenue to service_role;

comment on view public.revenuecat_revenue is
  'Payments and refunds as reported by RevenueCat webhooks, with estimated proceeds after tax and store commission. Server-only.';

-- ─── Margin per user ─────────────────────────────────────────────────────
-- Proceeds minus AI cost for every user who used the AI or paid in the
-- period, worst first. A payment counts on the day it was made, so a period
-- should be whole months (a monthly subscription paid on the 28th belongs
-- to that month in full). Other costs (hosting, the stores' yearly fees) are
-- not in here: this is the margin after AI cost only.
create function public.stats_margin_per_user(p_from date, p_to date)
returns table (user_id uuid, plan text, proceeds_micro_usd bigint, cost_micro_usd bigint, margin_micro_usd bigint)
language sql stable set search_path = ''
as $$
  with cost as (select c.user_id, c.cost_micro_usd from public.stats_cost_per_user(p_from, p_to) c),
       revenue as (select r.user_id, sum(r.proceeds_micro_usd)::bigint as proceeds
                     from public.revenuecat_revenue r
                    where r.user_id is not null
                      and r.event_at >= (p_from::timestamp at time zone 'UTC')
                      and r.event_at <  (p_to::timestamp at time zone 'UTC')
                    group by r.user_id)
  select coalesce(c.user_id, r.user_id),
         -- A subscriber is someone who paid in the period or holds a valid entitlement at its end.
         case when coalesce(r.proceeds, 0) > 0
                or exists (select 1 from public.entitlements e
                            where e.user_id = coalesce(c.user_id, r.user_id)
                              and public.entitlement_active(e, least((p_to::timestamp at time zone 'UTC'), now())))
              then 'subscriber' else 'free' end,
         coalesce(r.proceeds, 0),
         coalesce(c.cost_micro_usd, 0),
         coalesce(r.proceeds, 0) - coalesce(c.cost_micro_usd, 0)
    from cost c full join revenue r on r.user_id = c.user_id
   order by 5, 1;
$$;

-- The same, added up per plan.
create function public.stats_margin(p_from date, p_to date)
returns table (
  plan text,
  users bigint,
  proceeds_micro_usd bigint,
  cost_micro_usd bigint,
  margin_micro_usd bigint,
  users_costing_more_than_they_pay bigint
)
language sql stable set search_path = ''
as $$
  select m.plan,
         count(*),
         coalesce(sum(m.proceeds_micro_usd), 0)::bigint,
         coalesce(sum(m.cost_micro_usd), 0)::bigint,
         coalesce(sum(m.margin_micro_usd), 0)::bigint,
         count(*) filter (where m.margin_micro_usd < 0)
    from public.stats_margin_per_user(p_from, p_to) m
   group by m.plan
   order by m.plan desc;
$$;

-- ─── Cost per day ────────────────────────────────────────────────────────
-- Every day of the period, also days without any call.
create function public.stats_daily_cost(p_from date, p_to date)
returns table (day date, calls bigint, users bigint, cost_micro_usd bigint)
language sql stable set search_path = ''
as $$
  select d::date,
         count(u.id),
         count(distinct u.user_id),
         coalesce(sum(u.cost_micro_usd), 0)::bigint
    from generate_series(p_from::timestamp, (p_to - 1)::timestamp, interval '1 day') d
    left join public.stats_usage(p_from, p_to) u on (u.created_at at time zone 'UTC')::date = d::date
   group by d
   order by d;
$$;

-- Server-only.
revoke execute on function public.stats_usage(date, date) from public, anon, authenticated;
revoke execute on function public.stats_cost_by_feature(date, date) from public, anon, authenticated;
revoke execute on function public.stats_cost_per_user(date, date) from public, anon, authenticated;
revoke execute on function public.stats_user_distribution(date, date) from public, anon, authenticated;
revoke execute on function public.stats_margin_per_user(date, date) from public, anon, authenticated;
revoke execute on function public.stats_margin(date, date) from public, anon, authenticated;
revoke execute on function public.stats_daily_cost(date, date) from public, anon, authenticated;
grant execute on function public.stats_usage(date, date) to service_role;
grant execute on function public.stats_cost_by_feature(date, date) to service_role;
grant execute on function public.stats_cost_per_user(date, date) to service_role;
grant execute on function public.stats_user_distribution(date, date) to service_role;
grant execute on function public.stats_margin_per_user(date, date) to service_role;
grant execute on function public.stats_margin(date, date) to service_role;
grant execute on function public.stats_daily_cost(date, date) to service_role;
