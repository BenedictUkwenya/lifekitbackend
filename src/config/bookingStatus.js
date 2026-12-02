// src/config/bookingStatus.js
//
// The one booking vocabulary, as agreed with Grace in the brief (task 3):
//
//   requested             customer booked, waiting for the provider to answer
//   booked                provider accepted; service is still ahead
//   awaiting_confirmation service time has passed, waiting up to 48h for the
//                         customer to confirm or dispute
//   completed             confirmed by both sides, or 48h passed quietly
//   cancelled             cancelled in time (or by the provider)
//   late_cancelled        cancelled inside the free-cancellation window
//   disputed              open dispute; money stays held
//   refunded              money returned in full
//   paid_out              provider has received their share
//
// `requested` is the one addition to Grace's table: the app still lets a
// provider accept or decline a new booking, and the brief's table assumes the
// booking is already paid for. Without it the provider's queue could not tell
// an unanswered booking from an accepted one.
//
// These values are stored in public.bookings.status and compared in the
// backend, the app and both web apps. Add a status here first, then migrate.
const BOOKING_STATUS = Object.freeze({
  REQUESTED: 'requested',
  BOOKED: 'booked',
  AWAITING_CONFIRMATION: 'awaiting_confirmation',
  DISPUTED: 'disputed',
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
  LATE_CANCELLED: 'late_cancelled',
  REFUNDED: 'refunded',
  PAID_OUT: 'paid_out',
});

const ALL_BOOKING_STATUSES = Object.freeze(Object.values(BOOKING_STATUS));

/** Statuses where the booking is still live (not finished, not refunded). */
const OPEN_BOOKING_STATUSES = Object.freeze([
  BOOKING_STATUS.REQUESTED,
  BOOKING_STATUS.BOOKED,
  BOOKING_STATUS.AWAITING_CONFIRMATION,
  BOOKING_STATUS.DISPUTED,
]);

/** Statuses that end the booking. */
const CLOSED_BOOKING_STATUSES = Object.freeze([
  BOOKING_STATUS.COMPLETED,
  BOOKING_STATUS.CANCELLED,
  BOOKING_STATUS.LATE_CANCELLED,
  BOOKING_STATUS.REFUNDED,
  BOOKING_STATUS.PAID_OUT,
]);

/** Values written by earlier releases, on their way to the vocabulary above. */
const LEGACY_STATUS_MAP = Object.freeze({
  pending: BOOKING_STATUS.REQUESTED,
  confirmed: BOOKING_STATUS.BOOKED,
  accepted: BOOKING_STATUS.BOOKED,
});

/** Canonical value for anything a row or an old client may still send. */
function normalizeBookingStatus(value) {
  const status = String(value ?? '').toLowerCase().trim();
  return LEGACY_STATUS_MAP[status] || status;
}

/** True when the booking still holds money / awaits an action. */
const isOpenStatus = (value) =>
  OPEN_BOOKING_STATUSES.includes(normalizeBookingStatus(value));

/** True when the booking has reached an end state. */
const isClosedStatus = (value) =>
  CLOSED_BOOKING_STATUSES.includes(normalizeBookingStatus(value));

module.exports = {
  BOOKING_STATUS,
  ALL_BOOKING_STATUSES,
  OPEN_BOOKING_STATUSES,
  CLOSED_BOOKING_STATUSES,
  LEGACY_STATUS_MAP,
  normalizeBookingStatus,
  isOpenStatus,
  isClosedStatus,
};
