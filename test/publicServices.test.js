process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';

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
