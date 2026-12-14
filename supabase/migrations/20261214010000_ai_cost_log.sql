-- The money layer, part 1: what every AI call really costs.
--
--   model_prices   what a model costs, with validity dates
--   ai_usage       one row per AI call: tokens, cost, which price row was used
--
-- Rules (docs/decisions.md 24–26):
--   - Money is stored as whole micro-USD (1 USD = 1,000,000 micro-USD), never
--     as a float. OpenAI bills in USD; EUR exists only in reports.
--   - ai_usage is append-only: rows are inserted and never changed.
--   - Clients can never write money data. Both tables have RLS on and no
--     policies, and only the server-side service role has any rights on them.

-- ─── The old call counter keeps working under a new name ─────────────────
-- The table public.ai_usage already existed: the per-day CALL counter behind
-- use_ai_quota() (migration 20261019220000). The cost log is the table that
-- deserves that name, so the counter is renamed. Its data stays. plpgsql
-- looks table names up when a function runs, so use_ai_quota() is recreated
-- against the new name (it is replaced by the budget in a later migration).
alter table public.ai_usage rename to ai_daily_calls;
alter index public.ai_usage_pkey rename to ai_daily_calls_pkey;
alter index public.ai_usage_day_idx rename to ai_daily_calls_day_idx;

create or replace function public.use_ai_quota(p_user_limit int, p_global_limit int)
returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
  used  int;
  total bigint;
begin
  if auth.uid() is null then return false; end if;
  select coalesce(sum(calls), 0) into total from public.ai_daily_calls where day = current_date;
  if total >= p_global_limit then return false; end if;
  insert into public.ai_daily_calls (user_id, day, calls) values (auth.uid(), current_date, 1)
  on conflict (user_id, day) do update set calls = public.ai_daily_calls.calls + 1
  returning calls into used;
  return used <= p_user_limit;
end;
$$;

-- ─── Prices ──────────────────────────────────────────────────────────────
-- A price change never edits a price: the old row gets an end date and a new
-- row starts (set_model_price below). Every ai_usage row points to the price
-- row it was calculated with, so old costs stay explainable after a change.
create extension if not exists btree_gist with schema extensions;

create table public.model_prices (
  id          bigint generated always as identity primary key,
  provider    text not null default 'openai',
  model       text not null,
  -- Micro-USD per 1 million tokens. $5.00 per 1M tokens = 5000000.
  input_per_mtok        bigint not null default 0 check (input_per_mtok >= 0),
  cached_input_per_mtok bigint not null default 0 check (cached_input_per_mtok >= 0),
  output_per_mtok       bigint not null default 0 check (output_per_mtok >= 0),
  -- Micro-USD per minute of audio (speech-to-text). $0.0045 per minute = 4500.
  audio_per_minute      bigint not null default 0 check (audio_per_minute >= 0),
  valid_from  timestamptz not null,
  valid_to    timestamptz,                       -- null = valid until further notice
  source      text not null,                     -- where the price was verified
  created_at  timestamptz not null default now(),
  check (valid_to is null or valid_to > valid_from),
  -- Two prices for the same model can never be valid at the same moment.
  constraint model_prices_no_overlap exclude using gist (
    provider with =, model with =, tstzrange(valid_from, valid_to) with &&
  )
);

alter table public.model_prices enable row level security;
revoke all on public.model_prices from public, anon, authenticated;
grant select, insert, update on public.model_prices to service_role;

comment on table public.model_prices is
  'What each AI model costs, in micro-USD, with validity dates. Server-only.';

