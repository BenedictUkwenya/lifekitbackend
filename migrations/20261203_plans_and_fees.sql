-- Plans brief (3 Dec 2026) + fee decisions. Idempotent; run in Supabase.
--
-- 1. Groups can be parked by a plan downgrade ("saved but hidden").
--    Needed before paid_plans_enabled is switched on.
alter table public.groups add column if not exists hidden_reason text;

-- 2. The bank's card commission paid by the customer, stored per booking
--    (only non-zero for card payments made in the app).
alter table public.bookings add column if not exists bank_fee numeric(10,2) not null default 0;

-- 3. Helper commission is 3% for the first 90 days (decided 3 Dec 2026).
--    A stored row overrides the code default, and the live row still says 0.
update public.platform_settings set value = to_jsonb(3)
where key = 'provider_commission_percent' and value = to_jsonb(0);
