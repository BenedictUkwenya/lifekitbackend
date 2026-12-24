// src/routes/settingsRoutes.js
//
// GET  /settings              — public values every client needs (fee, horizon, currency).
// GET  /settings/admin        — admin: every setting with its label, bounds and last change.
// PUT  /settings/admin/:key   — admin: change one setting; takes effect immediately.
//
// The business numbers are public policy (what the fee is, how far ahead you can
// book), so the read endpoint is unauthenticated and cacheable. Writing is admin
// only. Only keys listed in config/settings.js are ever returned or accepted.
const express = require('express');
const { CARD_PAYMENTS } = require('../config/payments');
const router = express.Router();
const authenticateAdmin = require('../middleware/adminMiddleware');
const {
  getSettings,
  getSettingsDetailed,
  setSetting,
} = require('../config/settings');
const { usageToday } = require('../services/apiBudget');

// GET /settings
router.get('/', async (req, res) => {
  try {
    const settings = await getSettings();
    // Edge-cached briefly; admin changes reach everyone within about a minute.
    res.set('Cache-Control', 'public, max-age=0, s-maxage=30, stale-while-revalidate=120');
    // card_payments tells the app whether checkout takes the card (Flitt).
    // fee_checkout: card checkout for the booking fee only (Dec 2026), read by
    // new builds. card_payments stays false so older builds, whose checkout
    // charged the full price by card, keep showing direct payment.
    res.json({ settings: { ...settings, card_payments: false, fee_checkout: CARD_PAYMENTS } });
  } catch (e) {
    console.error('Settings read error:', e.message);
    res.status(500).json({ error: 'Could not load settings.' });
  }
});

// GET /settings/admin
router.get('/admin', authenticateAdmin, async (req, res) => {
  try {
    const settings = await getSettingsDetailed();
    // Today's Google Places usage next to its limits (admin view).
    const api_usage = await usageToday().catch(() => ({}));
    res.set('Cache-Control', 'private, no-store');
    res.json({ settings, api_usage });
  } catch (e) {
    console.error('Admin settings read error:', e.message);
    res.status(500).json({ error: 'Could not load settings.' });
  }
});

// PUT /settings/admin/:key  { value }
router.put('/admin/:key', authenticateAdmin, async (req, res) => {
  const { key } = req.params;
  if (!Object.prototype.hasOwnProperty.call(req.body || {}, 'value')) {
    return res.status(400).json({ error: 'Send { "value": ... }.' });
  }
  try {
    const value = await setSetting(key, req.body.value, req.user?.id || null);
    res.json({ message: 'Setting saved.', key, value });
  } catch (e) {
    // Validation messages are written for a person, so show them as-is.
    const known = /^Unknown setting/.test(e.message);
    res.status(known ? 404 : 400).json({
      error: e.message,
      code: known ? 'unknown_setting' : 'invalid_setting',
    });
  }
});

module.exports = router;
