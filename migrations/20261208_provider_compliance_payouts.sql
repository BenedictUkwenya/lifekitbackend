-- Brief tasks 6 (skills proof, criminal record certificate), 7 (payout
-- account), 8 (Provider Agreement), 9 (listing approval, reports, flags) and
-- 11 (payouts). Idempotent. Run after 20261207.
--
-- Every table here holds personal or financial data: RLS on, no policies, so
-- only the backend (service key) reads or writes them.

-- ── Task 6: documents a provider uploads (private storage) ────────────────
create table if not exists public.provider_documents (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  kind text not null check (kind in ('skill_proof', 'criminal_record', 'payout_proof')),
  storage_path text not null,           -- bucket provider_docs (private)
  file_name text,
  mime_type text,
  note text,                            -- e.g. "Hairdressing certificate"
  issued_on date,                       -- criminal record: issue date
  expires_on date,                      -- criminal record: issued_on + renewal months
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected', 'superseded')),
  reason text,
  reminder_sent_at timestamptz,
  reviewed_at timestamptz,
  reviewed_by uuid,
  created_at timestamptz not null default now()
);
create index if not exists provider_documents_user_idx on public.provider_documents (user_id, kind, created_at desc);
create index if not exists provider_documents_expiry_idx on public.provider_documents (kind, expires_on) where kind = 'criminal_record';
alter table public.provider_documents enable row level security;

-- Tutors say whether they teach under-18s (needs a criminal record certificate).
alter table public.profiles
  add column if not exists teaches_minors boolean not null default false,
  add column if not exists provider_suspended_at timestamptz,
  add column if not exists provider_flagged_at timestamptz;

-- ── Task 7: one payout bank account per provider ──────────────────────────
create table if not exists public.payout_accounts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references auth.users (id) on delete cascade,
  holder_name text not null,
  iban text not null,
  proof_document_id uuid references public.provider_documents (id) on delete set null,
  name_matches_id boolean,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  reason text,
  submitted_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by uuid
);
alter table public.payout_accounts enable row level security;

-- ── Task 8: signed Provider Agreements ────────────────────────────────────
create table if not exists public.provider_agreements (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  version integer not null,
  full_name text not null,
  id_number text,
  signed_at timestamptz not null default now(),
  ip text,
  user_agent text,
  pdf_path text,                        -- bucket provider_docs
  unique (user_id, version)
);
alter table public.provider_agreements enable row level security;

-- ── Task 9: listing approval and reports ──────────────────────────────────
-- 'pending' = waiting for approval; 'hidden' = taken down (expired
-- certificate, suspended provider, removed after a report).
alter table public.services drop constraint if exists services_status_check;
alter table public.services
  add constraint services_status_check
  check (status in ('active', 'pending', 'rejected', 'draft', 'completed', 'cancelled', 'hidden'));

alter table public.services
  add column if not exists pending_changes jsonb,      -- edits to a live listing, waiting for approval
  add column if not exists review_reason text,
  add column if not exists submitted_at timestamptz,
  add column if not exists hidden_reason text;          -- certificate_expired | suspended | removed

alter table public.user_reports
  add column if not exists service_id uuid references public.services (id) on delete set null,
  add column if not exists action text,                 -- warned | suspended | removed | dismissed
  add column if not exists resolved_at timestamptz;

-- ── Task 11: payouts ──────────────────────────────────────────────────────
create table if not exists public.payout_batches (
  id uuid primary key default gen_random_uuid(),
  payout_date date not null unique,
  status text not null default 'ready' check (status in ('ready', 'sent')),
  total_amount numeric(12, 2) not null default 0,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  sent_by uuid
);
alter table public.payout_batches enable row level security;

create table if not exists public.payouts (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid references public.payout_batches (id) on delete set null,
  provider_id uuid not null references auth.users (id) on delete cascade,
  amount numeric(12, 2) not null,
  commission numeric(12, 2) not null default 0,
  currency text not null default 'GEL',
  holder_name text,
  iban text,
  booking_ids uuid[] not null default '{}',
  status text not null default 'ready' check (status in ('ready', 'held', 'sent', 'failed')),
  hold_reason text,                     -- e.g. no approved payout account
  created_at timestamptz not null default now(),
  sent_at timestamptz
);
create index if not exists payouts_provider_idx on public.payouts (provider_id, created_at desc);
alter table public.payouts enable row level security;

alter table public.bookings
  add column if not exists completed_at timestamptz,
  add column if not exists payout_id uuid references public.payouts (id) on delete set null;

-- Private bucket for IDs-adjacent documents and signed agreements. Files are
-- served only through short-lived signed URLs created by the backend.
insert into storage.buckets (id, name, public, file_size_limit)
values ('provider_docs', 'provider_docs', false, 10485760)
on conflict (id) do nothing;

-- ── Settings Grace can change ─────────────────────────────────────────────
insert into public.platform_settings (key, value, value_type, label, description) values
  ('listing_approval_required', 'true'::jsonb, 'boolean', 'Listings need approval',
   'New listings and edits to live listings wait in the admin queue.'),
  ('provider_agreement_version', '3'::jsonb, 'number', 'Provider Agreement version',
   'Raise this when the agreement changes; providers must sign the new version.'),
  ('skilled_category_keywords', '"tutor, electric, wiring, plumb, leak, drain, hair, braid, barber, cornrow, locs, nail, manicure, pedicure, makeup"'::jsonb, 'string',
   'Categories that need proof of skills',
   'Comma-separated words; a category (or its parent) whose name contains one needs a certificate, licence, portfolio or reference.'),
  ('criminal_record_category_keywords', '"baby, nanny"'::jsonb, 'string',
   'Categories that need a criminal record certificate',
   'Comma-separated words. Tutors who teach under-18s also need one.')
on conflict (key) do nothing;
