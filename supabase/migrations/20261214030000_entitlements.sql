-- The money layer, part 3: subscriptions.
--
-- RevenueCat handles the payment (App Store, Play Store) and tells us about
-- every change with a webhook. We only keep what the app needs: does this
-- user have a subscription right now, and until when.
--
--   revenuecat_events   the inbox: every webhook event, stored once
--   entitlements        one row per user: the subscription state
--
-- Two rules (docs/decisions.md 30–31):
--   - Exactly once: the event id is the primary key of the inbox. A second
--     delivery of the same event finds the row and does nothing.
--   - Order doesn't matter: an event is only a signal that something changed.
--     The Edge Function then asks RevenueCat for the user's current state
--     and stores that. A state is only stored if it is newer than the one we
--     have (synced_at), so a late or repeated event can never bring back an
--     old state.
--
-- The RevenueCat app user id is the Supabase user id, so an event names the
-- account it belongs to.

-- ─── The inbox ───────────────────────────────────────────────────────────
create table public.revenuecat_events (
  event_id     text primary key,                  -- RevenueCat's id; retries reuse it
  type         text not null,                     -- INITIAL_PURCHASE, RENEWAL, EXPIRATION, …
  app_user_id  text,                              -- as sent; null for TRANSFER
  environment  text,                              -- PRODUCTION | SANDBOX
  event_at     timestamptz,                       -- event_timestamp_ms
  -- The event as received, without subscriber_attributes (free-form data the
  -- app could attach to a customer; we don't need it and so don't keep it).
  payload      jsonb not null,
  received_at  timestamptz not null default now(),
  -- received: stored, not handled yet.   processing: being handled.
  -- processed: the user's state was synced.   ignored: nothing to do (see note).
  -- failed: handling failed; it is tried again on the next delivery or by the daily job.
  status       text not null default 'received' check (status in ('received', 'processing', 'processed', 'ignored', 'failed')),
  attempts     integer not null default 0,
  claimed_at   timestamptz,
  processed_at timestamptz,
  note         text                               -- why ignored, or the last error
);

create index revenuecat_events_open_idx on public.revenuecat_events (received_at) where status in ('received', 'processing', 'failed');

alter table public.revenuecat_events enable row level security;
revoke all on public.revenuecat_events from public, anon, authenticated;
grant select, insert, update on public.revenuecat_events to service_role;

comment on table public.revenuecat_events is
  'Inbox for RevenueCat webhooks: each event is stored once (primary key = event id) and handled once. Server-only.';

-- Takes an event for handling. Returns true to exactly one caller at a time:
-- when the event is new or failed, or when an earlier handler has been stuck
-- for more than two minutes (its function died). Handled events are never
-- taken again.
create function public.revenuecat_claim_event(p_event_id text, p_at timestamptz default now())
returns boolean
language plpgsql set search_path = ''
as $$
declare
  claimed boolean;
begin
  update public.revenuecat_events e
     set status = 'processing', attempts = e.attempts + 1, claimed_at = p_at
   where e.event_id = p_event_id
     and (e.status in ('received', 'failed') or (e.status = 'processing' and e.claimed_at < p_at - interval '2 minutes'))
  returning true into claimed;
  return coalesce(claimed, false);
end;
$$;

-- ─── Entitlements ────────────────────────────────────────────────────────
create table public.entitlements (
  user_id      uuid primary key references auth.users (id) on delete cascade,
  -- false = RevenueCat knows no entitlement for this user (any more). The row
  -- stays, so that synced_at can still reject older information.
  has_entitlement boolean not null,
  plan         text not null default 'subscriber' references public.billing_plans (plan),
  entitlement_id text,
  product_id   text,
  store        text,                              -- app_store, play_store, …
  sandbox      boolean not null default false,
  period_type  text,                              -- normal, trial, intro, …
  purchased_at timestamptz,
  expires_at   timestamptz,                       -- null with has_entitlement = lifetime
  grace_expires_at timestamptz,                   -- a failed payment: access continues until then
  unsubscribe_detected_at timestamptz,            -- cancelled: runs until expires_at, then ends
  billing_issues_detected_at timestamptz,
  refunded_at  timestamptz,
  -- The moment RevenueCat's answer describes (its request_date). Newer wins.
  synced_at    timestamptz not null,
  last_event_id text,                             -- the event that triggered this sync (null: the daily job)
  updated_at   timestamptz not null default now()
);

alter table public.entitlements enable row level security;
revoke all on public.entitlements from public, anon, authenticated;
grant select, insert, update on public.entitlements to service_role;
-- A user may read their own row (the app shows "subscribed until …"), nothing else.
grant select on public.entitlements to authenticated;
create policy "Users read their own entitlement" on public.entitlements
  for select to authenticated using (user_id = (select auth.uid()));

comment on table public.entitlements is
  'Subscription state per user, as last read from RevenueCat. Written only by the server; a user can read their own row.';

