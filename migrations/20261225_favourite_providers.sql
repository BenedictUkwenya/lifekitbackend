-- Favourite providers (client brief step 7: keep customers booking in the app).
-- A customer saves a provider and finds them again under Profile → Favourites.
-- The API reads and writes through the service key, scoped to req.user.id;
-- RLS is on with an owner-only policy so the anon key can't read others' lists.

create table if not exists public.favourite_providers (
  user_id     uuid not null references public.profiles(id) on delete cascade,
  provider_id uuid not null references public.profiles(id) on delete cascade,
  created_at  timestamptz not null default now(),
  primary key (user_id, provider_id),
  constraint favourite_providers_not_self check (user_id <> provider_id)
);

create index if not exists favourite_providers_provider_idx on public.favourite_providers (provider_id);

alter table public.favourite_providers enable row level security;

do $$
begin
  if not exists (select 1 from pg_policies where tablename = 'favourite_providers' and policyname = 'favourite_providers_own') then
    create policy favourite_providers_own on public.favourite_providers
      for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
  end if;
end $$;
