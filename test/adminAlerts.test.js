process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { supabaseAdmin } = require('../src/config/supabase');
const ns = require('../src/services/notificationService');
const { channelsFor } = require('../src/config/notificationChannels');

let inserted;
let recent;
function fake() {
  inserted = [];
  supabaseAdmin.from = (table) => {
    const q = { filters: {} };
    const c = {
      select: () => c, eq: (k, v) => { q.filters[k] = v; return c; }, gte: () => c, limit: () => c, single: () => c,
      insert: (row) => { inserted.push(row); return Promise.resolve({ error: null }); },
      then: (ok) => {
        if (table === 'profiles') return Promise.resolve({ data: [{ id: 'a1' }, { id: 'a2' }] }).then(ok);
        if (table === 'notifications') return Promise.resolve({ data: recent.includes(q.filters.user_id) ? [{ id: 'x' }] : [] }).then(ok);
        return Promise.resolve({ data: null }).then(ok);
      },
    };
    return c;
  };
}

test('every admin gets the alert; a repeat within 10 minutes is skipped', async () => {
  fake();
  recent = ['a2'];
  const r = await ns.notifyAdmins({ type: 'admin_listing', title: 'Listing to approve', message: 'x' });
  assert.equal(r.sent, 1);
  assert.deepEqual(inserted.map((n) => n.user_id), ['a1']);
  assert.equal(inserted[0].type, 'admin_listing');
});

test('admin alerts are pushed and emailed by default', () => {
  for (const t of ns.ADMIN_TYPES) {
    const ch = channelsFor(t, {}, true);
    assert.equal(ch.push, true, t);
    assert.equal(ch.email, true, t);
  }
});
