// src/routes/planRoutes.js
//
// GET /plans — the public plan catalog (prices in GEL, limits, feature keys)
// for the app's "Choose your plan" screen and the website's Plans page.
// Everything comes from settings, so prices change without a release.
const express = require('express');
const router = express.Router();
const { getSettings } = require('../config/settings');
const { planCatalog } = require('../config/plans');
const authenticateToken = require('../middleware/authMiddleware');
const { supabaseAdmin } = require('../config/supabase');
const { webPlansOpen, startPlanCheckout, syncPlanCheckout } = require('../services/planCheckout');

router.get('/', async (req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=300');
    const settings = await getSettings();
    // web_checkout: the website can sell plans by card right now.
    res.json({ ...planCatalog(settings), web_checkout: webPlansOpen(settings) });
  } catch (e) {
    console.error('Plans read error:', e.message);
    res.status(500).json({ error: 'Could not load plans.' });
  }
});

// POST /plans/web-checkout { side, tier, period } — website only. Opens a
// Flitt card payment for one month / year of a plan. The app never calls
// this: store rules forbid selling plans outside Apple / Google in the app.
router.post('/web-checkout', authenticateToken, async (req, res) => {
  try {
    const { side = 'helper', tier, period = 'month', lang } = req.body || {};
    const result = await startPlanCheckout({
      userId: req.user.id,
      email: req.user.email,
      side: String(side),
      tier: String(tier || ''),
      period: String(period),
      lang,
    });
    if (result.error) return res.status(result.status || 400).json({ error: result.error, code: result.code });
    res.status(201).json(result);
  } catch (e) {
    console.error('Plan checkout error:', e.message);
    res.status(500).json({ error: 'Could not start the payment.' });
  }
});

// GET /plans/web-checkout/:id — the website polls this after the payment page.
router.get('/web-checkout/:id', authenticateToken, async (req, res) => {
  try {
    const { data: checkout } = await supabaseAdmin.from('plan_checkouts')
      .select('*').eq('id', req.params.id).maybeSingle();
    if (!checkout || checkout.user_id !== req.user.id) return res.status(404).json({ error: 'Payment not found.' });
    let result = { status: checkout.status };
    if (checkout.status === 'pending') {
      result = await syncPlanCheckout(checkout).catch((e) => {
        console.error('[plans] status check failed', checkout.id, e.message);
        return { status: 'pending' };
      });
    }
    if (result.status === 'paid' && !result.expires_at) {
      const { data: sub } = await supabaseAdmin.from('store_subscriptions')
        .select('expires_at').eq('store_ref', checkout.flitt_order_id).maybeSingle();
      result = { ...result, expires_at: sub?.expires_at || null };
    }
    res.json({ id: checkout.id, side: checkout.side, tier: checkout.tier, period: checkout.period, amount: checkout.amount, ...result });
  } catch (e) {
    console.error('Plan checkout status error:', e.message);
    res.status(500).json({ error: 'Could not check the payment.' });
  }
});

module.exports = router;
