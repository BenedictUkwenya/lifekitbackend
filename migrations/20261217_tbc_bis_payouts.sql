-- Brief task 11, plan A: payouts sent to TBC Bank through the BIS Transfers
-- API as one batch per business morning, then checked until every transfer
-- has gone through or failed. Adds bank tracking to the existing tables.

-- Batches: 'submitted' = sent to TBC, waiting for approval/execution;
-- 'sent' = finished; 'partly_failed' = finished with some failed transfers.
alter table public.payout_batches drop constraint if exists payout_batches_status_check;
alter table public.payout_batches
  add constraint payout_batches_status_check
  check (status in ('ready', 'submitted', 'sent', 'partly_failed', 'failed'));

alter table public.payout_batches
  add column if not exists bank_batch_id bigint,          -- TBC's batchTransferId
  add column if not exists bank_external_id text,         -- our batchTransferExternalId (duplicate guard)
  add column if not exists bank_status text,              -- TBC's batch status as last seen
  add column if not exists bank_submitted_at timestamptz,
  add column if not exists bank_checked_at timestamptz,
  add column if not exists bank_error text;

create unique index if not exists payout_batches_bank_external_idx
  on public.payout_batches (bank_external_id) where bank_external_id is not null;

-- Payouts: 'submitted' = in a TBC batch, not finished yet.
alter table public.payouts drop constraint if exists payouts_status_check;
alter table public.payouts
  add constraint payouts_status_check
  check (status in ('ready', 'held', 'submitted', 'sent', 'failed'));

alter table public.payouts
  add column if not exists bank_position integer,         -- order position inside the TBC batch
  add column if not exists bank_transfer_id text,         -- TBC's transferId
  add column if not exists bank_status text,              -- TBC's transfer status as last seen
  add column if not exists bank_error text,               -- TBC's failure reason (English)
  add column if not exists bank_movement_id text,         -- matching debit in the account statement
  add column if not exists retry_count integer not null default 0,
  add column if not exists failed_at timestamptz;

create index if not exists payouts_status_idx on public.payouts (status);
