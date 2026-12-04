-- Plans bought through Apple / Google (decided 3 Dec 2026). Idempotent.
--
-- 1. The newcomer side (LifeKit Plus) gets its own plan column; the Helper
--    plan stays in subscription_tier / subscription_expiry.
alter table public.profiles add column if not exists newcomer_tier text;
alter table public.profiles add column if not exists newcomer_expiry timestamptz;

-- 2. One row per store subscription. store_ref = Apple originalTransactionId
--    or Google purchaseToken; renewals and cancellations update the row.
create table if not exists public.store_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  platform text not null check (platform in ('apple', 'google')),
  product_id text not null,
  side text not null check (side in ('helper', 'newcomer')),
  tier text not null,
  store_ref text not null unique,
  status text not null default 'active',
  expires_at timestamptz,
  auto_renew boolean,
  raw jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists store_subscriptions_user_idx on public.store_subscriptions (user_id);

-- Backend only (service key); no client policies.
alter table public.store_subscriptions enable row level security;
