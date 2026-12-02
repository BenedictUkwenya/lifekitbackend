const test = require('node:test');
const assert = require('node:assert/strict');
const c = require('../src/services/compliance');

const settings = {
  skilled_category_keywords: 'tutor, electric, plumb, hair, braid, nail, makeup',
  criminal_record_category_keywords: 'baby, nanny',
  certificate_max_age_months: 3,
  certificate_renewal_months: 12,
  certificate_reminder_days: 30,
};

test('names match across order, accents, middle names and Georgian script', () => {
  assert.equal(c.namesMatch('Nino Beridze', 'BERIDZE NINO'), true);
  assert.equal(c.namesMatch('ნინო ბერიძე', 'NINO BERIDZE'), true);
  assert.equal(c.namesMatch('Giorgi Davit Kapanadze', 'Giorgi Kapanadze'), true);
  assert.equal(c.namesMatch('José Álvarez', 'JOSE ALVAREZ'), true);
  assert.equal(c.namesMatch('Nino Beridze', 'Nino Kapanadze'), false);
  assert.equal(c.namesMatch('Nino', 'Nino Beridze'), false, 'one word is not enough');
  assert.equal(c.namesMatch('', 'Nino Beridze'), false);
});

test('Georgian IBANs are validated with the checksum', () => {
  assert.equal(c.normalizeIban('GE29 NB00 0000 0101 9049 17'), 'GE29NB0000000101904917');
  assert.equal(c.normalizeIban('ge29nb0000000101904917'), 'GE29NB0000000101904917');
  assert.equal(c.normalizeIban('GE28NB0000000101904917'), null, 'bad check digits');
  assert.equal(c.normalizeIban('GE29NB00000001019049'), null, 'too short');
  assert.equal(c.normalizeIban('GB82WEST12345698765432'), null, 'not Georgian');
  assert.equal(c.formatIban('GE29NB0000000101904917'), 'GE29 NB00 0000 0101 9049 17');
});

test('document requirements follow the category keywords', () => {
  assert.deepEqual(c.documentRequirements({ categoryNames: ['Electrical'], settings }),
    { skill_proof: true, criminal_record: false, is_tutor: false });
  assert.equal(c.documentRequirements({ categoryNames: ['Baby sitters'], settings }).criminal_record, true);
  assert.equal(c.documentRequirements({ categoryNames: ['Language Tutoring'], settings }).criminal_record, false);
  assert.equal(c.documentRequirements({ categoryNames: ['Language Tutoring'], teachesMinors: true, settings }).criminal_record, true);
  assert.deepEqual(c.documentRequirements({ categoryNames: ['City tours'], settings }),
    { skill_proof: false, criminal_record: false, is_tutor: false });
});

test('criminal record certificate dates', () => {
  const now = new Date('2026-12-02T10:00:00Z');
  assert.equal(c.certificateIssueProblem('2026-10-15', now, settings), null);
  assert.equal(c.certificateIssueProblem('2026-08-01', now, settings), 'certificate_too_old');
  assert.equal(c.certificateIssueProblem('2026-12-10', now, settings), 'issue_date_in_future');
  assert.equal(c.certificateIssueProblem('15/10/2026', now, settings), 'invalid_issue_date');
  assert.equal(c.certificateExpiry('2026-10-15', settings), '2027-10-15');
  assert.equal(c.certificateState('2027-10-15', now, settings), 'valid');
  assert.equal(c.certificateState('2026-12-20', now, settings), 'expiring');
  assert.equal(c.certificateState('2026-12-02', now, settings), 'expired');
});

test('provider share excludes the service fee and commission', () => {
  const b = { service_price: 100, service_fee: 5, total_amount: 105, captured_amount: 105 };
  assert.deepEqual(c.payoutLine(b, 0), { service_part: 100, commission: 0, amount: 100 });
  assert.deepEqual(c.payoutLine(b, 8), { service_part: 100, commission: 8, amount: 92 });
  // Partial refund: 52.50 of 105 captured -> half the service price.
  assert.deepEqual(c.payoutLine({ ...b, captured_amount: 52.5 }, 0), { service_part: 50, commission: 0, amount: 50 });
  assert.equal(c.payoutLine({ ...b, captured_amount: 0 }, 0).amount, 0);
});

test('Tbilisi day and business days', () => {
  // 21:30 UTC on 1 Dec is 01:30 on 2 Dec in Tbilisi.
  const late = new Date('2026-12-01T21:30:00Z');
  assert.equal(c.tbilisiDate(late), '2026-12-02');
  assert.equal(c.tbilisiDayStart(late).toISOString(), '2026-12-01T20:00:00.000Z');
  assert.equal(c.isBusinessDay(new Date('2026-12-05T08:00:00Z')), false); // Saturday
  assert.equal(c.isBusinessDay(new Date('2026-12-07T08:00:00Z')), true); // Monday
});

test('bulk transfer CSV escapes and keeps Georgian names', () => {
  const csv = c.bulkTransferCsv(
    [{ holder_name: 'ნინო, ბერიძე', iban: 'GE29NB0000000101904917', amount: 92, currency: 'GEL' }],
    () => 'LifeKit payout 2026-12-02',
  );
  assert.ok(csv.startsWith('﻿Beneficiary name,'));
  assert.ok(csv.includes('"ნინო, ბერიძე",GE29NB0000000101904917,92.00,GEL,LifeKit payout 2026-12-02'));
});
