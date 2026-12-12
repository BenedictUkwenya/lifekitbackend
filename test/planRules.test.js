process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const plans = require('../src/config/plans');
const { DEFAULTS } = require('../src/config/settings');
const { computeBankFee, computeServiceFee } = require('../src/services/pricing');
const { payoutLine } = require('../src/services/compliance');

const settings = Object.fromEntries(Object.entries(DEFAULTS).map(([k, v]) => [k, v.value]));
const day = 86400000;
const item = (id, live, parked, created) => ({ id, live, parked, created_at: new Date(created * day).toISOString() });

test('downgrade keeps the oldest live items and parks the rest', () => {
  const items = [item('a', true, false, 1), item('b', true, false, 2), item('c', true, false, 3)];
  assert.deepEqual(plans.planVisibility(items, 1), { hide: ['b', 'c'], restore: [] });
  assert.deepEqual(plans.planVisibility(items, Infinity), { hide: [], restore: [] });
});

test('the person can choose which stay live', () => {
  const items = [item('a', true, false, 1), item('b', false, true, 2), item('c', false, true, 3)];
  assert.deepEqual(plans.planVisibility(items, 1, ['c']), { hide: ['a'], restore: ['c'] });
});

test('an upgrade brings parked items back, up to the new limit', () => {
  const items = [item('a', true, false, 1), item('b', false, true, 2), item('c', false, true, 3), item('d', false, false, 4)];
  assert.deepEqual(plans.planVisibility(items, 3), { hide: [], restore: ['b', 'c'] });
  // drafts ('d': neither live nor parked) are never touched
  assert.deepEqual(plans.planVisibility(items, Infinity), { hide: [], restore: ['b', 'c'] });
});

test('an ended paid period counts as Free', () => {
  const past = new Date(Date.now() - day).toISOString();
  const future = new Date(Date.now() + day).toISOString();
  assert.equal(plans.helperTier({ subscription_tier: 'pro', subscription_expiry: past }), 'free');
  assert.equal(plans.helperTier({ subscription_tier: 'pro', subscription_expiry: future }), 'pro');
  assert.equal(plans.listingLimit({ subscription_tier: 'plus', subscription_expiry: past }, settings).limit, 1);
});

test('commission: launch rate for the first 90 days from approval, then the after rate', () => {
  // Launch default is 0% (providers pay no commission, decided 12 Dec 2026);
  // the rule is tested with a 3% launch rate set by an admin.
  assert.equal(settings.provider_commission_percent, 0);
  const s = { ...settings, provider_commission_percent: 3, provider_commission_after_percent: 8 };
  const profile = { provider_reviewed_at: '2026-12-01T00:00:00Z', created_at: '2026-01-01T00:00:00Z' };
  assert.equal(plans.commissionPercentFor(profile, '2027-01-15T00:00:00Z', s), 3);
  assert.equal(plans.commissionPercentFor(profile, '2027-03-15T00:00:00Z', s), 8);
  // no approval date: counted from sign-up
  assert.equal(plans.commissionPercentFor({ created_at: '2026-01-01T00:00:00Z' }, '2026-02-01T00:00:00Z', s), 3);
  assert.equal(plans.commissionPercentFor(null, null, s), 3);
  // defaults: no commission before or after launch
  assert.equal(plans.commissionPercentFor(profile, '2027-06-01T00:00:00Z', settings), 0);
});

test('bank fee: off by default (the 5% fee covers Flitt); when set, % of price + service fee', () => {
  assert.equal(settings.bank_fee_percent, 0);
  const fee = computeServiceFee(100, settings.service_fee_percent); // 5.00
  assert.equal(computeBankFee(100 + fee, 3), 3.15);
  assert.equal(computeBankFee(100 + fee, settings.bank_fee_percent), 0);
  assert.equal(computeBankFee(0, 3), 0);
});

test('payout share ignores the bank fee the customer paid', () => {
  const line = payoutLine({ service_price: 100, service_fee: 5, bank_fee: 3.15, total_amount: 108.15 }, 3);
  assert.deepEqual(line, { service_part: 100, commission: 3, amount: 97 });
});

test('Gracy is only listed on Free when Free has an allowance', () => {
  const free = (s) => plans.planCatalog(s).newcomer.find((p) => p.id === 'free').features;
  assert.equal(free(settings).includes('gracy_limited'), false);
  assert.equal(free({ ...settings, gracy_daily_limit_free: 5 }).includes('gracy_limited'), true);
  const c = plans.planCatalog(settings);
  assert.equal(c.bank_fee_percent, 0);
  assert.equal(c.commission_percent, 0);
  assert.equal(c.commission_launch_days, 90);
});
