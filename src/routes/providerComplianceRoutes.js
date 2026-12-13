// src/routes/providerComplianceRoutes.js — provider side of brief tasks 6, 7,
// 8 and 11. Mounted at /provider.
//
//   GET    /provider/compliance            checklist + documents + agreement + payout account
//   PUT    /provider/teaches-minors        { teaches_minors } (tutors)
//   POST   /provider/documents             multipart: file, kind, note?, issued_on? (certificate)
//   GET    /provider/documents/:id/url     short-lived link to the provider's own file
//   DELETE /provider/documents/:id         remove a document still waiting for review
//   GET    /provider/agreement             full text + whether the current version is signed
//   POST   /provider/agreement/sign        { accepted: true, full_name }
//   GET    /provider/agreement/pdf         link to the provider's signed PDF
//   GET    /provider/payout-account
//   PUT    /provider/payout-account        { holder_name, iban, proof_document_id }
//   GET    /provider/payouts
//   GET    /provider/statement?month=YYYY-MM
//
// Files go to the private bucket provider_docs and are only ever served
// through signed URLs that expire after a few minutes.
const express = require('express');
const { afterResponse } = require('../utils/background');
const { notifyAdmins } = require('../services/notificationService');
const multer = require('multer');
const { supabaseAdmin } = require('../config/supabase');
const authenticateToken = require('../middleware/authMiddleware');
const { getSettings } = require('../config/settings');
const { getAccountChecks } = require('../services/accountChecks');
const { getAgreement } = require('../legal/providerAgreement');
const { renderAgreementPdf } = require('../services/agreementPdf');
const {
  namesMatch, normalizeIban, formatIban,
  certificateIssueProblem, certificateExpiry, round2,
} = require('../services/compliance');

const router = express.Router();
router.use(authenticateToken);

const DOCS_BUCKET = 'provider_docs';
// Georgian is shown when the app asks for it; English is always what is signed.
const agreementLang = (req) => (/^ka(?![a-z])/i.test(String(req.headers['accept-language'] || '')) ? 'ka' : 'en');
const URL_TTL_SECONDS = 300;
const DOC_KINDS = ['skill_proof', 'criminal_record', 'payout_proof'];
const ALLOWED_MIME = /^(image\/(jpeg|png|webp|heic|heif)|application\/pdf)$/;

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

const CERT_ERRORS = {
  invalid_issue_date: 'Enter the date the certificate was issued.',
  issue_date_in_future: 'The issue date cannot be in the future.',
  certificate_too_old: 'The certificate must be issued within the last 3 months. Please get a new one from the Public Service Hall.',
};

async function signedUrl(path) {
  if (!path) return null;
  const { data } = await supabaseAdmin.storage.from(DOCS_BUCKET).createSignedUrl(path, URL_TTL_SECONDS);
  return data?.signedUrl || null;
}

async function latestIdentity(userId) {
  const { data } = await supabaseAdmin
    .from('identity_verifications')
    .select('status, full_name, document_number')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  return data;
}

function publicDocument(d) {
  return {
    id: d.id, kind: d.kind, file_name: d.file_name, note: d.note,
    issued_on: d.issued_on, expires_on: d.expires_on,
    status: d.status, reason: d.reason, created_at: d.created_at,
  };
}

function publicAccount(a) {
  if (!a) return null;
  return {
    holder_name: a.holder_name,
    iban: formatIban(a.iban),
    proof_document_id: a.proof_document_id,
    name_matches_id: a.name_matches_id,
    status: a.status,
    reason: a.reason,
    submitted_at: a.submitted_at,
  };
}

