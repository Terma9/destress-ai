-- The money layer, part 6: refund requests on the App Store.
--
-- When a customer asks Apple for a refund, Apple may ask the developer what
-- the customer got for their money (notification CONSUMPTION_REQUEST) and
-- wants the answer within 12 hours. Apple then decides. Without an answer it
-- decides without us; with one, a user who used the subscription heavily and
-- asks for all the money back can be told apart from one who never got it to
-- work.
--
--   refund_data_consents          users who agreed that usage data may be sent to Apple
--   apple_notifications           the inbox: every notification, stored once
--   apple_consumption_requests    the prepared answer per refund request, with its deadline
--   apple_consumption_evidence()  the facts an answer is based on
--
-- Apple's rule: answer only if the customer consented; otherwise don't
-- answer at all. Nothing here sends anything by itself: the Edge Function
-- prepares the answer and only sends it if sending is switched on.
-- See supabase/functions/_shared/billing/apple.ts and docs/decisions.md 35.

-- ─── Consent ─────────────────────────────────────────────────────────────
-- One row = this user agreed that we tell Apple how much they used the
-- subscription if they ask for a refund. No row = no consent = no answer.
-- The user gives and withdraws it themselves.
create table public.refund_data_consents (
  user_id    uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  granted_at timestamptz not null default now()
);

alter table public.refund_data_consents enable row level security;
revoke all on public.refund_data_consents from public, anon;
grant select, insert, delete on public.refund_data_consents to authenticated;
grant select on public.refund_data_consents to service_role;
create policy "Users see their own consent" on public.refund_data_consents for select to authenticated using (user_id = (select auth.uid()));
create policy "Users give their own consent" on public.refund_data_consents for insert to authenticated with check (user_id = (select auth.uid()));
create policy "Users withdraw their own consent" on public.refund_data_consents for delete to authenticated using (user_id = (select auth.uid()));

comment on table public.refund_data_consents is
  'Users who agreed that their usage may be reported to Apple when they request a refund. No row = no consent.';

-- ─── The inbox ───────────────────────────────────────────────────────────
create table public.apple_notifications (
  notification_uuid text primary key,             -- Apple's id; the same on a repeated delivery
  type         text not null,                     -- CONSUMPTION_REQUEST, REFUND, DID_RENEW, …
  subtype      text,
  environment  text,                              -- Production | Sandbox
  signed_at    timestamptz,                       -- when Apple signed it
  -- The verified, decoded notification with the decoded transaction; the signed originals are not kept.
  payload      jsonb not null,
  received_at  timestamptz not null default now(),
  status       text not null default 'received' check (status in ('received', 'processing', 'processed', 'ignored', 'failed')),
  attempts     integer not null default 0,
  claimed_at   timestamptz,
  processed_at timestamptz,
  note         text
);

alter table public.apple_notifications enable row level security;
revoke all on public.apple_notifications from public, anon, authenticated;
grant select, insert, update on public.apple_notifications to service_role;

comment on table public.apple_notifications is
  'Inbox for App Store Server Notifications: each one stored once (primary key = notificationUUID). Server-only.';

-- Takes a notification for handling; true for exactly one caller (same rule as revenuecat_claim_event).
create function public.apple_claim_notification(p_notification_uuid text, p_at timestamptz default now())
returns boolean
language plpgsql set search_path = ''
as $$
declare
  claimed boolean;
begin
  update public.apple_notifications n
     set status = 'processing', attempts = n.attempts + 1, claimed_at = p_at
   where n.notification_uuid = p_notification_uuid
     and (n.status in ('received', 'failed') or (n.status = 'processing' and n.claimed_at < p_at - interval '2 minutes'))
  returning true into claimed;
  return coalesce(claimed, false);
end;
$$;

-- ─── The prepared answers ────────────────────────────────────────────────
create table public.apple_consumption_requests (
  notification_uuid text primary key references public.apple_notifications (notification_uuid) on delete cascade,
  transaction_id    text not null,                -- goes into the URL of Apple's endpoint
  original_transaction_id text,
  user_id           uuid references auth.users (id) on delete set null,
  product_id        text,
  environment       text,
  reason            text,                         -- Apple's consumptionRequestReason
  purchased_at      timestamptz,
  respond_by        timestamptz not null,         -- 12 hours after Apple signed the notification
  -- prepared: the answer is ready to send.   sent: Apple accepted it (HTTP 202).
  -- no_consent: the user didn't agree, so nothing may be sent.   user_unknown: no account matches the transaction.
  -- send_failed: Apple refused it or couldn't be reached (note says why).
  status            text not null check (status in ('prepared', 'sent', 'no_consent', 'user_unknown', 'send_failed')),
  request_body      jsonb,                        -- exactly what is (or would be) sent; null when nothing may be sent
  evidence          jsonb,                        -- the numbers the answer is based on
  prepared_at       timestamptz not null default now(),
  sent_at           timestamptz,
  note              text
);

create index apple_consumption_requests_open_idx on public.apple_consumption_requests (respond_by) where status = 'prepared';

alter table public.apple_consumption_requests enable row level security;
revoke all on public.apple_consumption_requests from public, anon, authenticated;
grant select, insert, update on public.apple_consumption_requests to service_role;

comment on table public.apple_consumption_requests is
  'One row per refund request Apple asked us about: the prepared Send Consumption Information body, its deadline and what happened. Server-only.';

-- ─── The facts ───────────────────────────────────────────────────────────
-- Who is the customer behind a transaction, did they consent, did they get
-- the subscription, and how much did they use the AI since they paid?
-- The account is found through the appAccountToken (the app sets it to the
-- user id) or, failing that, through the RevenueCat event of the same
-- original transaction. Usage is counts and cost only.
create function public.apple_consumption_evidence(p_app_account_token text, p_original_transaction_id text, p_since timestamptz)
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
  if p_app_account_token ~* uuid_pattern then
    select u.id into uid from auth.users u where u.id = p_app_account_token::uuid;
  end if;
  if uid is null and p_original_transaction_id is not null then
    select u.id into uid
      from public.revenuecat_events e
      join auth.users u on u.id = e.app_user_id::uuid
     where e.app_user_id ~* uuid_pattern
       and e.payload ->> 'original_transaction_id' = p_original_transaction_id
     order by e.received_at desc
     limit 1;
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

revoke execute on function public.apple_claim_notification(text, timestamptz) from public, anon, authenticated;
revoke execute on function public.apple_consumption_evidence(text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.apple_claim_notification(text, timestamptz) to service_role;
grant execute on function public.apple_consumption_evidence(text, text, timestamptz) to service_role;
