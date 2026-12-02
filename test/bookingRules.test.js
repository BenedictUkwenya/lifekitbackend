process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PAYMENT_ACTION,
  RuleError,
  cancellationOutcome,
  disputeWindow,
  partialRefundSplit,
  workingDaysBetween,
} = require('../src/services/bookingRules');
const { amountsFor } = require('../src/services/paymentGateway');

const settings = { free_cancellation_hours: 24, dispute_window_hours: 48 };
const now = new Date('2026-12-10T12:00:00Z');
const inHours = (h) => new Date(now.getTime() + h * 3600e3).toISOString();
const booking = (status, h, extra = {}) => ({ id: 'b1', status, scheduled_time: inHours(h), total_price: 60, service_fee: 3, total_amount: 63, ...extra });

test('client cancels 24h or more before: cancelled, hold released', () => {
  const o = cancellationOutcome(booking('booked', 24), 'client', now, settings);
  assert.equal(o.status, 'cancelled');
  assert.equal(o.action, PAYMENT_ACTION.RELEASE);
  assert.equal(o.late, false);
});

test('client cancels less than 24h before: late_cancelled, full capture', () => {
  const o = cancellationOutcome(booking('booked', 23.9), 'client', now, settings);
  assert.equal(o.status, 'late_cancelled');
  assert.equal(o.action, PAYMENT_ACTION.CAPTURE);
  assert.equal(o.late, true);
});

test('client cancelling an unanswered request is always free', () => {
  const o = cancellationOutcome(booking('requested', 1), 'client', now, settings);
  assert.equal(o.status, 'cancelled');
  assert.equal(o.action, PAYMENT_ACTION.RELEASE);
});

test('legacy statuses are understood', () => {
  assert.equal(cancellationOutcome(booking('confirmed', 2), 'client', now, settings).status, 'late_cancelled');
  assert.equal(cancellationOutcome(booking('pending', 2), 'client', now, settings).status, 'cancelled');
});

test('provider cancels at any time before: full release', () => {
  const o = cancellationOutcome(booking('booked', 1), 'provider', now, settings);
  assert.equal(o.status, 'cancelled');
  assert.equal(o.action, PAYMENT_ACTION.RELEASE);
});

test('nobody cancels after the booking time or a closed booking', () => {
  assert.throws(() => cancellationOutcome(booking('booked', -1), 'client', now, settings), RuleError);
  assert.throws(() => cancellationOutcome(booking('completed', 30), 'client', now, settings), RuleError);
  assert.throws(() => cancellationOutcome(booking('disputed', -5), 'provider', now, settings), RuleError);
});

test('free-cancellation hours come from settings', () => {
  const o = cancellationOutcome(booking('booked', 30), 'client', now, { free_cancellation_hours: 48 });
  assert.equal(o.status, 'late_cancelled');
});

test('dispute window: from the booking time until 48h after', () => {
  assert.equal(disputeWindow(booking('booked', 2), now, settings).reason, 'too_early');
  assert.equal(disputeWindow(booking('booked', -1), now, settings).open, true);
  assert.equal(disputeWindow(booking('awaiting_confirmation', -47.9), now, settings).open, true);
  assert.equal(disputeWindow(booking('awaiting_confirmation', -48.1), now, settings).reason, 'window_closed');
  assert.equal(disputeWindow(booking('completed', -1), now, settings).open, false);
  assert.equal(disputeWindow(booking('disputed', -1), now, settings).open, false);
});

test('partial refund recalculates the fee on the part that goes ahead', () => {
  // 63 charged (60 + 3). Customer gets 21 back -> 42 captured = 40 price + 2 fee.
  const s = partialRefundSplit(booking('disputed', -5), 21, 5);
  assert.deepEqual(s, { refund_amount: 21, captured_amount: 42, captured_service_price: 40, captured_service_fee: 2 });
});

test('partial refund on a pre-fee booking keeps it all as price', () => {
  const s = partialRefundSplit({ total_price: 50, total_amount: 50, service_fee: 0 }, 20, 5);
  assert.equal(s.captured_service_price, 30);
  assert.equal(s.captured_service_fee, 0);
});

test('partial refund must be strictly between 0 and the charge', () => {
  const b = booking('disputed', -5);
  assert.throws(() => partialRefundSplit(b, 0, 5), RuleError);
  assert.throws(() => partialRefundSplit(b, 63, 5), RuleError);
  assert.throws(() => partialRefundSplit(b, 'abc', 5), RuleError);
});

test('every full refund includes the service fee', () => {
  assert.deepEqual(amountsFor(booking('disputed', -5), PAYMENT_ACTION.RELEASE), { captured_amount: 0, refunded_amount: 63 });
  assert.deepEqual(amountsFor(booking('disputed', -5), PAYMENT_ACTION.CAPTURE), { captured_amount: 63, refunded_amount: 0 });
});

test('working days skip weekends', () => {
  // Fri 2026-12-11 -> Mon 2026-12-14 is 1 working day; -> Fri 18th is 5.
  assert.equal(workingDaysBetween('2026-12-11T09:00:00Z', '2026-12-14T09:00:00Z'), 1);
  assert.equal(workingDaysBetween('2026-12-11T09:00:00Z', '2026-12-18T09:00:00Z'), 5);
  assert.equal(workingDaysBetween('2026-12-11T09:00:00Z', '2026-12-11T18:00:00Z'), 0);
});
