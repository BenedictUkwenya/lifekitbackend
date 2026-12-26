// src/services/paymentGateway.js
//
// One door for every money movement a booking decision causes: release the
// hold, capture in full, or capture part (brief tasks 1, 4, 12). Routes decide
// *what* should happen (services/bookingRules.js) and call settle(); this file
// decides *how*, by the booking's payment_method:
//
//   direct  – the customer pays the provider outside the app. Nothing moves;
//             the outcome is still recorded on the booking for reporting.
//   wallet  – legacy in-app wallet bookings: a release refunds the wallet.
//   card    – Flitt pre-authorisation (task 1): reverse the hold, capture in
//             full, or capture part (the rest returns to the card). A Flitt
//             failure throws PaymentNotAvailableError so callers roll back.
//
// Every call records captured_amount / refunded_amount on the booking, so
// payouts (task 11) can read what was actually taken.
const { supabaseAdmin } = require('../config/supabase');
const { chargedAmount, roundTetri } = require('./pricing');
const { PAYMENT_ACTION } = require('./bookingRules');
const flitt = require('./flitt');

class PaymentNotAvailableError extends Error {
  constructor(message) {
    super(message);
    this.code = 'payment_provider_unavailable';
  }
}

/** The amounts a decision implies, before any provider is called. */
function amountsFor(booking, action, partial) {
  const charged = chargedAmount(booking);
  switch (action) {
    case PAYMENT_ACTION.RELEASE:
      return { captured_amount: 0, refunded_amount: charged };
    case PAYMENT_ACTION.CAPTURE:
      return { captured_amount: charged, refunded_amount: 0 };
    case PAYMENT_ACTION.PARTIAL:
      return {
        captured_amount: roundTetri(partial.captured_amount),
        refunded_amount: roundTetri(partial.refund_amount),
      };
    default:
      return { captured_amount: null, refunded_amount: null };
  }
}

async function refundWallet(booking, amount, description) {
  if (!(amount > 0)) return;
  const { data: wallet } = await supabaseAdmin
    .from('wallets').select('id, balance').eq('user_id', booking.client_id).maybeSingle();
  if (!wallet) throw new Error('Client wallet not found.');
  await supabaseAdmin
    .from('wallets')
    .update({ balance: roundTetri(parseFloat(wallet.balance) + amount) })
    .eq('id', wallet.id);
  await supabaseAdmin.from('transactions').insert({
    wallet_id: wallet.id,
    type: 'refund',
    amount,
    status: 'success',
    description,
  });
}

// Card bookings (Flitt pre-authorisation). payment_status on the booking:
//   held               - money reserved on the card, nothing taken
//   captured           - full amount taken
//   partially_captured - part taken, the rest went back to the card
//   released           - hold dropped, customer charged nothing
//   refunded           - taken, then refunded (in full or in part)
const CARD_COLUMNS = 'id, payment_method, payment_status, flitt_order_id, total_amount, total_price, service_fee, bank_fee, captured_amount, refunded_amount';

async function recordCard(bookingId, update) {
  const { error } = await supabaseAdmin.from('bookings')
    .update({ ...update, payment_error: null }).eq('id', bookingId);
  if (error) console.error('[flitt] could not record payment on booking', bookingId, error.message);
}

async function cardFailure(bookingId, err) {
  const message = err?.message || String(err);
  await supabaseAdmin.from('bookings').update({ payment_error: message.slice(0, 500) }).eq('id', bookingId)
    .then(() => {}, () => {});
  throw new PaymentNotAvailableError(`The card payment could not be updated: ${message}`);
}

