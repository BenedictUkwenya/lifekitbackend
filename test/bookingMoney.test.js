process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { cardOrigin, reportedFee, cardFacts, moneyBreakdown, sumBreakdowns } = require('../src/services/bookingMoney');

const settings = { flitt_fee_domestic_percent: 2, flitt_fee_foreign_percent: 2.5, georgian_card_bins: '4093 5168' };
const card = (extra = {}) => ({
  payment_method: 'card', service_price: 60, service_fee: 3, total_amount: 63,
  payment_status: 'captured', flitt_order_id: 'lk-1', ...extra,
});

test('card origin comes from the BIN and the list of Georgian BINs', () => {
  assert.equal(cardOrigin('409312', settings), 'domestic');
  assert.equal(cardOrigin('444455', settings), 'foreign');
  assert.equal(cardOrigin('', settings), 'unknown');
  assert.equal(cardOrigin('444455', {}), 'unknown'); // no list yet
});

test('Flitt fee: reported in tetri when Flitt sends it, else null', () => {
  assert.equal(reportedFee({ fee: '126' }), 1.26);
  assert.equal(reportedFee({ fee: '' }), null);
  const f = cardFacts({ card_bin: 444455, payment_id: 9, fee: '' }, settings);
  assert.deepEqual(f, { card_bin: '444455', card_origin: 'foreign', flitt_fee_reported: null, flitt_payment_id: '9' });
});

test('a captured 60 GEL booking: 63 paid, 2% Flitt fee, provider 60, LifeKit keeps the rest', () => {
  const m = moneyBreakdown(card({ card_origin: 'domestic' }), settings, 0);
  assert.equal(m.total, 63);
  assert.equal(m.captured, 63);
  assert.equal(m.flitt_fee, 1.26);
  assert.equal(m.flitt_fee_estimated, true);
  assert.equal(m.provider_share, 60);
  assert.equal(m.lifekit_net, 1.74);
});

test('foreign cards pay 2.5%; Flitt\'s reported fee wins over the estimate', () => {
  assert.equal(moneyBreakdown(card({ card_origin: 'foreign' }), settings).flitt_fee, 1.58);
  const r = moneyBreakdown(card({ card_origin: 'foreign', flitt_fee_reported: 1.5 }), settings);
  assert.equal(r.flitt_fee, 1.5);
  assert.equal(r.flitt_fee_estimated, false);
});

test('partial refund: everything follows the captured amount', () => {
  // 31.50 of 63 went ahead: half the service price for the provider.
  const m = moneyBreakdown(card({ payment_status: 'partially_captured', captured_amount: 31.5, refunded_amount: 31.5 }), settings);
  assert.equal(m.captured, 31.5);
  assert.equal(m.provider_share, 30);
  assert.equal(m.flitt_fee, 0.63);
  assert.equal(m.refunded, 31.5);
});

test('a released hold costs nothing and pays nobody', () => {
  const m = moneyBreakdown(card({ payment_status: 'released' }), settings);
  assert.equal(m.captured, 0);
  assert.equal(m.flitt_fee, 0);
  assert.equal(m.provider_share, 0);
  assert.equal(m.refunded, 63);
});

test('held money is not counted as captured yet; totals add up', () => {
  const held = moneyBreakdown(card({ payment_status: 'held' }), settings);
  assert.equal(held.captured, null);
  const t = sumBreakdowns([moneyBreakdown(card({ card_origin: 'domestic' }), settings), held]);
  assert.equal(t.captured, 63);
  assert.equal(t.service_fee, 6);
  assert.equal(t.lifekit_net, 1.74);
});
