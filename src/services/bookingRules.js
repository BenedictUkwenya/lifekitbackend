// src/services/bookingRules.js
//
// Brief task 4 (cancellations, disputes) and task 12 (partial refunds) as pure
// functions: no database, no clock of their own. Routes pass in the booking,
// "now" and the settings, then act on the answer. Keeping the decisions here
// means the money rules can be unit-tested without Supabase.
const { BOOKING_STATUS: S, normalizeBookingStatus } = require('../config/bookingStatus');
const { roundTetri } = require('./pricing');

const HOUR = 60 * 60 * 1000;

/** What happens to the customer's money. */
const PAYMENT_ACTION = {
  NONE: 'none',
  RELEASE: 'release', // drop the hold / refund in full, including the fee
  CAPTURE: 'capture', // take the full amount
  PARTIAL: 'partial', // take part, release the rest (task 12)
};

const DISPUTE_REASONS = ['not_provided', 'not_as_described', 'other'];
// What a provider can report: the customer never came.
const PROVIDER_DISPUTE_REASONS = ['client_no_show'];

class RuleError extends Error {
  constructor(message, code, status = 409) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function serviceTime(booking) {
  const t = new Date(booking?.scheduled_time).getTime();
  return Number.isFinite(t) ? t : NaN;
}

/**
 * The result of a cancellation by `actor` ('client' | 'provider').
 *
 * - Client, before the provider answered: cancelled, hold released.
 * - Client, booked, >= free_cancellation_hours before: cancelled, released.
 * - Client, booked, less than that: late_cancelled, full capture, provider
 *   paid as normal.
 * - Provider, any time before the service: cancelled, full refund incl. fee.
 * - Once the service time has passed, nobody cancels: the customer confirms
 *   or reports a problem instead.
 */
function cancellationOutcome(booking, actor, now, settings) {
  const status = normalizeBookingStatus(booking?.status);
  const at = serviceTime(booking);
  const nowMs = new Date(now).getTime();

  if (![S.REQUESTED, S.BOOKED].includes(status)) {
    throw new RuleError(`This booking is already ${status}.`, 'not_cancellable');
  }
  if (status === S.BOOKED && Number.isFinite(at) && nowMs >= at) {
    throw new RuleError(
      'The booking time has passed. Confirm the service or report a problem instead.',
      'service_time_passed'
    );
  }

  if (actor === 'provider' || status === S.REQUESTED) {
    return { status: S.CANCELLED, action: PAYMENT_ACTION.RELEASE, late: false, hoursBefore: hoursUntil(at, nowMs) };
  }
  if (actor !== 'client') throw new RuleError('Unknown actor.', 'bad_actor', 400);

  const hoursBefore = hoursUntil(at, nowMs);
  const freeHours = Number(settings?.free_cancellation_hours ?? 24);
  const late = Number.isFinite(hoursBefore) && hoursBefore < freeHours;
  return late
    ? { status: S.LATE_CANCELLED, action: PAYMENT_ACTION.CAPTURE, late: true, hoursBefore }
    : { status: S.CANCELLED, action: PAYMENT_ACTION.RELEASE, late: false, hoursBefore };
}

function hoursUntil(at, nowMs) {
  return Number.isFinite(at) ? (at - nowMs) / HOUR : NaN;
}

/**
 * Whether the customer can still "Report a problem": from the booking time
 * until dispute_window_hours after it, on a booked / awaiting booking.
 */
function disputeWindow(booking, now, settings) {
  const status = normalizeBookingStatus(booking?.status);
  const at = serviceTime(booking);
  const nowMs = new Date(now).getTime();
  const hours = Number(settings?.dispute_window_hours ?? 48);
  const closesAt = Number.isFinite(at) ? new Date(at + hours * HOUR) : null;

  let open = [S.BOOKED, S.AWAITING_CONFIRMATION].includes(status) && Number.isFinite(at);
  let reason = open ? null : 'status';
  if (open && nowMs < at) { open = false; reason = 'too_early'; }
  if (open && nowMs > closesAt.getTime()) { open = false; reason = 'window_closed'; }
  return { open, reason, closesAt };
}

/**
 * Task 12. The admin enters how much the customer gets back (any amount up to
 * what they were charged). The part that goes ahead is captured; the 5% fee is
 * recalculated on it, so the customer also gets back the fee on the refunded
 * part. The provider's share is the price inside the captured amount.
 */
function partialRefundSplit(booking, refundAmount, feePercent) {
  // Card bookings: only the booking fee was held, so the split is all fee.
  const feeOnly = booking?.payment_method === 'card';
  const charged = feeOnly
    ? roundTetri(Number(booking?.service_fee || 0) + Number(booking?.bank_fee || 0))
    : roundTetri(Number(booking?.total_amount ?? booking?.total_price));
  const refund = roundTetri(refundAmount);
  if (!Number.isFinite(charged) || charged <= 0) {
    throw new RuleError('This booking has no amount to split.', 'nothing_to_split', 400);
  }
  if (!Number.isFinite(refund) || refund <= 0 || refund >= charged) {
    throw new RuleError(
      `The refund must be more than 0 and less than ${charged.toFixed(2)}. Use a full refund or full payment instead.`,
      'bad_refund_amount',
      400
    );
  }
  const capture = roundTetri(charged - refund);
  const pct = Number(feePercent) > 0 ? Number(feePercent) : 0;
  // Bookings made before the fee existed have total_amount == total_price.
  const hadFee = Number(booking?.service_fee) > 0 || Number(booking?.total_amount) > Number(booking?.total_price);
  const servicePrice = feeOnly ? 0 : hadFee && pct > 0 ? roundTetri(capture / (1 + pct / 100)) : capture;
  return {
    refund_amount: refund,
    captured_amount: capture,
    captured_service_price: servicePrice,
    captured_service_fee: roundTetri(capture - servicePrice),
  };
}

/** Whole Mon–Fri days between two instants (the dispute "days open" counter). */
function workingDaysBetween(from, to) {
  const start = new Date(from);
  const end = new Date(to);
  if (!(start < end)) return 0;
  let days = 0;
  const d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
  const last = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()));
  while (d < last) {
    d.setUTCDate(d.getUTCDate() + 1);
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) days++;
  }
  return days;
}

module.exports = {
  PAYMENT_ACTION,
  DISPUTE_REASONS,
  PROVIDER_DISPUTE_REASONS,
  RuleError,
  cancellationOutcome,
  disputeWindow,
  partialRefundSplit,
  workingDaysBetween,
};
