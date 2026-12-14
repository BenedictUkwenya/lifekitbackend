-- Daily usage counters for paid outside APIs (Google Places), so the backend
-- can stop calling them once the day's limit (an admin setting) is reached.
create table if not exists public.api_usage (
  day   date    not null default (now() at time zone 'utc')::date,
  api   text    not null,
  calls integer not null default 0,
  primary key (day, api)
);

alter table public.api_usage enable row level security;
-- No policies: only the service key (backend) reads or writes it.

-- Adds n calls for today and returns the new total, in one atomic step.
create or replace function public.bump_api_usage(p_api text, p_n integer default 1)
returns integer
language sql
security definer
set search_path = public
as $$
  insert into public.api_usage (day, api, calls)
  values ((now() at time zone 'utc')::date, p_api, p_n)
  on conflict (day, api) do update set calls = public.api_usage.calls + excluded.calls
  returning calls;
$$;

revoke all on function public.bump_api_usage(text, integer) from public, anon, authenticated;
