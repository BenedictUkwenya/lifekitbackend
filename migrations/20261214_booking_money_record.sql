-- Payments brief step 4: record every card booking's money in full.
-- Price, 5% fee, captured / refunded amounts and the Flitt reference already
-- exist (20261203_booking_money.sql, 20261213_flitt_card_payments.sql).
-- Added here: what we know about the card and Flitt's fee. The provider share
-- and LifeKit's net are worked out from these (src/services/bookingMoney.js)
-- so they stay right after partial refunds. Idempotent.
alter table public.bookings add column if not exists card_bin text;
alter table public.bookings add column if not exists card_origin text
  check (card_origin is null or card_origin in ('domestic', 'foreign', 'unknown'));
alter table public.bookings add column if not exists flitt_fee_reported numeric(10, 2);
alter table public.bookings add column if not exists flitt_payment_id text;

comment on column public.bookings.card_bin is 'First 6 digits of the card (from Flitt), to tell Georgian from foreign cards.';
comment on column public.bookings.card_origin is 'domestic = Georgian card (2% Flitt fee), foreign (2.5%), unknown.';
comment on column public.bookings.flitt_fee_reported is 'Flitt''s own fee for the payment, when Flitt reports it (GEL).';
comment on column public.bookings.flitt_payment_id is 'Flitt payment_id, the reference on Flitt''s side.';
