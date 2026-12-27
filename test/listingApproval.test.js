// Brief task 9: a new listing and any edit to a live listing wait for admin
// approval; the live version stays unchanged until then. Exercises the real
// PUT /services/:id route in-process with stubbed Supabase clients.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test';
process.env.STRIPE_SECRET_KEY = 'sk_test_dummy';
process.env.GEMINI_API_KEY = 'test';

const { supabase, supabaseAdmin } = require('../src/config/supabase');
const { invalidateSettingsCache } = require('../src/config/settings');
const autoTranslate = require('../src/utils/autoTranslate');
// No network: stub translation before the routes capture it.
autoTranslate.translateFields = async () => ({});
const app = require('../index.js');

let existing;
let updates;

/** Chainable query stub: every filter returns itself; awaiting gives `result`. */
function chain(result, onUpdate) {
  const q = {
    update(payload) { onUpdate?.(payload); return q; },
    then(res, rej) { return Promise.resolve(result()).then(res, rej); },
    maybeSingle: () => Promise.resolve(result()),
    single: () => Promise.resolve(result()),
  };
  for (const m of ['select', 'eq', 'neq', 'in', 'is', 'order', 'limit', 'insert', 'upsert', 'or']) q[m] = () => q;
  return q;
}

function reset(service) {
  existing = { id: 's1', provider_id: 'p1', status: 'active', title: 'Old title', price: 50, edit_count: 0, pending_changes: null, ...service };
  updates = [];
  invalidateSettingsCache();
}

let server;
let base;
before(async () => {
  supabase.auth.getUser = async () => ({ data: { user: { id: 'p1' } }, error: null });
  // The public client must never be used for data.
  supabase.from = (table) => { throw new Error('public client used for ' + table); };
  const services = () => {
    let pending = null;
    return chain(
      () => (pending ? { data: { ...existing, ...pending }, error: null } : { data: existing, error: null }),
      (payload) => { pending = payload; updates.push(payload); },
    );
  };
  // Settings: approval on, provider verification off so publishing isn't
  // blocked by account checks in this test.
  supabaseAdmin.from = (table) => (table === 'services' ? services() : chain(() => (table === 'platform_settings'
    ? { data: [{ key: 'provider_verification_required', value: false }], error: null }
    : { data: null, error: null })));
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => reset());

const put = (body) => fetch(`${base}/services/s1`, {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' },
  body: JSON.stringify(body),
});

test('an edit to a live listing is parked; the live fields are not changed', async () => {
  const res = await put({ title: 'New title', price: 50, status: 'active' });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.pending_review, true);
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].pending_changes, { title: 'New title' }, 'unchanged price is not an edit');
  assert.equal(updates[0].title, undefined);
  assert.equal(updates[0].status, undefined);
});

test('publishing a draft sends it to the approval queue', async () => {
  reset({ status: 'draft', price: 0 });
  const res = await put({ title: 'Braids', price: 80, status: 'active' });
  const body = await res.json();
  assert.equal(body.pending_review, true);
  assert.equal(updates[0].status, 'pending');
  assert.equal(updates[0].title, 'Braids', 'a listing that is not live is edited directly');
});

test('taking a live listing offline needs no approval', async () => {
  const res = await put({ status: 'draft' });
  const body = await res.json();
  assert.equal(body.pending_review, undefined);
  assert.equal(updates[0].status, 'draft');
});

test('a suspended provider cannot republish', async () => {
  reset({ status: 'hidden', hidden_reason: 'suspended' });
  const res = await put({ status: 'active' });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).code, 'provider_suspended');
});

test('a price must be a sensible number', async () => {
  for (const price of [-5, 'abc', 1e9]) {
    const res = await put({ price });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, 'invalid_price');
  }
  assert.equal(updates.length, 0);
});
