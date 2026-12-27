const test = require('node:test');
const assert = require('node:assert/strict');
const { hasStarted, isOverdue } = require('../src/utils/bookingTiming');

const now = new Date('2026-12-03T18:00:00Z');

test('a booking for tomorrow has not started', () => {
  assert.equal(hasStarted({ scheduled_time: '2026-12-04 17:00:00+00' }, now), false);
});

test('a booking whose time has come has started', () => {
  assert.equal(hasStarted({ scheduled_time: '2026-12-03T18:00:00Z' }, now), true);
  assert.equal(hasStarted({ scheduled_time: '2026-12-01T09:00:00Z' }, now), true);
});

test('missing or bad times never block completion', () => {
  assert.equal(hasStarted({}, now), true);
  assert.equal(hasStarted({ scheduled_time: 'nope' }, now), true);
  assert.equal(hasStarted(null, now), true);
});

test('a booking is overdue only after the grace hours, not at its start', () => {
  const at = (t, status = 'booked') => isOverdue({ status, scheduled_time: t }, now, 3);
  assert.equal(at('2026-12-03T17:59:00Z'), false);
  assert.equal(at('2026-12-03T15:30:00Z'), false);
  assert.equal(at('2026-12-03T14:30:00Z'), true);
  assert.equal(at('2026-12-01T09:00:00Z', 'requested'), false);
  assert.equal(at('2026-12-01T09:00:00Z', 'completed'), false);
  assert.equal(at('nope'), false);
});