-- Verified on 2026-12-14 in OpenAI's documentation (see `source`).
-- Not modelled, because the app never reaches them: prompts above 272K input
-- tokens (2x input, 1.5x output for gpt-5.5) and regional-processing
-- endpoints (+10 %). docs/money-layer.md lists both as known limits.
insert into public.model_prices (model, input_per_mtok, cached_input_per_mtok, output_per_mtok, audio_per_minute, valid_from, source) values
  ('gpt-5.5',                5000000, 500000, 30000000,    0, '2026-12-01T00:00:00Z', 'https://developers.openai.com/api/docs/models/gpt-5.5 ($5 input, $0.50 cached input, $30 output per 1M tokens)'),
  -- The cheaper model the budget switches to near a user's limit (there is no gpt-5.5-mini).
  ('gpt-5.4-mini',            750000,  75000,  4500000,    0, '2026-12-01T00:00:00Z', 'https://developers.openai.com/api/docs/models/gpt-5.4-mini ($0.75 input, $0.075 cached input, $4.50 output per 1M tokens)'),
  ('text-embedding-3-small',   20000,      0,        0,    0, '2026-12-01T00:00:00Z', 'https://developers.openai.com/api/docs/pricing ($0.02 per 1M tokens)'),
  ('gpt-transcribe',               0,      0,        0, 4500, '2026-12-01T00:00:00Z', 'https://developers.openai.com/api/docs/models/gpt-transcribe ($0.0045 per minute)');

-- The price row that applies to a model at a point in time. The API may
-- answer with a dated snapshot name ("gpt-5.5-2026-04-23"); it costs the
-- same as its family, so the longest matching prefix counts.
create function public.ai_price_at(p_provider text, p_model text, p_at timestamptz)
returns public.model_prices
language sql stable set search_path = ''
as $$
  select p.*
  from public.model_prices p
  where p.provider = p_provider
    and (p_model = p.model or p_model like p.model || '-%')
    and p.valid_from <= p_at
    and (p.valid_to is null or p_at < p.valid_to)
  order by length(p.model) desc
  limit 1;
$$;

-- Cost of one call in micro-USD, in whole numbers only.
--   tokens: (uncached input x input price + cached input x cached price
--            + output x output price) / 1,000,000, rounded UP once per call
--   audio:  milliseconds x price per minute / 60,000, rounded UP
-- Rounding up means a call never costs 0 when it used anything (a typical
-- embedding call is far below 1 micro-USD), and the log can only be slightly
-- above OpenAI's bill, never below: at most 1 micro-USD per call.
-- Output tokens already include reasoning tokens; they are billed as output.
create function public.ai_cost_micro_usd(
  p_price public.model_prices,
  p_input_tokens bigint, p_cached_input_tokens bigint, p_output_tokens bigint, p_audio_ms bigint
)
returns bigint
language sql immutable set search_path = ''
as $$
  select case when p_price.id is null then null else
      ( greatest(p_input_tokens - p_cached_input_tokens, 0) * p_price.input_per_mtok
      + least(p_cached_input_tokens, p_input_tokens)        * p_price.cached_input_per_mtok
      + p_output_tokens                                     * p_price.output_per_mtok
      + 999999 ) / 1000000
    + ( p_audio_ms * p_price.audio_per_minute + 59999 ) / 60000
  end;
$$;

-- Changes a price from a moment on: closes the current row and opens a new
-- one, in one transaction. Old ai_usage rows keep pointing at the old row.
create function public.set_model_price(
  p_model text, p_input_per_mtok bigint, p_cached_input_per_mtok bigint, p_output_per_mtok bigint,
  p_audio_per_minute bigint, p_valid_from timestamptz, p_source text, p_provider text default 'openai'
)
returns bigint
language plpgsql set search_path = ''
as $$
declare
  new_id bigint;
begin
  update public.model_prices
     set valid_to = p_valid_from
   where provider = p_provider and model = p_model and valid_to is null and valid_from < p_valid_from;
  insert into public.model_prices (provider, model, input_per_mtok, cached_input_per_mtok, output_per_mtok, audio_per_minute, valid_from, source)
  values (p_provider, p_model, p_input_per_mtok, p_cached_input_per_mtok, p_output_per_mtok, p_audio_per_minute, p_valid_from, p_source)
  returning id into new_id;
  return new_id;
end;
$$;

