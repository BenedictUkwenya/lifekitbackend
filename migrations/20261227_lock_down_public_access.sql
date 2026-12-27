-- 27 Dec 2026. The app only talks to the API, which uses the service key. But
-- the public key (inside every copy of the app) could read every profile,
-- change listings and groups, and a signed-in user could edit their own
-- profiles.role to 'admin'. This closes direct access to every table; what
-- stays is reading live updates (Realtime) of your own notifications, chats
-- and groups.
-- Deploy the backend that uses supabaseAdmin for all data BEFORE running this.
begin;

-- 1. Row protection on every table.
do $$
declare r record;
begin
  for r in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity
  loop
    execute format('alter table public.%I enable row level security', r.relname);
  end loop;
end $$;

-- 2. No direct table access with the public key, now or for new tables.
revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
alter default privileges in schema public revoke execute on functions from anon, authenticated;
alter default privileges revoke execute on functions from public;

-- 3. Membership checks for the live-update rules. They live outside the API's
--    schema and only answer about the signed-in user.
create schema if not exists private;
revoke all on schema private from public, anon;
grant usage on schema private to authenticated;

create or replace function private.in_booking(p_booking uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.bookings b
    where b.id = p_booking and (select auth.uid()) in (b.client_id, b.provider_id));
$$;
create or replace function private.in_group(p_group uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.group_members m
    where m.group_id = p_group and m.user_id = (select auth.uid()));
$$;
revoke all on all functions in schema private from public, anon;
grant execute on all functions in schema private to authenticated;

-- 4. Read-only live updates for the signed-in person.
grant select on public.notifications, public.messages, public.group_posts to authenticated;

do $$
declare r record;
begin
  -- Every old rule for the public roles goes; none is used any more.
  for r in select schemaname, tablename, policyname from pg_policies
           where schemaname = 'public' and not (roles = '{service_role}')
  loop
    execute format('drop policy %I on %I.%I', r.policyname, r.schemaname, r.tablename);
  end loop;
end $$;

create policy "live: own notifications" on public.notifications
  for select to authenticated using (user_id = (select auth.uid()));
create policy "live: own booking chats" on public.messages
  for select to authenticated using (private.in_booking(booking_id));
create policy "live: my groups" on public.group_posts
  for select to authenticated using (private.in_group(group_id));

-- 5. Files: uploads go through the API. Public photo links keep working
--    without these rules, which also let anyone list every file.
drop policy if exists "Allow public read access iuadbx_0" on storage.objects;
drop policy if exists "Allow authenticated users to upload iuadbx_0" on storage.objects;

commit;
