process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';
process.env.CARD_PAYMENTS = 'true';
process.env.FLITT_TEST = 'true';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { supabaseAdmin } = require('../src/config/supabase');

const SERVICES = [
  { id: 's1', title: 'Haircut', description: 'A cut', price: 45, currency: 'GEL', pricing_type: 'fixed', category_id: 'c1', profiles: { full_name: 'Ana B' } },
  { id: 's2', title: 'Cleaning', description: 'Clean', price: 30, currency: 'GEL', pricing_type: 'hourly', category_id: 'c1', profiles: { full_name: 'Nino C' } },
];
const chain = (data) => {
  const q = { then: (ok, no) => Promise.resolve({ data, error: null }).then(ok, no) };
  for (const m of ['select', 'eq', 'order', 'limit', 'in']) q[m] = () => q;
  return q;
};
supabaseAdmin.from = (t) => chain(t === 'services' ? SERVICES : t === 'service_categories' ? [{ id: 'c1', name: 'Home' }] : []);

test('the public service list shows prices, the booking fee and the company', async () => {
  const app = express();
  app.use('/public', require('../src/routes/publicRoutes'));
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/public/services`);
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.match(html, /<b>45 ₾<\/b> <span>\+ 2\.25 ₾ booking fee/);
    assert.match(html, /<b>30 ₾\/hr<\/b> <span>\+ 5% booking fee/);
    assert.match(html, /5% booking fee<\/b>, paid by card/);
    for (const s of ['Rosclan LLC', '400486755', 'Ketskhoveli', '+995 574 007 342', 'hello@lifekithub.com']) assert.ok(html.includes(s), s);
  } finally {
    server.close();
  }
});

test('only the demo provider can be booked on the website until web booking is on', async () => {
  const ID = '11111111-1111-4111-8111-111111111111';
  const { DEFAULTS } = require('../src/config/settings');
  const { CARD_PAYMENTS } = require('../src/config/payments');
  let provider = DEFAULTS.web_booking_demo_provider.value;
  const one = (row) => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: row, error: null }) }) }) });
  const before = supabaseAdmin.from;
  supabaseAdmin.from = (t) => t === 'services'
    ? one({ id: ID, provider_id: provider, title: 'Gel manicure', price: '45', currency: 'GEL', pricing_type: 'fixed', status: 'active', image_urls: ['https://x/y.jpg', 'javascript:1'], profiles: { full_name: 'Levan Secretname' } })
    : t === 'payment_details' ? one({ accepts_cash: true, accepts_transfer: true }) : chain([]);
  const app = express();
  app.use('/public', require('../src/routes/publicRoutes'));
  const server = app.listen(0);
  const get = (id) => fetch(`http://127.0.0.1:${server.address().port}/public/book/${id}`);
  try {
    const res = await get(ID);
    assert.equal(res.status, CARD_PAYMENTS ? 200 : 404);
    if (CARD_PAYMENTS) {
      const text = await res.text();
      const j = JSON.parse(text);
      assert.equal(j.price, 45);
      assert.equal(j.fee_percent, 5);
      assert.deepEqual(j.methods, ['cash', 'transfer']);
      assert.deepEqual(j.images, ['https://x/y.jpg']);
      assert.ok(!text.includes('Secretname'), 'never the full name');
    }
    provider = 'someone-else';
    assert.equal((await get(ID)).status, 404);
    assert.equal((await get('nope')).status, 404);
  } finally {
    server.close();
    supabaseAdmin.from = before;
  }
});

test('after a website booking payment the customer lands on the receipt', () => {
  const { returnPage } = require('../src/routes/paymentRoutes');
  const go = (query) => { let to; returnPage({ query, body: {} }, { redirect: (_, u) => { to = u; }, set: () => ({ send: () => {} }) }); return to; };
  const id = '11111111-1111-4111-8111-111111111111';
  assert.match(go({ booking: id }), new RegExp(`/book/done\\?checkout=${id}$`));
  assert.equal(go({ booking: '//evil.example' }), undefined);
});
