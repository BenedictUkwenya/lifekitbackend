-- Skill Swap v2: counter offers, two separate halves, wants lists, timeline.
-- Idempotent. Run once in the Supabase SQL editor.

-- ── Each half of a swap has its own time, place and length ─────────────────
-- "proposer half": the proposer gives proposer_service to the target.
-- "target half":   the target gives target_service to the proposer.
alter table public.swap_requests
  add column if not exists proposer_time        timestamptz,
  add column if not exists proposer_place_type  text,
  add column if not exists proposer_place       text,
  add column if not exists proposer_minutes     int,
  add column if not exists target_time          timestamptz,
  add column if not exists target_place_type    text,
  add column if not exists target_place         text,
  add column if not exists target_minutes       int,
  -- Whose move it is while pending (the other person answers a counter).
  add column if not exists turn_user_id         uuid references public.profiles(id) on delete set null,
  add column if not exists round                int not null default 1,
  add column if not exists expires_at           timestamptz,
  add column if not exists cancelled_by         uuid references public.profiles(id) on delete set null,
  add column if not exists cancel_reason        text,
  add column if not exists decline_reason       text,
  add column if not exists completed_at         timestamptz;

-- Old rows: both halves at the single time they had; the target answers.
update public.swap_requests
   set proposer_time = coalesce(proposer_time, scheduled_time),
       target_time   = coalesce(target_time, scheduled_time),
       turn_user_id  = coalesce(turn_user_id, case when status = 'pending' then target_user_id end)
 where proposer_time is null or (status = 'pending' and turn_user_id is null);

alter table public.swap_requests drop constraint if exists swap_requests_status_check;
alter table public.swap_requests add constraint swap_requests_status_check
  check (status in ('pending','accepted','declined','cancelled','completed','expired'));

alter table public.swap_requests drop constraint if exists swap_requests_place_type_check;
alter table public.swap_requests add constraint swap_requests_place_type_check
  check ((proposer_place_type is null or proposer_place_type in ('provider','client','online','meet'))
     and (target_place_type   is null or target_place_type   in ('provider','client','online','meet')));

create index if not exists idx_swap_requests_turn on public.swap_requests(turn_user_id) where status = 'pending';

-- ── Timeline: every offer, counter, note and outcome ──────────────────────
create table if not exists public.swap_events (
  id         uuid primary key default gen_random_uuid(),
  swap_id    uuid not null references public.swap_requests(id) on delete cascade,
  actor_id   uuid references public.profiles(id) on delete set null,
  kind       text not null check (kind in ('proposed','countered','asked_instead','accepted','declined','cancelled','expired','completed','note')),
  changes    jsonb,
  note       text,
  created_at timestamptz not null default now()
);
create index if not exists idx_swap_events_swap on public.swap_events(swap_id, created_at);
alter table public.swap_events enable row level security;

-- ── Wants list: skills someone is looking for ────────────────────────────
create table if not exists public.swap_wants (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.profiles(id) on delete cascade,
  label       text not null check (char_length(label) between 1 and 60),
  category_id text,
  created_at  timestamptz not null default now()
);
create unique index if not exists uq_swap_wants_user_label on public.swap_wants(user_id, lower(label));
alter table public.swap_wants enable row level security;
-- Reads/writes go through the API (service key); nothing is open to clients.
