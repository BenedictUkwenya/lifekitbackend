// src/config/settings.js
//
// One place for every number the business decides. Values live in
// public.platform_settings (see migrations/20261202_platform_settings.sql) so
// Grace can change them from the admin dashboard without a release.
//
// The DEFAULTS below are both the fallback before the migration has run and the
// safety net if the table is unreachable: a settings outage must never stop
// bookings being priced. Reads are cached briefly because several hot paths ask
// for the same values on every request.
const { supabaseAdmin } = require('./supabase');

const CACHE_TTL_MS = 60 * 1000;
const TABLE = 'platform_settings';

/**
 * Every known setting, with the type it must hold and its bounds where a range
 * is meaningful. Changing a value is an admin action; adding a key is a code
 * change, so that a typo in the dashboard can never invent a setting.
 */
const DEFAULTS = {
  currency: { value: 'GEL', type: 'string', label: 'Currency' },
  market_city: { value: 'Tbilisi, Georgia', type: 'string', label: 'Market city (AI City Pulse location)' },

  service_fee_percent: { value: 5, type: 'number', min: 0, max: 100, label: 'Customer service fee (%)' },
  service_fee_min_gel: { value: 0, type: 'number', min: 0, max: 1000, label: 'Minimum booking fee (GEL, 0 = no minimum)' },
  free_plan_services: { value: 1, type: 'number', min: 0, max: 50, label: 'Listings on Helper Free' },
  helper_plus_listings: { value: 3, type: 'number', min: 1, max: 100, label: 'Listings on Helper Plus' },
  photo_changes_need_review: { value: true, type: 'boolean', label: 'Photo changes on a live listing wait for admin review (off = photos update at once)' },
  session_max_days: { value: 30, type: 'number', min: 0, max: 365, label: 'Days before the app asks people to sign in again (0 = never)' },
  price_changes_need_review: { value: true, type: 'boolean', label: 'Price changes on a live listing wait for admin review (off = prices update at once)' },
  service_edit_limit: { value: 0, type: 'number', min: 0, max: 50, label: 'Edits allowed on a live listing (0 = no limit; edits still wait for review; price changes never count)' },
  free_groups_created: { value: 2, type: 'number', min: 0, max: 100, label: 'Groups a LifeKit Free member can create' },
  gracy_daily_limit_free: { value: 0, type: 'number', min: 0, max: 1000, label: 'Gracy messages per day on LifeKit Free (0 = Gracy not included on Free)' },
  // New providers' free trial of the paid plan, in days (was 90 until 17 Dec 2026).
  new_provider_trial_days: { value: 30, type: 'number', min: 0, max: 365, label: 'Free trial for new providers (days)' },
  paid_plans_enabled: { value: false, type: 'boolean', label: 'Paid plans can be bought (off until launch date)' },
  plan_lifekit_plus_monthly: { value: 12, type: 'number', min: 0, max: 1000, label: 'LifeKit Plus price (GEL / month)' },
  plan_helper_plus_monthly: { value: 15, type: 'number', min: 0, max: 1000, label: 'Helper Plus price (GEL / month)' },
  plan_helper_pro_monthly: { value: 39, type: 'number', min: 0, max: 1000, label: 'Helper Pro price (GEL / month)' },
  plan_yearly_months: { value: 10, type: 'number', min: 1, max: 12, label: 'Yearly billing charges this many months' },
  event_ticket_fee: { value: 2, type: 'number', min: 0, max: 100, label: 'Event ticket service fee (GEL per order)' },
  booking_horizon_days: { value: 25, type: 'number', min: 1, max: 365, label: 'Booking horizon (days)' },
  free_cancellation_hours: { value: 24, type: 'number', min: 0, max: 720, label: 'Free cancellation (hours)' },
  overdue_after_hours: { value: 3, type: 'number', min: 0, max: 72, label: 'A booking counts as overdue this long after its start (hours)' },
  auto_complete_hours: { value: 48, type: 'number', min: 1, max: 720, label: 'Auto-complete (hours)' },
  confirmation_reminder_hours: { value: 24, type: 'number', min: 1, max: 168, label: 'Confirmation reminder (hours after service)' },
  session_reminder_hours: { value: 24, type: 'number', min: 1, max: 168, label: 'Session reminder (hours before a booked session)' },
  request_reminder_hours: { value: 12, type: 'number', min: 1, max: 168, label: 'Remind the provider of an unanswered request after (hours)' },
  dispute_window_hours: { value: 48, type: 'number', min: 1, max: 720, label: 'Dispute window (hours)' },
  swap_offer_expiry_hours: { value: 72, type: 'number', min: 6, max: 720, label: 'Skill Swap offer expires after (hours without an answer)' },
  dispute_decision_working_days: { value: 5, type: 'number', min: 1, max: 90, label: 'Dispute decision target (working days)' },
  payout_delay_business_days: { value: 1, type: 'number', min: 0, max: 30, label: 'Payout delay (business days)' },
  preauth_validity_days: { value: 30, type: 'number', min: 1, max: 30, label: 'Pre-authorisation validity (days)' },
  preauth_alert_day: { value: 27, type: 'number', min: 1, max: 30, label: 'Unresolved booking alert (day)' },
  // One standard commission on every successful transaction (17 Dec 2026):
  // no launch period and no automatic increase.
  provider_commission_percent: { value: 3, type: 'number', min: 0, max: 100, label: 'Provider commission on successful bookings (%)' },
  // The bank's card commission, added to the customer's total at checkout.
  // Only applies when the customer pays by card in the app, not to direct
  // (cash / transfer) payments to the Helper.
  bank_fee_percent: { value: 0, type: 'number', min: 0, max: 100, label: 'Bank commission, paid by the customer (%)' },

  certificate_max_age_months: { value: 3, type: 'number', min: 1, max: 60, label: 'Criminal record certificate max age (months)' },
  certificate_renewal_months: { value: 12, type: 'number', min: 1, max: 120, label: 'Criminal record certificate renewal (months)' },
  certificate_reminder_days: { value: 30, type: 'number', min: 1, max: 180, label: 'Certificate reminder (days before)' },
  minimum_age: { value: 18, type: 'number', min: 13, max: 100, label: 'Minimum age' },

  flitt_max_single_payment_gel: { value: 1500, type: 'number', min: 0, label: 'Flitt: max single payment (GEL)' },
  flitt_daily_total_gel: { value: 20000, type: 'number', min: 0, label: 'Flitt: daily total, all customers (GEL)' },
  flitt_card_daily_count: { value: 5, type: 'number', min: 0, label: 'Flitt: payments per card per day' },
  flitt_card_daily_total_gel: { value: 1500, type: 'number', min: 0, label: 'Flitt: per-card daily total (GEL)' },
  flitt_card_monthly_count: { value: 20, type: 'number', min: 0, label: 'Flitt: payments per card per month' },
  flitt_card_monthly_total_gel: { value: 3000, type: 'number', min: 0, label: 'Flitt: per-card monthly total (GEL)' },
  flitt_international_monthly_total_gel: { value: 10000, type: 'number', min: 0, label: 'Flitt: international cards monthly total (GEL)' },
  flitt_fee_domestic_percent: { value: 2, type: 'number', min: 0, max: 100, label: 'Flitt fee, Georgian cards (%)' },
  flitt_fee_foreign_percent: { value: 2.5, type: 'number', min: 0, max: 100, label: 'Flitt fee, foreign cards (%)' },
  google_places_enabled: { value: true, type: 'boolean', label: 'Use Google for Places (photos, ratings, reviews). Off = free OpenStreetMap data' },
  google_places_daily_limit: { value: 300, type: 'number', min: 0, max: 100000, label: 'Most Google Places searches + detail lookups per day (UTC). After that Places uses free OpenStreetMap data until midnight. 0 = no Google calls' },
  google_photos_daily_limit: { value: 1000, type: 'number', min: 0, max: 100000, label: 'Most Google place photos fetched per day (UTC). After that cards show the category picture' },
  payout_auto_submit: { value: true, type: 'boolean', label: 'Send each morning\'s payout batch to TBC automatically (you still approve it in TBC internet banking). Off = press Send to TBC in Payouts' },
  georgian_card_bins: { value: '', type: 'string', label: 'Card BINs of Georgian banks, comma separated (2% Flitt fee; other cards count as foreign). Empty = treat unknown cards as Georgian' },

  provider_flag_max_rating: { value: 3.5, type: 'number', min: 0, max: 5, label: 'Flag provider below rating' },
  provider_flag_report_count: { value: 3, type: 'number', min: 1, label: 'Flag provider at report count' },

  // Booking on lifekithub.com/book. While off, only the demo provider's services
  // can be booked there (for Flitt's review), so test payments never reach real providers.
  web_booking_enabled: { value: false, type: 'boolean', label: 'Customers can book any priced service on the website (off = demo provider only)' },
  web_booking_demo_provider: { value: '100b8ceb-4efb-44b6-8fc3-cb07e9593a30', type: 'string', label: 'Demo provider whose services can always be booked on the website (user id)' },

  // Decided 12 Dec 2026: phone by SMS is required, but only once Didit is Live
  // (no SMS arrives in Sandbox and nobody could book). Flip to true then.
  phone_verification_required: { value: false, type: 'boolean', label: 'Phone number must be confirmed by SMS code (needs Didit live)' },
  customer_checks_required: { value: true, type: 'boolean', label: 'Customers must confirm email, phone and 18+ before booking' },
  provider_verification_required: { value: true, type: 'boolean', label: 'Providers must be verified and approved before publishing' },
  listing_approval_required: { value: true, type: 'boolean', label: 'New listings and edits wait for admin approval' },
  provider_agreement_version: { value: 3, type: 'number', min: 1, max: 1000, label: 'Provider Agreement version (raise to ask for new signatures)' },
  skilled_category_keywords: { value: 'tutor, electric, wiring, plumb, leak, drain, hair, braid, barber, cornrow, locs, nail, manicure, pedicure, makeup', type: 'string', label: 'Categories needing proof of skills (comma-separated words)' },
  criminal_record_category_keywords: { value: 'baby, nanny', type: 'string', label: 'Categories needing a criminal record certificate (comma-separated words)' },
};

