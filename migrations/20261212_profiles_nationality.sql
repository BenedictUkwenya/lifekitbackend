-- Nationality chosen by the user (ISO 3166-1 alpha-2, e.g. 'GE').
-- Shown as a flag on their profile and on their service listings.
-- Separate from `country` (market/location default) on purpose.
alter table public.profiles
  add column if not exists nationality text;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'profiles_nationality_iso2'
  ) then
    alter table public.profiles
      add constraint profiles_nationality_iso2
      check (nationality is null or nationality ~ '^[A-Z]{2}$');
  end if;
end $$;
