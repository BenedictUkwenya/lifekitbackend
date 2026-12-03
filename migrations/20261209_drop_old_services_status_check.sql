-- services had two status CHECK constraints. The old one, status_allowed_values,
-- predates 'hidden', so every update to status='hidden' failed: admin
-- "hide listing" and the provider-suspension cascade (adminRoutes.js) both
-- errored in production. services_status_check (20261208) already allows the
-- full set including 'hidden', so the old one is redundant. Idempotent.
alter table public.services drop constraint if exists status_allowed_values;
