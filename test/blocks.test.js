process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { supabaseAdmin } = require('../src/config/supabase');
const { isBlockedBetween } = require('../src/services/blocks');

function stub(rows) {
  let filter = null;
  supabaseAdmin.from = () => ({ select: () => ({ or: (f) => { filter = f; return { limit: async () => ({ data: rows }) }; } }) });
  return () => filter;
}

test('a block counts in both directions', async () => {
  const filter = stub([{ blocker_id: 'b' }]);
  assert.equal(await isBlockedBetween('a', 'b'), true);
  assert.match(filter(), /blocker_id\.eq\.a,blocked_id\.eq\.b/);
  assert.match(filter(), /blocker_id\.eq\.b,blocked_id\.eq\.a/);
});

test('no block, yourself or a missing person is fine', async () => {
  stub([]);
  assert.equal(await isBlockedBetween('a', 'b'), false);
  stub([{ blocker_id: 'a' }]);
  assert.equal(await isBlockedBetween('a', 'a'), false);
  assert.equal(await isBlockedBetween('a', null), false);
});
