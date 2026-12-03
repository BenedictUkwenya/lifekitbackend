process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveServicePlan } = require('../src/routes/serviceRoutes');
const { DEFAULTS } = require('../src/config/settings');

test('free plan allows the configured number of services', () => {
  assert.equal(resolveServicePlan({ subscription_tier: 'free' }, 1).limit, 1);
  assert.equal(resolveServicePlan({ subscription_tier: null }, 2).limit, 2);
  assert.equal(resolveServicePlan({ subscription_tier: 'free' }, 0).limit, 0);
});

test('free plan default is one service', () => {
  assert.equal(DEFAULTS.free_plan_services.value, 1);
  assert.equal(resolveServicePlan({ subscription_tier: 'free' }).limit, 1);
});

test('trial still counts as Pro and paid tiers are unchanged', () => {
  const future = new Date(Date.now() + 86400000).toISOString();
  assert.equal(resolveServicePlan({ subscription_tier: 'free', trial_end_date: future }, 1).limit, 3);
  assert.equal(resolveServicePlan({ subscription_tier: 'pro' }, 1).limit, 3);
  assert.equal(resolveServicePlan({ subscription_tier: 'business' }, 1).limit, Infinity);
});
