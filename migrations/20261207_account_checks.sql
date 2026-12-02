-- Brief task 5 (customer sign-up checks) and task 6 (provider review).
-- Idempotent. Run after 20261206.
alter table public.profiles
  add column if not exists phone_verified_at timestamptz,
  add column if not exists verified_phone text,
  add column if not exists age_confirmed_at timestamptz,
  add column if not exists provider_review_status text not null default 'none', -- none | pending | approved | rejected
  add column if not exists provider_review_reason text,
  add column if not exists provider_submitted_at timestamptz,
  add column if not exists provider_reviewed_at timestamptz,
  add column if not exists provider_reviewed_by uuid;

-- One confirmed number per account.
create unique index if not exists profiles_verified_phone_key
  on public.profiles (verified_phone) where verified_phone is not null;

create index if not exists profiles_provider_review_status_idx
  on public.profiles (provider_review_status);

-- Grace's switches (both on, per the brief).
insert into public.platform_settings (key, value, value_type, label, description) values
  ('customer_checks_required', 'true'::jsonb, 'boolean', 'Customers must confirm email, phone and 18+ before booking',
   'Brief task 5. Turn off only for testing.'),
  ('provider_verification_required', 'true'::jsonb, 'boolean', 'Providers must be verified and approved before publishing',
   'Brief task 6. Turn off only for testing.')
on conflict (key) do nothing;
