process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluate, normalizePhone } = require('../src/services/accountChecks');

const done = { phone_verified_at: 't', age_confirmed_at: 't' };
// Everything a provider without special categories has to do before review.
const signedUp = {
  emailConfirmedAt: 't',
  identityStatus: 'approved',
  agreementVersion: 3,
  currentAgreementVersion: 3,
  payoutAccount: { status: 'pending', name_matches_id: true, proof_document_id: 'doc' },
};
const settings = { certificate_reminder_days: 30 };
const now = new Date('2026-12-02T10:00:00Z');

test('a customer can book only with email, phone and 18+ (phone while required)', () => {
  const settings = { phone_verification_required: true };
  assert.equal(evaluate({ emailConfirmedAt: 't', profile: done, settings }).customer_ready, true);
  assert.deepEqual(evaluate({ emailConfirmedAt: null, profile: done, settings }).missing_customer, ['email']);
  assert.deepEqual(evaluate({ emailConfirmedAt: 't', profile: { age_confirmed_at: 't' }, settings }).missing_customer, ['phone']);
  assert.deepEqual(evaluate({ emailConfirmedAt: 't', profile: { phone_verified_at: 't' }, settings }).missing_customer, ['adult']);
});

test('phone is skipped while phone_verification_required is off', () => {
  const r = evaluate({ emailConfirmedAt: 't', profile: { age_confirmed_at: 't' } });
  assert.equal(r.customer_ready, true);
  assert.deepEqual(r.missing_customer, []);
  assert.equal(r.requirements.phone, false);
  assert.ok(!r.provider_steps.includes('phone'));
});

test('a provider submits after every step, and publishes only after approval', () => {
  const noId = evaluate({ ...signedUp, profile: done, identityStatus: 'review' });
  assert.equal(noId.provider_can_submit, false);
  assert.deepEqual(noId.missing_provider, ['identity', 'review']);

  const bare = evaluate({ emailConfirmedAt: 't', profile: done, identityStatus: 'approved' });
  assert.deepEqual(bare.missing_provider, ['agreement', 'payout', 'review']);

  const ready = evaluate({ ...signedUp, profile: done });
  assert.equal(ready.provider_can_submit, true);
  assert.equal(ready.provider_ready, false);

  const pending = evaluate({ ...signedUp, profile: { ...done, provider_review_status: 'pending' } });
  assert.equal(pending.provider_can_submit, false);

  const rejected = evaluate({ ...signedUp, profile: { ...done, provider_review_status: 'rejected' } });
  assert.equal(rejected.provider_can_submit, true, 'a rejected provider can fix and resubmit');

  const approved = evaluate({ ...signedUp, profile: { ...done, provider_review_status: 'approved' } });
  assert.equal(approved.provider_ready, true);

  const suspended = evaluate({ ...signedUp, profile: { ...done, provider_review_status: 'approved', provider_suspended_at: 't' } });
  assert.equal(suspended.provider_ready, false);
});

test('a new agreement version must be signed again', () => {
  const r = evaluate({ ...signedUp, profile: { ...done, provider_review_status: 'approved' }, currentAgreementVersion: 4 });
  assert.equal(r.steps.agreement, false);
  assert.equal(r.provider_ready, false);
});

test('payout step needs proof; a name mismatch can still be submitted for review', () => {
  const noProof = evaluate({ ...signedUp, profile: done, payoutAccount: { status: 'pending', name_matches_id: true } });
  assert.equal(noProof.steps.payout, false);
  const mismatch = evaluate({ ...signedUp, profile: done, payoutAccount: { status: 'pending', name_matches_id: false, proof_document_id: 'd' } });
  assert.equal(mismatch.payout_status, 'mismatch');
  assert.equal(mismatch.steps.payout, true);
  const rejected = evaluate({ ...signedUp, profile: done, payoutAccount: { status: 'rejected', proof_document_id: 'd' } });
  assert.equal(rejected.steps.payout, false);
});

test('skilled and child-care categories add document steps', () => {
  const requirements = { skill_proof: true, criminal_record: true };
  const missing = evaluate({ ...signedUp, profile: done, requirements, settings, now });
  assert.deepEqual(missing.missing_provider, ['skills', 'certificate', 'review']);

  const documents = [
    { kind: 'skill_proof', status: 'pending' },
    { kind: 'criminal_record', status: 'pending', expires_on: '2027-10-01' },
  ];
  const ok = evaluate({ ...signedUp, profile: done, requirements, documents, settings, now });
  assert.deepEqual(ok.missing_provider, ['review']);
  assert.equal(ok.certificate_state, 'valid');

  const expired = evaluate({
    ...signedUp, profile: done, requirements, settings, now,
    documents: [documents[0], { kind: 'criminal_record', status: 'approved', expires_on: '2026-11-30' }],
  });
  assert.equal(expired.steps.certificate, false);
  assert.equal(expired.certificate_state, 'expired');

  const rejectedDoc = evaluate({ ...signedUp, profile: done, requirements, settings, now, documents: [{ kind: 'skill_proof', status: 'rejected' }] });
  assert.equal(rejectedDoc.steps.skills, false);
});

test('phone numbers are normalised to E.164', () => {
  assert.equal(normalizePhone('55 12 34'), null); // too short
  assert.equal(normalizePhone('555 12 34 56'), '+995555123456');
  assert.equal(normalizePhone('555123456'), '+995555123456');
  assert.equal(normalizePhone('+995 555 12-34-56'), '+995555123456');
  assert.equal(normalizePhone('995555123456'), '+995555123456');
  assert.equal(normalizePhone('00447700900123'), '+447700900123');
  assert.equal(normalizePhone('hello'), null);
});