/** Values only, from DEFAULTS. */
function defaultValues() {
  return Object.fromEntries(Object.entries(DEFAULTS).map(([key, def]) => [key, def.value]));
}

/**
 * Validate and convert one stored value. Throws with a readable message so the
 * admin UI can show it; callers that read from the database catch and keep the
 * default instead.
 */
function coerceValue(key, raw) {
  const def = DEFAULTS[key];
  if (!def) throw new Error(`Unknown setting: ${key}`);
  if (raw === null || raw === undefined) throw new Error(`${key} needs a value.`);

  if (def.type === 'number') {
    const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (!Number.isFinite(n)) throw new Error(`${key} must be a number.`);
    if (def.min !== undefined && n < def.min) throw new Error(`${key} cannot be below ${def.min}.`);
    if (def.max !== undefined && n > def.max) throw new Error(`${key} cannot be above ${def.max}.`);
    return n;
  }
  if (def.type === 'boolean') {
    if (typeof raw === 'boolean') return raw;
    if (raw === 'true' || raw === 'false') return raw === 'true';
    throw new Error(`${key} must be true or false.`);
  }
  if (def.type === 'string') {
    const s = String(raw).trim();
    if (!s) throw new Error(`${key} cannot be empty.`);
    return s;
  }
  return raw;
}

