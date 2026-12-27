process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const sharp = require('sharp');

require.cache[require.resolve('../src/middleware/authMiddleware')] = {
  id: 'auth', filename: 'auth', loaded: true,
  exports: (req, _res, next) => { req.user = { id: 'me' }; next(); },
};
const { supabaseAdmin } = require('../src/config/supabase');
const { realImageType } = require('../src/routes/storageRoutes');

test('the public client is never used to read or write data', () => {
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  const bad = walk(path.join(__dirname, '../src')).filter((f) => f.endsWith('.js')
    && /(?<![\w.])supabase\s*\.(from|rpc|storage)\b/.test(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(bad, []);
});

test('uploads are judged by their bytes, not the claimed type', async () => {
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toBuffer();
  assert.equal(await realImageType(png), 'image/png');
  assert.equal(await realImageType(Buffer.from('<html><script>alert(1)</script></html>')), null);
  assert.equal(await realImageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>')), null);
  assert.equal(await realImageType(Buffer.from('')), null);
  assert.equal(await realImageType(Buffer.from('\0\0\0\x18ftypheic\0\0\0\0', 'latin1')), 'image/heic');
});

test('own and unpublished listings cannot be booked', async (t) => {
  let service;
  supabaseAdmin.from = (table) => {
    const result = table === 'platform_settings'
      ? { data: [{ key: 'customer_checks_required', value: false }], error: null }
      : { data: table === 'services' ? service : null, error: null };
    const q = { then: (a, b) => Promise.resolve(result).then(a, b), single: async () => result, maybeSingle: async () => result };
    for (const m of ['select', 'eq', 'in']) q[m] = () => q;
    return q;
  };
  const app = express().use(express.json()).use('/bookings', require('../src/routes/bookingRoutes'));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  t.after(() => server.close());
  const book = async () => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/bookings`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ service_id: 's', scheduled_time: new Date(Date.now() + 864e5).toISOString(), total_price: 10 }),
    });
    return [res.status, (await res.json()).code];
  };
  service = { provider_id: 'me', price: 10, status: 'active' };
  assert.deepEqual(await book(), [400, 'own_service']);
  for (const status of ['draft', 'hidden', 'pending', 'rejected']) {
    service = { provider_id: 'other', price: 10, status };
    assert.deepEqual(await book(), [409, 'service_unavailable']);
  }
});
