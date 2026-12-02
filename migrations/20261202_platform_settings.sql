-- Central platform settings: every number the business decides, in one place.
--
-- The developer brief requires these to be changeable without a new release, so
-- nothing here may be hard-coded in the app, the website or the backend. The
-- backend reads this table (src/config/settings.js) and serves it to clients.
--
-- RLS is on with no policies, as with payment_details: only the backend (service
-- role) reads or writes it, and the API exposes the values.
create table if not exists public.platform_settings (
  key         text primary key,
  value       jsonb not null,
  value_type  text not null default 'number'
              check (value_type in ('number', 'string', 'boolean', 'json')),
  label       text,
  description text,
  editable    boolean not null default true,
  updated_at  timestamptz not null default now(),
  updated_by  uuid references public.profiles(id) on delete set null
);

alter table public.platform_settings enable row level security;

-- Seed values from "Key numbers" and "Flitt limits to respect" in the brief.
-- on conflict do nothing: re-running the migration never overwrites a value
-- Grace has changed.
insert into public.platform_settings (key, value, value_type, label, description) values
  -- Business rules
  ('currency', '"GEL"'::jsonb, 'string', 'Currency',
   'Only GEL is accepted.'),

  ('service_fee_percent', '5'::jsonb, 'number', 'Customer service fee (%)',
   'LifeKit fee added to the provider price at checkout. Never reduces the provider price.'),

  ('booking_horizon_days', '25'::jsonb, 'number', 'Booking horizon (days)',
   'How far ahead a customer can book.'),

  ('free_cancellation_hours', '24'::jsonb, 'number', 'Free cancellation (hours)',
   'Cancelling at least this long before the booking time releases the hold; later than this captures it.'),

  ('auto_complete_hours', '48'::jsonb, 'number', 'Auto-complete (hours)',
   'Hours after the booking time before a booking with no confirmation and no dispute becomes Completed.'),

  ('dispute_window_hours', '48'::jsonb, 'number', 'Dispute window (hours)',
   'How long after the booking time a customer can report a problem.'),

  ('dispute_decision_working_days', '5'::jsonb, 'number', 'Dispute decision target (working days)',
   'Target for deciding a dispute, shown to the admin as days open.'),

  ('payout_delay_business_days', '1'::jsonb, 'number', 'Payout delay (business days)',
   'Provider payouts are sent this many business days after completion.'),

  ('preauth_validity_days', '30'::jsonb, 'number', 'Pre-authorisation validity (days)',
   'Flitt holds a pre-authorisation for at most 30 days; capture or release must happen before then.'),

  ('preauth_alert_day', '27'::jsonb, 'number', 'Unresolved booking alert (day)',
   'A booking still unresolved on this day of the hold raises an admin alert.'),

  ('provider_commission_percent', '0'::jsonb, 'number', 'Provider commission (%)',
   'Taken from the provider share at payout. 0 at launch; a setting for later.'),

  -- Verification
  ('certificate_max_age_months', '3'::jsonb, 'number', 'Criminal record certificate max age (months)',
   'A certificate must have been issued within this many months of upload.'),

  ('certificate_renewal_months', '12'::jsonb, 'number', 'Criminal record certificate renewal (months)',
   'Listings are hidden if the certificate is not renewed within this period.'),

  ('certificate_reminder_days', '30'::jsonb, 'number', 'Certificate reminder (days before)',
   'How long before renewal is due the provider is reminded.'),

  ('minimum_age', '18'::jsonb, 'number', 'Minimum age',
   'All customers and providers must confirm they are at least this age.'),

  -- Flitt limits. Above these Flitt declines the payment, so the app shows a
  -- friendly message instead of attempting it.
  ('flitt_max_single_payment_gel', '1500'::jsonb, 'number', 'Flitt: max single payment (GEL)',
   'Flitt declines a single payment above this amount.'),

  ('flitt_daily_total_gel', '20000'::jsonb, 'number', 'Flitt: daily total, all customers (GEL)',
   'Flitt declines once the day total across all customers would exceed this.'),

  ('flitt_card_daily_count', '5'::jsonb, 'number', 'Flitt: payments per card per day',
   'Maximum number of payments on one card in a day.'),

  ('flitt_card_daily_total_gel', '1500'::jsonb, 'number', 'Flitt: per-card daily total (GEL)',
   'Maximum amount on one card in a day.'),

  ('flitt_card_monthly_count', '20'::jsonb, 'number', 'Flitt: payments per card per month',
   'Maximum number of payments on one card in a month.'),

  ('flitt_card_monthly_total_gel', '3000'::jsonb, 'number', 'Flitt: per-card monthly total (GEL)',
   'Maximum amount on one card in a month.'),

  ('flitt_international_monthly_total_gel', '10000'::jsonb, 'number', 'Flitt: international cards monthly total (GEL)',
   'Total allowed on foreign cards each month.'),

  ('flitt_fee_domestic_percent', '2'::jsonb, 'number', 'Flitt fee, Georgian cards (%)',
   'Charged on successful payments only; returned when a payment is refunded.'),

  ('flitt_fee_foreign_percent', '2.5'::jsonb, 'number', 'Flitt fee, foreign cards (%)',
   'Charged on successful payments only; returned when a payment is refunded.'),

  -- Marketplace flags
  ('provider_flag_max_rating', '3.5'::jsonb, 'number', 'Flag provider below rating',
   'A provider whose average rating falls below this is flagged for admin review.'),

  ('provider_flag_report_count', '3'::jsonb, 'number', 'Flag provider at report count',
   'A provider receiving this many reports is flagged for admin review.')
on conflict (key) do nothing;
