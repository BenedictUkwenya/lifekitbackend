-- Task 3 / Phase 0.3 — one booking vocabulary for app, provider site and admin.
--
-- The canonical values are defined in src/config/bookingStatus.js:
--   requested, booked, awaiting_confirmation, completed, cancelled,
--   late_cancelled, disputed, refunded, paid_out
--
-- This migrates the two names that changed. It is idempotent, so it is safe to
-- run twice, and it only touches rows that still use an old value.
update public.bookings
   set status = 'requested'
 where lower(status) = 'pending';

update public.bookings
   set status = 'booked'
 where lower(status) = 'confirmed';

-- Past bookings that were accepted but never confirmed become the state the
-- app now expects after the service time. The daily cron would move them
-- anyway; doing it here means the first deploy is not a day behind.
update public.bookings
   set status = 'awaiting_confirmation'
 where status = 'booked'
   and scheduled_time is not null
   and scheduled_time <= now();

-- A booking that has already run and been confirmed is completed.
update public.bookings
   set status = 'completed'
 where status in ('booked', 'awaiting_confirmation')
   and client_confirmed = true
   and provider_confirmed = true
   and scheduled_time <= now();

-- Guard the column so a typo cannot invent a status. NOT VALID keeps the
-- migration safe on any legacy row the updates above did not recognise; new
-- writes are still checked.
alter table public.bookings
  drop constraint if exists bookings_status_check;

alter table public.bookings
  add constraint bookings_status_check
  check (status in (
    'requested', 'booked', 'awaiting_confirmation', 'completed',
    'cancelled', 'late_cancelled', 'disputed', 'refunded', 'paid_out'
  )) not valid;

-- How long after the service time the customer gets a reminder before the
-- booking completes itself. Editable in the admin dashboard.
insert into public.platform_settings
  (key, value, value_type, label, description, editable)
values
  ('confirmation_reminder_hours', '24'::jsonb, 'number',
   'Confirmation reminder (hours after service)',
   'Second nudge if the customer has not confirmed or disputed the booking.',
   true)
on conflict (key) do nothing;
