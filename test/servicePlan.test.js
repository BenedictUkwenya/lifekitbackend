process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveServicePlan } = require('../src/routes/serviceRoutes');
const { DEFAULTS } = require('../src/config/settings');
const plans = require('../src/config/plans');

const settings = Object.fromEntries(Object.entries(DEFAULTS).map(([k, v]) => [k, v.value]));
const future = () => new Date(Date.now() + 86400000).toISOString();
const past = () => new Date(Date.now() - 86400000).toISOString();

test('Helper listing limits follow the brief (1 / 3 / unlimited)', () => {
  assert.equal(resolveServicePlan({ subscription_tier: 'free' }, settings).limit, 1);
  assert.equal(resolveServicePlan({ subscription_tier: null }, settings).limit, 1);
  assert.equal(resolveServicePlan({ subscription_tier: 'plus' }, settings).limit, 3);
  assert.equal(resolveServicePlan({ subscription_tier: 'pro' }, settings).limit, Infinity);
  assert.equal(resolveServicePlan({ subscription_tier: 'business' }, settings).limit, Infinity);
});

test('free listing limit is read from settings', () => {
  assert.equal(DEFAULTS.free_plan_services.value, 1);
  assert.equal(resolveServicePlan({}, { ...settings, free_plan_services: 2 }).limit, 2);
  assert.equal(resolveServicePlan({}, { ...settings, free_plan_services: 0 }).limit, 0);
});

test('launch trial counts as Helper Plus but never lowers a paid plan', () => {
  const t = resolveServicePlan({ subscription_tier: 'free', trial_end_date: future() }, settings);
  assert.deepEqual([t.tier, t.isTrial, t.limit], ['plus', true, 3]);
  assert.equal(resolveServicePlan({ subscription_tier: 'free', trial_end_date: past() }, settings).limit, 1);
  assert.equal(resolveServicePlan({ subscription_tier: 'pro', trial_end_date: future() }, settings).limit, Infinity);
});

test('group creation: Free creates 2, Helper Pro (includes LifeKit Plus) unlimited', () => {
  assert.equal(plans.groupCreateLimit({ subscription_tier: 'free' }, settings), 2);
  assert.equal(plans.groupCreateLimit({ subscription_tier: 'plus' }, settings), 2);
  assert.equal(plans.groupCreateLimit({ subscription_tier: 'pro' }, settings), Infinity);
  assert.equal(plans.newcomerTier({ subscription_tier: 'business' }), 'plus');
});

test('plan catalog: GEL prices, yearly = 10 months, paid plans off by default', () => {
  const c = plans.planCatalog(settings);
  assert.equal(c.paid_plans_enabled, false);
  assert.equal(c.currency, 'GEL');
  const byId = (list, id) => list.find((p) => p.id === id);
  assert.equal(byId(c.newcomer, 'plus').monthly, 12);
  assert.equal(byId(c.newcomer, 'plus').yearly, 120);
  assert.equal(byId(c.helper, 'plus').monthly, 15);
  assert.equal(byId(c.helper, 'plus').popular, true);
  assert.equal(byId(c.helper, 'pro').monthly, 39);
  assert.equal(byId(c.helper, 'pro').yearly, 390);
  assert.equal(byId(c.helper, 'pro').listings, null);
  assert.equal(byId(c.helper, 'pro').includes_lifekit_plus, true);
  assert.equal(byId(c.helper, 'free').yearly, 0);
});
