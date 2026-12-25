process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');

// Caller = x-user header. Notifications are recorded.
require.cache[require.resolve('../src/middleware/authMiddleware')] = {
  id: 'auth', filename: 'auth', loaded: true,
  exports: (req, _res, next) => { req.user = { id: req.headers['x-user'] }; next(); },
};
const notes = [];
const ns = require('../src/services/notificationService');
ns.notifyUser = async (n) => { notes.push(n); db.notifications.push({ user_id: n.userId, reference_id: n.referenceId, type: n.type }); };

const express = require('express');
const { supabaseAdmin } = require('../src/config/supabase');
const favouriteRoutes = require('../src/routes/favouriteRoutes');
const { nudgeAfterService } = require('../src/services/bookingLifecycle');

let db;
function table(name) {
  const rows = db[name] || (db[name] = []);
  const q = { filters: [], op: 'select', rows: null, single: false };
  const run = () => {
    if (q.op === 'upsert') {
      for (const r of q.rows) if (!rows.some((x) => x.user_id === r.user_id && x.provider_id === r.provider_id)) rows.push({ created_at: new Date().toISOString(), ...r });
      return q.rows;
    }
    const r = rows.filter((row) => q.filters.every((f) => f(row)));
    if (q.op === 'delete') r.forEach((row) => rows.splice(rows.indexOf(row), 1));
    // join profiles:provider_id for the favourites list
    return name === 'favourite_providers' && q.op === 'select'
      ? r.map((x) => ({ ...x, profiles: db.profiles.find((p) => p.id === x.provider_id) || null }))
      : r;
  };
  const api = {
    select: () => api,
    eq: (k, v) => { q.filters.push((r) => r[k] === v); return api; },
    gte: (k, v) => { q.filters.push((r) => r[k] != null && r[k] >= v); return api; },
    in: (k, vs) => { q.filters.push((r) => vs.includes(r[k])); return api; },
    order: () => api, limit: () => api,
    upsert: (x) => { q.op = 'upsert'; q.rows = Array.isArray(x) ? x : [x]; return api; },
    delete: () => { q.op = 'delete'; return api; },
    maybeSingle: () => { q.single = true; return api; },
    then: (res, rej) => Promise.resolve().then(() => {
      const r = run();
      return { data: q.single ? (r[0] || null) : r, error: null };
    }).then(res, rej),
  };
  return api;
}
const C = '11111111-1111-4111-8111-111111111111';
const P = '22222222-2222-4222-8222-222222222222';
const GONE = '33333333-3333-4333-8333-333333333333';
function reset() {
  notes.length = 0;
  db = {
    profiles: [
      { id: C, full_name: 'Client', language: 'en' },
      { id: P, full_name: 'Nino Provider', profile_picture_url: 'https://x/p.jpg', language: 'ka' },
      { id: GONE, full_name: 'Deleted', status: 'deleted' },
    ],
    favourite_providers: [], bookings: [], reviews: [], notifications: [], platform_settings: [],
  };
  supabaseAdmin.from = table;
}

async function call(method, path, user = C) {
  const app = express();
  app.use(express.json());
  app.use('/favourites', favouriteRoutes);
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { 'x-user': user } });
    return { status: res.status, body: await res.json() };
  } finally { server.close(); }
}

test('a customer can save, list and remove a favourite provider', async () => {
  reset();
  assert.equal((await call('PUT', `/favourites/${P}`)).status, 200);
  assert.equal((await call('PUT', `/favourites/${P}`)).status, 200); // idempotent
  const list = await call('GET', '/favourites');
  assert.deepEqual(list.body.favourites.map((f) => [f.provider_id, f.full_name]), [[P, 'Nino Provider']]);
  assert.equal((await call('DELETE', `/favourites/${P}`)).body.favourite, false);
  assert.equal((await call('GET', '/favourites')).body.favourites.length, 0);
});

test('favourites refuse yourself, bad ids and deleted providers; lists stay per user', async () => {
  reset();
  assert.equal((await call('PUT', `/favourites/${C}`)).status, 400);
  assert.equal((await call('PUT', '/favourites/not-a-uuid')).status, 400);
  assert.equal((await call('PUT', `/favourites/${GONE}`)).status, 404);
  await call('PUT', `/favourites/${P}`);
  assert.equal((await call('GET', '/favourites', P)).body.favourites.length, 0);
});

test('after a completed booking the customer gets one review / book-again nudge', async () => {
  reset();
  const now = new Date();
  const ago = (h) => new Date(now.getTime() - h * 3600 * 1000).toISOString();
  db.bookings.push(
    { id: 'b1', client_id: C, status: 'completed', completed_at: ago(5), services: { title: 'Yoga' } },
    { id: 'b2', client_id: C, status: 'completed', completed_at: ago(6), services: { title: 'Cleaning' } },
    { id: 'b3', client_id: C, status: 'completed', completed_at: ago(24 * 10), services: { title: 'Old' } },
    { id: 'b4', client_id: C, status: 'booked', completed_at: null, services: { title: 'Future' } },
  );
  db.reviews.push({ booking_id: 'b2', reviewer_id: C }); // already reviewed
  assert.deepEqual(await nudgeAfterService({ now }), { sent: 1 });
  assert.equal(notes[0].referenceId, 'b1');
  assert.equal(notes[0].type, 'booking_review_nudge');
  assert.match(notes[0].message, /Yoga/);
  assert.deepEqual(await nudgeAfterService({ now }), { sent: 0 }); // only once
});
