// src/routes/accountRoutes.js — sign-up checks (task 5) and provider
// verification checklist (task 6).
//
//   GET  /account/checks          which steps are done (customer + provider)
//   POST /account/age-confirm     "I confirm I am 18 or over"
//   POST /account/phone/send      { phone_number } -> SMS code via Didit
//   POST /account/phone/check     { phone_number, code }
//   POST /account/provider/submit send a ready provider to Grace's review queue
const express = require('express');
const { afterResponse } = require('../utils/background');
const { notifyAdmins } = require('../services/notificationService');
const { supabaseAdmin } = require('../config/supabase');
const authenticateToken = require('../middleware/authMiddleware');
const didit = require('../services/didit');
const { getAccountChecks, normalizePhone } = require('../services/accountChecks');

const router = express.Router();
router.use(authenticateToken);

// Per-user resend gap (best effort on serverless; Didit also caps 4/hour/number).
const lastSend = new Map();
const RESEND_GAP_MS = 45 * 1000;

router.get('/checks', async (req, res) => {
  try {
    res.json(await getAccountChecks(req.user.id));
  } catch (error) {
    console.error('Account checks error:', error.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.post('/age-confirm', async (req, res) => {
  if (req.body?.confirmed !== true) {
    return res.status(400).json({ error: 'Please confirm you are 18 or over.', code: 'age_not_confirmed' });
  }
  try {
    const { error } = await supabaseAdmin
      .from('profiles')
      .update({ age_confirmed_at: new Date().toISOString() })
      .eq('id', req.user.id)
      .is('age_confirmed_at', null);
    if (error) throw error;
    res.json(await getAccountChecks(req.user.id));
  } catch (error) {
    console.error('Age confirm error:', error.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.post('/phone/send', async (req, res) => {
  const phone = normalizePhone(req.body?.phone_number);
  if (!phone) {
    return res.status(400).json({ error: 'Enter a valid mobile number, e.g. +995 555 12 34 56.', code: 'invalid_phone' });
  }
  if (!didit.configured()) {
    return res.status(503).json({ error: 'Phone confirmation is not available yet.', code: 'phone_not_configured' });
  }
  const userId = req.user.id;
  const last = lastSend.get(userId) || 0;
  const wait = Math.ceil((last + RESEND_GAP_MS - Date.now()) / 1000);
  if (wait > 0) return res.status(429).json({ error: `Please wait ${wait} seconds before asking for a new code.`, code: 'resend_too_soon', retry_after: wait });

  try {
    // One verified number belongs to one account.
    const { data: taken } = await supabaseAdmin
      .from('profiles').select('id').eq('verified_phone', phone).neq('id', userId).limit(1).maybeSingle();
    if (taken) return res.status(409).json({ error: 'This number is already confirmed on another LifeKit account.', code: 'phone_taken' });

    lastSend.set(userId, Date.now());
    const lang = ['en', 'ka', 'ru'].includes(req.body?.language) ? req.body.language : undefined;
    const r = await didit.sendPhoneCode({ phoneNumber: phone, userId, locale: lang });
    if (r.status === 'Blocked') {
      return res.status(422).json({ error: "We can't send a code to this number. Please use another mobile number.", code: 'phone_blocked' });
    }
    res.json({ sent: true, phone_number: phone, expires_in: r.expires_in || 300 });
  } catch (error) {
    lastSend.delete(userId);
    const status = error.status;
    console.error('Phone send error:', status, JSON.stringify(error.detail || error.message).slice(0, 300));
    if (status === 429) return res.status(429).json({ error: 'Too many codes for this number. Please try again in an hour.', code: 'phone_rate_limited' });
    if (status === 400) return res.status(400).json({ error: 'This number cannot receive codes. Check it and try again.', code: 'invalid_phone' });
    res.status(502).json({ error: 'Could not send the code. Please try again.', code: 'phone_send_failed' });
  }
});

router.post('/phone/check', async (req, res) => {
  const phone = normalizePhone(req.body?.phone_number);
  const code = String(req.body?.code || '').trim();
  if (!phone || !/^[A-Za-z0-9]{4,10}$/.test(code)) {
    return res.status(400).json({ error: 'Enter the code we sent you.', code: 'invalid_code' });
  }
  try {
    const r = await didit.checkPhoneCode({ phoneNumber: phone, code });
    if (r.status !== 'Approved') {
      const msg = {
        Failed: 'That code is not right. Please check it and try again.',
        Declined: 'This number could not be confirmed. Please request a new code or use another number.',
        'Expired or Not Found': 'This code has expired. Please request a new one.',
      }[r.status] || 'This number could not be confirmed.';
      return res.status(400).json({ error: msg, code: r.status === 'Failed' ? 'wrong_code' : 'code_expired' });
    }
    const { error } = await supabaseAdmin
      .from('profiles')
      .update({ phone_verified_at: new Date().toISOString(), verified_phone: phone, phone_number: phone })
      .eq('id', req.user.id);
    if (error) {
      if (error.code === '23505') return res.status(409).json({ error: 'This number is already confirmed on another LifeKit account.', code: 'phone_taken' });
      throw error;
    }
    res.json(await getAccountChecks(req.user.id));
  } catch (error) {
    console.error('Phone check error:', error.status, error.message);
    res.status(502).json({ error: 'Could not check the code. Please try again.', code: 'phone_check_failed' });
  }
});

router.post('/provider/submit', async (req, res) => {
  try {
    const checks = await getAccountChecks(req.user.id);
    if (checks.review_status === 'approved') return res.json(checks);
    if (!checks.provider_can_submit) {
      return res.status(409).json({ error: 'Please finish the steps above first.', code: 'steps_missing', missing: checks.missing_provider });
    }
    const { error } = await supabaseAdmin
      .from('profiles')
      .update({ provider_review_status: 'pending', provider_review_reason: null, provider_submitted_at: new Date().toISOString() })
      .eq('id', req.user.id);
    if (error) throw error;
    afterResponse(notifyAdmins({
      type: 'admin_verification',
      title: 'Provider waiting for verification',
      message: 'A provider sent their checks for review.',
      referenceId: req.user.id,
    }), 'admin alert');
    res.json(await getAccountChecks(req.user.id));
  } catch (error) {
    console.error('Provider submit error:', error.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

module.exports = router;
