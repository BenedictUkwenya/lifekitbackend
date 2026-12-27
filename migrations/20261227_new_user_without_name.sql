-- Apple (and some Google) sign-ins arrive without a name, and profiles needs
-- one: the whole sign-up failed with "Database error saving new user".
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, email, full_name)
  values (
    new.id,
    coalesce(new.email, new.id::text || '@no-email.local'),
    coalesce(
      nullif(trim(new.raw_user_meta_data->>'full_name'), ''),
      nullif(trim(new.raw_user_meta_data->>'name'), ''),
      'LifeKit user'
    )
  );
  return new;
end;
$$;
revoke execute on function public.handle_new_user() from public, anon, authenticated;
