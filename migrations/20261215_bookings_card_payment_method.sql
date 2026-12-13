-- Card bookings (Flitt) save payment_method = 'card', but the check from
-- 20261126_booking_payment_method.sql only allowed 'wallet' and 'direct',
-- so every card booking would have failed to save. Idempotent.
alter table public.bookings drop constraint if exists bookings_payment_method_check;
alter table public.bookings
  add constraint bookings_payment_method_check
  check (payment_method in ('wallet', 'direct', 'card'));
