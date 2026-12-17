process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeServiceOptions, fromPrice, optionSubsetTotals, isActiveCategory, MAX_OPTIONS,
} = require('../src/services/serviceOptions');
const { isValidServiceTotal } = require('../src/routes/bookingRoutes');

test('service options: tidies names, notes, units and prices', () => {
  const { options } = normalizeServiceOptions([
    { id: 'cat-1', name: '  Braids   size 5 ', price: '10', unit: 'service', note: '  Hair  included ' },
    { name: 'Braids size 10', price: 17.456, unit: 'weird' },
    { name: 'Lesson', price: 30, unit: 'hour', note: '' },
  ]);
  assert.deepEqual(options, [
    { name: 'Braids size 5', price: 10, unit: 'service', note: 'Hair included', id: 'cat-1' },
    { name: 'Braids size 10', price: 17.46, unit: 'service' },
    { name: 'Lesson', price: 30, unit: 'hour' },
  ]);
});

test('service options: rejects bad input with a code', () => {
  assert.equal(normalizeServiceOptions('x').code, 'invalid_service_options');
  assert.equal(normalizeServiceOptions([{ name: ' ', price: 5 }]).code, 'service_option_name_required');
  assert.equal(normalizeServiceOptions([{ name: 'A', price: 5 }, { name: 'a', price: 6 }]).code, 'duplicate_service_option');
  assert.equal(normalizeServiceOptions([{ name: 'A', price: -1 }]).code, 'invalid_service_option_price');
  assert.equal(normalizeServiceOptions([{ name: 'A', price: 'abc' }]).code, 'invalid_service_option_price');
  const many = Array.from({ length: MAX_OPTIONS + 1 }, (_, i) => ({ name: `S${i}`, price: 1 }));
  assert.equal(normalizeServiceOptions(many).code, 'too_many_service_options');
  assert.deepEqual(normalizeServiceOptions(null), { options: [] });
});

test('service options: a draft may have no price yet, publishing needs one', () => {
  assert.ok(normalizeServiceOptions([{ name: 'Manicure', price: 0 }]).options);
  assert.equal(
    normalizeServiceOptions([{ name: 'Manicure', price: 0 }], { requirePrices: true }).code,
    'service_option_price_required',
  );
});

test('from price is the cheapest priced service', () => {
  assert.equal(fromPrice([{ price: 45 }, { price: 30 }, { price: 0 }]), 30);
  assert.equal(fromPrice([]), 0);
});

test('booking totals: any mix of services, including beyond the first 12', () => {
  const options = Array.from({ length: 15 }, (_, i) => ({ name: `S${i}`, price: i + 1 }));
  const sums = optionSubsetTotals(options);
  assert.ok(sums.has(1500)); // the 15th service alone
  assert.ok(sums.has(12000)); // all of them: 1+…+15 = 120
  assert.equal(sums.has(0), false);
  const svc = { price: 1, service_options: options };
  assert.equal(isValidServiceTotal(svc, 15), true);
  assert.equal(isValidServiceTotal(svc, 30), true); // 15 × quantity 2, or a mix
  assert.equal(isValidServiceTotal(svc, 0.5), false);
});

test('booking totals: size options (10 / 17 GEL) times a quantity', () => {
  const svc = { price: 10, service_options: [{ name: 'Size 5', price: 10 }, { name: 'Size 10', price: 17 }] };
  assert.equal(isValidServiceTotal(svc, 17), true);
  assert.equal(isValidServiceTotal(svc, 27), true);
  assert.equal(isValidServiceTotal(svc, 34), true); // size 10, quantity 2
  assert.equal(isValidServiceTotal(svc, 11), false);
});

test('hidden categories are not active', () => {
  assert.equal(isActiveCategory({ is_active: false }), false);
  assert.equal(isActiveCategory({ is_active: true }), true);
  assert.equal(isActiveCategory({}), true); // before the migration adds the column
  assert.equal(isActiveCategory(null), false);
});
