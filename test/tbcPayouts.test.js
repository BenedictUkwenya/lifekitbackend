process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';
process.env.TBC_BIS_API_KEY = 'key';
process.env.TBC_BIS_API_SECRET = 'secret';
const test = require('node:test');
const assert = require('node:assert/strict');
const { supabaseAdmin } = require('../src/config/supabase');
const bank = require('../src/services/tbcBis');
const payouts = require('../src/services/payouts');

// ── tiny in-memory Supabase ──────────────────────────────────────────────
let db;
const sent = [];
function table(name) {
  const rows = db[name] || (db[name] = []);
  const q = { filters: [], op: 'select', patch: null, single: false };
  const run = () => {
    let r = rows.filter((row) => q.filters.every((f) => f(row)));
    if (q.op === 'update') { r.forEach((row) => Object.assign(row, q.patch)); }
    return r;
  };
  const api = {
    select: () => api,
    eq: (k, v) => { q.filters.push((r) => r[k] === v); return api; },
    in: (k, vs) => { q.filters.push((r) => vs.includes(r[k])); return api; },
    is: (k, v) => { q.filters.push((r) => (r[k] ?? null) === v); return api; },
    not: (k, _op, v) => { q.filters.push((r) => (r[k] ?? null) !== v); return api; },
    gte: () => api,
    order: () => api,
    limit: () => api,
    update: (patch) => { q.op = 'update'; q.patch = patch; return api; },
    maybeSingle: () => { q.single = true; return api; },
    then: (res, rej) => Promise.resolve().then(() => {
      const r = run();
      return { data: q.single ? (r[0] || null) : r, error: null };
    }).then(res, rej),
  };
  return api;
}

function reset() {
  sent.length = 0;
  db = {
    payout_batches: [{ id: 'b1', payout_date: '2026-12-15', status: 'ready', total_amount: 80, bank_batch_id: null }],
    payouts: [
      { id: 'p1', batch_id: 'b1', provider_id: 'u1', amount: 50, holder_name: 'Nino B', iban: 'GE44TB0600051509630891', status: 'ready', booking_ids: ['k1'] },
      { id: 'p2', batch_id: 'b1', provider_id: 'u2', amount: 30, holder_name: 'Ana K', iban: 'GE90BG0000000589021505', status: 'ready', booking_ids: ['k2'] },
      { id: 'p3', batch_id: 'b1', provider_id: 'u3', amount: 10, holder_name: 'Held', iban: null, status: 'held', booking_ids: ['k3'] },
    ],
    bookings: [{ id: 'k1', status: 'completed' }, { id: 'k2', status: 'completed' }, { id: 'k3', status: 'completed' }],
    profiles: [], // no admins: notifyAdmins sends nothing
    notifications: [],
    payout_accounts: [],
  };
  supabaseAdmin.from = table;
  bank.createBatch = async (args) => { sent.push(args); return { bankBatchId: 777, duplicate: false }; };
  bank.movements = async () => [];
}

test('chooses the TBC transfer type from the IBAN bank code', () => {
  assert.equal(bank.transferTypeFor('GE44TB0600051509630891'), 'TransferWithinBank');
  assert.equal(bank.transferTypeFor('GE90 BG00 0000 0589 0215 05'), 'TransferToOtherBankNationalCurrency');
});

test('batch orders carry name, IBAN, amount and stay within TBC limits', () => {
  const o = bank.batchOrder({ id: 'x', amount: 12.345, holder_name: 'N'.repeat(300), iban: 'ge44 tb06 0005 1509 6308 91' }, 3, 'd'.repeat(200));
  assert.equal(o.position, 3);
  assert.equal(o.amount.amount, 12.35);
  assert.equal(o.creditAccount.accountNumber, 'GE44TB0600051509630891');
  assert.equal(o.description.length, 140);
  assert.ok(o.beneficiaryName.length <= 140);
});

test('maps TBC statuses to paid / failed / pending', () => {
  assert.equal(bank.transferOutcome('finished'), 'sent');
  assert.equal(bank.transferOutcome('failed'), 'failed');
  assert.equal(bank.transferOutcome('waiting for certification'), 'pending');
});

test('submits only ready payouts as one batch and marks them submitted', async () => {
  reset();
  const r = await payouts.submitBatchToBank('b1');
  assert.equal(r.submitted, 2);
  assert.equal(r.total, 80);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].orders.length, 2);
  assert.match(sent[0].externalId, /^lifekit-2026-12-15-/);
  assert.equal(db.payout_batches[0].status, 'submitted');
  assert.equal(db.payout_batches[0].bank_batch_id, 777);
  assert.deepEqual(db.payouts.map((p) => p.status), ['submitted', 'submitted', 'held']);
  // A second call does not send again.
  const again = await payouts.submitBatchToBank('b1');
  assert.equal(again.already_submitted, true);
  assert.equal(sent.length, 1);
});

test('status check pays finished transfers and flags failed ones', async () => {
  reset();
  await payouts.submitBatchToBank('b1');
  bank.batchStatus = async () => ({
    status: 'finished with errors',
    transfers: [
      { position: 1, transferId: '1073', status: 'finished', error: null },
      { position: 2, transferId: '1074', status: 'failed', error: 'Invalid beneficiary account' },
    ],
  });
  const r = await payouts.checkBankPayouts();
  assert.equal(r.paid, 1);
  assert.equal(r.failed, 1);
  const [p1, p2] = db.payouts;
  assert.equal(p1.status, 'sent');
  assert.equal(p1.bank_transfer_id, '1073');
  assert.equal(db.bookings[0].status, 'paid_out');
  assert.equal(p2.status, 'failed');
  assert.equal(p2.bank_error, 'Invalid beneficiary account');
  assert.equal(db.bookings[1].status, 'completed');
  // The held payout keeps the batch open for later.
  assert.equal(db.payout_batches[0].status, 'partly_failed');
});

test('transfers waiting for approval stay submitted', async () => {
  reset();
  await payouts.submitBatchToBank('b1');
  bank.batchStatus = async () => ({
    status: 'waiting for certification',
    transfers: [
      { position: 1, transferId: '1', status: 'waiting for certification' },
      { position: 2, transferId: '2', status: 'waiting for certification' },
    ],
  });
  const r = await payouts.checkBankPayouts();
  assert.equal(r.pending, 2);
  assert.equal(db.payout_batches[0].status, 'submitted');
});
