process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { effectivePlans } = require('../src/services/planGrants');

const NOW = new Date('2027-03-01T12:00:00Z');
const SOON = '2027-03-08T12:00:00Z';
const LATER = '2027-07-14T12:00:00Z';
const PAST = '2027-02-01T12:00:00Z';
const storePlus = { side: 'helper', tier: 'plus', status: 'active', expires_at: SOON };

test('a given Pro beats a store Plus and keeps its own end date', () => {
  const eff = effectivePlans({ granted_tier: 'pro', granted_expiry: LATER }, [storePlus], NOW);
  assert.deepEqual(eff.helper, { tier: 'pro', expires_at: LATER });
});

test('store lapse leaves the given plan in place', () => {
  const lapsed = { ...storePlus, status: 'expired', expires_at: PAST };
  const eff = effectivePlans({ granted_tier: 'pro', granted_expiry: LATER }, [lapsed], NOW);
  assert.equal(eff.helper.tier, 'pro');
});

test('a given plan with no end date wins a tie', () => {
  const eff = effectivePlans({ granted_tier: 'plus', granted_expiry: null }, [storePlus], NOW);
  assert.deepEqual(eff.helper, { tier: 'plus', expires_at: null });
});

test('an expired grant falls back to the store plan, then to free', () => {
  const p = { granted_tier: 'pro', granted_expiry: PAST };
  assert.equal(effectivePlans(p, [storePlus], NOW).helper.tier, 'plus');
  assert.equal(effectivePlans(p, [], NOW).helper, null);
});

test('legacy "business" counts as Pro; newcomer grant gives LifeKit Plus', () => {
  const eff = effectivePlans({ granted_tier: 'business', granted_newcomer_tier: 'plus' }, [], NOW);
  assert.equal(eff.helper.tier, 'pro');
  assert.deepEqual(eff.newcomer, { tier: 'plus', expires_at: null });
});
