// src/services/cardCheckout.js
//
// Card bookings (brief task 1). The customer pays on Flitt's hosted page
// first; the booking row is created only once Flitt confirms the money is
// held, so providers never see an unpaid request.
//
//   POST /bookings (card)  -> startCardCheckout: card_checkouts row + Flitt order
//   Flitt callback / app polling -> applyFlittOrder: creates the booking
//   cron -> syncStaleCheckouts: settles checkouts whose callback never came
const crypto = require('crypto');
const { supabaseAdmin } = require('../config/supabase');
const { getSettings } = require('../config/settings');
const flitt = require('./flitt');
const { announceBookingRequest } = require('./bookingAnnounce');
const { roundTetri, cardAmount } = require('./pricing');
const { cardFacts } = require('./bookingMoney');

const CHECKOUT_LIFETIME_SECONDS = 60 * 60; // the hosted page stays open an hour

const langOf = (header) => String(header || '').slice(0, 2).toLowerCase();

/** Start of today in Tbilisi (UTC+4, no DST), as an ISO string. */
function tbilisiDayStartIso(now = new Date()) {
  const local = new Date(now.getTime() + 4 * 3600 * 1000);
  local.setUTCHours(0, 0, 0, 0);
  return new Date(local.getTime() - 4 * 3600 * 1000).toISOString();
}

/** Flitt's limits (brief): a clear message instead of a declined payment. */
async function checkLimits(amount, settings) {
  const single = Number(settings.flitt_max_single_payment_gel);
  if (single > 0 && amount > single) {
    return {
      status: 400,
      error: { error: `Card payments are limited to ${single} GEL per booking.`, code: 'payment_limit', limit: single },
    };
  }
  const daily = Number(settings.flitt_daily_total_gel);
  if (daily > 0) {
    const { data } = await supabaseAdmin.from('bookings').select('service_fee, bank_fee')
      .eq('payment_method', 'card').gte('paid_at', tbilisiDayStartIso());
    const today = (data || []).reduce((s, b) => s + cardAmount(b), 0);
    if (today + amount > daily) {
      return {
        status: 400,
        error: { error: 'Card payments are not available for the rest of today. Please try again tomorrow.', code: 'payment_daily_limit' },
      };
    }
  }
  return null;
}

/**
 * Creates the Flitt order for a booking that has passed every other check.
 * @returns {{ id, checkout_url, amount, expires_at } | { status, error }}
 */
async function startCardCheckout({ row, clientId, serviceTitle, lang, web = false }) {
  const settings = await getSettings();
  // Only LifeKit's booking fee goes through the card; the provider is paid directly.
  const amount = roundTetri(cardAmount(row));
  const limited = await checkLimits(amount, settings);
  if (limited) return limited;

  const id = crypto.randomUUID();
  const orderId = `lk-${id}`;
  const expiresAt = new Date(Date.now() + CHECKOUT_LIFETIME_SECONDS * 1000).toISOString();
  const { error: insertError } = await supabaseAdmin.from('card_checkouts').insert({
    id, client_id: clientId, flitt_order_id: orderId, amount, booking_row: row, status: 'pending', expires_at: expiresAt,
  });
  if (insertError) {
    console.error('[flitt] checkout insert failed:', insertError.message);
    return { status: 503, error: { error: 'Card payment is not available right now. Please try again.', code: 'payment_provider_unavailable' } };
  }

  const { data: client } = await supabaseAdmin.from('profiles').select('email').eq('id', clientId).maybeSingle();
  try {
    const order = await flitt.createCheckout({
      orderId,
      amountGel: amount,
      description: `LifeKit booking fee: ${serviceTitle || 'booking'}`,
      email: client?.email,
      lang: langOf(lang),
      lifetimeSeconds: CHECKOUT_LIFETIME_SECONDS,
      merchantData: id,
      // Website bookings go back to the receipt page; the app closes its own page.
      ...(web && { responseUrl: `${flitt.publicUrl()}/payments/flitt/return?booking=${id}` }),
    });
    await supabaseAdmin.from('card_checkouts').update({ checkout_url: order.checkout_url }).eq('id', id);
    return { id, checkout_url: order.checkout_url, amount, expires_at: expiresAt };
  } catch (err) {
    console.error('[flitt] create checkout failed:', err.code, err.message);
    await supabaseAdmin.from('card_checkouts').update({ status: 'failed', error: err.message.slice(0, 500) }).eq('id', id);
    // Flitt 1027: holds aren't switched on for our merchant yet. Say so
    // plainly (testers need to see it) instead of a generic failure.
    if (err.code === 'flitt_1027') {
      return {
        status: 503,
        error: {
          error: 'Card payments are not switched on yet: the payment provider (Flitt) has not enabled card holds (pre-authorisation, error 1027) for LifeKit. Please try again later.',
          code: 'preauth_not_enabled',
        },
      };
    }
    return { status: 503, error: { error: 'Card payment is not available right now. Please try again.', code: 'payment_provider_unavailable' } };
  }
}

const infoOf = (order) => {
  if (order?.additional_info && typeof order.additional_info === 'object') return order.additional_info;
  try { return JSON.parse(order?.additional_info || '{}'); } catch { return {}; }
};

