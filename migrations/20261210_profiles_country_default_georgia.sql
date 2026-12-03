-- profiles.country defaulted to 'Nigeria' (left over from the template), so
-- every new account was tagged Nigeria and the AI City Pulse described
-- Nigeria. LifeKit's market is Georgia. Changes the default only; existing
-- rows are left alone (some may be genuine). Idempotent.
alter table public.profiles alter column country set default 'Georgia';
