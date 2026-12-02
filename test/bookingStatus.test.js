// Run with: npm test
// Unit tests for the canonical booking vocabulary. No network.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  BOOKING_STATUS,
  ALL_BOOKING_STATUSES,
  OPEN_BOOKING_STATUSES,
  CLOSED_BOOKING_STATUSES,
  normalizeBookingStatus,
  isOpenStatus,
  isClosedStatus,
} = require('../src/config/bookingStatus');

test('the vocabulary matches the brief, plus the app\'s request step', () => {
  assert.deepEqual([...ALL_BOOKING_STATUSES].sort(), [
    'awaiting_confirmation',
    'booked',
    'cancelled',
    'completed',
    'disputed',
    'late_cancelled',
    'paid_out',
    'refunded',
    'requested',
  ]);
});

test('no status is both open and closed, and there are no duplicates', () => {
  assert.equal(new Set(ALL_BOOKING_STATUSES).size, ALL_BOOKING_STATUSES.length);
  const both = OPEN_BOOKING_STATUSES.filter((s) => CLOSED_BOOKING_STATUSES.includes(s));
  assert.deepEqual(both, []);
  assert.equal(
    OPEN_BOOKING_STATUSES.length + CLOSED_BOOKING_STATUSES.length,
    ALL_BOOKING_STATUSES.length,
  );
});

test('legacy values from earlier releases are still understood', () => {
  assert.equal(normalizeBookingStatus('pending'), BOOKING_STATUS.REQUESTED);
  assert.equal(normalizeBookingStatus('CONFIRMED'), BOOKING_STATUS.BOOKED);
  assert.equal(normalizeBookingStatus(' accepted '), BOOKING_STATUS.BOOKED);
  assert.equal(normalizeBookingStatus('completed'), BOOKING_STATUS.COMPLETED);
  assert.equal(normalizeBookingStatus(''), '');
  assert.equal(normalizeBookingStatus(null), '');
});

test('open and closed helpers normalize before answering', () => {
  assert.equal(isOpenStatus('pending'), true);
  assert.equal(isOpenStatus('awaiting_confirmation'), true);
  assert.equal(isOpenStatus('disputed'), true);
  assert.equal(isClosedStatus('confirmed'), false);
  assert.equal(isClosedStatus('paid_out'), true);
  assert.equal(isClosedStatus('late_cancelled'), true);
  assert.equal(isOpenStatus(undefined), false);
});

test('the migration accepts every status the code can write', () => {
  const sql = fs.readFileSync(
    path.join(__dirname, '..', 'migrations', '20261204_booking_status_vocabulary.sql'),
    'utf8',
  );
  for (const status of ALL_BOOKING_STATUSES) {
    assert.ok(
      sql.includes(`'${status}'`),
      `migration is missing the '${status}' value`,
    );
  }
});
