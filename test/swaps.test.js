const test = require('node:test');
const assert = require('node:assert/strict');
const s = require('../src/services/swaps');

const NOW = new Date('2026-12-20T10:00:00Z');
const base = {
  id: 'sw1', proposer_id: 'A', target_user_id: 'B', status: 'pending', turn_user_id: 'B',
  proposer_service_id: 'svcA', target_service_id: 'svcB', round: 1,
  proposer_time: '2026-12-22T10:00:00.000Z', target_time: '2026-12-23T10:00:00.000Z',
};

test('cleanTerms keeps valid halves and rejects bad values', () => {
  const t = s.cleanTerms({
    proposer_time: '2026-12-22T12:00:00Z', proposer_place_type: 'online', proposer_minutes: '60',
    target_place: '  Rustaveli 12  ', junk: 'x',
  }, { now: NOW });
  assert.deepEqual(t, {
    proposer_time: '2026-12-22T12:00:00.000Z', proposer_place_type: 'online', proposer_minutes: 60,
    target_place: 'Rustaveli 12',
  });
  assert.throws(() => s.cleanTerms({ target_time: '2026-12-01T10:00:00Z' }, { now: NOW }), { code: 'time_in_past' });
  assert.throws(() => s.cleanTerms({ target_place_type: 'moon' }, { now: NOW }), { code: 'bad_place' });
  assert.throws(() => s.cleanTerms({ target_minutes: 5 }, { now: NOW }), { code: 'bad_minutes' });
});

test('diffTerms only reports real changes (same instant in another format is no change)', () => {
  const d = s.diffTerms(base, {
    proposer_time: '2026-12-22T10:00:00Z', // same instant
    target_service_id: 'svcB2',
  });
  assert.deepEqual(Object.keys(d), ['target_service_id']);
  assert.deepEqual(d.target_service_id, { from: 'svcB', to: 'svcB2' });
});

test('only the person whose turn it is can respond', () => {
  assert.doesNotThrow(() => s.assertCanRespond(base, 'B', NOW));
  assert.throws(() => s.assertCanRespond(base, 'A', NOW), { code: 'not_your_turn' });
  assert.throws(() => s.assertCanRespond(base, 'C', NOW), { code: 'not_found' });
  assert.throws(() => s.assertCanRespond({ ...base, status: 'accepted' }, 'B', NOW), { code: 'not_pending' });
  assert.throws(() => s.assertCanRespond({ ...base, expires_at: '2020-01-01T00:00:00Z' }, 'B', NOW), { code: 'expired' });
  // After a counter the turn flips.
  assert.doesNotThrow(() => s.assertCanRespond({ ...base, turn_user_id: 'A' }, 'A', NOW));
  // Old rows with no turn wait on the target.
  assert.equal(s.turnOf({ ...base, turn_user_id: null }), 'B');
});

test('derivedStatus completes a swap only when both halves are done', () => {
  const acc = { ...base, status: 'accepted', reverse_booking_id: 'r1' };
  assert.equal(s.derivedStatus({ ...acc, booking: { status: 'completed' }, reverse_booking: { status: 'booked' } }), 'accepted');
  assert.equal(s.derivedStatus({ ...acc, booking: { status: 'completed' }, reverse_booking: { status: 'completed' } }), 'completed');
  assert.equal(s.derivedStatus({ ...base, status: 'declined' }), 'declined');
});

test('placeLabel describes where each half happens', () => {
  assert.equal(s.placeLabel('provider', null, { providerName: 'Nino' }), "At Nino's place");
  assert.equal(s.placeLabel('online', 'Zoom'), 'Online · Zoom');
  assert.equal(s.placeLabel('meet', 'Fabrika'), 'Meet at Fabrika');
  assert.equal(s.placeLabel(null, null), 'Agree in chat');
});

test('matchesWants matches by title, category name or category id', () => {
  const wants = [{ label: 'Guitar' }, { label: 'x' }, { label: 'massage', category_id: 'c9' }];
  assert.equal(s.matchesWants({ title: 'Guitar lessons for beginners' }, wants), true);
  assert.equal(s.matchesWants({ title: 'Relax', category: { name: 'Massage & Spa' } }, wants), true);
  assert.equal(s.matchesWants({ title: 'Other', category_id: 'c9' }, wants), true);
  assert.equal(s.matchesWants({ title: 'Plumbing' }, wants), false);
  assert.equal(s.matchesWants({ title: 'xylophone' }, [{ label: 'x' }]), false); // too short to match
});

