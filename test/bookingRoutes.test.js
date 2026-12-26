// Booking routes against a stubbed database: money failures roll back, payments
// can be recorded right after the service, and texts exist in every language.
process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';
process.env.FLITT_TEST = 'true';
process.env.RESEND_API_KEY = '';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { supabase, supabaseAdmin } = require('../src/config/supabase');
const flitt = require('../src/services/flitt');

let user;
let rows;
let server;
let base;

function table(name) {
  rows[name] = rows[name] || [];
  const f = [];
  let patch = null;
  let insert = null;
  const run = (single) => {
    if (insert) { rows[name].push(...[].concat(insert)); return { data: insert, error: null }; }
    const hit = rows[name].filter((r) => f.every((fn) => fn(r)));
    const before = hit.map((r) => ({ ...r }));
    if (patch) hit.forEach((r) => Object.assign(r, patch));
    const out = patch ? hit.map((r) => ({ ...r })) : before;
    return { data: single ? out[0] || null : out, error: null };
  };
  const c = {
    select: () => c, order: () => c, limit: () => c,
    eq: (k, v) => { f.push((r) => r[k] === v); return c; },
    in: (k, v) => { f.push((r) => v.includes(r[k])); return c; },
    is: (k, v) => { f.push((r) => (r[k] ?? null) === v); return c; },
    update: (u) => { patch = u; return c; },
    insert: (r) => { insert = r; return c; },
    single: async () => run(true),
    maybeSingle: async () => run(true),
    then: (ok, bad) => Promise.resolve(run(false)).then(ok, bad),
  };
  return c;
}

function reset(booking) {
  user = 'prov';
  rows = {
    profiles: [{ id: 'prov', language: 'ka', status: 'active' }, { id: 'cli', language: 'ru', status: 'active' }],
    bookings: [{
      id: 'bk1', client_id: 'cli', provider_id: 'prov', status: 'booked', payment_method: 'card', payment_status: 'held',
      flitt_order_id: 'lk-x', total_price: 60, total_amount: 63, service_fee: 3,
      scheduled_time: new Date(Date.now() + 5 * 3600e3).toISOString(), services: { title: 'Yoga' }, ...booking,
    }],
  };
  supabaseAdmin.from = table;
}

before(async () => {
  const fakeUser = async () => ({ data: { user: { id: user } }, error: null });
  supabase.auth.getUser = fakeUser;
  supabaseAdmin.auth.getUser = fakeUser;
  const app = express();
  app.use(express.json());
  app.use('/bookings', require('../src/routes/bookingRoutes'));
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const put = (path, body = {}) => fetch(base + path, {
  method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' }, body: JSON.stringify(body),
});

test('provider cancel: if Flitt cannot release the hold, the booking is put back', async () => {
  reset();
  flitt.reverse = async () => { throw new Error('Flitt down'); };
  const res = await put('/bookings/bk1/status', { status: 'cancelled' });
  assert.equal(res.status, 503);
  assert.equal(rows.bookings[0].status, 'booked');
  assert.equal(rows.bookings[0].payment_status, 'held');
  assert.equal((rows.notifications || []).length, 0);
});

test('provider cancel releases the fee and tells the client', async () => {
  reset();
  const calls = [];
  flitt.reverse = async (id, amount) => { calls.push([id, amount]); return {}; };
  const res = await put('/bookings/bk1/status', { status: 'cancelled' });
  assert.equal(res.status, 200);
  assert.deepEqual(calls, [['lk-x', 3]]);
  assert.equal(rows.bookings[0].payment_status, 'released');
  assert.equal(rows.notifications[0].user_id, 'cli');
});

test('late client cancel: only the booking fee is named and captured', async () => {
  reset();
  user = 'cli';
  const calls = [];
  flitt.capture = async (id, amount) => { calls.push([id, amount]); return {}; };
  const warn = await put('/bookings/bk1/cancel');
  const body = await warn.json();
  assert.equal(warn.status, 409);
  assert.equal(body.charged_amount, 3);
  assert.doesNotMatch(body.error, /in full/);
  const res = await put('/bookings/bk1/cancel', { accept_late: true });
  assert.equal(res.status, 200);
  assert.deepEqual(calls, [['lk-x', 3]]);
  assert.equal(rows.bookings[0].status, 'late_cancelled');
  assert.match(rows.notifications[0].message, /კლიენტმა/); // provider reads Georgian
});

test('payment can be recorded while the booking waits for confirmation', async () => {
  reset({ status: 'awaiting_confirmation' });
  user = 'cli';
  const res = await put('/bookings/bk1/paid');
  assert.equal(res.status, 200);
  assert.ok(rows.bookings[0].client_marked_paid_at);
});

test('completing captures the fee before the response is sent', async () => {
  reset({ client_confirmed: true, scheduled_time: new Date(Date.now() - 3600e3).toISOString() });
  let done = false;
  flitt.capture = async () => { await new Promise((r) => setTimeout(r, 50)); done = true; return {}; };
  const res = await put('/bookings/bk1/complete');
  assert.equal(res.status, 200);
  assert.equal(done, true);
  assert.equal(rows.bookings[0].payment_status, 'captured');
});

test('new notification texts exist in English, Georgian and Russian', () => {
  const [en, ka, ru] = ['en', 'ka', 'ru'].map((l) => require(`../src/i18n/${l}.json`).notifications);
  for (const key of ['bookingEdited', 'bookingCancelledByClient', 'bookingCancelledLateByClient', 'disputeReplyProvider', 'disputeReplyClient', 'disputeDecided']) {
    for (const field of Object.keys(en[key])) {
      assert.ok(ka[key][field] && ka[key][field] !== en[key][field], `ka ${key}.${field}`);
      assert.ok(ru[key][field] && ru[key][field] !== en[key][field], `ru ${key}.${field}`);
    }
  }
});
