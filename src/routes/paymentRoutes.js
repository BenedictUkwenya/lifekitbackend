// src/routes/paymentRoutes.js — Flitt card payments (brief task 1).
//
//   POST /payments/flitt/callback   Flitt → us, host to host (signed)
//   GET|POST /payments/flitt/return where the customer lands after paying
//   GET  /payments/checkouts/:id    the app polls this after the payment page
const express = require('express');
const router = express.Router();
const { supabaseAdmin } = require('../config/supabase');
const authenticateToken = require('../middleware/authMiddleware');
const flitt = require('../services/flitt');
const { applyFlittOrder, syncCheckout } = require('../services/cardCheckout');
const { isPlanOrder, applyPlanOrder } = require('../services/planCheckout');

const WEB_URL = process.env.APP_WEB_URL || 'https://www.lifekithub.com';
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Flitt posts JSON; some setups post a form. Accept both.
router.use(express.urlencoded({ extended: false }));

router.post('/flitt/callback', async (req, res) => {
  const body = req.body?.response && typeof req.body.response === 'object' ? req.body.response : req.body;
  if (!flitt.verify(body)) {
    console.warn('[flitt] callback with bad signature', body?.order_id);
    return res.status(400).json({ error: 'Invalid signature.' });
  }
  try {
    // Plan purchases on the website use their own order ids (lkp-…).
    const result = isPlanOrder(body.order_id) ? await applyPlanOrder(body) : await applyFlittOrder(body);
    res.json({ ok: true, status: result.status });
  } catch (err) {
    // Non-200 makes Flitt retry (2s, 1m, 5m, 10m, 1h, 1d).
    console.error('[flitt] callback failed', body.order_id, err.message);
    res.status(500).json({ error: 'Could not process the callback.' });
  }
});

// Mounted in index.js, before the CORS check.
const returnPage = (req, res) => {
  // Website plan purchases go back to the plans page, which checks the payment.
  const plan = String(req.query?.plan || '');
  if (UUID.test(plan)) return res.redirect(303, `${WEB_URL}/plans?checkout=${plan}`);
  // Website bookings go to their receipt, which checks the payment itself.
  const booking = String(req.query?.booking || '');
  if (UUID.test(booking)) return res.redirect(303, `${WEB_URL}/book/done?checkout=${booking}`);
  const ok = (req.body?.order_status || req.query?.order_status) !== 'declined';
  res.set('Content-Type', 'text/html; charset=utf-8').send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>LifeKit</title>
<style>body{font-family:-apple-system,Segoe UI,Roboto,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#FDF8F9;color:#2B1A1F}
.card{text-align:center;padding:32px 24px;max-width:360px}.icon{font-size:48px}h1{font-size:20px;margin:12px 0 8px}p{color:#6B5A60;line-height:1.5;margin:0}</style>
</head><body><div class="card"><div class="icon">${ok ? '✓' : '!'}</div>
<h1>${ok ? 'Payment received' : 'Payment not completed'}</h1>
<p>${ok ? 'You can close this page and go back to LifeKit.' : 'No money was taken. Go back to LifeKit to try again.'}</p>
</div></body></html>`);
};

router.get('/checkouts/:id', authenticateToken, async (req, res) => {
  try {
    const { data: checkout } = await supabaseAdmin.from('card_checkouts')
      .select('id, client_id, status, booking_id, flitt_order_id, amount, expires_at')
      .eq('id', req.params.id).maybeSingle();
    if (!checkout || checkout.client_id !== req.user.id) return res.status(404).json({ error: 'Payment not found.' });

    let result = { status: checkout.status, booking_id: checkout.booking_id };
    if (checkout.status === 'pending') {
      try {
        result = await syncCheckout(checkout);
      } catch (e) {
        console.error('[flitt] status check failed', checkout.id, e.message);
      }
    }
    res.json({ id: checkout.id, amount: checkout.amount, ...result });
  } catch (error) {
    console.error('Checkout status error:', error.message);
    res.status(500).json({ error: 'Could not check the payment.' });
  }
});

module.exports = router;
module.exports.returnPage = returnPage;
