// src/services/bookingMoney.js
//
// Payments brief step 4: for every booking, where the money goes.
//   card charged   = LifeKit's fee only; the customer pays the service price
//                    straight to the provider (since 24 Dec 2026). Older card
//                    bookings charged service price + fee.
//   captured       = what was actually taken (less after a partial refund)
//   Flitt fee      = 2% Georgian cards / 2.5% foreign, on the captured amount
//                    (Flitt's own figure when it reports one)
//   provider share = what LifeKit owes the provider: nothing on fee-only bookings
//   LifeKit net    = captured - Flitt fee - provider share
// Worked out on read, so a partial refund or a settings change is reflected.
const { payoutLine } = require('./compliance');
const { cardAmount } = require('./pricing');

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/** Georgian or foreign card, from its BIN and the admin's list of Georgian BINs. */
function cardOrigin(bin, settings = {}) {
  const b = String(bin || '').replace(/\D/g, '');
  if (!b) return 'unknown';
  const list = String(settings.georgian_card_bins || '')
    .split(/[\s,;]+/).map((x) => x.replace(/\D/g, '')).filter(Boolean);
  if (!list.length) return 'unknown';
  return list.some((p) => b.startsWith(p)) ? 'domestic' : 'foreign';
}

/** Flitt's fee in GEL from an order / callback, or null when not reported. */
function reportedFee(order) {
  const raw = order?.fee;
  if (raw === undefined || raw === null || raw === '') return null;
  const tetri = Number(raw);
  return Number.isFinite(tetri) && tetri >= 0 ? round2(tetri / 100) : null;
}

/** Card facts to store on the booking when a Flitt payment is approved. */
function cardFacts(order, settings) {
  const bin = order?.card_bin != null && order.card_bin !== '' ? String(order.card_bin) : null;
  return {
    card_bin: bin,
    card_origin: cardOrigin(bin, settings),
    flitt_fee_reported: reportedFee(order),
    flitt_payment_id: order?.payment_id != null ? String(order.payment_id) : null,
  };
}

/**
 * Full breakdown for one booking. commissionPercent is the provider's rate at
 * the booking time (plans.commissionPercentFor).
 */
function moneyBreakdown(booking, settings = {}, commissionPercent = 0) {
  const servicePrice = round2(Number(booking.service_price ?? booking.total_price) || 0);
  const serviceFee = round2(Number(booking.service_fee) || 0);
  const isCard = booking.payment_method === 'card';
  const fee = isCard ? cardAmount(booking) : 0;
  // More than the fee went through the card: a booking from before fee-only.
  const throughCard = (Number(booking.captured_amount) || 0) + (Number(booking.refunded_amount) || 0);
  const feeOnly = isCard && fee > 0 && throughCard <= fee + 0.01;
  const total = feeOnly ? fee : round2(Number(booking.total_amount) || servicePrice + serviceFee);
  const released = ['released', 'refunded'].includes(booking.payment_status);
  const captured = !isCard ? null
    : released ? 0
      : booking.captured_amount != null ? round2(booking.captured_amount)
        : ['captured', 'partially_captured'].includes(booking.payment_status) ? total : null;

  const origin = booking.card_origin || 'unknown';
  // Unknown cards are counted as Georgian (most customers pay with local cards).
  const percent = origin === 'foreign'
    ? Number(settings.flitt_fee_foreign_percent ?? 2.5)
    : Number(settings.flitt_fee_domestic_percent ?? 2);
  let flittFee = 0;
  let feeEstimated = false;
  if (isCard && captured) {
    if (booking.flitt_fee_reported != null && total > 0) {
      flittFee = round2((Number(booking.flitt_fee_reported) * captured) / total);
    } else {
      flittFee = round2((captured * percent) / 100);
      feeEstimated = true;
    }
  }

  const line = payoutLine(isCard && captured != null ? { ...booking, captured_amount: captured } : booking, commissionPercent);
  const providerShare = feeOnly || (isCard && captured === 0) ? 0 : line.amount;
  return {
    payment_method: booking.payment_method || 'direct',
    service_price: servicePrice,
    service_fee: serviceFee,
    total,
    captured, // null while the money is still only held (or for direct bookings)
    refunded: round2(Number(booking.refunded_amount) || (released ? total : 0)),
    card_origin: isCard ? origin : null,
    flitt_fee_percent: isCard ? percent : 0,
    flitt_fee: flittFee,
    flitt_fee_estimated: feeEstimated,
    commission: feeOnly ? 0 : line.commission,
    provider_share: providerShare,
    lifekit_net: isCard && captured != null ? round2(captured - flittFee - providerShare) : round2(serviceFee),
    flitt_reference: booking.flitt_order_id || null,
    flitt_payment_id: booking.flitt_payment_id || null,
  };
}

/** Totals over many breakdowns (dashboard header). */
function sumBreakdowns(list) {
  const t = { service_price: 0, service_fee: 0, captured: 0, flitt_fee: 0, provider_share: 0, lifekit_net: 0, refunded: 0 };
  for (const m of list) {
    t.service_price += m.service_price;
    t.service_fee += m.service_fee;
    t.captured += m.captured || 0;
    t.flitt_fee += m.flitt_fee;
    t.provider_share += m.provider_share;
    t.lifekit_net += m.payment_method === 'card' && m.captured != null ? m.lifekit_net : 0;
    t.refunded += m.refunded;
  }
  for (const k of Object.keys(t)) t[k] = round2(t[k]);
  return t;
}

module.exports = { cardOrigin, reportedFee, cardFacts, moneyBreakdown, sumBreakdowns };