// ── Overview ─────────────────────────────────────────────────────────────
router.get('/compliance', async (req, res) => {
  const userId = req.user.id;
  try {
    const [checks, { data: docs }, { data: agreements }, { data: account }] = await Promise.all([
      getAccountChecks(userId),
      supabaseAdmin.from('provider_documents').select('*').eq('user_id', userId)
        .neq('status', 'superseded').order('created_at', { ascending: false }),
      supabaseAdmin.from('provider_agreements').select('version, signed_at, full_name')
        .eq('user_id', userId).order('version', { ascending: false }).limit(1),
      supabaseAdmin.from('payout_accounts').select('*').eq('user_id', userId).maybeSingle(),
    ]);
    res.json({
      checks,
      documents: (docs || []).map(publicDocument),
      agreement: agreements?.[0] || null,
      payout_account: publicAccount(account),
    });
  } catch (error) {
    console.error('Compliance overview error:', error.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.put('/teaches-minors', async (req, res) => {
  if (typeof req.body?.teaches_minors !== 'boolean') {
    return res.status(400).json({ error: 'teaches_minors must be true or false.' });
  }
  try {
    const { error } = await supabaseAdmin.from('profiles')
      .update({ teaches_minors: req.body.teaches_minors }).eq('id', req.user.id);
    if (error) throw error;
    res.json(await getAccountChecks(req.user.id));
  } catch (error) {
    console.error('Teaches minors error:', error.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ── Documents (task 6, and payout proof for task 7) ──────────────────────
router.post('/documents', upload.single('file'), async (req, res) => {
  const userId = req.user.id;
  const file = req.file;
  const kind = String(req.body?.kind || '');
  if (!DOC_KINDS.includes(kind)) return res.status(400).json({ error: 'Unknown document type.', code: 'invalid_kind' });
  if (!file) return res.status(400).json({ error: 'Choose a photo or PDF to upload.', code: 'file_required' });
  if (!ALLOWED_MIME.test(file.mimetype || '')) {
    return res.status(400).json({ error: 'Upload a photo (JPG, PNG, HEIC) or a PDF.', code: 'invalid_file_type' });
  }

  const row = {
    user_id: userId,
    kind,
    file_name: String(file.originalname || 'document').slice(0, 120),
    mime_type: file.mimetype,
    note: req.body?.note ? String(req.body.note).trim().slice(0, 200) : null,
    status: 'pending',
  };
  if (kind === 'criminal_record') {
    const settings = await getSettings();
    const problem = certificateIssueProblem(req.body?.issued_on, new Date(), settings);
    if (problem) return res.status(422).json({ error: CERT_ERRORS[problem], code: problem });
    row.issued_on = req.body.issued_on;
    row.expires_on = certificateExpiry(req.body.issued_on, settings);
  }

  const safeName = row.file_name.replace(/[^a-zA-Z0-9.]/g, '_');
  row.storage_path = `${userId}/${kind}/${Date.now()}_${safeName}`;
  try {
    const { error: upErr } = await supabaseAdmin.storage.from(DOCS_BUCKET)
      .upload(row.storage_path, file.buffer, { contentType: file.mimetype, upsert: false });
    if (upErr) throw upErr;
    const { data, error } = await supabaseAdmin.from('provider_documents').insert(row).select().single();
    if (error) throw error;
    // A new certificate replaces the old one.
    if (kind === 'criminal_record') {
      await supabaseAdmin.from('provider_documents').update({ status: 'superseded' })
        .eq('user_id', userId).eq('kind', 'criminal_record').neq('id', data.id).in('status', ['pending', 'approved']);
    }
    afterResponse(notifyAdmins({
      type: 'admin_document',
      title: 'New provider document',
      message: kind === 'criminal_record' ? 'A criminal record certificate was uploaded.' : 'A provider uploaded a document to check.',
      referenceId: userId,
    }), 'admin alert');
    res.status(201).json({ document: publicDocument(data) });
  } catch (error) {
    console.error('Document upload error:', error.message);
    res.status(500).json({ error: 'Could not upload the document. Please try again.' });
  }
});

router.get('/documents/:id/url', async (req, res) => {
  try {
    const { data: doc } = await supabaseAdmin.from('provider_documents').select('storage_path')
      .eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
    if (!doc) return res.status(404).json({ error: 'Document not found.' });
    res.json({ url: await signedUrl(doc.storage_path), expires_in: URL_TTL_SECONDS });
  } catch (error) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.delete('/documents/:id', async (req, res) => {
  try {
    const { data: doc } = await supabaseAdmin.from('provider_documents').select('id, status, storage_path')
      .eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
    if (!doc) return res.status(404).json({ error: 'Document not found.' });
    if (doc.status !== 'pending') {
      return res.status(409).json({ error: 'Only documents waiting for review can be removed.', code: 'not_removable' });
    }
    const { data: account } = await supabaseAdmin.from('payout_accounts').select('id')
      .eq('user_id', req.user.id).eq('proof_document_id', doc.id).maybeSingle();
    if (account) return res.status(409).json({ error: 'This file is the proof for your payout account.', code: 'in_use' });
    await supabaseAdmin.from('provider_documents').delete().eq('id', doc.id);
    await supabaseAdmin.storage.from(DOCS_BUCKET).remove([doc.storage_path]);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ── Provider Agreement (task 8) ──────────────────────────────────────────
router.get('/agreement', async (req, res) => {
  try {
    const { provider_agreement_version: current } = await getSettings();
    const { data: signed } = await supabaseAdmin.from('provider_agreements')
      .select('version, signed_at, full_name').eq('user_id', req.user.id)
      .order('version', { ascending: false }).limit(1).maybeSingle();
    res.json({
      agreement: getAgreement(current, agreementLang(req)),
      current_version: current,
      signed: signed || null,
      needs_signing: !signed || Number(signed.version) < Number(current),
    });
  } catch (error) {
    console.error('Agreement fetch error:', error.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.post('/agreement/sign', async (req, res) => {
  const userId = req.user.id;
  const fullName = String(req.body?.full_name || '').trim().replace(/\s+/g, ' ');
  if (req.body?.accepted !== true) {
    return res.status(400).json({ error: 'Tick "I have read and agree" to continue.', code: 'not_accepted' });
  }
  if (fullName.length < 3 || fullName.split(' ').length < 2) {
    return res.status(400).json({ error: 'Type your first and last name.', code: 'full_name_required' });
  }
  try {
    const { provider_agreement_version: version } = await getSettings();
    const idv = await latestIdentity(userId);
    if (idv?.status !== 'approved') {
      return res.status(409).json({ error: 'Verify your identity before signing, so we can add your ID number.', code: 'identity_required' });
    }
    if (idv.full_name && !namesMatch(fullName, idv.full_name)) {
      return res.status(422).json({ error: 'Type your name as it appears on your ID.', code: 'name_mismatch' });
    }
    const { data: existing } = await supabaseAdmin.from('provider_agreements').select('version, signed_at, full_name')
      .eq('user_id', userId).eq('version', version).maybeSingle();
    if (existing) return res.json({ signed: existing, already_signed: true });

    const signedAt = new Date();
    const agreement = getAgreement(version);
    const pdf = await renderAgreementPdf({
      agreement, fullName, idNumber: idv.document_number, signedAt, userId,
    });
    const pdfPath = `agreements/${userId}/v${version}_${signedAt.getTime()}.pdf`;
    const { error: upErr } = await supabaseAdmin.storage.from(DOCS_BUCKET)
      .upload(pdfPath, pdf, { contentType: 'application/pdf', upsert: false });
    if (upErr) throw upErr;

    const { data, error } = await supabaseAdmin.from('provider_agreements').insert({
      user_id: userId,
      version,
      full_name: fullName,
      id_number: idv.document_number || null,
      signed_at: signedAt.toISOString(),
      ip: String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim().slice(0, 64) || null,
      user_agent: String(req.headers['user-agent'] || '').slice(0, 300) || null,
      pdf_path: pdfPath,
    }).select('version, signed_at, full_name').single();
    if (error) {
      // Two taps at once: the unique (user_id, version) keeps one row.
      if (error.code === '23505') return res.json({ already_signed: true });
      throw error;
    }
    res.status(201).json({ signed: data, checks: await getAccountChecks(userId) });
  } catch (error) {
    console.error('Agreement sign error:', error.message);
    res.status(500).json({ error: 'Could not save your signature. Please try again.' });
  }
});

router.get('/agreement/pdf', async (req, res) => {
  try {
    const { data } = await supabaseAdmin.from('provider_agreements').select('pdf_path, version')
      .eq('user_id', req.user.id).order('version', { ascending: false }).limit(1).maybeSingle();
    if (!data?.pdf_path) return res.status(404).json({ error: 'No signed agreement yet.' });
    res.json({ url: await signedUrl(data.pdf_path), version: data.version, expires_in: URL_TTL_SECONDS });
  } catch (error) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ── Payout account (task 7) ──────────────────────────────────────────────
router.get('/payout-account', async (req, res) => {
  try {
    const { data } = await supabaseAdmin.from('payout_accounts').select('*').eq('user_id', req.user.id).maybeSingle();
    res.json({ payout_account: publicAccount(data) });
  } catch (error) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.put('/payout-account', async (req, res) => {
  const userId = req.user.id;
  const holderName = String(req.body?.holder_name || '').trim().replace(/\s+/g, ' ');
  const iban = normalizeIban(req.body?.iban);
  const proofId = req.body?.proof_document_id;
  if (holderName.length < 3) return res.status(400).json({ error: 'Enter the account holder name.', code: 'holder_name_required' });
  if (!iban) return res.status(400).json({ error: 'Enter a valid Georgian IBAN (GE followed by 20 characters).', code: 'invalid_iban' });
  if (!proofId) return res.status(400).json({ error: 'Upload a bank statement or banking app screenshot.', code: 'proof_required' });
  try {
    const { data: proof } = await supabaseAdmin.from('provider_documents').select('id, kind, status')
      .eq('id', proofId).eq('user_id', userId).maybeSingle();
    if (!proof || proof.kind !== 'payout_proof' || proof.status === 'rejected') {
      return res.status(400).json({ error: 'Upload a bank statement or banking app screenshot.', code: 'proof_required' });
    }
    const { data: existing } = await supabaseAdmin.from('payout_accounts').select('*').eq('user_id', userId).maybeSingle();
    if (existing && existing.iban === iban && existing.holder_name === holderName && existing.proof_document_id === proofId) {
      return res.json({ payout_account: publicAccount(existing), unchanged: true });
    }
    const idv = await latestIdentity(userId);
    const nameMatches = idv?.full_name ? namesMatch(holderName, idv.full_name) : null;
    // Any change goes back to review, which pauses payouts until approved.
    const { data, error } = await supabaseAdmin.from('payout_accounts').upsert({
      user_id: userId,
      holder_name: holderName,
      iban,
      proof_document_id: proofId,
      name_matches_id: nameMatches,
      status: 'pending',
      reason: null,
      submitted_at: new Date().toISOString(),
      reviewed_at: null,
      reviewed_by: null,
    }, { onConflict: 'user_id' }).select().single();
    if (error) throw error;
    // The old proof is no longer needed for review.
    if (existing?.proof_document_id && existing.proof_document_id !== proofId) {
      await supabaseAdmin.from('provider_documents').update({ status: 'superseded' }).eq('id', existing.proof_document_id);
    }
    afterResponse(notifyAdmins({
      type: 'admin_payout_account',
      title: nameMatches === false ? 'Payout account: name does not match ID' : 'Payout account to approve',
      message: nameMatches === false
        ? 'The account holder name differs from the verified ID. Payouts are paused until you check the proof.'
        : 'A provider added or changed their bank account. Payouts wait for your approval.',
      referenceId: userId,
    }), 'admin alert');
    res.json({
      payout_account: publicAccount(data),
      name_mismatch: nameMatches === false,
      checks: await getAccountChecks(userId),
    });
  } catch (error) {
    console.error('Payout account error:', error.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ── Payouts and monthly statement (task 11) ──────────────────────────────
router.get('/payouts', async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin.from('payouts')
      .select('id, amount, commission, currency, status, hold_reason, created_at, sent_at, booking_ids')
      .eq('provider_id', req.user.id).order('created_at', { ascending: false }).limit(100);
    if (error) throw error;
    res.json((data || []).map((p) => ({ ...p, booking_count: p.booking_ids?.length || 0, booking_ids: undefined })));
  } catch (error) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/** Month boundaries in Tbilisi time (UTC+4) as ISO strings. */
function monthRange(month) {
  const [y, m] = month.split('-').map(Number);
  const start = new Date(Date.UTC(y, m - 1, 1) - 4 * 3600 * 1000);
  const end = new Date(Date.UTC(y, m, 1) - 4 * 3600 * 1000);
  return { start: start.toISOString(), end: end.toISOString() };
}

router.get('/statement', async (req, res) => {
  const now = new Date(Date.now() + 4 * 3600 * 1000);
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(req.query.month || '')
    ? req.query.month
    : now.toISOString().slice(0, 7);
  const { start, end } = monthRange(month);
  try {
    const [{ data: bookings, error: bErr }, { data: payouts, error: pErr }] = await Promise.all([
      supabaseAdmin.from('bookings')
        .select('id, status, scheduled_time, completed_at, service_price, total_price, service_fee, total_amount, captured_amount, payment_method, payout_id, services(title)')
        .eq('provider_id', req.user.id)
        .in('status', ['completed', 'paid_out', 'late_cancelled'])
        .gte('scheduled_time', start).lt('scheduled_time', end)
        .order('scheduled_time', { ascending: true }),
      supabaseAdmin.from('payouts')
        .select('id, amount, commission, currency, status, created_at, sent_at, booking_ids')
        .eq('provider_id', req.user.id)
        .gte('created_at', start).lt('created_at', end)
        .order('created_at', { ascending: true }),
    ]);
    if (bErr) throw bErr;
    if (pErr) throw pErr;
    const lines = (bookings || []).map((b) => ({
      id: b.id,
      title: b.services?.title || null,
      date: b.scheduled_time,
      status: b.status,
      payment_method: b.payment_method,
      service_price: Number(b.service_price ?? b.total_price) || 0,
      paid_in_app: b.payment_method === 'card' || b.payment_method === 'wallet',
      payout_id: b.payout_id,
    }));
    const sent = (payouts || []).filter((p) => p.status === 'sent');
    res.json({
      month,
      currency: 'GEL',
      bookings: lines,
      payouts: (payouts || []).map((p) => ({ ...p, booking_count: p.booking_ids?.length || 0, booking_ids: undefined })),
      totals: {
        completed_bookings: lines.length,
        earned: round2(lines.reduce((s, l) => s + l.service_price, 0)),
        paid_in_app: round2(lines.filter((l) => l.paid_in_app).reduce((s, l) => s + l.service_price, 0)),
        paid_directly: round2(lines.filter((l) => !l.paid_in_app).reduce((s, l) => s + l.service_price, 0)),
        commission: round2((payouts || []).reduce((s, p) => s + Number(p.commission || 0), 0)),
        paid_out: round2(sent.reduce((s, p) => s + Number(p.amount || 0), 0)),
        waiting: round2((payouts || []).filter((p) => p.status !== 'sent').reduce((s, p) => s + Number(p.amount || 0), 0)),
      },
    });
  } catch (error) {
    console.error('Statement error:', error.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

module.exports = router;
module.exports.DOCS_BUCKET = DOCS_BUCKET;
