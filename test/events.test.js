process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { cleanEventInput, tbilisiToday } = require('../src/routes/eventRoutes');

test('new event needs title and date; price defaults to free', () => {
  assert.match(cleanEventInput({ event_date: '2027-01-10' }).error, /Title/);
  assert.match(cleanEventInput({ title: 'Jazz' }).error, /Date/);
  const { value } = cleanEventInput({ title: ' Jazz ', event_date: '2027-01-10' });
  assert.equal(value.title, 'Jazz');
  assert.equal(value.price, 0);
});

test('rejects bad dates, negative prices and non-http ticket links', () => {
  assert.ok(cleanEventInput({ title: 'x', event_date: '10/01/2027' }).error);
  assert.ok(cleanEventInput({ title: 'x', event_date: '2027-01-10', price: -5 }).error);
  assert.ok(cleanEventInput({ title: 'x', event_date: '2027-01-10', ticket_url: 'javascript:alert(1)' }).error);
  const ok = cleanEventInput({ title: 'x', event_date: '2027-01-10', ticket_url: 'https://tkt.ge/event/123' });
  assert.equal(ok.value.ticket_url, 'https://tkt.ge/event/123');
});

test('partial edit keeps only the fields sent and ignores unknown ones', () => {
  const { value } = cleanEventInput({ price: '25.5', is_active: true, id: 'x' }, { partial: true });
  assert.deepEqual(value, { price: 25.5 });
  assert.equal(cleanEventInput({ ticket_url: '' }, { partial: true }).value.ticket_url, null);
});

test('today is computed in Tbilisi time (UTC+4)', () => {
  // 22:30 UTC on 31 Dec is already 1 Jan in Tbilisi.
  assert.equal(tbilisiToday(new Date('2026-12-31T22:30:00Z')), '2027-01-01');
});
