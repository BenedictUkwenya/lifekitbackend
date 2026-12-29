// Every paid plan must open the Gracy features it sells.
const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';
const { hasGracy, hasGracyListings, hasProTools } = require('../src/config/plans');

const soon = new Date(Date.now() + 86400000).toISOString();
const past = new Date(Date.now() - 86400000).toISOString();
// [who, profile, chat, listings, pro tools]
const cases = [
  ['Free', { subscription_tier: 'free' }, false, false, false],
  ['LifeKit Plus', { subscription_tier: 'free', newcomer_tier: 'plus', newcomer_expiry: soon }, true, false, false],
  ['LifeKit Plus that ended', { subscription_tier: 'free', newcomer_tier: 'plus', newcomer_expiry: past }, false, false, false],
  ['Helper Plus', { subscription_tier: 'plus', subscription_expiry: soon }, false, true, false],
  ['Helper Pro', { subscription_tier: 'pro', subscription_expiry: soon }, true, true, true],
  ['legacy business', { subscription_tier: 'Business' }, true, true, true],
  ['Helper Pro that ended', { subscription_tier: 'pro', subscription_expiry: past }, false, false, false],
  ['running trial', { subscription_tier: 'free', trial_end_date: soon }, true, true, true],
  ['no plan data', {}, false, false, false],
];
for (const [who, profile, chat, listings, pro] of cases) {
  test(`${who}: chat ${chat}, listing help ${listings}, pro tools ${pro}`, () => {
    assert.equal(hasGracy(profile), chat);
    assert.equal(hasGracyListings(profile), listings);
    assert.equal(hasProTools(profile), pro);
  });
}
