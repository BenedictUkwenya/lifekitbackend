-- Events clean-up (4 Dec 2026). Idempotent.
--
-- 1. Outside ticket link (tkt.ge, biletebi.ge, …) while LifeKit can't sell tickets.
alter table public.events add column if not exists ticket_url text;

-- 2. Unpublish past events (the old 2025 demo events, mostly Lagos). They stay
--    in the table and can be re-published from the admin Events page.
update public.events set is_active = false, is_featured = false
where is_active = true and event_date < (now() at time zone 'Asia/Tbilisi')::date;
