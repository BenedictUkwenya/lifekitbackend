process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const didit = require('../src/services/didit');

const secret = 'whsec_test';
const now = 1_800_000_000_000;
const body = {
  event_id: 'e1',
  timestamp: now / 1000,
  session_id: 's1',
  status: 'Approved',
  vendor_data: 'u1',
  decision: { id_verifications: [{ full_name: 'Nino Beridze', document_type: 'Identity Card', score: 1.0 }] },
};

test('a correctly signed, fresh webhook is accepted', () => {
  const sig = didit.signPayload(body, secret);
  assert.equal(didit.verifyWebhook(body, sig, { secret, now }), true);
});

test('key order and whole-number floats do not change the signature', () => {
  const reordered = { status: 'Approved', ...body, decision: { id_verifications: [{ score: 1, document_type: 'Identity Card', full_name: 'Nino Beridze' }] } };
  assert.equal(didit.signPayload(reordered, secret), didit.signPayload(body, secret));
});

test('tampered body, wrong secret, stale timestamp and missing signature are rejected', () => {
  const sig = didit.signPayload(body, secret);
  assert.equal(didit.verifyWebhook({ ...body, status: 'Declined' }, sig, { secret, now }), false);
  assert.equal(didit.verifyWebhook(body, sig, { secret: 'other', now }), false);
  assert.equal(didit.verifyWebhook(body, sig, { secret, now: now + 301_000 }), false);
  assert.equal(didit.verifyWebhook(body, undefined, { secret, now }), false);
  assert.equal(didit.verifyWebhook(body, sig, { secret: '', now }), false);
});

test('decision summary keeps name, document and scores', () => {
  const s = didit.summarizeDecision('Approved', {
    id_verifications: [{ first_name: 'Nino', last_name: 'Beridze', document_type: 'Passport', document_number: 'AB123', date_of_birth: '1990-01-01' }],
    liveness_checks: [{ score: 97.5 }],
    face_matches: [{ score: 88, warnings: [{ short_description: 'Low light' }] }],
  });
  assert.equal(s.full_name, 'Nino Beridze');
  assert.equal(s.document_number, 'AB123');
  assert.equal(s.liveness_score, 97.5);
  assert.equal(s.face_match_score, 88);
  assert.deepEqual(s.warnings, ['Low light']);
});

test('LifeKit status: only passport, ID card or residence permit can be approved', () => {
  assert.equal(didit.lifekitStatus('Approved', { document_type: 'Passport' }), 'approved');
  assert.equal(didit.lifekitStatus('Approved', { document_type: 'Identity Card' }), 'approved');
  assert.equal(didit.lifekitStatus('Approved', { document_type: 'Residence Permit' }), 'approved');
  assert.equal(didit.lifekitStatus('Approved', { document_type: "Driver's License" }), 'rejected');
  assert.equal(didit.lifekitStatus('Declined', {}), 'rejected');
  assert.equal(didit.lifekitStatus('In Review', {}), 'review');
  assert.equal(didit.lifekitStatus('Abandoned', {}), 'expired');
  assert.equal(didit.lifekitStatus('In Progress', {}), 'pending');
});
