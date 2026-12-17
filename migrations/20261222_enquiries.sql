-- "Ask a question" before booking (17 Dec 2026).
--
-- A customer can message a provider about a listing without booking first.
-- One thread per customer + provider; contact details (phone numbers,
-- emails, links, @handles) are hidden by the backend (services/contactMask.js).
-- Only the backend (service key) reads or writes these tables.
--
-- Idempotent: safe to run more than once.

create table if not exists public.enquiries (
  id                    uuid primary key default gen_random_uuid(),
  client_id             uuid not null references public.profiles(id) on delete cascade,
  provider_id           uuid not null references public.profiles(id) on delete cascade,
  service_id            uuid references public.services(id) on delete set null,
  created_at            timestamptz not null default now(),
  last_message_at       timestamptz not null default now(),
  client_last_read_at   timestamptz,
  provider_last_read_at timestamptz,
  unique (client_id, provider_id),
  check (client_id <> provider_id)
);

create index if not exists enquiries_client_idx on public.enquiries (client_id, last_message_at desc);
create index if not exists enquiries_provider_idx on public.enquiries (provider_id, last_message_at desc);

create table if not exists public.enquiry_messages (
  id          uuid primary key default gen_random_uuid(),
  enquiry_id  uuid not null references public.enquiries(id) on delete cascade,
  sender_id   uuid not null references public.profiles(id) on delete cascade,
  content     text not null check (char_length(content) between 1 and 2000),
  masked      boolean not null default false,
  created_at  timestamptz not null default now()
);

create index if not exists enquiry_messages_thread_idx on public.enquiry_messages (enquiry_id, created_at);

alter table public.enquiries enable row level security;
alter table public.enquiry_messages enable row level security;