// ── Cache ───────────────────────────────────────────────────────────────────
let cache = null; // { values, at }

function invalidateSettingsCache() {
  cache = null;
}

/**
 * All settings, defaults overlaid with whatever the database holds. Never
 * throws: on any error it logs once and returns the defaults, so pricing and
 * booking rules keep working while the database or migration is unavailable.
 */
async function getSettings({ force = false } = {}) {
  const now = Date.now();
  if (!force && cache && now - cache.at < CACHE_TTL_MS) return cache.values;

  const values = defaultValues();
  try {
    const { data, error } = await supabaseAdmin.from(TABLE).select('key, value');
    if (error) throw error;
    for (const row of data || []) {
      // Ignore keys this build does not know about, so a stale row can never
      // leak into a response or override behaviour.
      if (!Object.prototype.hasOwnProperty.call(DEFAULTS, row.key)) continue;
      try {
        values[row.key] = coerceValue(row.key, row.value);
      } catch (e) {
        console.warn(`Settings: ignoring ${row.key} — ${e.message}`);
      }
    }
  } catch (e) {
    console.warn('Settings: using code defaults —', e.message);
  }

  cache = { values, at: now };
  return values;
}

/** A single setting. */
async function getSetting(key) {
  const values = await getSettings();
  return values[key];
}

/**
 * Every setting with its metadata, for the admin screen. Shows the effective
 * value (database or default) plus whether the database has overridden it.
 */
async function getSettingsDetailed() {
  const effective = await getSettings();
  const rows = new Map();
  try {
    const { data, error } = await supabaseAdmin
      .from(TABLE).select('key, updated_at, updated_by');
    if (error) throw error;
    for (const row of data || []) rows.set(row.key, row);
  } catch (e) {
    console.warn('Settings: could not load admin details —', e.message);
  }

  return Object.entries(DEFAULTS).map(([key, def]) => {
    const row = rows.get(key);
    return {
      key,
      value: effective[key],
      default: def.value,
      type: def.type,
      label: row?.label || def.label,
      min: def.min ?? null,
      max: def.max ?? null,
      overridden: !!row,
      updated_at: row?.updated_at || null,
      updated_by: row?.updated_by || null,
    };
  });
}

/**
 * Change one setting. Throws on an unknown key or an invalid value; the caller
 * turns that into a 400.
 */
async function setSetting(key, raw, userId = null) {
  const def = DEFAULTS[key];
  if (!def) throw new Error(`Unknown setting: ${key}`);
  const value = coerceValue(key, raw);

  const { error } = await supabaseAdmin.from(TABLE).upsert(
    {
      key,
      value,
      value_type: def.type,
      label: def.label,
      updated_at: new Date().toISOString(),
      updated_by: userId,
    },
    { onConflict: 'key' },
  );
  if (error) throw error;

  // The next read must see the new value, not the cached one.
  invalidateSettingsCache();
  return value;
}

module.exports = {
  DEFAULTS,
  TABLE,
  CACHE_TTL_MS,
  defaultValues,
  coerceValue,
  getSettings,
  getSetting,
  getSettingsDetailed,
  setSetting,
  invalidateSettingsCache,
};
