-- Per-category notification preferences, e.g.
-- { "push": { "community": false }, "email": { "reminders": true } }.
-- Missing keys fall back to the defaults in src/config/notificationChannels.js.
alter table public.profiles
  add column if not exists notification_prefs jsonb not null default '{}'::jsonb;
