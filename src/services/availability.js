// src/services/availability.js — when a provider is already taken.
//
// Hourly services block only the booked hours; everything else blocks the
// provider's whole day. Days and hours are the Tbilisi clock (UTC+4, no
// daylight saving), which is what the app's calendar shows.
const { BOOKING_STATUS } = require('../config/bookingStatus');

const HOUR_MS = 60 * 60 * 1000;
const TBILISI_OFFSET_MS = 4 * HOUR_MS;
const MAX_HOURS = 24;

const BLOCKING_STATUSES = [BOOKING_STATUS.REQUESTED, BOOKING_STATUS.BOOKED, BOOKING_STATUS.AWAITING_CONFIRMATION];

const tbilisiIso = (ms) => new Date(ms + TBILISI_OFFSET_MS).toISOString();
const tbilisiDay = (ms) => tbilisiIso(ms).slice(0, 10);
const tbilisiHm = (ms) => tbilisiIso(ms).slice(11, 16);

/**
 * { pricing_type, duration_hours } to store on a booking. The hours come from
 * the validated price, never from the client. A listing with several priced
 * services doesn't say how many hours were picked, so it takes the fewest
 * hours that price can mean.
 */
function bookingDuration(service, price) {
  if (service?.pricing_type !== 'hourly') return { pricing_type: 'fixed', duration_hours: 1 };
  const optionPrices = (Array.isArray(service.service_options) ? service.service_options : [])
    .map((o) => Number(o?.price)).filter((p) => p > 0);
  const rate = optionPrices.length ? Math.max(...optionPrices) : Number(service.price);
  const hours = rate > 0 ? Math.ceil(Number(price) / rate - 1e-6) : 1;
  return { pricing_type: 'hourly', duration_hours: Math.min(MAX_HOURS, Math.max(1, hours || 1)) };
}

function span(booking) {
  const start = new Date(booking.scheduled_time).getTime();
  const hours = booking.pricing_type === 'hourly' ? Number(booking.duration_hours) || 1 : 1;
  return { start, end: start + hours * HOUR_MS };
}

/** What the calendar greys out for one booking (two parts if it passes midnight). */
function blockedSlots(booking) {
  const { start, end } = span(booking);
  if (!Number.isFinite(start)) return [];
  if (booking.pricing_type !== 'hourly') return [{ day: tbilisiDay(start), blocked: true }];
  const slots = [];
  let from = start;
  while (from < end) {
    const day = tbilisiDay(from);
    const midnight = Date.parse(`${day}T00:00:00Z`) - TBILISI_OFFSET_MS + 24 * HOUR_MS;
    const to = Math.min(end, midnight);
    slots.push({
      day,
      start_time: tbilisiHm(from),
      end_time: to === midnight ? '24:00' : tbilisiHm(to),
      blocked: false,
    });
    from = to;
  }
  return slots;
}

/** Whether `wanted` can't happen because of `existing`. */
function clashes(wanted, existing) {
  const a = span(wanted);
  const b = span(existing);
  if (![a.start, b.start].every(Number.isFinite)) return false;
  if (existing.pricing_type !== 'hourly') {
    // Whole day taken: any part of the wanted time on that day clashes.
    const day = tbilisiDay(b.start);
    return tbilisiDay(a.start) === day || tbilisiDay(a.end - 1) === day;
  }
  return a.start < b.end && b.start < a.end;
}

/**
 * True when somebody else already holds this time with the provider. The same
 * customer's own bookings don't count (two services on one day is normal),
 * except the very same service and time: that is a double tap.
 */
async function isSlotTaken(db, { providerId, clientId, serviceId = null, wanted, ignoreId = null }) {
  const at = new Date(wanted.scheduled_time).getTime();
  const { data, error } = await db
    .from('bookings')
    .select('id, client_id, service_id, scheduled_time, pricing_type, duration_hours')
    .eq('provider_id', providerId)
    .in('status', BLOCKING_STATUSES)
    .gte('scheduled_time', new Date(at - 2 * 24 * HOUR_MS).toISOString())
    .lte('scheduled_time', new Date(at + 2 * 24 * HOUR_MS).toISOString());
  if (error) throw error;
  return (data || []).some((b) => {
    if (b.id === ignoreId) return false;
    if (b.client_id !== clientId) return clashes(wanted, b);
    return !!serviceId && b.service_id === serviceId && new Date(b.scheduled_time).getTime() === at;
  });
}

const SLOT_TAKEN = {
  error: 'This time has just been taken. Please choose another time.',
  code: 'slot_taken',
};

module.exports = { BLOCKING_STATUSES, SLOT_TAKEN, bookingDuration, blockedSlots, clashes, isSlotTaken, tbilisiDay };