-- ─── The cost log ────────────────────────────────────────────────────────
create table public.ai_usage (
  id          bigint generated always as identity primary key,
  -- Our own id for the call (<trace id>-<n>). Unique: recording the same call
  -- twice (a retry) stores it once.
  request_id  text not null unique,
  created_at  timestamptz not null default now(),   -- when the call finished
  -- Kept when the account is deleted, but without the link to the person.
  user_id     uuid references auth.users (id) on delete set null,
  feature     text not null,                         -- the request: checkin-chat, calm-now, …
  task        text not null,                         -- the call: chat, json:checkin, embed, transcribe
  provider    text not null default 'openai',
  model       text not null,
  input_tokens        integer not null default 0 check (input_tokens >= 0),         -- includes cached
  cached_input_tokens integer not null default 0 check (cached_input_tokens >= 0),
  cache_write_tokens  integer not null default 0 check (cache_write_tokens >= 0),   -- counted, not priced
  output_tokens       integer not null default 0 check (output_tokens >= 0),        -- includes reasoning
  reasoning_tokens    integer not null default 0 check (reasoning_tokens >= 0),
  audio_ms            integer not null default 0 check (audio_ms >= 0),
  -- Null when no price row matched the model (shows up as "unpriced" in the statistics).
  cost_micro_usd bigint check (cost_micro_usd >= 0),
  price_id       bigint references public.model_prices (id),
  -- ok: finished. incomplete: cut off by the output cap, billed anyway. error: failed.
  status      text not null default 'ok' check (status in ('ok', 'incomplete', 'error')),
  duration_ms integer,
  trace_id    text,                                  -- the Langfuse trace of the request
  provider_request_id text                           -- OpenAI's id for the call
);

create index ai_usage_user_time_idx on public.ai_usage (user_id, created_at);
create index ai_usage_time_idx on public.ai_usage (created_at);
create index ai_usage_trace_idx on public.ai_usage (trace_id);

alter table public.ai_usage enable row level security;
revoke all on public.ai_usage from public, anon, authenticated;
-- Insert and read only: not even the server role can change or delete a row.
grant select, insert on public.ai_usage to service_role;

comment on table public.ai_usage is
  'Append-only cost log: one row per AI call with tokens and cost in micro-USD. Usage and cost metadata only, never conversation content. Server-only.';

-- Append-only for every role, including the table owner: the only change
-- allowed is the foreign key clearing user_id when an account is deleted.
create function public.ai_usage_append_only()
returns trigger
language plpgsql set search_path = ''
as $$
begin
  if tg_op = 'UPDATE'
     and new.user_id is null and old.user_id is not null
     and (to_jsonb(new) - 'user_id') = (to_jsonb(old) - 'user_id') then
    return new;
  end if;
  raise exception 'ai_usage is append-only (% not allowed)', tg_op using errcode = 'insufficient_privilege';
end;
$$;

create trigger ai_usage_append_only
  before update or delete on public.ai_usage
  for each row execute function public.ai_usage_append_only();

-- Records one finished AI call and returns what it cost.
-- Idempotent: a second call with the same request_id changes nothing and
-- returns the stored row's cost with inserted = false.
create function public.record_ai_usage(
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
  else
    return query select cost, true;
  end if;
end;
$$;

-- Server-only: none of these can be called with a user's login.
revoke execute on function public.ai_price_at(text, text, timestamptz) from public, anon, authenticated;
revoke execute on function public.ai_cost_micro_usd(public.model_prices, bigint, bigint, bigint, bigint) from public, anon, authenticated;
revoke execute on function public.set_model_price(text, bigint, bigint, bigint, bigint, timestamptz, text, text) from public, anon, authenticated;
revoke execute on function public.record_ai_usage(text, uuid, text, text, text, integer, integer, integer, integer, integer, integer, text, integer, text, text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.ai_price_at(text, text, timestamptz) to service_role;
grant execute on function public.ai_cost_micro_usd(public.model_prices, bigint, bigint, bigint, bigint) to service_role;
grant execute on function public.set_model_price(text, bigint, bigint, bigint, bigint, timestamptz, text, text) to service_role;
grant execute on function public.record_ai_usage(text, uuid, text, text, text, integer, integer, integer, integer, integer, integer, text, integer, text, text, text, timestamptz) to service_role;
