// src/services/didit.js
//
// Didit identity verification (brief task 6): an ID scan plus a live selfie
// matched to it. The provider completes Didit's hosted flow; Didit tells us the
// result by signed webhook, and we can also ask for it directly (the fallback
// when a webhook was missed or the backend isn't reachable yet).
//
// Env: DIDIT_API_KEY, DIDIT_WEBHOOK_SECRET (secrets), DIDIT_WORKFLOW_ID (config).
const crypto = require('node:crypto');

const BASE = 'https://verification.didit.me/v3';
const SIGNATURE_MAX_AGE_SECONDS = 300;

/** Didit's own session statuses (case-sensitive). */
const DIDIT_STATUS = Object.freeze({
  NOT_STARTED: 'Not Started',
  IN_PROGRESS: 'In Progress',
  AWAITING_USER: 'Awaiting User',
  IN_REVIEW: 'In Review',
  APPROVED: 'Approved',
  DECLINED: 'Declined',
  RESUBMITTED: 'Resubmitted',
  ABANDONED: 'Abandoned',
  EXPIRED: 'Expired',
  KYC_EXPIRED: 'Kyc Expired',
});

/** Documents the brief accepts: passport, ID card, residence permit. */
function isAcceptedDocument(type) {
  const t = String(type || '').toLowerCase();
  if (!t) return true; // unknown: let the admin decide
  if (t.includes('driv') || t.includes('licen')) return false;
  return t.includes('passport') || t.includes('id') || t.includes('identity') || t.includes('residen');
}

function configured() {
  return Boolean(process.env.DIDIT_API_KEY && process.env.DIDIT_WORKFLOW_ID);
}

async function call(path, { method = 'GET', body } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'x-api-key': process.env.DIDIT_API_KEY, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error(`Didit ${method} ${path} failed (${res.status})`);
    err.status = res.status;
    err.detail = data;
    throw err;
  }
  return data;
}

/** Start (or, for an unfinished one, reuse) a verification for this user. */
async function createSession({ userId, language }) {
  return call('/session/', {
    method: 'POST',
    body: {
      workflow_id: process.env.DIDIT_WORKFLOW_ID,
      vendor_data: userId,
      ...(language ? { language } : {}),
    },
  });
}

/** Send a phone code (task 5). Status: Success | Retry | Blocked. */
async function sendPhoneCode({ phoneNumber, userId, locale }) {
  return call('/phone/send/', {
    method: 'POST',
    body: {
      phone_number: phoneNumber,
      vendor_data: userId,
      options: { code_size: 6, preferred_channel: 'sms', sms_sender_name: 'LifeKit', ...(locale ? { locale } : {}) },
    },
  });
}

/** Check a phone code. Status: Approved | Declined | Failed | Expired or Not Found. */
async function checkPhoneCode({ phoneNumber, code }) {
  return call('/phone/check/', {
    method: 'POST',
    body: { phone_number: phoneNumber, code: String(code), disposable_number_action: 'DECLINE' },
  });
}

async function getDecision(sessionId) {
  return call(`/session/${encodeURIComponent(sessionId)}/decision/`);
}

// ── Webhook signature (X-Signature-V2) ────────────────────────────────────
// Didit signs a canonical form of the JSON: whole-number floats as integers,
// keys sorted recursively, compact JSON with unescaped Unicode.
function shortenFloats(v) {
  if (Array.isArray(v)) return v.map(shortenFloats);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shortenFloats(x)]));
  }
  if (typeof v === 'number' && !Number.isInteger(v) && v % 1 === 0) return Math.trunc(v);
  return v;
}

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    return Object.keys(v).sort().reduce((acc, k) => { acc[k] = sortKeys(v[k]); return acc; }, {});
  }
  return v;
}

function signPayload(body, secret) {
  const canonical = JSON.stringify(sortKeys(shortenFloats(body)));
  return crypto.createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');
}

/**
 * True when `signature` (X-Signature-V2) matches the parsed body and the
 * signed body.timestamp is fresh. Never trust the unsigned X-Timestamp header.
 */
function verifyWebhook(body, signature, { secret = process.env.DIDIT_WEBHOOK_SECRET, now = Date.now() } = {}) {
  if (!secret || !body || typeof signature !== 'string') return false;
  const expected = signPayload(body, secret);
  if (signature.length !== expected.length) return false;
  if (!crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) return false;
  const ts = Number(body.timestamp);
  return Boolean(ts) && Math.abs(now / 1000 - ts) <= SIGNATURE_MAX_AGE_SECONDS;
}

/**
 * The parts of a Didit decision we keep. Document images stay at Didit; we
 * store the outcome, the name and document number (for the payout name match,
 * task 7) and the scores the admin needs to judge a borderline case.
 */
function summarizeDecision(status, decision) {
  const d = decision || {};
  const id = (d.id_verifications || [])[0] || {};
  const live = (d.liveness_checks || [])[0] || {};
  const face = (d.face_matches || [])[0] || {};
  const fullName = id.full_name || [id.first_name, id.last_name].filter(Boolean).join(' ') || null;
  const warnings = [id, live, face]
    .flatMap((x) => (Array.isArray(x.warnings) ? x.warnings : []))
    .map((w) => (typeof w === 'string' ? w : w?.short_description || w?.risk || w?.code || JSON.stringify(w)))
    .slice(0, 20);

  return {
    didit_status: status || null,
    full_name: fullName,
    first_name: id.first_name || null,
    last_name: id.last_name || null,
    date_of_birth: id.date_of_birth || null,
    document_type: id.document_type || null,
    document_number: id.document_number || id.personal_number || null,
    nationality: id.nationality || null,
    issuing_state: id.issuing_state || null,
    document_expires_on: id.expiration_date || null,
    liveness_score: Number.isFinite(Number(live.score)) ? Number(live.score) : null,
    face_match_score: Number.isFinite(Number(face.score)) ? Number(face.score) : null,
    warnings,
  };
}

/**
 * LifeKit's own result for a provider, from Didit's status and the document:
 *   approved  – Didit approved and the document is one we accept
 *   rejected  – Didit declined, or the document type isn't accepted
 *   review    – Didit wants a human look (Grace decides in the console)
 *   pending   – still in progress / not finished
 *   expired   – abandoned or expired; the provider starts again
 */
function lifekitStatus(diditStatus, summary) {
  switch (diditStatus) {
    case DIDIT_STATUS.APPROVED:
      return isAcceptedDocument(summary?.document_type) ? 'approved' : 'rejected';
    case DIDIT_STATUS.DECLINED:
      return 'rejected';
    case DIDIT_STATUS.IN_REVIEW:
      return 'review';
    case DIDIT_STATUS.ABANDONED:
    case DIDIT_STATUS.EXPIRED:
    case DIDIT_STATUS.KYC_EXPIRED:
      return 'expired';
    default:
      return 'pending';
  }
}

module.exports = {
  DIDIT_STATUS,
  configured,
  createSession,
  getDecision,
  sendPhoneCode,
  checkPhoneCode,
  signPayload,
  verifyWebhook,
  summarizeDecision,
  lifekitStatus,
  isAcceptedDocument,
};
