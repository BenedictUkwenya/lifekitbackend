const { BOOKING_STATUS, normalizeBookingStatus } = require('../config/bookingStatus');

/**
 * Whether a booking's service time has arrived. Completion can't be
 * confirmed before then (it used to be possible the day before).
 * A missing or unreadable time doesn't block anything.
 */
function hasStarted(booking, now = new Date()) {
  const t = Date.parse(booking?.scheduled_time ?? '');
  if (Number.isNaN(t)) return true;
  return t <= now.getTime();
}

/**
 * Accepted, and long enough past its start that it should have been marked
 * done. The service itself takes time, so the start alone is not overdue.
 */
function isOverdue(booking, now = new Date(), graceHours = 3) {
  if (normalizeBookingStatus(booking?.status) !== BOOKING_STATUS.BOOKED || !booking?.scheduled_time) return false;
  const start = new Date(booking.scheduled_time).getTime();
  if (Number.isNaN(start)) return false;
  return new Date(now).getTime() - start > Number(graceHours) * 60 * 60 * 1000;
}

module.exports = { hasStarted, isOverdue };
