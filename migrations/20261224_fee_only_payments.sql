-- 20261224_fee_only_payments.sql
-- Dec 2026 payments brief: Flitt charges only LifeKit's booking fee; the
-- customer pays the provider directly by cash or bank transfer.
-- Idempotent: safe to run more than once.

-- How the customer will pay the provider, chosen at checkout.
alter table public.bookings
  add column if not exists provider_payment_method text;

do $$ begin
  alter table public.bookings
    add constraint bookings_provider_payment_method_check
    check (provider_payment_method is null or provider_payment_method in ('cash', 'transfer'));
exception when duplicate_object then null; end $$;

-- When the customer ticked "I agree to the Terms and Privacy Policy".
alter table public.bookings
  add column if not exists terms_accepted_at timestamptz;

-- Minimum booking fee (GEL). 0 = no minimum; an admin sets the real value.
insert into public.platform_settings (key, value, value_type, label, editable)
values ('service_fee_min_gel', '0'::jsonb, 'number', 'Minimum booking fee (GEL, 0 = no minimum)', true)
on conflict (key) do nothing;