test('expiryFrom uses the setting', () => {
  assert.equal(s.expiryFrom(NOW, { swap_offer_expiry_hours: 24 }), '2026-12-21T10:00:00.000Z');
  assert.equal(s.isExpired({ status: 'pending', expires_at: '2026-12-20T09:00:00Z' }, NOW), true);
  assert.equal(s.isExpired({ status: 'accepted', expires_at: '2026-12-20T09:00:00Z' }, NOW), false);
});

// ── Lifecycle (17 Dec 2026) ─────────────────────────────────────────────────
test('pending offers expire on their window, on old rows by last change, or when a session time passes', () => {
  const now = new Date('2026-12-17T12:00:00Z');
  const p = { status: 'pending', proposer_time: '2026-12-30T10:00:00Z', target_time: '2026-12-30T10:00:00Z' };
  assert.equal(s.isExpired({ ...p, expires_at: '2026-12-18T00:00:00Z' }, now), false);
  assert.equal(s.isExpired({ ...p, expires_at: '2026-12-17T11:00:00Z' }, now), true);
  // old row without expires_at: 72 h after its last change
  assert.equal(s.isExpired({ ...p, updated_at: '2026-12-16T00:00:00Z' }, now), false);
  assert.equal(s.isExpired({ ...p, updated_at: '2026-12-10T00:00:00Z' }, now), true);
  assert.equal(s.isExpired({ ...p, updated_at: '2026-12-10T00:00:00Z' }, now, { swap_offer_expiry_hours: 720 }), false);
  // the proposed session already passed
  assert.equal(s.isExpired({ ...p, expires_at: '2026-12-20T00:00:00Z', target_time: '2026-12-16T10:00:00Z' }, now), true);
  assert.equal(s.isExpired({ ...p, status: 'accepted', expires_at: '2020-01-01T00:00:00Z' }, now), false);
});

test('swapOutcome: completed, partial or cancelled once both sessions are closed', () => {
  const acc = { status: 'accepted', booking_id: 'b1', reverse_booking_id: 'b2' };
  const h = (a, b) => ({ ...acc, booking: { status: a }, reverse_booking: { status: b } });
  assert.equal(s.swapOutcome(h('completed', 'booked')), null);
  assert.equal(s.swapOutcome(h('completed', 'paid_out')), 'completed');
  assert.equal(s.swapOutcome(h('completed', 'cancelled')), 'partial');
  assert.equal(s.swapOutcome(h('cancelled', 'late_cancelled')), 'cancelled');
  assert.equal(s.swapOutcome(h('completed', 'disputed')), null);
  assert.equal(s.derivedStatus(h('completed', 'cancelled')), 'partial');
  // an old accepted swap with no sessions closes once its time is gone
  const now = new Date('2026-12-17T12:00:00Z');
  assert.equal(s.swapOutcome({ status: 'accepted', target_time: '2026-11-30T10:00:00Z' }, now), 'cancelled');
  assert.equal(s.swapOutcome({ status: 'accepted', target_time: '2026-12-30T10:00:00Z' }, now), null);
});

test('sessionHappened blocks cancelling once a session took place or its time came', () => {
  const now = new Date('2026-12-17T12:00:00Z');
  const acc = { status: 'accepted', booking_id: 'b1', reverse_booking_id: 'b2' };
  const h = (a, b) => ({ ...acc, booking: a, reverse_booking: b });
  const future = { status: 'booked', scheduled_time: '2026-12-20T10:00:00Z' };
  assert.equal(s.sessionHappened(h(future, future), now), false);
  assert.equal(s.sessionHappened(h({ status: 'completed' }, future), now), true);
  assert.equal(s.sessionHappened(h({ status: 'awaiting_confirmation' }, future), now), true);
  assert.equal(s.sessionHappened(h({ status: 'booked', scheduled_time: '2026-12-17T11:00:00Z' }, future), now), true);
});
