-- 20261223: Skill Swap + booking lifecycle fixes.
-- Idempotent: safe to run more than once.
--
-- 1. A swap where one session happened and the other was cancelled ends as
--    'partial' (it used to stay 'accepted' forever).
-- 2. Pending offers get one "expires soon" reminder (expiry_reminded_at).
-- 3. Old pending offers without expires_at get one, counted from their last
--    change, so the expiry cron can close them.

alter table public.swap_requests drop constraint if exists swap_requests_status_check;
alter table public.swap_requests add constraint swap_requests_status_check
  check (status in ('pending','accepted','declined','cancelled','completed','expired','partial'));

alter table public.swap_events drop constraint if exists swap_events_kind_check;
alter table public.swap_events add constraint swap_events_kind_check
  check (kind in ('proposed','countered','asked_instead','accepted','declined','cancelled','expired','completed','partial','note'));

alter table public.swap_requests
  add column if not exists expiry_reminded_at timestamptz;

update public.swap_requests
   set expires_at = coalesce(updated_at, created_at) + interval '72 hours'
 where status = 'pending' and expires_at is null;

-- The reminder and stale-request crons scan bookings by status and time.
create index if not exists idx_bookings_status_scheduled
  on public.bookings (status, scheduled_time);
