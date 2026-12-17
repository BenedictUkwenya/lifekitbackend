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
ns.notifyUser = async (n) => { notes.push(n); };

const express = require('express');
const { supabaseAdmin } = require('../src/config/supabase');
const swapRoutes = require('../src/routes/swapRoutes');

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

const future = (days, h = 10) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + days); d.setUTCHours(h, 0, 0, 0); return d.toISOString(); };

function reset() {
  notes.length = 0;
  db = {
    profiles: [{ id: 'A', full_name: 'Ana Test' }, { id: 'B', full_name: 'Beka Test' }],
    services: [
      { id: 'sA1', provider_id: 'A', title: 'Guitar lessons', status: 'active', is_skill_swap_available: true },
      { id: 'sA2', provider_id: 'A', title: 'English tutoring', status: 'active', is_skill_swap_available: true },
      { id: 'sB1', provider_id: 'B', title: 'Haircut', status: 'active', is_skill_swap_available: true },
    ],
    swap_requests: [], swap_events: [], swap_wants: [], bookings: [], messages: [], platform_settings: [],
  };
  supabaseAdmin.from = table;
}

let server;
let base;
test.before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/swap-requests', swapRoutes);
  await new Promise((ok) => { server = app.listen(0, ok); });
  base = `http://127.0.0.1:${server.address().port}/swap-requests`;
});
test.after(() => server.close());

