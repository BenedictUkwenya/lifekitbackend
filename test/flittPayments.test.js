process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';
process.env.FLITT_TEST = 'true';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { supabaseAdmin } = require('../src/config/supabase');
const flitt = require('../src/services/flitt');
const { settle, captureDueCardBookings, releaseDueCardBookings } = require('../src/services/paymentGateway');
const { PAYMENT_ACTION } = require('../src/services/bookingRules');
const { applyFlittOrder, checkLimits } = require('../src/services/cardCheckout');

const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');

test('signature follows Flitt: secret, then non-empty values sorted by key, joined by |', () => {
  const params = {
    server_callback_url: 'http://myshop/callback/', order_id: 'TestOrder2', currency: 'GEL',
    merchant_id: 1549901, order_desc: 'Test payment', amount: 1000, lang: '', signature: 'x',
  };
  // The exact string from docs.flitt.com/api/building-signature
  assert.equal(flitt.sign(params, 'test'), sha1('test|1000|GEL|1549901|Test payment|TestOrder2|http://myshop/callback/'));
});

test('verify accepts a correctly signed callback and rejects a tampered one', () => {
  const body = { order_id: 'lk-1', order_status: 'approved', actual_amount: '6300', response_signature_string: '**' };
  body.signature = flitt.sign(body, 'test');
  assert.equal(flitt.verify(body, 'test'), true);
  assert.equal(flitt.verify({ ...body, actual_amount: '1' }, 'test'), false);
  assert.equal(flitt.verify({ ...body, signature: undefined }, 'test'), false);
});

// ── Fakes ────────────────────────────────────────────────────────────────
let calls;
let rows; // table -> array of rows
function fakeDb() {
  const table = (name) => {
    rows[name] = rows[name] || [];
    const q = { filters: [], update: null, insert: null, single: false };
    const match = (r) => q.filters.every(([k, op, v]) => (op === 'eq' ? r[k] === v : op === 'in' ? v.includes(r[k]) : true));
    const run = () => {
      if (q.insert) {
        const row = { id: `b${rows[name].length + 1}`, ...q.insert };
        rows[name].push(row);
        return { data: row, error: null };
      }
      const hit = rows[name].filter(match);
      if (q.update) hit.forEach((r) => Object.assign(r, q.update));
      return { data: q.single ? hit[0] || null : hit, error: null };
    };
    const c = {
      select: () => c, limit: () => c, gte: () => c, lte: () => c,
      eq: (k, v) => { q.filters.push([k, 'eq', v]); return c; },
      in: (k, v) => { q.filters.push([k, 'in', v]); return c; },
      update: (u) => { q.update = u; return c; },
      insert: (r) => { q.insert = r; return c; },
      maybeSingle: () => { q.single = true; return Promise.resolve(run()); },
      single: () => { q.single = true; return Promise.resolve(run()); },
      then: (ok, bad) => Promise.resolve(run()).then(ok, bad),
    };
    return c;
  };
  supabaseAdmin.from = table;
}
function reset() {
  calls = [];
  rows = {};
  fakeDb();
  flitt.capture = async (id, amount) => { calls.push(['capture', id, amount]); return { capture_status: 'captured' }; };
  flitt.reverse = async (id, amount) => { calls.push(['reverse', id, amount]); return { reverse_status: 'approved' }; };
}
const heldBooking = (extra = {}) => ({
  id: 'bk1', payment_method: 'card', payment_status: 'held', flitt_order_id: 'lk-x',
  // 60 GEL service paid to the provider directly; the card holds only the 3 GEL fee.
  total_amount: 63, total_price: 60, service_fee: 3, status: 'completed', ...extra,
});

test('free cancel drops the fee hold in full', async () => {
  reset();
  rows.bookings = [heldBooking({ status: 'cancelled' })];
  const r = await settle(rows.bookings[0], PAYMENT_ACTION.RELEASE);
  assert.deepEqual(calls, [['reverse', 'lk-x', 3]]);
  assert.equal(r.moved, true);
  assert.equal(rows.bookings[0].payment_status, 'released');
});

test('completion captures the booking fee once, never the service price', async () => {
  reset();
  rows.bookings = [heldBooking()];
  await settle(rows.bookings[0], PAYMENT_ACTION.CAPTURE);
  await settle(rows.bookings[0], PAYMENT_ACTION.CAPTURE); // second call: already taken
  assert.deepEqual(calls, [['capture', 'lk-x', 3]]);
  assert.equal(rows.bookings[0].payment_status, 'captured');
  assert.equal(rows.bookings[0].captured_amount, 3);
});

test('partial refund on a hold captures only the part that goes ahead', async () => {
  reset();
  rows.bookings = [heldBooking({ status: 'disputed' })];
  const r = await settle(rows.bookings[0], PAYMENT_ACTION.PARTIAL, { partial: { captured_amount: 42, refund_amount: 21 } });
  assert.deepEqual(calls, [['capture', 'lk-x', 42]]); // the rest returns to the card by itself
  assert.equal(r.refunded_amount, 21);
  assert.equal(rows.bookings[0].payment_status, 'partially_captured');
});

