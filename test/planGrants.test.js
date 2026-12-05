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

test('daily recheck restores only accounts that still hold another plan', async () => {
  const { supabaseAdmin } = require('../src/config/supabase');
  const { recheckEndedPlans } = require('../src/services/planGrants');
  const updates = [];
  const profiles = {
    a: { id: 'a', granted_tier: 'pro', granted_expiry: LATER }, // grant still running
    b: { id: 'b', granted_tier: null, granted_expiry: null }, // store plan still running
    c: { id: 'c', granted_tier: null, granted_expiry: null }, // nothing left
  };
  const store = [{ user_id: 'b', side: 'helper', tier: 'plus', status: 'active', expires_at: LATER }];
  // Minimal chainable fake: every filter returns the chain; awaiting it gives `result`.
  const chain = (result) => {
    const c = {
      select: () => c, neq: () => c, lte: () => c, not: () => c, in: () => c, eq: () => c,
      maybeSingle: () => Promise.resolve(result.single || { data: null }),
      then: (ok, bad) => Promise.resolve(result).then(ok, bad),
    };
    return c;
  };
  supabaseAdmin.from = (table) => {
    if (table === 'store_subscriptions') return chain({ data: store });
    if (table === 'profiles') {
      return {
        select: (cols) => {
          if (cols.startsWith('id,')) return chain({ data: Object.values(profiles) });
          let id;
          const c = chain({});
          c.eq = (_k, v) => { id = v; return c; };
          c.maybeSingle = () => Promise.resolve({ data: profiles[id] });
          return c;
        },
        update: (u) => ({ eq: (_k, id) => { updates.push({ id, ...u }); return Promise.resolve({ error: null }); } }),
      };
    }
    return chain({ data: [] });
  };
  const out = await recheckEndedPlans(NOW);
  assert.equal(out.checked, 3);
  assert.equal(out.restored, 2);
  assert.deepEqual(updates.map((u) => [u.id, u.subscription_tier]).sort(), [['a', 'pro'], ['b', 'plus']]);
});
