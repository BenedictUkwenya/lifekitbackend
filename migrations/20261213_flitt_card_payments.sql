-- Flitt card payments (brief task 1). Safe to run more than once.
--
-- A card booking is created only after Flitt confirms the money is held on
-- the card. Until then the customer's choices wait in card_checkouts.

alter table public.bookings add column if not exists payment_status text;
alter table public.bookings add column if not exists flitt_order_id text;
alter table public.bookings add column if not exists paid_at timestamptz;
alter table public.bookings add column if not exists payment_error text;
-- Added by earlier migrations; repeated here so this file stands alone.
alter table public.bookings add column if not exists captured_amount numeric(12,2);
alter table public.bookings add column if not exists refunded_amount numeric(12,2);

comment on column public.bookings.payment_status is
  'Card bookings: held | captured | partially_captured | released | refunded';

create unique index if not exists bookings_flitt_order_id_key
  on public.bookings (flitt_order_id) where flitt_order_id is not null;
create index if not exists bookings_card_payment_status_idx
  on public.bookings (payment_status, status) where payment_method = 'card';

create table if not exists public.card_checkouts (
  id uuid primary key,
  client_id uuid not null references public.profiles(id) on delete cascade,
  flitt_order_id text not null unique,
  amount numeric(12,2) not null,
  booking_row jsonb not null,
  status text not null default 'pending', -- pending | paid | declined | expired | failed
  checkout_url text,
  booking_id uuid references public.bookings(id) on delete set null,
  error text,
  paid_at timestamptz,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists card_checkouts_pending_idx
  on public.card_checkouts (expires_at) where status = 'pending';

-- Only the backend (service key) reads or writes checkouts.
alter table public.card_checkouts enable row level security;