async function call(user, method, url, body) {
  const r = await fetch(base + url, {
    method,
    headers: { 'content-type': 'application/json', 'x-user': user },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json() };
}

test('full swap: propose → ask for something else → accept → cancel', async () => {
  reset();
  const p = await call('A', 'POST', '/', {
    proposer_service_id: 'sA1', target_user_id: 'B', target_service_id: 'sB1',
    proposer_time: future(2), target_time: future(3), proposer_minutes: 60, target_minutes: 60,
    proposer_place_type: 'online', notes: 'Hi!',
  });
  assert.equal(p.status, 201);
  const id = p.body.swap.id;
  assert.equal(db.swap_requests[0].turn_user_id, 'B');
  assert.equal(db.swap_events[0].kind, 'proposed');
  assert.equal(notes.at(-1).userId, 'B');

  // Not A's turn.
  const early = await call('A', 'PUT', `/${id}/accept`);
  assert.equal(early.status, 409);
  assert.equal(early.body.code, 'not_your_turn');

  // B would rather have English, on another day.
  const c = await call('B', 'PUT', `/${id}/counter`, {
    proposer_service_id: 'sA2', target_time: future(4, 15), kind: 'asked_instead', note: 'English instead?',
  });
  assert.equal(c.status, 200);
  const sw = db.swap_requests[0];
  assert.equal(sw.turn_user_id, 'A');
  assert.equal(sw.round, 2);
  assert.equal(sw.proposer_service_id, 'sA2');
  assert.equal(db.swap_events.at(-1).kind, 'asked_instead');
  assert.deepEqual(Object.keys(db.swap_events.at(-1).changes).sort(), ['proposer_service_id', 'target_time']);
  assert.equal(notes.at(-1).userId, 'A');

  // B can't counter twice in a row; nobody can ask for a service that isn't theirs.
  assert.equal((await call('B', 'PUT', `/${id}/counter`, { target_minutes: 90 })).body.code, 'not_your_turn');
  assert.equal((await call('A', 'PUT', `/${id}/counter`, { target_service_id: 'sA1' })).body.code, 'bad_service');
  assert.equal((await call('A', 'PUT', `/${id}/counter`, {})).body.code, 'no_changes');

  // A agrees: two free sessions, each with its own time and place.
  const a = await call('A', 'PUT', `/${id}/accept`);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(db.bookings.length, 2);
  const [give, get] = db.bookings;
  assert.deepEqual([give.service_id, give.provider_id, give.client_id], ['sA2', 'A', 'B']);
  assert.deepEqual([get.service_id, get.provider_id, get.client_id], ['sB1', 'B', 'A']);
  assert.equal(give.scheduled_time, sw.proposer_time);
  assert.equal(get.scheduled_time, future(4, 15));
  assert.match(give.location_details, /Online/);
  assert.equal(Number(give.total_price), 0);
  assert.equal(sw.status, 'accepted');
  assert.equal(sw.booking_id, give.id);
  assert.equal(sw.reverse_booking_id, get.id);

  // Either side can cancel at any time: both sessions go with it.
  const x = await call('B', 'PUT', `/${id}/cancel`, { reason: "I can't make it" });
  assert.equal(x.status, 200);
  assert.equal(sw.status, 'cancelled');
  assert.equal(sw.cancelled_by, 'B');
  assert.deepEqual(db.bookings.map((b) => b.status), ['cancelled', 'cancelled']);
  assert.equal(notes.at(-1).userId, 'A');
  assert.equal((await call('A', 'PUT', `/${id}/cancel`)).status, 409); // already cancelled
});

test('decline is only for the person whose turn it is; strangers see nothing', async () => {
  reset();
  const p = await call('A', 'POST', '/', { proposer_service_id: 'sA1', target_user_id: 'B', target_service_id: 'sB1', scheduled_time: future(2) });
  const id = p.body.swap.id;
  // Old app versions send one time: both halves get it.
  assert.equal(db.swap_requests[0].proposer_time, db.swap_requests[0].target_time);
  assert.equal((await call('A', 'PUT', `/${id}/decline`)).body.code, 'not_your_turn');
  assert.equal((await call('C', 'PUT', `/${id}/decline`)).status, 404);
  assert.equal((await call('C', 'GET', `/${id}`)).status, 404);
  const d = await call('B', 'PUT', `/${id}/decline`, { reason: 'Not what I need' });
  assert.equal(d.status, 200);
  assert.equal(db.swap_requests[0].status, 'declined');
  assert.equal(db.swap_requests[0].decline_reason, 'Not what I need');
});

test('notes go on the timeline and notify the other person', async () => {
  reset();
  const id = (await call('A', 'POST', '/', { proposer_service_id: 'sA1', target_user_id: 'B', scheduled_time: future(2) })).body.swap.id;
  const n = await call('B', 'POST', `/${id}/note`, { note: 'Where exactly?' });
  assert.equal(n.status, 201);
  assert.equal(db.swap_events.at(-1).kind, 'note');
  assert.equal(notes.at(-1).userId, 'A');
  // A category-only offer can't be accepted until the target picks a service.
  const a = await call('B', 'PUT', `/${id}/accept`);
  assert.equal(a.body.code, 'needs_target_service');
  const a2 = await call('B', 'PUT', `/${id}/accept`, { target_service_id: 'sB1' });
  assert.equal(a2.status, 200, JSON.stringify(a2.body));
});

test('wants list: add, list, remove, and mutual matches first', async () => {
  reset();
  assert.equal((await call('A', 'POST', '/wants', { label: '  Haircut ' })).status, 201);
  assert.equal((await call('A', 'POST', '/wants', { label: '' })).status, 400);
  db.swap_wants.push({ id: 'w2', user_id: 'B', label: 'guitar' });
  const mine = await call('A', 'GET', '/wants');
  assert.deepEqual(mine.body.wants.map((w) => w.label), ['Haircut']);

  db.services.push({ id: 'sC1', provider_id: 'C', title: 'Yoga', status: 'active', is_skill_swap_available: true });
  db.services.forEach((s) => { if (s.provider_id !== 'A') s.provider = { id: s.provider_id }; });
  const list = await call('A', 'GET', '/available-services');
  const first = list.body.services[0];
  assert.equal(first.id, 'sB1');
  assert.equal(first.mutual_match, true);

  const del = await call('A', 'DELETE', `/wants/${mine.body.wants[0].id}`);
  assert.equal(del.status, 200);
  assert.equal(db.swap_wants.filter((w) => w.user_id === 'A').length, 0);
});


// ── Lifecycle fixes (17 Dec 2026) ───────────────────────────────────────────
const past = (days, h = 10) => future(-days, h);

async function acceptedSwap() {
  const id = (await call('A', 'POST', '/', {
    proposer_service_id: 'sA1', target_user_id: 'B', target_service_id: 'sB1',
    proposer_time: future(2), target_time: future(3),
  })).body.swap.id;
  assert.equal((await call('B', 'PUT', `/${id}/accept`)).status, 200);
  return { id, sw: db.swap_requests.find((s) => s.id === id) };
}

test('a swap cannot be cancelled once one of its sessions happened', async () => {
  reset();
  const { id, sw } = await acceptedSwap();
  const give = db.bookings.find((b) => b.id === sw.booking_id);
  const view = await call('A', 'GET', `/${id}`);
  assert.equal(view.body.swap.can_cancel, true);

  give.status = 'completed';
  const v2 = await call('A', 'GET', `/${id}`);
  assert.equal(v2.body.swap.can_cancel, false);
  assert.equal(v2.body.swap.cancel_blocked, 'session_happened');
  const x = await call('B', 'PUT', `/${id}/cancel`);
  assert.equal(x.status, 409);
  assert.equal(x.body.code, 'session_happened');
  assert.equal(sw.status, 'accepted');
});

test('one session done, the other cancelled: the swap ends as partial; both done: completed', async () => {
  reset();
  const { id, sw } = await acceptedSwap();
  db.bookings.find((b) => b.id === sw.booking_id).status = 'completed';
  db.bookings.find((b) => b.id === sw.reverse_booking_id).status = 'cancelled';
  const v = await call('A', 'GET', `/${id}`);
  assert.equal(v.body.swap.status, 'partial');
  assert.equal(sw.status, 'partial');
  assert.equal(db.swap_events.at(-1).kind, 'partial');
  assert.deepEqual(notes.slice(-2).map((n) => n.type), ['swap_update', 'swap_update']);

  reset();
  const b = await acceptedSwap();
  db.bookings.forEach((x) => { x.status = 'completed'; });
  notes.length = 0;
  await call('A', 'GET', '/outgoing');
  await call('B', 'GET', '/incoming'); // second look must not notify again
  assert.equal(b.sw.status, 'completed');
  assert.equal(notes.filter((n) => n.type === 'swap_completed').length, 2);
});

test('unanswered offers expire when listed, both people are told once', async () => {
  reset();
  const id = (await call('A', 'POST', '/', {
    proposer_service_id: 'sA1', target_user_id: 'B', target_service_id: 'sB1', scheduled_time: future(5),
  })).body.swap.id;
  const sw = db.swap_requests.find((s) => s.id === id);
  sw.expires_at = past(1);
  notes.length = 0;
  const list = await call('B', 'GET', '/incoming');
  assert.equal(list.body.swaps[0].status, 'expired');
  assert.equal(list.body.swaps[0].my_turn, false);
  await call('A', 'GET', '/outgoing');
  assert.deepEqual(notes.map((n) => n.userId).sort(), ['A', 'B']);
  assert.equal((await call('B', 'PUT', `/${id}/accept`)).status, 409);
});

test('contact details are hidden in messages before a swap is agreed', async () => {
  reset();
  const id = (await call('A', 'POST', '/', {
    proposer_service_id: 'sA1', target_user_id: 'B', target_service_id: 'sB1', scheduled_time: future(2),
    notes: 'text me on +995 555 123 456',
  })).body.swap.id;
  assert.doesNotMatch(db.swap_requests[0].notes, /555/);
  const n = await call('B', 'POST', `/${id}/note`, { note: 'my insta is @beka_cuts' });
  assert.equal(n.body.masked, true);
  assert.doesNotMatch(db.swap_events.at(-1).note, /beka_cuts/);
  // Once agreed, people can share details to meet.
  await call('B', 'PUT', `/${id}/accept`);
  const n2 = await call('B', 'POST', `/${id}/note`, { note: 'my insta is @beka_cuts' });
  assert.equal(n2.body.masked, false);
});
