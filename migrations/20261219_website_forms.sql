-- Website forms (Dec 2026, multi-page lifekithub.com).
-- 1. Waitlist: interests, referral codes and the optional questionnaire.
-- 2. website_requests: Founding Provider interest, contact messages,
--    "request a service" and "LifeKit in your city".
-- Only the backend (service role) reads or writes these tables. Safe to re-run.

-- 1. Waitlist ------------------------------------------------------------------
alter table public.waitlist add column if not exists interests text[] not null default '{}';
alter table public.waitlist add column if not exists ref_code text;      -- this person's share code (?ref=)
alter table public.waitlist add column if not exists referred_by text;   -- the code they arrived with
alter table public.waitlist add column if not exists edit_token text;    -- sha256 of the one-time questionnaire token
alter table public.waitlist add column if not exists place text;         -- tbilisi | batumi | kutaisi | georgia_other | abroad
alter table public.waitlist add column if not exists user_type text;     -- student | newcomer | local | other
alter table public.waitlist add column if not exists pref_lang text;     -- en | ka | ru | ar | hi
alter table public.waitlist add column if not exists challenge text;     -- "biggest challenge where you live"
alter table public.waitlist add column if not exists updated_at timestamptz;

create unique index if not exists waitlist_ref_code_key on public.waitlist (ref_code) where ref_code is not null;
create index if not exists waitlist_referred_by_idx on public.waitlist (referred_by) where referred_by is not null;

-- 2. Website requests ----------------------------------------------------------
create table if not exists public.website_requests (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('provider', 'contact', 'service', 'city')),
  email text not null,
  name text,
  category text,
  country text,
  city text,
  message text,
  details jsonb not null default '{}'::jsonb, -- provider_type/website, topic, interests
  lang text not null default 'en',
  source text,
  consent boolean not null default false,
  status text not null default 'new' check (status in ('new', 'handled', 'spam')),
  created_at timestamptz not null default now()
);
create index if not exists website_requests_kind_created_idx on public.website_requests (kind, created_at desc);
alter table public.website_requests enable row level security;