-- Is the entitlement valid at a point in time? Until the end of the paid
-- period, or of the grace period if a payment failed. A refund of the
-- latest purchase ends it at once, whatever the dates say; a purchase made
-- after a refund counts again.
create function public.entitlement_active(e public.entitlements, p_at timestamptz)
returns boolean
language sql immutable set search_path = ''
as $$
  select e.has_entitlement
     and (e.expires_at is null or greatest(e.expires_at, coalesce(e.grace_expires_at, e.expires_at)) > p_at)
     and (e.refunded_at is null or e.refunded_at > p_at or coalesce(e.purchased_at > e.refunded_at, false));
$$;

-- Stores a user's state as read from RevenueCat, unless we already have
-- newer information. Returns true if it was stored.
create function public.apply_entitlement(
  p_user_id uuid,
  p_synced_at timestamptz,
  p_has_entitlement boolean,
  p_entitlement_id text default null,
  p_product_id text default null,
  p_store text default null,
  p_sandbox boolean default false,
  p_period_type text default null,
  p_purchased_at timestamptz default null,
  p_expires_at timestamptz default null,
  p_grace_expires_at timestamptz default null,
  p_unsubscribe_detected_at timestamptz default null,
  p_billing_issues_detected_at timestamptz default null,
  p_refunded_at timestamptz default null,
  p_event_id text default null,
  p_plan text default 'subscriber'
)
returns boolean
language plpgsql set search_path = ''
as $$
declare
  stored boolean;
begin
  insert into public.entitlements as e (
    user_id, has_entitlement, plan, entitlement_id, product_id, store, sandbox, period_type,
    purchased_at, expires_at, grace_expires_at, unsubscribe_detected_at, billing_issues_detected_at, refunded_at,
    synced_at, last_event_id, updated_at
  ) values (
    p_user_id, p_has_entitlement, p_plan, p_entitlement_id, p_product_id, p_store, p_sandbox, p_period_type,
    p_purchased_at, p_expires_at, p_grace_expires_at, p_unsubscribe_detected_at, p_billing_issues_detected_at, p_refunded_at,
    p_synced_at, p_event_id, now()
  )
  on conflict (user_id) do update set
    has_entitlement = excluded.has_entitlement, plan = excluded.plan, entitlement_id = excluded.entitlement_id,
    product_id = excluded.product_id, store = excluded.store, sandbox = excluded.sandbox, period_type = excluded.period_type,
    purchased_at = excluded.purchased_at, expires_at = excluded.expires_at, grace_expires_at = excluded.grace_expires_at,
    unsubscribe_detected_at = excluded.unsubscribe_detected_at, billing_issues_detected_at = excluded.billing_issues_detected_at,
    refunded_at = excluded.refunded_at, synced_at = excluded.synced_at, last_event_id = excluded.last_event_id, updated_at = now()
  where e.synced_at < excluded.synced_at
  returning true into stored;
  return coalesce(stored, false);
end;
$$;

-- Which of these ids are accounts of ours? An event may name ids that look
-- like ours but aren't (a deleted account, another project). Security
-- definer, because the server role may not read auth.users directly; it
-- returns ids only, and only the server role may call it.
create function public.existing_user_ids(p_ids uuid[])
returns setof uuid
language sql stable security definer set search_path = ''
as $$
  select u.id from auth.users u where u.id = any(p_ids);
$$;
revoke execute on function public.existing_user_ids(uuid[]) from public, anon, authenticated;
grant execute on function public.existing_user_ids(uuid[]) to service_role;

-- ─── The budget follows the entitlement ──────────────────────────────────
-- Replaces the placeholder from the budget migration: a user with a valid
-- entitlement is on its plan ("subscriber"), everyone else on "free". The
-- budget asks on every request, so a purchase or an expiry takes effect at once.
create or replace function public.ai_plan_of(p_user_id uuid, p_at timestamptz)
returns text
language sql stable set search_path = ''
as $$
  select coalesce(
    (select e.plan from public.entitlements e where e.user_id = p_user_id and public.entitlement_active(e, p_at)),
    'free');
$$;

-- Server-only.
revoke execute on function public.revenuecat_claim_event(text, timestamptz) from public, anon, authenticated;
revoke execute on function public.entitlement_active(public.entitlements, timestamptz) from public, anon, authenticated;
revoke execute on function public.apply_entitlement(uuid, timestamptz, boolean, text, text, text, boolean, text, timestamptz, timestamptz, timestamptz, timestamptz, timestamptz, timestamptz, text, text) from public, anon, authenticated;
grant execute on function public.revenuecat_claim_event(text, timestamptz) to service_role;
grant execute on function public.entitlement_active(public.entitlements, timestamptz) to service_role;
grant execute on function public.apply_entitlement(uuid, timestamptz, boolean, text, text, text, boolean, text, timestamptz, timestamptz, timestamptz, timestamptz, timestamptz, timestamptz, text, text) to service_role;
