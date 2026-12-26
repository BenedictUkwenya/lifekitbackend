// src/services/swaps.js
//
// Skill Swap v2 rules, kept free of Express so they can be tested.
// A swap has two halves:
//   proposer half: the proposer gives proposer_service to the target
//   target half:   the target gives target_service to the proposer
// While pending, the person whose turn it is (turn_user_id) can accept,
// counter or decline. Either person can cancel until one of the sessions has
// happened; after that a problem is reported on the session instead.
//
// Lifecycle: pending → accepted → completed (both sessions done)
//                               → partial   (one done, the other cancelled)
//                               → cancelled (neither happened)
//            pending → declined | cancelled | expired (no answer in time, or
//                                                      the session time passed)

const PLACE_TYPES = ['provider', 'client', 'online', 'meet'];

// Fields a counter may change. Services are checked for ownership separately.
const HALF_FIELDS = [
  'proposer_time', 'proposer_place_type', 'proposer_place', 'proposer_minutes',
  'target_time', 'target_place_type', 'target_place', 'target_minutes',
];
const COUNTER_FIELDS = ['proposer_service_id', 'target_service_id', ...HALF_FIELDS];

class SwapError extends Error {
  constructor(message, code, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** Clean one half's fields from a request body. Unknown/empty values are dropped. */
function cleanTerms(body = {}, { now = new Date() } = {}) {
  const out = {};
  for (const side of ['proposer', 'target']) {
    const time = body[`${side}_time`];
    if (time !== undefined && time !== null && time !== '') {
      const d = new Date(time);
      if (Number.isNaN(d.getTime())) throw new SwapError('Please pick a valid date and time.', 'bad_time');
      if (d.getTime() < now.getTime() - 5 * 60 * 1000) throw new SwapError('Please pick a time in the future.', 'time_in_past');
      out[`${side}_time`] = d.toISOString();
    }
    const type = body[`${side}_place_type`];
    if (type !== undefined && type !== null && type !== '') {
      if (!PLACE_TYPES.includes(type)) throw new SwapError('Unknown place type.', 'bad_place');
      out[`${side}_place_type`] = type;
    }
    const place = body[`${side}_place`];
    if (place !== undefined && place !== null) {
      out[`${side}_place`] = String(place).trim().slice(0, 200) || null;
    }
    const mins = body[`${side}_minutes`];
    if (mins !== undefined && mins !== null && mins !== '') {
      const n = Math.round(Number(mins));
      if (!Number.isFinite(n) || n < 15 || n > 12 * 60) throw new SwapError('Length must be between 15 minutes and 12 hours.', 'bad_minutes');
      out[`${side}_minutes`] = n;
    }
  }
  for (const k of ['proposer_service_id', 'target_service_id']) {
    if (body[k]) out[k] = String(body[k]);
  }
  return out;
}

/** What actually changes between the current swap and the proposed terms. */
function diffTerms(swap, terms) {
  const changes = {};
  for (const k of COUNTER_FIELDS) {
    if (!(k in terms)) continue;
    const before = swap[k] ?? null;
    const after = terms[k] ?? null;
    const same = k.endsWith('_time') && before && after
      ? new Date(before).getTime() === new Date(after).getTime()
      : String(before) === String(after);
    if (!same) changes[k] = { from: before, to: after };
  }
  return changes;
}

function roleOf(swap, userId) {
  if (swap.proposer_id === userId) return 'proposer';
  if (swap.target_user_id === userId) return 'target';
  return null;
}

function otherUserId(swap, userId) {
  return swap.proposer_id === userId ? swap.target_user_id : swap.proposer_id;
}

/** Whose move it is; old rows without turn_user_id wait on the target. */
function turnOf(swap) {
  return swap.turn_user_id || swap.target_user_id;
}

function assertCanRespond(swap, userId, now = new Date()) {
  if (!roleOf(swap, userId)) throw new SwapError('Swap not found.', 'not_found', 404);
  if (swap.status !== 'pending') throw new SwapError(`This swap is already ${swap.status}.`, 'not_pending', 409);
  if (isExpired(swap, now)) throw new SwapError('This offer has expired.', 'expired', 409);
  if (turnOf(swap) !== userId) throw new SwapError('Waiting for the other person to answer.', 'not_your_turn', 409);
}

/** The earliest proposed session time of a swap, in ms (or NaN). */
function firstSessionAt(swap) {
  const times = [swap.proposer_time, swap.target_time, swap.scheduled_time]
    .map((t) => Date.parse(t || '')).filter(Number.isFinite);
  return times.length ? Math.min(...times) : NaN;
}

/**
 * A pending offer is over when its answer window ran out (expires_at; older
 * rows without one count from their last change) or a session time passed.
 */
function isExpired(swap, now = new Date(), settings = {}) {
  if (swap?.status !== 'pending') return false;
  const nowMs = new Date(now).getTime();
  const expires = Date.parse(swap.expires_at || '');
  if (Number.isFinite(expires)) {
    if (expires < nowMs) return true;
  } else {
    const since = Date.parse(swap.updated_at || swap.created_at || '');
    const hours = Number(settings?.swap_offer_expiry_hours ?? 72);
    if (Number.isFinite(since) && since + hours * 3600 * 1000 < nowMs) return true;
  }
  const first = firstSessionAt(swap);
  return Number.isFinite(first) && first < nowMs;
}

function expiryFrom(now, settings) {
  const hours = Number(settings?.swap_offer_expiry_hours ?? 72);
  return new Date(new Date(now).getTime() + hours * 3600 * 1000).toISOString();
}

/** Human place text stored on each half's booking. */
function placeLabel(type, place, { providerName, clientName } = {}) {
  const extra = place ? ` · ${place}` : '';
  switch (type) {
    case 'provider': return `At ${providerName || 'the Helper'}'s place${extra}`;
    case 'client': return `At ${clientName || 'the client'}'s place${extra}`;
    case 'online': return `Online${extra}`;
    case 'meet': return place ? `Meet at ${place}` : 'Meeting point via chat';
    default: return place || 'Agree in chat';
  }
}

const HALF_DONE = ['completed', 'paid_out'];
const HALF_GONE = ['cancelled', 'late_cancelled', 'refunded'];
const HALF_LEGACY = { pending: 'requested', confirmed: 'booked', accepted: 'booked' };
const halfStatus = (b) => (b ? (HALF_LEGACY[String(b.status || '').toLowerCase()] || String(b.status || '').toLowerCase()) : null);

/** The two sessions of an accepted swap that exist. */
function halvesOf(swap) {
  return [
    swap.booking || (swap.booking_id ? { id: swap.booking_id, status: null } : null),
    swap.reverse_booking || (swap.reverse_booking_id ? { id: swap.reverse_booking_id, status: null } : null),
  ].filter(Boolean);
}

/**
 * How an accepted swap ended, from its two sessions: 'completed', 'partial'
 * (one happened, the other was cancelled), 'cancelled' (neither), or null
 * while a session is still open. An old accepted swap with no sessions ends
 * as cancelled once its time has passed.
 */
function swapOutcome(swap, now = new Date()) {
  if (swap?.status !== 'accepted') return null;
  const halves = halvesOf(swap);
  if (!halves.length) {
    const first = firstSessionAt(swap);
    return Number.isFinite(first) && first < new Date(now).getTime() ? 'cancelled' : null;
  }
  const states = halves.map(halfStatus);
  if (states.some((st) => !st || (!HALF_DONE.includes(st) && !HALF_GONE.includes(st)))) return null;
  const done = states.filter((st) => HALF_DONE.includes(st)).length;
  if (done === states.length) return 'completed';
  return done > 0 ? 'partial' : 'cancelled';
}

/**
 * True once a session has taken place (or its time has come): from then on
 * the swap can't be cancelled, so nobody gives a session for nothing.
 */
function sessionHappened(swap, now = new Date()) {
  const nowMs = new Date(now).getTime();
  return halvesOf(swap).some((b) => {
    const st = halfStatus(b);
    if (HALF_DONE.includes(st) || st === 'awaiting_confirmation' || st === 'disputed') return true;
    const at = Date.parse(b.scheduled_time || '');
    return st === 'booked' && Number.isFinite(at) && at <= nowMs;
  });
}

/** The status a swap should show given its two bookings. */
function derivedStatus(swap, now = new Date()) {
  if (swap.status !== 'accepted') return swap.status;
  return swapOutcome(swap, now) || 'accepted';
}

const norm = (s) => String(s || '').toLowerCase().normalize('NFKC').trim();

/** Does a service (title / category name) match any of these wants? */
function matchesWants(service, wants) {
  const title = norm(service?.title);
  const cat = norm(service?.category?.name || service?.category_name);
  const catId = service?.category_id ? String(service.category_id) : null;
  return (wants || []).some((w) => {
    if (w.category_id && catId && String(w.category_id) === catId) return true;
    const l = norm(w.label);
    if (l.length < 2) return false;
    return title.includes(l) || (cat && (cat.includes(l) || l.includes(cat)));
  });
}

module.exports = {
  PLACE_TYPES,
  COUNTER_FIELDS,
  SwapError,
  cleanTerms,
  diffTerms,
  roleOf,
  otherUserId,
  turnOf,
  assertCanRespond,
  isExpired,
  expiryFrom,
  placeLabel,
  derivedStatus,
  swapOutcome,
  sessionHappened,
  firstSessionAt,
  matchesWants,
};
