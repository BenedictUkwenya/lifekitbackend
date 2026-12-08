-- Helper / LifeKit Plus plans bought on the website (lifekithub.com) by card
-- through Flitt. Google Play can't sell in Georgia, so Android users buy on
-- the web; the app only shows the plan. Idempotent.

-- 1) A web purchase is one more plan source next to Apple and Google.
alter table public.store_subscriptions
  drop constraint if exists store_subscriptions_platform_check;
alter table public.store_subscriptions
  add constraint store_subscriptions_platform_check
  check (platform in ('apple', 'google', 'web'));

-- When we last emailed "your plan ends soon" for this period.
alter table public.store_subscriptions
  add column if not exists reminded_at timestamptz;

-- 2) One row per web checkout (a Flitt payment page).
create table if not exists public.plan_checkouts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  side text not null check (side in ('helper', 'newcomer')),
  tier text not null check (tier in ('plus', 'pro')),
  period text not null check (period in ('month', 'year')),
  amount numeric(10, 2) not null check (amount > 0),
  flitt_order_id text not null unique,
  status text not null default 'pending'
    check (status in ('pending', 'paid', 'declined', 'expired', 'failed')),
  error text,
  paid_at timestamptz,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists plan_checkouts_user_idx on public.plan_checkouts (user_id);
create index if not exists plan_checkouts_pending_idx on public.plan_checkouts (status, expires_at)
  where status = 'pending';

-- Backend only (service key); no client policies.
alter table public.plan_checkouts enable row level security;
