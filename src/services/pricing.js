// src/services/pricing.js
//
// The customer's side of a booking: service price + platform fee. The fee
// percentage and the currency come from platform_settings (config/settings.js),
// so changing the fee is an admin action, not a release.
//
// All money is GEL with two decimals ("tetri"). Maths is done in whole cents so
// that a half-tetri never disappears to floating point before it is rounded.
const { getSettings } = require('../config/settings');

/** Round to the nearest tetri (2 decimals), away from zero on a half. */
function roundTetri(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.sign(n) * Math.round(Math.abs(n) * 100) / 100;
}

/**
 * The platform fee for one booking. Rounded to the nearest tetri, which is the
 * brief's rule: 60 GEL at 5% is 3.00, 33.33 GEL is 1.67.
 */
function computeServiceFee(servicePrice, feePercent) {
  const price = Number(servicePrice);
  const percent = Number(feePercent);
  if (!Number.isFinite(price) || price <= 0) return 0;
  if (!Number.isFinite(percent) || percent <= 0) return 0;
  return roundTetri((price * percent) / 100);
}

/** The full breakdown for a booking, using the current settings. */
async function priceBooking(servicePrice) {
  const { service_fee_percent: feePercent, currency } = await getSettings();
  const price = roundTetri(servicePrice);
  const fee = computeServiceFee(price, feePercent);

  return {
    service_price: price,
    service_fee: fee,
    total_amount: roundTetri(price + fee),
    service_fee_percent: feePercent,
    currency,
  };
}

/**
 * What the customer actually paid for a booking. Rows created before the fee
 * existed have no total_amount, so they fall back to total_price.
 */
function chargedAmount(booking) {
  const amount = Number(booking?.total_amount ?? booking?.total_price);
  return Number.isFinite(amount) && amount > 0 ? roundTetri(amount) : 0;
}

module.exports = { roundTetri, computeServiceFee, priceBooking, chargedAmount };
