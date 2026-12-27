// Run with: npm test
// Unit tests for the customer fee and the booking horizon. No network: the
// Supabase client is stubbed, as in settings.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');

// Fake credentials before any module reads them (dotenv won't override).
process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';

const { supabaseAdmin } = require('../src/config/supabase');
const { invalidateSettingsCache } = require('../src/config/settings');
const {
  roundTetri,
  computeServiceFee,
  priceBooking,
  chargedAmount,
} = require('../src/services/pricing');
const {
  isWithinBookingHorizon,
  bookingHorizonEnd,
  isValidServiceTotal,
} = require('../src/routes/bookingRoutes');

/** Serve these settings rows to the next read, and drop any cached values. */
function stubSettings(rows = []) {
  supabaseAdmin.from = () => ({
    select: async () => ({ data: rows, error: null }),
  });
  invalidateSettingsCache();
}

// ── Fee maths ────────────────────────────────────────────────────────────────
test('fee: the brief\'s example — 60 GEL at 5% is 3.00, total 63.00', async () => {
  stubSettings([{ key: 'service_fee_percent', value: 5 }]);
  const quote = await priceBooking(60);
  assert.equal(quote.service_price, 60);
  assert.equal(quote.service_fee, 3);
  assert.equal(quote.total_amount, 63);
  assert.equal(quote.currency, 'GEL');
});

test('fee: defaults to 5% when the settings table has no row', async () => {
  stubSettings([]);
  const quote = await priceBooking(60);
  assert.equal(quote.service_fee, 3);
  assert.equal(quote.total_amount, 63);
});

test('fee: an admin change takes effect on the next quote', async () => {
  stubSettings([{ key: 'service_fee_percent', value: 10 }]);
  const quote = await priceBooking(60);
  assert.equal(quote.service_fee, 6);
  assert.equal(quote.total_amount, 66);
});

test('fee: 0% launch commission means no customer fee', async () => {
  stubSettings([{ key: 'service_fee_percent', value: 0 }]);
  assert.equal(computeServiceFee(60, 0), 0);
});

test('fee: rounds to the nearest tetri', () => {
  assert.equal(computeServiceFee(33.33, 5), 1.67); // 1.6665
  assert.equal(computeServiceFee(12.99, 5), 0.65); // 0.6495
  assert.equal(computeServiceFee(0.1, 5), 0.01); // half a tetri rounds up
  assert.equal(computeServiceFee(19.99, 5), 1); // 0.9995
});

test('fee: a free swap costs nothing', () => {
  assert.equal(computeServiceFee(0, 5), 0);
  assert.equal(computeServiceFee(null, 5), 0);
  assert.equal(computeServiceFee(-20, 5), 0);
});

test('rounding: keeps two decimals and handles negatives', () => {
  assert.equal(roundTetri(1.006), 1.01);
  assert.equal(roundTetri('63'), 63);
  assert.equal(roundTetri(-1.006), -1.01);
  assert.equal(roundTetri('nonsense'), 0);
});

// ── What the customer paid ───────────────────────────────────────────────────
test('charged amount: prefers total_amount, falls back for old bookings', () => {
  assert.equal(chargedAmount({ total_amount: 63, total_price: 60 }), 63);
  assert.equal(chargedAmount({ total_amount: null, total_price: 60 }), 60);
  assert.equal(chargedAmount({ total_price: '60.00' }), 60);
  assert.equal(chargedAmount(null), 0);
  assert.equal(chargedAmount({ total_price: 0 }), 0);
});

// ── Booking horizon ──────────────────────────────────────────────────────────
const NOW = new Date('2026-12-02T10:00:00.000Z');

test('horizon: ends at the end of the 25th day ahead', () => {
  assert.equal(
    bookingHorizonEnd(NOW, 25).toISOString(),
    '2026-12-27T23:59:59.999Z',
  );
});

test('horizon: accepts today and the last bookable day', () => {
  assert.equal(isWithinBookingHorizon('2026-12-02T18:00:00.000Z', NOW, 25), true);
  assert.equal(isWithinBookingHorizon('2026-12-27T20:00:00.000Z', NOW, 25), true);
});

test('horizon: rejects the day after the horizon, the past and junk', () => {
  assert.equal(isWithinBookingHorizon('2026-12-28T00:00:00.000Z', NOW, 25), false);
  assert.equal(isWithinBookingHorizon('2026-12-01T09:00:00.000Z', NOW, 25), false);
  assert.equal(isWithinBookingHorizon('not a date', NOW, 25), false);
});

test('horizon: a slow checkout still accepts "now"', () => {
  const justNow = new Date(NOW.getTime() - 2 * 60 * 1000).toISOString();
  assert.equal(isWithinBookingHorizon(justNow, NOW, 25), true);
  // 02:00 in Tbilisi on 3 Dec (22:00 UTC on the 2nd): 28 Dec is day 25 there.
  assert.equal(isWithinBookingHorizon('2026-12-28T14:00:00.000Z', new Date('2026-12-02T22:00:00.000Z'), 25), true);
});

test('price validation still guards the fee base', () => {
  assert.equal(isValidServiceTotal({ price: 60 }, 60), true);
  assert.equal(isValidServiceTotal({ price: 60 }, 63), false);
});
