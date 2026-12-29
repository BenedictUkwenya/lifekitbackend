// The page customers land on after Flitt: their browser arrives with a
// cross-site form POST, so it must work for any Origin.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';
process.env.STRIPE_SECRET_KEY = 'sk_test_dummy';
process.env.GEMINI_API_KEY = 'test';
process.env.APP_WEB_URL = 'https://www.lifekithub.com';

const app = require('../index.js');

let server;
let base;
before(async () => {
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const back = (query, origin, status = 'approved') =>
  fetch(`${base}/payments/flitt/return${query}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: origin },
    body: `order_status=${status}`,
  });

for (const origin of ['https://pay.flitt.com', 'https://3ds.some-bank.example', 'null']) {
  test(`the return page opens when the browser comes from ${origin}`, async () => {
    const res = await back('', origin);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Payment received/);
  });
}

test('a declined payment says no money was taken', async () => {
  const res = await back('', 'https://pay.flitt.com', 'declined');
  assert.match(await res.text(), /No money was taken/);
});

test('a plan purchase goes back to the website plans page as a GET', async () => {
  const id = '3f0c2f0a-1111-4222-8333-444455556666';
  const res = await back(`?plan=${id}`, 'https://pay.flitt.com');
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), `https://www.lifekithub.com/plans?checkout=${id}`);
});

test('anything but a checkout id is never put in a redirect', async () => {
  const res = await back('?plan=//evil.example', 'https://pay.flitt.com');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('location'), null);
});

test('other routes still refuse unknown websites', async () => {
  const res = await fetch(`${base}/payments/checkouts/x`, { headers: { Origin: 'https://evil.example' } });
  assert.equal(res.status, 500);
  assert.equal(res.headers.get('access-control-allow-origin'), null);
});
