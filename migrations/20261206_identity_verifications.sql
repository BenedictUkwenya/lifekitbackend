-- Brief task 6: identity verification (Didit). One row per Didit session.
-- Document images stay with Didit; we keep the outcome, the name and document
-- number (needed for the payout name match, task 7) and the scores.
--
-- RLS is on with no policies: only the backend (service key) can read or write.
-- The app sees just its own status through GET /kyc/status, never the row.
create table if not exists public.identity_verifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  provider text not null default 'didit',
  session_id text not null unique,
  session_url text,
  status text not null default 'pending',     -- pending | review | approved | rejected | expired
  didit_status text,                           -- Didit's own status string
  full_name text,
  first_name text,
  last_name text,
  date_of_birth date,
  document_type text,
  document_number text,
  nationality text,
  issuing_state text,
  document_expires_on date,
  liveness_score numeric,
  face_match_score numeric,
  warnings jsonb not null default '[]'::jsonb,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists identity_verifications_user_idx
  on public.identity_verifications (user_id, created_at desc);
create index if not exists identity_verifications_status_idx
  on public.identity_verifications (status);

alter table public.identity_verifications enable row level security;

-- Didit retries a webhook with the same event_id; this makes each one apply once.
create table if not exists public.kyc_webhook_events (
  event_id text primary key,
  session_id text,
  received_at timestamptz not null default now()
);
alter table public.kyc_webhook_events enable row level security;
