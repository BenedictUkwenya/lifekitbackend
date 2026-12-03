// src/services/compliance.js — pure rules for brief tasks 6, 7 and 11.
// No database access here, so everything is unit-tested.

// ── Names ────────────────────────────────────────────────────────────────
// Bank statements may show the name in Georgian script while the ID check
// returns it in Latin letters (passport MRZ), so Georgian is transliterated
// with the national system before comparing.
const KA = {
  ა: 'a', ბ: 'b', გ: 'g', დ: 'd', ე: 'e', ვ: 'v', ზ: 'z', თ: 't', ი: 'i', კ: 'k',
  ლ: 'l', მ: 'm', ნ: 'n', ო: 'o', პ: 'p', ჟ: 'zh', რ: 'r', ს: 's', ტ: 't', უ: 'u',
  ფ: 'p', ქ: 'k', ღ: 'gh', ყ: 'q', შ: 'sh', ჩ: 'ch', ც: 'ts', ძ: 'dz', წ: 'ts',
  ჭ: 'ch', ხ: 'kh', ჯ: 'j', ჰ: 'h',
};

function nameTokens(s) {
  return String(s || '')
    // Mtavruli capitals -> Mkhedruli
    .replace(/[Ა-Ჺ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xbc0))
    .replace(/[ა-ჰ]/g, (c) => KA[c] ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\p{L}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/** Order-insensitive key, e.g. for display "name matches" checks. */
function normName(s) {
  return nameTokens(s).sort().join(' ');
}

/**
 * True when two names belong to the same person: every word of the shorter
 * name appears in the longer one (a middle name may be missing), and at least
 * first + last name are present.
 */
function namesMatch(a, b) {
  const x = nameTokens(a);
  const y = nameTokens(b);
  if (!x.length || !y.length) return false;
  const [short, long] = x.length <= y.length ? [x, new Set(y)] : [y, new Set(x)];
  if (short.length < 2) return short.length === long.size && short.every((t) => long.has(t));
  return short.every((t) => long.has(t));
}

// ── IBAN ─────────────────────────────────────────────────────────────────
/** Georgian IBAN: GE + 2 check digits + 2-letter bank code + 16 digits. Returns it compact, or null. */
function normalizeIban(raw) {
  const iban = String(raw || '').replace(/[\s-]/g, '').toUpperCase();
  if (!/^GE\d{2}[A-Z]{2}\d{16}$/.test(iban)) return null;
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  const digits = rearranged.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rem = 0;
  for (const ch of digits) rem = (rem * 10 + Number(ch)) % 97;
  return rem === 1 ? iban : null;
}

function formatIban(iban) {
  return String(iban || '').replace(/(.{4})/g, '$1 ').trim();
}

// ── What a provider must upload ──────────────────────────────────────────
function keywords(setting) {
  return String(setting || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

/**
 * categoryNames: names of the provider's categories and their parents.
 * Returns which extra documents apply.
 */
function documentRequirements({ categoryNames = [], teachesMinors = false, settings = {} }) {
  const names = categoryNames.map((n) => String(n || '').toLowerCase());
  const has = (words) => names.some((n) => words.some((w) => n.includes(w)));
  const tutor = names.some((n) => n.includes('tutor'));
  return {
    skill_proof: has(keywords(settings.skilled_category_keywords)),
    criminal_record: has(keywords(settings.criminal_record_category_keywords)) || (tutor && Boolean(teachesMinors)),
    is_tutor: tutor,
  };
}

// ── Criminal record certificate dates ────────────────────────────────────
function parseDay(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

function addMonths(date, months) {
  const d = new Date(date.getTime());
  d.setUTCMonth(d.getUTCMonth() + months);
  return d;
}

const dayString = (d) => d.toISOString().slice(0, 10);

/** null when the issue date is acceptable at upload, else an error code. */
function certificateIssueProblem(issuedOn, now, settings) {
  const issued = parseDay(issuedOn);
  if (!issued) return 'invalid_issue_date';
  if (issued.getTime() > now.getTime()) return 'issue_date_in_future';
  const oldest = addMonths(now, -Number(settings.certificate_max_age_months || 3));
  if (issued.getTime() < oldest.getTime() - 24 * 3600 * 1000) return 'certificate_too_old';
  return null;
}

function certificateExpiry(issuedOn, settings) {
  const issued = parseDay(issuedOn);
  return issued ? dayString(addMonths(issued, Number(settings.certificate_renewal_months || 12))) : null;
}

/** valid | expiring (inside the reminder window) | expired */
function certificateState(expiresOn, now, settings) {
  const exp = parseDay(expiresOn);
  if (!exp) return 'expired';
  if (now.getTime() >= exp.getTime()) return 'expired';
  const remindFrom = exp.getTime() - Number(settings.certificate_reminder_days || 30) * 24 * 3600 * 1000;
  return now.getTime() >= remindFrom ? 'expiring' : 'valid';
}

// ── Payouts ──────────────────────────────────────────────────────────────
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Provider's share of one booking. The customer paid service price + fee;
 * Rosclan keeps the fee. When only part was captured (partial refund), the
 * captured money is split in the same proportion as the original charge.
 */
function payoutLine(booking, commissionPercent = 0) {
  const servicePrice = Number(booking.service_price ?? booking.total_price) || 0;
  const total = Number(booking.total_amount)
    || servicePrice + (Number(booking.service_fee) || 0) + (Number(booking.bank_fee) || 0);
  const captured = booking.captured_amount == null ? total : Number(booking.captured_amount) || 0;
  const servicePart = total > 0 ? round2((captured * servicePrice) / total) : 0;
  const commission = round2((servicePart * Number(commissionPercent || 0)) / 100);
  return { service_part: servicePart, commission, amount: round2(servicePart - commission) };
}

/** Tbilisi is UTC+4 all year. Start of the Tbilisi day containing `now`, as a Date. */
function tbilisiDayStart(now) {
  const shifted = new Date(now.getTime() + 4 * 3600 * 1000);
  shifted.setUTCHours(0, 0, 0, 0);
  return new Date(shifted.getTime() - 4 * 3600 * 1000);
}

function tbilisiDate(now) {
  return new Date(now.getTime() + 4 * 3600 * 1000).toISOString().slice(0, 10);
}

function isBusinessDay(now) {
  const day = new Date(now.getTime() + 4 * 3600 * 1000).getUTCDay();
  return day !== 0 && day !== 6;
}

/**
 * Bulk transfer file for TBC Business Online (plan B). Columns are the usual
 * ones for a bulk payment; the exact template still needs confirming with
 * TBC, so the column list lives in one place.
 */
const BULK_COLUMNS = ['Beneficiary name', 'Beneficiary IBAN', 'Amount', 'Currency', 'Payment purpose'];

function csvCell(v) {
  const s = String(v ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function bulkTransferCsv(payouts, purposeFor) {
  const lines = [BULK_COLUMNS.join(',')];
  for (const p of payouts) {
    lines.push([
      p.holder_name, p.iban, Number(p.amount).toFixed(2), p.currency || 'GEL', purposeFor(p),
    ].map(csvCell).join(','));
  }
  return '﻿' + lines.join('\r\n') + '\r\n';
}

module.exports = {
  nameTokens, normName, namesMatch,
  normalizeIban, formatIban,
  documentRequirements,
  certificateIssueProblem, certificateExpiry, certificateState,
  payoutLine, round2, tbilisiDayStart, tbilisiDate, isBusinessDay,
  BULK_COLUMNS, bulkTransferCsv,
};
