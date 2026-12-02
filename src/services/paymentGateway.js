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
//   card    – Flitt pre-authorisation (task 1). Not wired yet: settle() refuses
//             loudly rather than pretend the hold was released or captured.
//
// Every call records captured_amount / refunded_amount on the booking, so
// payouts (task 11) can read what was actually taken.
const { supabaseAdmin } = require('../config/supabase');
const { chargedAmount, roundTetri } = require('./pricing');
const { PAYMENT_ACTION } = require('./bookingRules');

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

  if (method === 'card') {
    // Task 1: Flitt capture / reverse / partial capture goes here.
    throw new PaymentNotAvailableError('Card payments are not connected yet.');
  }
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

module.exports = { settle, amountsFor, PaymentNotAvailableError };
