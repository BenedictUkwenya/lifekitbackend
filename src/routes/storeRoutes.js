// src/routes/storeRoutes.js — plans bought through Apple / Google.
const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { supabaseAdmin } = require('../config/supabase');
const authenticateToken = require('../middleware/authMiddleware');
const { getSettings } = require('../config/settings');
const { productInfo } = require('../config/storeProducts');
const store = require('../services/storeBilling');

const PLATFORMS = { apple: 'apple', ios: 'apple', google: 'google', android: 'google' };

/** Re-read a store subscription and apply it to its owner. */
async function refresh(platform, ref, productId) {
  return platform === 'apple'
    ? store.verifyApple({ transactionId: ref })
    : store.verifyGoogle({ productId, purchaseToken: ref });
}

/**
 * POST /store/verify
 * { platform: 'apple'|'google', product_id, transaction_id? (Apple), purchase_token? (Google) }
 */
router.post('/verify', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  const platform = PLATFORMS[String(req.body?.platform || '').toLowerCase()];
  const productId = String(req.body?.product_id || '');
  const ref = String(req.body?.transaction_id || req.body?.purchase_token || '');
  if (!platform || !productInfo(productId) || !ref) {
    return res.status(400).json({ error: 'Missing purchase details.', code: 'invalid_purchase' });
  }
  try {
    const settings = await getSettings();
    if (!settings.paid_plans_enabled) {
      return res.status(409).json({ error: 'Plans are not on sale yet.', code: 'paid_plans_off' });
    }
    if (!store.configured()[platform]) {
      return res.status(503).json({ error: 'Store purchases are not set up yet.', code: 'store_not_configured' });
    }
    const ent = await refresh(platform, ref, productId);
    if (ent.wrongApp) return res.status(400).json({ error: 'This purchase is for another app.', code: 'invalid_purchase' });
    // A purchase can only ever belong to the account that made it.
    if (ent.userRef && ent.userRef !== userId) {
      return res.status(403).json({ error: 'This purchase belongs to another LifeKit account.', code: 'purchase_other_account' });
    }
    const { data: existing } = await supabaseAdmin.from('store_subscriptions')
      .select('user_id').eq('store_ref', ent.storeRef).maybeSingle();
    if (existing && existing.user_id !== userId) {
      return res.status(403).json({ error: 'This purchase belongs to another LifeKit account.', code: 'purchase_other_account' });
    }
    const result = await store.applyEntitlement(userId, platform, ent);
    res.json(result);
  } catch (e) {
    console.error('[store] verify', e.message);
    res.status(e.status || 502).json({ error: e.status ? e.message : 'Could not confirm the purchase with the store.', code: 'verify_failed' });
  }
});

/** Re-check a known subscription; unknown ones are ignored. */
async function handleNotice(platform, ref, productId) {
  if (!ref || !store.configured()[platform]) return;
  const { data: row } = await supabaseAdmin.from('store_subscriptions')
    .select('user_id, product_id').eq('store_ref', ref).maybeSingle();
  if (!row) return;
  const ent = await refresh(platform, ref, productId || row.product_id);
  await store.applyEntitlement(row.user_id, platform, ent);
}

/** App Store Server Notifications v2 (set this URL in App Store Connect). */
router.post('/apple/notifications', async (req, res) => {
  try {
    const payload = store.decodeJws(req.body?.signedPayload);
    const tx = store.decodeJws(payload?.data?.signedTransactionInfo);
    // The notification only tells us what to re-check; the state comes from
    // Apple's API, so a forged notification can't grant anything.
    await handleNotice('apple', tx?.originalTransactionId ? String(tx.originalTransactionId) : null);
  } catch (e) {
    console.error('[store] apple notice', e.message);
  }
  res.sendStatus(200);
});

/** Google Play real-time notifications (Pub/Sub push to ...?token=SECRET). */
router.post('/google/notifications', async (req, res) => {
  const secret = process.env.GOOGLE_RTDN_SECRET || '';
  const given = String(req.query.token || '');
  const ok = secret && given.length === secret.length &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(secret));
  if (!ok) return res.sendStatus(401);
  try {
    const msg = JSON.parse(Buffer.from(req.body?.message?.data || '', 'base64').toString('utf8') || '{}');
    const n = msg.subscriptionNotification;
    await handleNotice('google', n?.purchaseToken, n?.subscriptionId);
  } catch (e) {
    console.error('[store] google notice', e.message);
  }
  res.sendStatus(200);
});

module.exports = router;
