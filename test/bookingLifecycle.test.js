process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');

// Auth: the caller is whoever the x-user header says. Notifications: recorded.
const notes = [];
require.cache[require.resolve('../src/middleware/authMiddleware')] = {
  id: 'auth', filename: 'auth', loaded: true,
  exports: (req, _res, next) => { req.user = { id: req.headers['x-user'] }; next(); },
};
const ns = require('../src/services/notificationService');
// Record like the real one does: reminders look for earlier notifications.
ns.notifyUser = async (n) => { notes.push(n); db.notifications.push({ user_id: n.userId, reference_id: n.referenceId, type: n.type }); };

const express = require('express');
const { supabaseAdmin } = require('../src/config/supabase');
const bookingRoutes = require("../src/routes/bookingRoutes");
const life = require("../src/services/bookingLifecycle");

// ── tiny in-memory Supabase (enough for the swap routes) ───────────────────
let db;
let seq = 0;
function table(name) {
  const rows = db[name] || (db[name] = []);
  const q = { filters: [], op: 'select', patch: null, single: false, rows: null };
  const run = () => {
    if (q.op === 'insert') {
      const made = q.rows.map((r) => ({ id: r.id || `${name}-${++seq}`, created_at: new Date().toISOString(), ...r }));
      rows.push(...made);
      return made;
    }
    let r = rows.filter((row) => q.filters.every((f) => f(row)));
    if (q.op === 'update') r.forEach((row) => Object.assign(row, q.patch));
    if (q.op === 'delete') r.forEach((row) => rows.splice(rows.indexOf(row), 1));
    return r;
  };
  const api = {
    select: () => api,
    eq: (k, v) => { q.filters.push((r) => r[k] === v); return api; },
    neq: (k, v) => { q.filters.push((r) => r[k] !== v); return api; },
    gt: (k, v) => { q.filters.push((r) => r[k] != null && r[k] > v); return api; },
    lte: (k, v) => { q.filters.push((r) => r[k] != null && r[k] <= v); return api; },
    in: (k, vs) => { q.filters.push((r) => vs.includes(r[k])); return api; },
    is: (k, v) => { q.filters.push((r) => (r[k] ?? null) === v); return api; },
    not: (k, _op, v) => { q.filters.push((r) => (r[k] ?? null) !== v); return api; },
    or: (expr) => {
      const parts = expr.split(',').map((p) => p.split('.eq.'));
      q.filters.push((r) => parts.some(([k, v]) => String(r[k]) === v));
      return api;
    },
    order: () => api, limit: () => api, range: () => api,
    insert: (x) => { q.op = 'insert'; q.rows = Array.isArray(x) ? x : [x]; return api; },
    update: (patch) => { q.op = 'update'; q.patch = patch; return api; },
    delete: () => { q.op = 'delete'; return api; },
    maybeSingle: () => { q.single = true; return api; },
    single: () => { q.single = true; return api; },
    then: (res, rej) => Promise.resolve().then(() => {
      const r = run();
      return { data: q.single ? (r[0] || null) : r, error: null, count: r.length };
    }).then(res, rej),
  };
  return api;
}
const H = 3600 * 1000;
const at = (hours) => new Date(Date.now() + hours * H).toISOString();

function reset() {
  notes.length = 0;
  db = {
    profiles: [{ id: 'C', full_name: 'Client', language: 'en' }, { id: 'P', full_name: 'Provider', language: 'ka' }],
    services: [{ id: 's1', provider_id: 'P', title: 'Yoga' }],
    bookings: [], notifications: [], messages: [], disputes: [], platform_settings: [],
  };
  supabaseAdmin.from = table;
}
const booking = (o) => ({ id: `b${++seq}`, client_id: 'C', provider_id: 'P', service_id: 's1', services: { title: 'Yoga' },
  total_price: 50, payment_method: 'direct', created_at: at(-48), ...o });


test('session reminders go to both sides once, only for booked sessions within the window', async () => {
  reset();
  db.bookings.push(booking({ id: 'soon', status: 'booked', scheduled_time: at(5) }));
  db.bookings.push(booking({ id: 'later', status: 'booked', scheduled_time: at(40) }));
  db.bookings.push(booking({ id: 'req', status: 'requested', scheduled_time: at(5) }));
  const r = await life.remindUpcomingSessions({ hours: 24 });
  assert.equal(r.sent, 2);
  assert.deepEqual(notes.map((n) => [n.userId, n.referenceId]).sort(), [['C', 'soon'], ['P', 'soon']]);
  assert.match(notes.find((n) => n.userId === 'C').message, /Yoga/);
  const again = await life.remindUpcomingSessions({ hours: 24 });
  assert.equal(again.sent, 0);
});

test('unanswered requests: provider reminded once, closed when their time comes', async () => {
  reset();
  db.bookings.push(booking({ id: 'wait', status: 'requested', scheduled_time: at(30) }));
  db.bookings.push(booking({ id: 'gone', status: 'requested', scheduled_time: at(-1) }));
  const r = await life.remindPendingRequests({ hours: 12 });
  assert.equal(r.sent, 1);
  assert.equal(notes[0].userId, 'P');
  assert.equal((await life.remindPendingRequests({ hours: 12 })).sent, 0);

  const e = await life.expireStaleRequests();
  assert.equal(e.closed, 1);
  const gone = db.bookings.find((b) => b.id === 'gone');
  assert.equal(gone.status, 'cancelled');
  assert.equal(gone.cancelled_by, 'system');
  assert.equal(db.bookings.find((b) => b.id === 'wait').status, 'requested');
  assert.equal(db.messages.length, 1);
  assert.equal((await life.expireStaleRequests()).closed, 0);
});

let server; let base;
test.before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/bookings', bookingRoutes);
  await new Promise((ok) => { server = app.listen(0, ok); });
  base = `http://127.0.0.1:${server.address().port}/bookings`;
});
test.after(() => server.close());
async function call(user, method, url, body) {
  const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', 'x-user': user }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() };
}

test('a provider can report that the customer did not come; the customer replies', async () => {
  reset();
  db.bookings.push(booking({ id: 'ns', status: 'awaiting_confirmation', scheduled_time: at(-3) }));
  const bad = await call('P', 'POST', '/ns/dispute', { reason_code: 'not_provided', description: 'They never came at all' });
  assert.equal(bad.status, 400);
  const ok = await call('P', 'POST', '/ns/dispute', { reason_code: 'client_no_show', description: 'Waited 40 minutes, nobody came.' });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(db.bookings[0].status, 'disputed');
  assert.equal(notes.find((n) => n.type === 'booking_dispute').userId, 'C');

  const view = await call('C', 'GET', '/ns/dispute');
  assert.equal(view.body.dispute.opened_by, 'provider');
  assert.equal(view.body.can_respond, true);
  assert.equal((await call('P', 'GET', '/ns/dispute')).body.can_respond, false);
  assert.equal((await call('P', 'POST', '/ns/dispute/response', { response: 'I am replying to myself here' })).status, 409);
  const reply = await call('C', 'POST', '/ns/dispute/response', { response: 'I was there, the door was locked.' });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
});
