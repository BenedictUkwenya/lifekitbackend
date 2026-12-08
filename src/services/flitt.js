// src/services/flitt.js
//
// Flitt (TBC's payment company) card payments: hosted checkout with
// pre-authorisation, capture, reverse and order status.
// Docs: https://docs.flitt.com/api/ (create-order, create-capture,
// create-reversal, order-status, callbacks, building-signature, testing).
//
// Amounts: Flitt takes integers in tetri (1 GEL = 100). This file takes GEL
// and converts, so callers never deal with minor units.
//
// Config (env):
//   FLITT_MERCHANT_ID, FLITT_SECRET_KEY  - from the Flitt merchant portal
//   FLITT_TEST=true                      - use Flitt's public test merchant
//                                          (1549901 / "test") when no keys are set
//   FLITT_API_URL                        - default https://pay.flitt.com
//   API_PUBLIC_URL                       - this backend's public URL, for callbacks
const crypto = require('crypto');

const TEST_MERCHANT = { merchantId: '1549901', secret: 'test' };

function config() {
  const merchantId = process.env.FLITT_MERCHANT_ID;
  const secret = process.env.FLITT_SECRET_KEY;
  if (merchantId && secret) return { merchantId: String(merchantId), secret, test: false };
  if (process.env.FLITT_TEST === 'true') return { ...TEST_MERCHANT, test: true };
  return null;
}

const configured = () => !!config();

const apiUrl = () => (process.env.FLITT_API_URL || 'https://pay.flitt.com').replace(/\/+$/, '');
const publicUrl = () => (process.env.API_PUBLIC_URL || 'https://lifekitbackend.vercel.app').replace(/\/+$/, '');

const toTetri = (gel) => Math.round(Number(gel) * 100);
const toGel = (tetri) => Math.round(Number(tetri)) / 100;

/**
 * sha1(secret | values of non-empty params sorted by key), lowercase hex.
 * `signature` and `response_signature_string` never take part.
 */
function sign(params, secret) {
  const values = Object.keys(params)
    .filter((k) => k !== 'signature' && k !== 'response_signature_string')
    .sort()
    .map((k) => params[k])
    .filter((v) => v !== undefined && v !== null && v !== '')
    .map((v) => (typeof v === 'object' ? JSON.stringify(v) : String(v)));
  return crypto.createHash('sha1').update([secret, ...values].join('|'), 'utf8').digest('hex');
}

/** True when a callback / response body carries a valid signature. */
function verify(body, secret = config()?.secret) {
  if (!secret || !body || typeof body.signature !== 'string') return false;
  const expected = sign(body, secret);
  const given = body.signature.toLowerCase();
  return expected.length === given.length
    && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(given));
}

class FlittError extends Error {
  constructor(message, { code, response } = {}) {
    super(message);
    this.code = code || 'flitt_error';
    this.response = response;
  }
}

async function call(path, fields) {
  const cfg = config();
  if (!cfg) throw new FlittError('Card payments are not set up.', { code: 'payment_provider_unavailable' });
  const request = { version: '1.0.1', ...fields, merchant_id: cfg.merchantId };
  request.signature = sign(request, cfg.secret);

  let res;
  try {
    res = await fetch(`${apiUrl()}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ request }),
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    throw new FlittError(`Could not reach Flitt: ${e.message}`, { code: 'flitt_unreachable' });
  }
  const json = await res.json().catch(() => ({}));
  const response = json?.response || {};
  if (!res.ok || response.response_status !== 'success') {
    throw new FlittError(response.error_message || `Flitt request failed (${res.status}).`, {
      code: response.error_code ? `flitt_${response.error_code}` : 'flitt_error',
      response,
    });
  }
  return response;
}

/**
 * Hosted checkout that holds the money on the card (preauth = Y).
 * @returns {{ checkout_url: string, payment_id?: string }}
 */
async function createCheckout({ orderId, amountGel, description, email, lang, lifetimeSeconds, merchantData, preauth = true, responseUrl }) {
  const base = publicUrl();
  return call('/api/checkout/url', {
    order_id: orderId,
    order_desc: String(description || 'LifeKit booking').slice(0, 1024),
    amount: toTetri(amountGel),
    currency: 'GEL',
    // Bookings hold the money until the job is done; plans are charged at once.
    preauth: preauth ? 'Y' : 'N',
    lang: ['ka', 'ru', 'en'].includes(lang) ? lang : 'en',
    lifetime: lifetimeSeconds || 3600,
    sender_email: email || undefined,
    merchant_data: merchantData || undefined,
    server_callback_url: `${base}/payments/flitt/callback`,
    response_url: responseUrl || `${base}/payments/flitt/return`,
  });
}

/** Take all or part of a held amount. Only one capture per order. */
const capture = (orderId, amountGel) =>
  call('/api/capture/order_id', { order_id: orderId, amount: toTetri(amountGel), currency: 'GEL' });

/**
 * Drop a hold (full amount only) or refund a captured payment (full or part).
 * reverseId makes a retried partial refund safe.
 */
const reverse = (orderId, amountGel, { reverseId, comment } = {}) =>
  call('/api/reverse/order_id', {
    order_id: orderId,
    amount: toTetri(amountGel),
    currency: 'GEL',
    reverse_id: reverseId || undefined,
    comment: comment || undefined,
  });

const orderStatus = (orderId) => call('/api/status/order_id', { order_id: orderId });

module.exports = {
  config, configured, sign, verify, createCheckout, capture, reverse, orderStatus,
  toTetri, toGel, publicUrl, FlittError,
};
