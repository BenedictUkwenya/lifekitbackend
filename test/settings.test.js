// Run with: npm test
// Unit tests for the central settings service. No network: the Supabase client
// is stubbed, as in logic.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');

// Fake credentials before any module reads them (dotenv won't override).
process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';

const { supabaseAdmin } = require('../src/config/supabase');
const {
  DEFAULTS,
  defaultValues,
  coerceValue,
  getSettings,
  getSetting,
  setSetting,
  invalidateSettingsCache,
} = require('../src/config/settings');

/** Point the stub at a set of rows (or an error). */
function stubSettings(rows = [], error = null) {
  stubSettings.lastUpsert = null; // each stub starts clean
  supabaseAdmin.from = () => ({
    select: async () => ({ data: rows, error }),
    upsert: async (row) => {
      stubSettings.lastUpsert = row;
      return { error: null };
    },
  });
}

// ── Seeded values match the brief ───────────────────────────────────────────
test('defaults carry every number from the brief', () => {
  const v = defaultValues();
  assert.equal(v.currency, 'GEL');
  assert.equal(v.service_fee_percent, 5);
  assert.equal(v.booking_horizon_days, 25);
  assert.equal(v.free_cancellation_hours, 24);
  assert.equal(v.auto_complete_hours, 48);
  assert.equal(v.dispute_window_hours, 48);
  assert.equal(v.dispute_decision_working_days, 5);
  assert.equal(v.payout_delay_business_days, 1);
  assert.equal(v.preauth_validity_days, 30);
  assert.equal(v.preauth_alert_day, 27);
  assert.equal(v.provider_commission_percent, 0); // providers pay no commission at launch (brief v3, decided 12 Dec 2026)
  assert.equal(v.certificate_max_age_months, 3);
  assert.equal(v.certificate_renewal_months, 12);
  assert.equal(v.minimum_age, 18);
});

test('defaults carry the Flitt limits', () => {
  const v = defaultValues();
  assert.equal(v.flitt_max_single_payment_gel, 1500);
  assert.equal(v.flitt_daily_total_gel, 20000);
  assert.equal(v.flitt_card_daily_count, 5);
  assert.equal(v.flitt_card_daily_total_gel, 1500);
  assert.equal(v.flitt_card_monthly_count, 20);
  assert.equal(v.flitt_card_monthly_total_gel, 3000);
  assert.equal(v.flitt_international_monthly_total_gel, 10000);
  assert.equal(v.flitt_fee_domestic_percent, 2);
  assert.equal(v.flitt_fee_foreign_percent, 2.5);
});

test('every default has a type and a label', () => {
  for (const [key, def] of Object.entries(DEFAULTS)) {
    assert.ok(['number', 'string', 'boolean'].includes(def.type), `${key} has a type`);
    assert.ok(def.label, `${key} has a label`);
  }
});

// ── Validation ──────────────────────────────────────────────────────────────
test('numbers are coerced from strings and rejected when not numeric', () => {
  assert.equal(coerceValue('service_fee_percent', '7.5'), 7.5);
  assert.equal(coerceValue('booking_horizon_days', 30), 30);
  assert.throws(() => coerceValue('service_fee_percent', 'five'), /must be a number/);
  assert.throws(() => coerceValue('service_fee_percent', null), /needs a value/);
});

test('percentages and bounded values are range-checked', () => {
  assert.throws(() => coerceValue('service_fee_percent', 101), /cannot be above 100/);
  assert.throws(() => coerceValue('service_fee_percent', -1), /cannot be below 0/);
  assert.throws(() => coerceValue('provider_flag_max_rating', 6), /cannot be above 5/);
  // Flitt's hold is 30 days, so a longer validity is impossible.
  assert.throws(() => coerceValue('preauth_validity_days', 45), /cannot be above 30/);
});

test('unknown keys are refused', () => {
  assert.throws(() => coerceValue('made_up_setting', 1), /Unknown setting/);
});

test('the fee example from the brief computes correctly', () => {
  // 60 GEL service, 5% fee, 63.00 total, fee rounded to the tetri.
  const feePercent = coerceValue('service_fee_percent', 5);
  const price = 60;
  const fee = Math.round(price * (feePercent / 100) * 100) / 100;
  assert.equal(fee, 3);
  assert.equal(price + fee, 63);
});

// ── Reading ─────────────────────────────────────────────────────────────────
test('database values override defaults', async () => {
  invalidateSettingsCache();
  stubSettings([{ key: 'service_fee_percent', value: 8 }]);
  assert.equal(await getSetting('service_fee_percent'), 8);
  // Untouched keys keep their default.
  assert.equal(await getSetting('booking_horizon_days'), 25);
});

test('values are cached, so the table is not read on every request', async () => {
  invalidateSettingsCache();
  let reads = 0;
  supabaseAdmin.from = () => ({
    select: async () => {
      reads += 1;
      return { data: [{ key: 'minimum_age', value: 21 }], error: null };
    },
  });
  assert.equal(await getSetting('minimum_age'), 21);
  assert.equal(await getSetting('minimum_age'), 21);
  assert.equal(reads, 1);
});

test('a broken table falls back to defaults instead of throwing', async () => {
  invalidateSettingsCache();
  stubSettings([], { message: 'relation does not exist' });
  const settings = await getSettings();
  assert.equal(settings.service_fee_percent, 5);
  assert.equal(settings.currency, 'GEL');
});

test('an invalid stored value keeps the default and does not poison the others', async () => {
  invalidateSettingsCache();
  stubSettings([
    { key: 'service_fee_percent', value: 'not a number' },
    { key: 'booking_horizon_days', value: 30 },
  ]);
  const settings = await getSettings();
  assert.equal(settings.service_fee_percent, 5); // default kept
  assert.equal(settings.booking_horizon_days, 30); // valid override applied
});

test('unknown rows in the table are not exposed', async () => {
  invalidateSettingsCache();
  stubSettings([{ key: 'internal_secret', value: 'x' }]);
  const settings = await getSettings();
  assert.equal(settings.internal_secret, undefined);
});

// ── Writing ─────────────────────────────────────────────────────────────────
test('saving a setting validates it and clears the cache', async () => {
  invalidateSettingsCache();
  stubSettings([]);
  assert.equal(await getSetting('service_fee_percent'), 5); // cached default

  const saved = await setSetting('service_fee_percent', '6', 'user-1');
  assert.equal(saved, 6);
  assert.equal(stubSettings.lastUpsert.key, 'service_fee_percent');
  assert.equal(stubSettings.lastUpsert.value, 6);
  assert.equal(stubSettings.lastUpsert.updated_by, 'user-1');

  // Next read comes from the table, not the cache.
  stubSettings([{ key: 'service_fee_percent', value: 6 }]);
  assert.equal(await getSetting('service_fee_percent'), 6);
});

test('saving an invalid value throws before touching the database', async () => {
  invalidateSettingsCache();
  stubSettings([]);
  await assert.rejects(() => setSetting('service_fee_percent', 500), /cannot be above 100/);
  await assert.rejects(() => setSetting('nope', 1), /Unknown setting/);
  assert.equal(stubSettings.lastUpsert, null); // no write attempted
});
