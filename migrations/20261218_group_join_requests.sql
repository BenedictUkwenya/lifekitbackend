-- Private groups: joining needs a group admin's approval (Dec 2026).
-- A request stays here until an admin approves (the user becomes a member
-- and the row is deleted) or declines it.
create table if not exists public.group_join_requests (
  id          uuid primary key default gen_random_uuid(),
  group_id    uuid not null references public.groups(id) on delete cascade,
  user_id     uuid not null references public.profiles(id) on delete cascade,
  status      text not null default 'pending' check (status in ('pending', 'declined')),
  created_at  timestamptz not null default now(),
  unique (group_id, user_id)
);

create index if not exists group_join_requests_group_idx
  on public.group_join_requests (group_id, status);

-- Only the backend (service key) reads and writes requests.
alter table public.group_join_requests enable row level security;
