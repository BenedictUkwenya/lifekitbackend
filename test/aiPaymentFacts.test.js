const test = require('node:test');
const assert = require('node:assert/strict');
const { paymentFacts } = require('../src/services/aiPaymentFacts');

const settings = { service_fee_percent: 5, service_fee_min_gel: 0, bank_fee_percent: 0, free_cancellation_hours: 24 };

test('with card payments on, the AI explains the booking fee from settings', () => {
  const text = paymentFacts(settings, true);
  assert.match(text, /booking fee of 5% of the price, by card/);
  assert.match(text, /at least 24 hours before/);
  assert.match(text, /directly to the provider/);
  assert.doesNotMatch(text, /at least 0 GEL|bank card fee/);
});

test('a minimum fee and bank fee are mentioned when set', () => {
  const text = paymentFacts({ ...settings, service_fee_min_gel: 2, bank_fee_percent: 3 }, true);
  assert.match(text, /at least 2 GEL/);
  assert.match(text, /3% bank card fee/);
});

test('with card payments off or no fee, no fee is promised', () => {
  assert.doesNotMatch(paymentFacts(settings, false), /booking fee/);
  assert.doesNotMatch(paymentFacts({ ...settings, service_fee_percent: 0 }, true), /booking fee/);
});
