const test = require('node:test');
const assert = require('node:assert/strict');
const { providerStats, statementLines } = require('../src/services/providerStats');

const now = new Date('2026-12-27T00:30:00Z'); // 04:30 on 27 Dec in Tbilisi

test('totals every completed booking and charts the last 7 Tbilisi days', () => {
  const s = providerStats([
    { total_price: '45', scheduled_time: '2026-12-26T21:00:00Z' }, // 27 Dec 01:00 Tbilisi: today
    { total_price: 30, scheduled_time: '2026-12-26T10:00:00Z' }, // yesterday
    { total_price: 20, scheduled_time: '2026-12-21T10:00:00Z' }, // 6 days ago
    { total_price: 10, scheduled_time: '2026-12-20T10:00:00Z' }, // 7 days ago: off the chart
  ], now);
  assert.equal(s.totalEarnings, 105);
  assert.equal(s.completedJobs, 4);
  assert.deepEqual(s.chartData, [20, 0, 0, 0, 0, 30, 45]);
});

test('no bookings, missing prices and future dates are harmless', () => {
  assert.deepEqual(providerStats(null, now), { totalEarnings: 0, completedJobs: 0, chartData: [0, 0, 0, 0, 0, 0, 0] });
  const s = providerStats([{ total_price: null, scheduled_time: '2027-01-05T10:00:00Z' }], now);
  assert.equal(s.totalEarnings, 0);
  assert.deepEqual(s.chartData, [0, 0, 0, 0, 0, 0, 0]);
});

test('statement: card bookings are paid directly; late cancels only count when LifeKit held the money', () => {
  const b = (id, status, payment_method) => ({ id, status, payment_method, total_price: 45, services: { title: 'T' } });
  const lines = statementLines([
    b(1, 'completed', 'card'), b(2, 'completed', 'direct'), b(3, 'completed', 'wallet'),
    b(4, 'late_cancelled', 'card'), b(5, 'late_cancelled', 'wallet'),
    { ...b(6, 'completed', 'direct'), total_price: 0 }, // Skill Swap session
  ]);
  assert.deepEqual(lines.map((l) => [l.id, l.paid_in_app]), [[1, false], [2, false], [3, true], [5, true]]);
  assert.equal(lines[0].service_price, 45);
});
