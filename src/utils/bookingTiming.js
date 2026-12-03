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

module.exports = { hasStarted };
