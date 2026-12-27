const test = require('node:test');
const assert = require('node:assert/strict');
const { bookingDuration, blockedSlots, clashes, isSlotTaken } = require('../src/services/availability');

const hourly = (iso, h) => ({ scheduled_time: iso, pricing_type: 'hourly', duration_hours: h });
const fixed = (iso) => ({ scheduled_time: iso, pricing_type: 'fixed', duration_hours: 1 });

test('hours come from the price, not the client', () => {
  assert.deepEqual(bookingDuration({ pricing_type: 'hourly', price: 30 }, 90), { pricing_type: 'hourly', duration_hours: 3 });
  assert.deepEqual(bookingDuration({ pricing_type: 'fixed', price: 45 }, 45), { pricing_type: 'fixed', duration_hours: 1 });
  assert.equal(bookingDuration({ pricing_type: 'hourly', price: 19.9 }, 59.7).duration_hours, 3);
  assert.equal(bookingDuration({ pricing_type: 'hourly', price: 0 }, 0).duration_hours, 1);
  assert.equal(bookingDuration({ pricing_type: 'hourly', price: 10, service_options: [{ price: 20 }, { price: 10 }] }, 40).duration_hours, 2);
});

test('blocked hours are the Tbilisi clock', () => {
  assert.deepEqual(blockedSlots(hourly('2026-12-29T10:00:00Z', 2)),
    [{ day: '2026-12-29', start_time: '14:00', end_time: '16:00', blocked: false }]);
  // 01:00 in Tbilisi is still the day before in UTC.
  assert.deepEqual(blockedSlots(fixed('2026-12-28T21:00:00Z')), [{ day: '2026-12-29', blocked: true }]);
});

test('a booking past midnight blocks both days', () => {
  assert.deepEqual(blockedSlots(hourly('2026-12-29T19:00:00Z', 2)), [
    { day: '2026-12-29', start_time: '23:00', end_time: '24:00', blocked: false },
    { day: '2026-12-30', start_time: '00:00', end_time: '01:00', blocked: false },
  ]);
  assert.deepEqual(blockedSlots({ scheduled_time: null, pricing_type: 'hourly' }).length <= 1, true);
});

test('hourly bookings clash only when the hours overlap', () => {
  const b = hourly('2026-12-29T10:00:00Z', 2);
  assert.equal(clashes(hourly('2026-12-29T12:00:00Z', 1), b), false);
  assert.equal(clashes(hourly('2026-12-29T08:00:00Z', 3), b), true);
  assert.equal(clashes(hourly('2026-12-29T08:00:00Z', 2), b), false);
  assert.equal(clashes(fixed('2026-12-29T11:00:00Z'), b), true);
  assert.equal(clashes(hourly('2026-12-29T05:00:00Z', 1), fixed('2026-12-29T10:00:00Z')), true);
  assert.equal(clashes(hourly('2026-12-30T05:00:00Z', 1), fixed('2026-12-29T10:00:00Z')), false);
});

test('own bookings and the booking being edited do not count', async () => {
  const rows = [{ id: 'b1', client_id: 'me', ...fixed('2026-12-29T10:00:00Z') }, { id: 'b2', client_id: 'you', ...hourly('2026-12-30T10:00:00Z', 1) }];
  const q = { select: () => q, eq: () => q, in: () => q, gte: () => q, lte: async () => ({ data: rows, error: null }) };
  const db = { from: () => q };
  const ask = (clientId, iso, ignoreId) => isSlotTaken(db, { providerId: 'p', clientId, wanted: hourly(iso, 1), ignoreId });
  assert.equal(await ask('me', '2026-12-29T12:00:00Z'), false);
  assert.equal(await ask('you', '2026-12-29T12:00:00Z'), true);
  assert.equal(await ask('me', '2026-12-30T10:30:00Z'), true);
  assert.equal(await ask('me', '2026-12-30T10:30:00Z', 'b2'), false);
  rows[0].service_id = 's1';
  const again = (iso) => isSlotTaken(db, { providerId: 'p', clientId: 'me', serviceId: 's1', wanted: fixed(iso) });
  assert.equal(await again('2026-12-29T10:00:00.000Z'), true, 'a double tap');
  assert.equal(await again('2026-12-29T12:00:00Z'), false);
});
