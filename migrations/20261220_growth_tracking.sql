-- 20261220_growth_tracking.sql
-- Recruiting and monitoring from the admin (Growth + Leads pages).
--
-- 1. is_test on profiles, waitlist and website_requests: demo, test and team
--    rows stay in the database but the admin hides them by default and leaves
--    them out of the numbers. An admin can flip the flag on any row.
-- 2. Lead tracking on waitlist and website_requests: status + private notes.
-- 3. ph_id + attribution: the visitor's PostHog id (links a lead to their
--    website journey) and where they came from (utm_*, referrer, landing page).
--    Kept in our own database too, so sources survive ad blockers and visitors
--    who decline cookies.
--
-- Idempotent: safe to run more than once.

-- 1. Test flag -------------------------------------------------------------------
alter table public.profiles add column if not exists is_test boolean not null default false;
alter table public.waitlist add column if not exists is_test boolean not null default false;
alter table public.website_requests add column if not exists is_test boolean not null default false;

-- Demo and throwaway accounts. Team accounts are flagged separately (by the
-- admin, or a one-off query) so personal emails stay out of this file.
update public.profiles set is_test = true
where is_test = false
  and (email ilike '%@demo.lifekithub.com' or email ilike '%@example.com' or email ilike 'demo@lifekithub.com');

-- 2. Lead tracking -----------------------------------------------------------------
alter table public.waitlist add column if not exists status text not null default 'new';
alter table public.waitlist add column if not exists notes text;
alter table public.website_requests add column if not exists notes text;

alter table public.website_requests drop constraint if exists website_requests_status_check;
alter table public.website_requests add constraint website_requests_status_check
  check (status in ('new', 'contacted', 'approved', 'handled', 'spam'));
alter table public.waitlist drop constraint if exists waitlist_status_check;
alter table public.waitlist add constraint waitlist_status_check
  check (status in ('new', 'contacted', 'joined', 'spam'));

-- 3. Attribution -------------------------------------------------------------------
alter table public.waitlist add column if not exists ph_id text;
alter table public.waitlist add column if not exists attribution jsonb not null default '{}'::jsonb;
alter table public.website_requests add column if not exists ph_id text;
alter table public.website_requests add column if not exists attribution jsonb not null default '{}'::jsonb;

create index if not exists waitlist_created_idx on public.waitlist (created_at desc);
create index if not exists profiles_is_test_idx on public.profiles (is_test) where is_test;
