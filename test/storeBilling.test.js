process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const store = require('../src/services/storeBilling');
const { productInfo, productIdsBySide } = require('../src/config/storeProducts');
const { newcomerTier, groupCreateLimit } = require('../src/config/plans');

const NOW = new Date('2027-03-01T12:00:00Z');
const LATER = '2027-04-01T12:00:00Z';
const EARLIER = '2027-02-01T12:00:00Z';

test('product ids map to plans', () => {
  assert.deepEqual(productInfo('lifekit_helper_pro_yearly'), { side: 'helper', tier: 'pro', period: 'yearly' });
  assert.equal(productInfo('nope'), null);
  assert.equal(productIdsBySide().newcomer.plus.monthly, 'lifekit_plus_monthly');
});

test('Google: active, cancelled-but-paid, expired', () => {
  const sub = (state, expiry) => ({
    subscriptionState: state,
    acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING',
    externalAccountIdentifiers: { obfuscatedExternalAccountId: 'user-1' },
    lineItems: [{ productId: 'lifekit_helper_plus_monthly', expiryTime: expiry, autoRenewingPlan: { autoRenewEnabled: true } }],
  });
  const a = store.entitlementFromGoogle(sub('SUBSCRIPTION_STATE_ACTIVE', LATER), 'lifekit_helper_plus_monthly', NOW);
  assert.equal(a.active, true);
  assert.equal(a.userRef, 'user-1');
  assert.equal(a.needsAck, true);
  assert.equal(a.product.tier, 'plus');
  assert.equal(store.entitlementFromGoogle(sub('SUBSCRIPTION_STATE_CANCELED', LATER), 'x', NOW).active, true);
  assert.equal(store.entitlementFromGoogle(sub('SUBSCRIPTION_STATE_EXPIRED', EARLIER), 'x', NOW).active, false);
  assert.equal(store.entitlementFromGoogle(sub('SUBSCRIPTION_STATE_ON_HOLD', LATER), 'x', NOW).active, false);
});

test('Apple: bundle, expiry and refunds decide access', () => {
  const tx = (extra) => ({
    bundleId: 'com.rosclan.lifekit', productId: 'lifekit_plus_yearly', originalTransactionId: 2000001,
    expiresDate: Date.parse(LATER), appAccountToken: 'user-1', ...extra,
  });
  const ok = store.entitlementFromApple(tx(), { autoRenewStatus: 1 }, NOW);
  assert.equal(ok.active, true);
  assert.equal(ok.originalTransactionId, '2000001');
  assert.equal(ok.autoRenew, true);
  assert.equal(store.entitlementFromApple(tx({ revocationDate: Date.parse(EARLIER) }), null, NOW).active, false);
  assert.equal(store.entitlementFromApple(tx({ expiresDate: Date.parse(EARLIER) }), null, NOW).active, false);
  const other = store.entitlementFromApple(tx({ bundleId: 'com.other' }), null, NOW);
  assert.equal(other.active, false);
  assert.equal(other.wrongApp, true);
});

test('best plan per side ignores lapsed and revoked rows', () => {
  const best = store.bestPlans([
    { side: 'helper', tier: 'plus', status: 'active', expires_at: LATER },
    { side: 'helper', tier: 'pro', status: 'expired', expires_at: EARLIER },
    { side: 'helper', tier: 'pro', status: 'revoked', expires_at: LATER },
    { side: 'newcomer', tier: 'plus', status: 'active', expires_at: LATER },
  ], NOW);
  assert.equal(best.helper.tier, 'plus');
  assert.equal(best.newcomer.tier, 'plus');
  assert.equal(store.bestPlans([], NOW).helper, null);
});

test('decodeJws reads the payload and survives junk', () => {
  const jws = `x.${Buffer.from(JSON.stringify({ a: 1 })).toString('base64url')}.y`;
  assert.deepEqual(store.decodeJws(jws), { a: 1 });
  assert.equal(store.decodeJws('nope'), null);
});

test('LifeKit Plus bought on its own lifts the group limit until it expires', () => {
  const settings = { free_groups_created: 2 };
  assert.equal(newcomerTier({ newcomer_tier: 'plus', newcomer_expiry: LATER }, NOW), 'plus');
  assert.equal(newcomerTier({ newcomer_tier: 'plus', newcomer_expiry: EARLIER }, NOW), 'free');
  assert.equal(newcomerTier({ subscription_tier: 'pro' }, NOW), 'plus');
  assert.equal(groupCreateLimit({ newcomer_tier: 'plus', newcomer_expiry: LATER }, settings, NOW), Infinity);
  assert.equal(groupCreateLimit({}, settings, NOW), 2);
});