/**
 * Applies a Flitt order state (verified callback or status response).
 * Safe to call more than once for the same order.
 * @returns {{ status: string, booking_id?: string }}
 */
async function applyFlittOrder(order) {
  const orderId = order?.order_id;
  if (!orderId) return { status: 'ignored' };
  const { data: checkout } = await supabaseAdmin.from('card_checkouts').select('*')
    .eq('flitt_order_id', orderId).maybeSingle();

  if (!checkout) {
    // Not a checkout we know; a reversal on an existing booking is recorded.
    if (order.order_status === 'reversed') {
      await supabaseAdmin.from('bookings').update({ payment_status: 'released' })
        .eq('flitt_order_id', orderId).eq('payment_status', 'held');
    }
    return { status: 'ignored' };
  }
  if (checkout.status === 'paid') return { status: 'paid', booking_id: checkout.booking_id };

  const status = order.order_status;
  if (status === 'declined' || status === 'expired' || status === 'reversed') {
    await supabaseAdmin.from('card_checkouts')
      .update({ status: status === 'declined' ? 'declined' : 'expired', error: order.response_description || null })
      .eq('id', checkout.id).in('status', ['pending', 'expired']);
    return { status: status === 'declined' ? 'declined' : 'expired' };
  }
  if (status !== 'approved') return { status: 'pending' };

  // Held on the card. The amount must be exactly what we asked for.
  const held = Number(order.actual_amount ?? order.amount);
  if (held !== flitt.toTetri(checkout.amount)) {
    console.error('[flitt] amount mismatch', orderId, held, checkout.amount);
    await flitt.reverse(orderId, flitt.toGel(held)).catch((e) => console.error('[flitt] reverse failed', e.message));
    await supabaseAdmin.from('card_checkouts').update({ status: 'failed', error: 'amount_mismatch' }).eq('id', checkout.id);
    return { status: 'failed' };
  }

  // Claim it, so a callback and a poll arriving together create one booking.
  const { data: claimed } = await supabaseAdmin.from('card_checkouts')
    .update({ status: 'paid', paid_at: new Date().toISOString() })
    .eq('id', checkout.id).in('status', ['pending', 'expired'])
    .select('id').maybeSingle();
  if (!claimed) {
    const { data: again } = await supabaseAdmin.from('card_checkouts').select('status, booking_id').eq('id', checkout.id).maybeSingle();
    return { status: again?.status || 'pending', booking_id: again?.booking_id };
  }

  const captureStatus = infoOf(order).capture_status;
  const { data: booking, error } = await supabaseAdmin.from('bookings').insert({
    ...checkout.booking_row,
    payment_method: 'card',
    payment_status: captureStatus === 'captured' ? 'captured' : 'held',
    flitt_order_id: orderId,
    paid_at: new Date().toISOString(),
    // Card country (for the 2% / 2.5% Flitt fee) and Flitt's own references.
    ...cardFacts(order, await getSettings()),
  }).select().single();

  if (error || !booking) {
    // Could not create the booking: give the customer their money back.
    console.error('[flitt] booking insert after payment failed:', error?.message);
    await flitt.reverse(orderId, checkout.amount, { comment: 'Booking could not be created' })
      .catch((e) => console.error('[flitt] reverse failed', orderId, e.message));
    await supabaseAdmin.from('card_checkouts').update({ status: 'failed', error: (error?.message || 'insert failed').slice(0, 500) })
      .eq('id', checkout.id);
    return { status: 'failed' };
  }

  await supabaseAdmin.from('card_checkouts').update({ booking_id: booking.id }).eq('id', checkout.id);
  const { data: service } = await supabaseAdmin.from('services').select('title').eq('id', booking.service_id).maybeSingle();
  await announceBookingRequest(booking, service?.title || 'a service')
    .catch((e) => console.error('[flitt] announce failed', e.message));
  return { status: 'paid', booking_id: booking.id };
}

/** Asks Flitt for the order's state; used by the app's polling and the cron. */
async function syncCheckout(checkout) {
  if (!checkout || checkout.status !== 'pending') {
    return { status: checkout?.status || 'missing', booking_id: checkout?.booking_id };
  }
  const order = await flitt.orderStatus(checkout.flitt_order_id);
  if (!flitt.verify(order)) throw new Error('Flitt status signature did not verify.');
  return applyFlittOrder(order);
}

/** Cron: checkouts left open past their lifetime get one last check. */
async function syncStaleCheckouts(now = new Date()) {
  const { data } = await supabaseAdmin.from('card_checkouts').select('*')
    .eq('status', 'pending').lte('expires_at', now.toISOString()).limit(100);
  let paid = 0;
  for (const c of data || []) {
    try {
      const r = await syncCheckout(c);
      if (r.status === 'paid') paid++;
      else if (r.status === 'pending') {
        await supabaseAdmin.from('card_checkouts').update({ status: 'expired' }).eq('id', c.id).eq('status', 'pending');
      }
    } catch (e) {
      console.error('[flitt] stale checkout', c.id, e.message);
    }
  }
  return { checked: (data || []).length, paid };
}

module.exports = { startCardCheckout, applyFlittOrder, syncCheckout, syncStaleCheckouts, checkLimits, tbilisiDayStartIso };
