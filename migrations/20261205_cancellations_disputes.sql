-- Brief task 4 (cancellations, refunds, disputes) and task 12 (partial refunds).
-- Run after 20261202, 20261203 and 20261204. Idempotent.

-- What happened to the money, whatever the payment method. Payouts (task 11)
-- read captured_amount; a full refund has captured_amount = 0.
alter table public.bookings
  add column if not exists cancelled_at timestamptz,
  add column if not exists cancelled_by text,            -- 'client' | 'provider' | 'admin'
  add column if not exists captured_amount numeric(10, 2),
  add column if not exists refunded_amount numeric(10, 2);

comment on column public.bookings.captured_amount is 'Amount actually taken from the customer (full, partial or 0).';
comment on column public.bookings.refunded_amount is 'Amount released or refunded to the customer, including the service fee.';

-- Disputes: a reason from a fixed list, the customer's account and photos, the
-- provider's reply and photos, and the admin's outcome.
alter table public.disputes
  add column if not exists reason_code text,             -- not_provided | not_as_described | other
  add column if not exists description text,
  add column if not exists photos text[] not null default '{}',
  add column if not exists provider_response text,
  add column if not exists provider_photos text[] not null default '{}',
  add column if not exists provider_responded_at timestamptz,
  add column if not exists resolution text,              -- refund_client | pay_provider | partial_refund
  add column if not exists refund_amount numeric(10, 2),
  add column if not exists admin_note text,
  add column if not exists resolved_at timestamptz,
  add column if not exists resolved_by uuid;

create index if not exists disputes_booking_id_idx on public.disputes (booking_id);
create index if not exists disputes_status_idx on public.disputes (status);
