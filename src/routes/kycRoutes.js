// src/routes/kycRoutes.js — identity verification with Didit (brief task 6).
//
//   POST /kyc/session         start (or resume) a verification; returns { url }
//   GET  /kyc/status          the user's own result (no document data)
//   POST /kyc/didit/webhook   Didit's signed result (no auth; HMAC checked)
//
// The webhook is the source of truth. /kyc/status also asks Didit directly
// while a session is unfinished, so a missed webhook never strands a provider.
const express = require('express');
const { supabaseAdmin } = require('../config/supabase');
const authenticateToken = require('../middleware/authMiddleware');
const didit = require('../services/didit');
const { notifyUserKey } = require('../services/notificationService');

const router = express.Router();
const TABLE = 'identity_verifications';
const FINAL = ['approved', 'rejected'];

const NOTICE = { approved: 'identityApproved', review: 'identityReview', rejected: 'identityRejected' };

/** What the app is allowed to see about its own verification. */
function publicView(row) {
  if (!row) return { status: 'none' };
  return {
    status: row.status,
    session_url: ['pending'].includes(row.status) ? row.session_url : null,
    document_rejected: row.status === 'rejected' && row.didit_status === didit.DIDIT_STATUS.APPROVED,
    decided_at: row.decided_at,
    updated_at: row.updated_at,
  };
}

async function latestFor(userId) {
  const { data } = await supabaseAdmin
    .from(TABLE).select('*').eq('user_id', userId)
    .order('created_at', { ascending: false }).limit(1).maybeSingle();
  return data;
}

/** Store a Didit status + decision on our row. Never downgrades a final result. */
async function applyResult(sessionId, diditStatus, decision) {
  const { data: row } = await supabaseAdmin.from(TABLE).select('*').eq('session_id', sessionId).maybeSingle();
  if (!row) return null;
  const summary = didit.summarizeDecision(diditStatus, decision);
  const status = didit.lifekitStatus(diditStatus, summary);
  if (FINAL.includes(row.status) && !FINAL.includes(status)) return row;

  const update = { status, didit_status: diditStatus, updated_at: new Date().toISOString() };
  // Only overwrite document fields when the decision actually carries them.
  for (const [k, v] of Object.entries(summary)) {
    if (k === 'didit_status') continue;
    if (v !== null && !(Array.isArray(v) && v.length === 0)) update[k] = v;
  }
  if (FINAL.includes(status) || status === 'review') update.decided_at = row.decided_at || new Date().toISOString();

  const { data: saved, error } = await supabaseAdmin
    .from(TABLE).update(update).eq('id', row.id).eq('status', row.status).select('*').maybeSingle();
  if (error) throw error;
  if (!saved) {
    // The webhook and /kyc/status can arrive together: the other one saved it (and told the user).
    const { data: current } = await supabaseAdmin.from(TABLE).select('*').eq('id', row.id).maybeSingle();
    return current;
  }
  if (saved.status !== row.status && NOTICE[saved.status]) {
    await notifyUserKey({ userId: saved.user_id, key: NOTICE[saved.status], type: 'identity_check' });
  }
  return saved;
}

router.post('/session', authenticateToken, async (req, res) => {
  if (!didit.configured()) {
    return res.status(503).json({ error: 'Identity verification is not available yet.', code: 'kyc_not_configured' });
  }
  const userId = req.user.id;
  try {
    const current = await latestFor(userId);
    if (current?.status === 'approved') {
      return res.status(409).json({ error: 'Your identity is already verified.', code: 'already_verified' });
    }
    if (current?.status === 'review') {
      return res.status(409).json({ error: 'Your verification is being reviewed. We will let you know.', code: 'in_review' });
    }

    const lang = ['en', 'ka', 'ru'].includes(req.body?.language) ? req.body.language : undefined;
    const session = await didit.createSession({ userId, language: lang });
    if (!session?.session_id || !session?.url) throw new Error('Didit returned no session.');

    // Didit reuses an unfinished session for the same user; upsert keeps one row.
    const { error } = await supabaseAdmin.from(TABLE).upsert(
      {
        user_id: userId,
        session_id: session.session_id,
        session_url: session.url,
        status: 'pending',
        didit_status: session.status || didit.DIDIT_STATUS.NOT_STARTED,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'session_id' }
    );
    if (error) throw error;
    res.status(201).json({ url: session.url, session_id: session.session_id });
  } catch (error) {
    console.error('KYC session error:', error.message, error.detail ? JSON.stringify(error.detail).slice(0, 300) : '');
    res.status(502).json({ error: 'Could not start identity verification. Please try again.', code: 'kyc_session_failed' });
  }
});

router.get('/status', authenticateToken, async (req, res) => {
  try {
    let row = await latestFor(req.user.id);
    // Unfinished: ask Didit, in case the webhook hasn't arrived.
    if (row && !FINAL.includes(row.status) && row.status !== 'expired' && didit.configured()) {
      try {
        const decision = await didit.getDecision(row.session_id);
        if (decision?.status && decision.status !== row.didit_status) {
          row = (await applyResult(row.session_id, decision.status, decision)) || row;
        }
      } catch (e) {
        console.warn('KYC status refresh failed:', e.message);
      }
    }
    res.json(publicView(row));
  } catch (error) {
    console.error('KYC status error:', error.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.post('/didit/webhook', async (req, res) => {
  const body = req.body;
  if (!didit.verifyWebhook(body, req.get('x-signature-v2'))) {
    return res.status(401).json({ error: 'Invalid signature.' });
  }
  try {
    // Apply each event once (Didit retries with the same event_id).
    if (body.event_id) {
      const { error: dupe } = await supabaseAdmin
        .from('kyc_webhook_events').insert({ event_id: String(body.event_id), session_id: body.session_id || null });
      if (dupe) {
        if (dupe.code === '23505') return res.json({ ok: true, duplicate: true });
        console.warn('KYC webhook dedupe store unavailable:', dupe.message);
      }
    }
    if (body.session_id && body.status) {
      const saved = await applyResult(body.session_id, body.status, body.decision);
      if (!saved) console.warn('KYC webhook for unknown session', body.session_id);
    }
    res.json({ ok: true });
  } catch (error) {
    console.error('KYC webhook error:', error.message);
    // 500 makes Didit retry later.
    res.status(500).json({ error: 'Could not process webhook.' });
  }
});

module.exports = router;
module.exports.publicView = publicView;
