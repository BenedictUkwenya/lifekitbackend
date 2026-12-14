process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { supabaseAdmin } = require('../src/config/supabase');
const settings = require('../src/config/settings');
const budget = require('../src/services/apiBudget');

let dbCount;
let dbWorks;
function stub({ limit = 3, works = true } = {}) {
  dbCount = 0;
  dbWorks = works;
  budget._test.local.clear();
  budget._test.alerted.clear();
  settings.getSettings = async () => ({ google_places_daily_limit: limit, google_photos_daily_limit: limit });
  supabaseAdmin.rpc = async () => {
    if (!dbWorks) return { data: null, error: { message: 'relation does not exist' } };
    dbCount += 1;
    return { data: dbCount, error: null };
  };
  // notifyAdmins reads admins; return none so no alert is sent in tests.
  supabaseAdmin.from = () => ({ select: () => ({ eq: async () => ({ data: [] }) }) });
}

test('allows calls up to the daily limit, then refuses', async () => {
  stub({ limit: 2 });
  await budget.spend('google_places');
  await budget.spend('google_places');
  await assert.rejects(budget.spend('google_places'), (e) => e.code === 'budget_exceeded');
});

test('limit 0 means no Google calls at all', async () => {
  stub({ limit: 0 });
  await assert.rejects(budget.spend('google_photos'), (e) => e.code === 'budget_exceeded');
  assert.equal(dbCount, 0);
});

test('still limits per instance when the counter table is missing', async () => {
  stub({ limit: 1, works: false });
  await budget.spend('google_places');
  await assert.rejects(budget.spend('google_places'), (e) => e.code === 'budget_exceeded');
});