test('a refund after capture reverses what was taken', async () => {
  reset();
  rows.bookings = [heldBooking({ payment_status: 'captured', captured_amount: 63, refunded_amount: 0 })];
  await settle(rows.bookings[0], PAYMENT_ACTION.RELEASE);
  assert.deepEqual(calls, [['reverse', 'lk-x', 63]]);
  assert.equal(rows.bookings[0].payment_status, 'refunded');
});

test('a Flitt failure throws so the caller can roll back', async () => {
  reset();
  rows.bookings = [heldBooking()];
  flitt.capture = async () => { throw new Error('Flitt down'); };
  await assert.rejects(settle(rows.bookings[0], PAYMENT_ACTION.CAPTURE), { code: 'payment_provider_unavailable' });
  assert.equal(rows.bookings[0].payment_status, 'held');
});

test('the capture sweep takes money only for finished, held card bookings', async () => {
  reset();
  rows.bookings = [heldBooking(), heldBooking({ id: 'bk2', flitt_order_id: 'lk-y', status: 'booked' })];
  const out = await captureDueCardBookings();
  assert.equal(out.captured, 1);
  assert.deepEqual(calls, [['capture', 'lk-x', 3]]);
});

test('an approved callback creates the booking once, even if repeated', async () => {
  reset();
  rows.card_checkouts = [{
    id: 'c1', flitt_order_id: 'lk-c1', amount: 63, status: 'pending',
    booking_row: { client_id: 'u1', provider_id: 'p1', service_id: 's1', total_price: 60, total_amount: 63 },
  }];
  const order = { order_id: 'lk-c1', order_status: 'approved', actual_amount: '6300', additional_info: '{"capture_status":"hold"}' };
  const first = await applyFlittOrder(order);
  const second = await applyFlittOrder(order);
  assert.equal(first.status, 'paid');
  assert.equal(second.status, 'paid');
  const bookings = rows.bookings.filter((b) => b.flitt_order_id === 'lk-c1');
  assert.equal(bookings.length, 1);
  assert.equal(bookings[0].payment_status, 'held');
  assert.equal(bookings[0].payment_method, 'card');
});

test('a callback for the wrong amount is refunded and no booking is made', async () => {
  reset();
  rows.card_checkouts = [{ id: 'c2', flitt_order_id: 'lk-c2', amount: 63, status: 'pending', booking_row: {} }];
  const r = await applyFlittOrder({ order_id: 'lk-c2', order_status: 'approved', actual_amount: '100' });
  assert.equal(r.status, 'failed');
  assert.deepEqual(calls, [['reverse', 'lk-c2', 1]]);
  assert.equal((rows.bookings || []).length, 0);
});

test('a declined payment marks the checkout declined', async () => {
  reset();
  rows.card_checkouts = [{ id: 'c3', flitt_order_id: 'lk-c3', amount: 63, status: 'pending', booking_row: {} }];
  const r = await applyFlittOrder({ order_id: 'lk-c3', order_status: 'declined' });
  assert.equal(r.status, 'declined');
  assert.equal(rows.card_checkouts[0].status, 'declined');
});

test('payments above the single-payment limit get a clear message', async () => {
  reset();
  const out = await checkLimits(1600, { flitt_max_single_payment_gel: 1500, flitt_daily_total_gel: 0 });
  assert.equal(out.status, 400);
  assert.equal(out.error.code, 'payment_limit');
  assert.equal(await checkLimits(100, { flitt_max_single_payment_gel: 1500, flitt_daily_total_gel: 0 }), null);
});

test('a partial dispute refund splits only the booking fee', () => {
  const { partialRefundSplit } = require('../src/services/bookingRules');
  const split = partialRefundSplit(heldBooking(), 1, 5);
  assert.deepEqual(split, { refund_amount: 1, captured_amount: 2, captured_service_price: 0, captured_service_fee: 2 });
  assert.throws(() => partialRefundSplit(heldBooking(), 3, 5), { code: 'bad_refund_amount' });
});

test('card bookings hold only the fee: chargedAmount and cardAmount', () => {
  const { chargedAmount, cardAmount } = require('../src/services/pricing');
  assert.equal(chargedAmount(heldBooking()), 3);
  assert.equal(cardAmount({ service_fee: 3, bank_fee: 0.09 }), 3.09);
  assert.equal(chargedAmount({ payment_method: 'direct', total_amount: 63 }), 63);
});

test('the release sweep drops holds left on cancelled bookings, and nothing else', async () => {
  reset();
  rows.bookings = [
    heldBooking({ status: 'cancelled' }),
    heldBooking({ id: 'bk2', flitt_order_id: 'lk-y', status: 'booked' }),
    heldBooking({ id: 'bk3', flitt_order_id: 'lk-z', status: 'late_cancelled' }),
  ];
  const out = await releaseDueCardBookings();
  assert.equal(out.released, 1);
  assert.deepEqual(calls, [['reverse', 'lk-x', 3]]);
  assert.equal(rows.bookings[0].payment_status, 'released');
});
