-- The money layer, part 7: cost alerts and a forecast.
--
-- The budget stops a single user from costing too much. It does not notice
-- when the whole picture changes: a bug that doubles the tokens of every
-- call, a feature that suddenly costs five times as much, a day without
-- any usage. The daily job looks at yesterday and compares it with the
-- weeks before; what stands out is written down here and reported.
--
--   cost_alerts                    what stood out on a day (total, a feature, a user)
--   cost_forecasts                 the expected AI cost of the month, with a range, as of each day
--   stats_daily_cost_by_feature()  cost per day and feature
--
-- The method (robust z-score, bootstrap forecast) is in
-- supabase/functions/_shared/billing/anomaly.ts. Server-only.

create table public.cost_alerts (
  id         bigint generated always as identity primary key,
  day        date not null,
  kind       text not null check (kind in ('daily_total', 'feature', 'user')),
  subject    text not null,                 -- 'all', the feature name, or the user id
  direction  text not null check (direction in ('high', 'low')),
  cost_micro_usd bigint not null,           -- what the day cost
  usual_micro_usd bigint not null,          -- the median it is compared with
  score      numeric not null,              -- robust z-score: how many "usual deviations" away
  message    text not null,                 -- one sentence for a person
  created_at timestamptz not null default now(),
  unique (day, kind, subject)
);

create table public.cost_forecasts (
  as_of      date primary key,              -- the last day that was counted
  month      date not null,                 -- first day of the month the forecast is for
  days_counted integer not null,
  so_far_micro_usd bigint not null,
  expected_micro_usd bigint not null,       -- the middle of the range (median)
  low_micro_usd  bigint,                    -- 10th percentile; null while there are too few days
  high_micro_usd bigint,                    -- 90th percentile
  note       text,
  created_at timestamptz not null default now()
);

alter table public.cost_alerts enable row level security;
alter table public.cost_forecasts enable row level security;
revoke all on public.cost_alerts, public.cost_forecasts from public, anon, authenticated;
grant select, insert, update, delete on public.cost_alerts, public.cost_forecasts to service_role;

comment on table public.cost_alerts is
  'Days on which the AI cost (in total, of a feature, or of one user) was far from usual. Written by the daily job. Server-only.';
comment on table public.cost_forecasts is
  'Expected AI cost of the running month with an 80 % range, one row per day it was calculated for. Server-only.';

-- Cost per day and feature (only days and features with calls).
create function public.stats_daily_cost_by_feature(p_from date, p_to date)
returns table (day date, feature text, calls bigint, cost_micro_usd bigint)
language sql stable set search_path = ''
as $$
  select (u.created_at at time zone 'UTC')::date, u.feature, count(*), coalesce(sum(u.cost_micro_usd), 0)::bigint
    from public.stats_usage(p_from, p_to) u
   group by 1, 2
   order by 1, 2;
$$;

-- Stores a day's alerts. Checking a day again replaces what was found before.
create function public.save_cost_alerts(p_day date, p_alerts jsonb)
returns integer
language plpgsql set search_path = ''
as $$
declare
  n integer;
begin
  delete from public.cost_alerts a where a.day = p_day;
  insert into public.cost_alerts (day, kind, subject, direction, cost_micro_usd, usual_micro_usd, score, message)
  select p_day, a.kind, a.subject, a.direction, a.cost_micro_usd, a.usual_micro_usd, a.score, a.message
    from jsonb_to_recordset(p_alerts) as a (kind text, subject text, direction text, cost_micro_usd bigint, usual_micro_usd bigint, score numeric, message text);
  get diagnostics n = row_count;
  return n;
end;
$$;

revoke execute on function public.stats_daily_cost_by_feature(date, date) from public, anon, authenticated;
revoke execute on function public.save_cost_alerts(date, jsonb) from public, anon, authenticated;
grant execute on function public.stats_daily_cost_by_feature(date, date) to service_role;
grant execute on function public.save_cost_alerts(date, jsonb) to service_role;
