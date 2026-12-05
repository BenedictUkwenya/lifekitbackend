-- Plans given by an admin (or the early-adopter offer), kept apart from store
-- purchases so an Apple/Google renewal or lapse never lowers them (6 Dec 2026).
-- profiles.subscription_tier / newcomer_tier stay the *effective* plan that
-- the rest of the app reads; it is the higher of the grant and the store plan.
-- Idempotent.

alter table public.profiles add column if not exists granted_tier text;
alter table public.profiles add column if not exists granted_expiry timestamptz;
alter table public.profiles add column if not exists granted_newcomer_tier text;
alter table public.profiles add column if not exists granted_newcomer_expiry timestamptz;

-- Every paid Helper plan that exists today was given by hand or by the
-- early-adopter offer (store billing had no purchases before this), so keep
-- it as a grant. Accounts that already bought through a store are skipped.
update public.profiles p
set granted_tier = lower(p.subscription_tier),
    granted_expiry = p.subscription_expiry
where lower(coalesce(p.subscription_tier, 'free')) in ('plus', 'pro', 'business')
  and p.granted_tier is null
  and not exists (
    select 1 from public.store_subscriptions s where s.user_id = p.id and s.side = 'helper'
  );
