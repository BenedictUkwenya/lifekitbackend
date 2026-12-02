-- Task 2 / Phase 0.4 — keep the service price and the platform fee apart.
--
-- total_price stays the provider's price: payouts and earnings are calculated
-- from it. total_amount is what the customer is charged (price + fee), so a
-- refund can return the whole charge without guessing.
--
-- Rows booked before this migration had no fee, so service_price and
-- total_amount are backfilled from total_price and their fee is 0.
alter table public.bookings
  add column if not exists service_price numeric(10, 2),
  add column if not exists service_fee numeric(10, 2) not null default 0,
  add column if not exists total_amount numeric(10, 2),
  add column if not exists currency text not null default 'GEL';

update public.bookings
   set service_price = total_price
 where service_price is null;

update public.bookings
   set total_amount = coalesce(service_price, total_price) + coalesce(service_fee, 0)
 where total_amount is null;

comment on column public.bookings.service_price is 'Provider price before the platform fee (payout base).';
comment on column public.bookings.service_fee is 'Platform fee charged to the customer, in currency.';
comment on column public.bookings.total_amount is 'Amount the customer is charged: service_price + service_fee.';