async function settleCard(booking, action, amounts, note) {
  // Read the payment state fresh: callers load different column sets.
  const { data: row } = await supabaseAdmin.from('bookings').select(CARD_COLUMNS).eq('id', booking.id).maybeSingle();
  const b = { ...booking, ...(row || {}) };
  const orderId = b.flitt_order_id;
  const state = b.payment_status;
  const total = chargedAmount(b);
  const none = { moved: false, ...amounts };

  if (!orderId || !['held', 'captured', 'partially_captured'].includes(state)) {
    // Never paid (or already released/refunded): nothing to move.
    return { moved: false, captured_amount: null, refunded_amount: null };
  }

  try {
    if (action === PAYMENT_ACTION.RELEASE) {
      if (state === 'held') {
        await flitt.reverse(orderId, total, { comment: note });
        await recordCard(b.id, { payment_status: 'released', captured_amount: 0, refunded_amount: total });
        return { moved: true, captured_amount: 0, refunded_amount: total };
      }
      // Already taken: refund whatever was captured and not yet returned.
      const refundable = roundTetri(Number(b.captured_amount ?? total) - Number(b.refunded_amount || 0));
      if (refundable > 0) {
        await flitt.reverse(orderId, refundable, { reverseId: `${orderId}-full`, comment: note });
      }
      await recordCard(b.id, { payment_status: 'refunded', refunded_amount: roundTetri(Number(b.refunded_amount || 0) + refundable) });
      return { moved: refundable > 0, captured_amount: Number(b.captured_amount ?? total), refunded_amount: refundable };
    }

    if (action === PAYMENT_ACTION.CAPTURE) {
      if (state !== 'held') return none; // taken already
      await flitt.capture(orderId, total);
      await recordCard(b.id, { payment_status: 'captured', captured_amount: total, refunded_amount: 0 });
      return { moved: true, captured_amount: total, refunded_amount: 0 };
    }

    if (action === PAYMENT_ACTION.PARTIAL) {
      const take = roundTetri(amounts.captured_amount);
      const back = roundTetri(amounts.refunded_amount);
      if (state === 'held') {
        if (take > 0) {
          // A partial capture returns the rest to the card by itself.
          await flitt.capture(orderId, take);
          await recordCard(b.id, { payment_status: 'partially_captured', captured_amount: take, refunded_amount: back });
        } else {
          await flitt.reverse(orderId, total, { comment: note });
          await recordCard(b.id, { payment_status: 'released', captured_amount: 0, refunded_amount: total });
        }
        return { moved: true, captured_amount: take, refunded_amount: back };
      }
      // Taken in full already: refund the agreed part.
      if (back > 0) await flitt.reverse(orderId, back, { reverseId: `${orderId}-partial`, comment: note });
      await recordCard(b.id, { payment_status: 'refunded', captured_amount: take, refunded_amount: back });
      return { moved: back > 0, captured_amount: take, refunded_amount: back };
    }
  } catch (err) {
    return cardFailure(b.id, err);
  }
  return none;
}

/**
 * Carry out a decision for one booking. Call it after the booking's status has
 * been claimed (conditional update), so a double tap can't move money twice.
 *
 * @returns {{ moved: boolean, captured_amount: number|null, refunded_amount: number|null }}
 */
async function settle(booking, action, { partial, note } = {}) {
  if (action === PAYMENT_ACTION.NONE) return { moved: false, captured_amount: null, refunded_amount: null };
  const amounts = amountsFor(booking, action, partial);
  const method = booking?.payment_method || 'direct';
  let moved = false;

  if (method === 'card') return settleCard(booking, action, amounts, note);
  if (method === 'wallet' && Number(booking?.total_price) > 0) {
    if (amounts.refunded_amount > 0) {
      await refundWallet(booking, amounts.refunded_amount, note || `Refund for Booking #${booking.id}`);
      moved = true;
    }
  }

  // Record the outcome. Best effort: the columns arrive with the
  // 20261205 migration, and an older schema must not fail the request.
  const { error } = await supabaseAdmin
    .from('bookings')
    .update({ captured_amount: amounts.captured_amount, refunded_amount: amounts.refunded_amount })
    .eq('id', booking.id);
  if (error) console.warn('settle: could not record amounts:', error.message);

  return { moved, ...amounts };
}

/**
 * Takes the money for card bookings that are done (completed, or cancelled
 * late) but still only held. Called right after a booking completes and by
 * the daily cron as a safety net, well inside Flitt's 30-day hold.
 */
async function captureDueCardBookings({ bookingId } = {}) {
  let q = supabaseAdmin.from('bookings').select(`${CARD_COLUMNS}, status, payment_method`)
    .eq('payment_method', 'card').eq('payment_status', 'held')
    .in('status', ['completed', 'late_cancelled']);
  if (bookingId) q = q.eq('id', bookingId);
  const { data } = await q.limit(200);
  let captured = 0;
  let failed = 0;
  for (const b of data || []) {
    try {
      const r = await settleCard(b, PAYMENT_ACTION.CAPTURE, amountsFor(b, PAYMENT_ACTION.CAPTURE), null);
      if (r.moved) captured++;
    } catch (e) {
      failed++;
      console.error('[flitt] capture failed', b.id, e.message);
    }
  }
  return { checked: (data || []).length, captured, failed };
}

/**
 * Safety net for the other direction: cancelled bookings whose hold is still
 * on the card because Flitt failed at the time. Run by the daily cron.
 */
async function releaseDueCardBookings() {
  const { data } = await supabaseAdmin.from('bookings').select(`${CARD_COLUMNS}, status`)
    .eq('payment_method', 'card').eq('payment_status', 'held')
    .in('status', ['cancelled', 'refunded']).limit(200);
  let released = 0;
  let failed = 0;
  for (const b of data || []) {
    try {
      const r = await settleCard(b, PAYMENT_ACTION.RELEASE, amountsFor(b, PAYMENT_ACTION.RELEASE), 'Cancelled booking');
      if (r.moved) released++;
    } catch (e) {
      failed++;
      console.error('[flitt] release failed', b.id, e.message);
    }
  }
  return { checked: (data || []).length, released, failed };
}

module.exports = { settle, amountsFor, captureDueCardBookings, releaseDueCardBookings, PaymentNotAvailableError };
