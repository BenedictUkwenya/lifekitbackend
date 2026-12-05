// src/services/storeBilling.js
//
// Paid plans bought through Apple / Google (decided 3 Dec 2026).
// The app buys, then sends the store reference here. We never trust the
// device: every purchase, renewal and cancellation is re-read from Apple's
// App Store Server API or Google's Play Developer API with our own keys.
//
// Env (all optional; without them the store is "not configured"):
//   APPLE_IAP_ISSUER_ID, APPLE_IAP_KEY_ID, APPLE_IAP_PRIVATE_KEY_B64 (.p8, base64)
//   APPLE_BUNDLE_ID (default com.rosclan.lifekit)
//   GOOGLE_PLAY_SERVICE_ACCOUNT_B64 (service-account JSON, base64)
//   GOOGLE_PLAY_PACKAGE (default com.rosclan.lifekit), GOOGLE_RTDN_SECRET
const crypto = require('crypto');
const { supabaseAdmin } = require('../config/supabase');
const { productInfo } = require('../config/storeProducts');

const BUNDLE = () => process.env.APPLE_BUNDLE_ID || 'com.rosclan.lifekit';
const PACKAGE = () => process.env.GOOGLE_PLAY_PACKAGE || 'com.rosclan.lifekit';
const TIER_RANK = { free: 0, plus: 1, pro: 2 };

const configured = () => ({
  apple: !!(process.env.APPLE_IAP_ISSUER_ID && process.env.APPLE_IAP_KEY_ID && process.env.APPLE_IAP_PRIVATE_KEY_B64),
  google: !!process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_B64,
});

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

/** Payload of a JWS without checking its signature. Only used on data
 *  fetched from Apple over TLS, or to read ids we then re-fetch. */
function decodeJws(jws) {
  try {
    const part = String(jws || '').split('.')[1];
    return part ? JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) : null;
  } catch {
    return null;
  }
}

// ── Pure: store answer → entitlement ─────────────────────────────────────────

const GOOGLE_ACTIVE = new Set([
  'SUBSCRIPTION_STATE_ACTIVE',
  'SUBSCRIPTION_STATE_IN_GRACE_PERIOD',
  // Cancelled = won't renew, but paid time is still theirs until expiry.
  'SUBSCRIPTION_STATE_CANCELED',
]);

/** Google subscriptionsv2 resource → entitlement for [productId]. */
function entitlementFromGoogle(sub, productId, now = new Date()) {
  const item = (sub?.lineItems || []).find((l) => l.productId === productId) || (sub?.lineItems || [])[0];
  const expiresAt = item?.expiryTime ? new Date(item.expiryTime) : null;
  const pid = item?.productId || productId;
  return {
    productId: pid,
    product: productInfo(pid),
    expiresAt,
    active: GOOGLE_ACTIVE.has(sub?.subscriptionState) && !!expiresAt && expiresAt > now,
    status: String(sub?.subscriptionState || 'unknown').replace('SUBSCRIPTION_STATE_', '').toLowerCase(),
    autoRenew: item?.autoRenewingPlan ? item.autoRenewingPlan.autoRenewEnabled !== false : false,
    userRef: sub?.externalAccountIdentifiers?.obfuscatedExternalAccountId || null,
    needsAck: sub?.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_PENDING',
  };
}

/** Apple JWSTransactionDecodedPayload (+ renewal info) → entitlement. */
function entitlementFromApple(tx, renewal, now = new Date(), bundleId = BUNDLE()) {
  const expiresAt = tx?.expiresDate ? new Date(Number(tx.expiresDate)) : null;
  const revoked = !!tx?.revocationDate;
  return {
    productId: tx?.productId || null,
    product: productInfo(tx?.productId),
    expiresAt,
    active: tx?.bundleId === bundleId && !revoked && !!expiresAt && expiresAt > now,
    status: revoked ? 'revoked' : expiresAt && expiresAt > now ? 'active' : 'expired',
    autoRenew: renewal ? renewal.autoRenewStatus === 1 : null,
    userRef: tx?.appAccountToken || null,
    originalTransactionId: tx?.originalTransactionId ? String(tx.originalTransactionId) : null,
    wrongApp: !!tx && tx.bundleId !== bundleId,
  };
}

// ── Google ───────────────────────────────────────────────────────────────────

let googleToken = null; // { token, exp }

async function googleAccessToken() {
  if (googleToken && googleToken.exp > Date.now() + 60_000) return googleToken.token;
  const sa = JSON.parse(Buffer.from(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_B64, 'base64').toString('utf8'));
  const iat = Math.floor(Date.now() / 1000);
  const unsigned = `${b64url({ alg: 'RS256', typ: 'JWT' })}.${b64url({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/androidpublisher',
    aud: 'https://oauth2.googleapis.com/token',
    iat,
    exp: iat + 3600,
  })}`;
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(sa.private_key, 'base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`Google auth failed: ${j.error || r.status}`);
  googleToken = { token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return googleToken.token;
}

async function verifyGoogle({ productId, purchaseToken }) {
  const token = await googleAccessToken();
  const base = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE()}/purchases/subscriptions`;
  const r = await fetch(`${base}v2/tokens/${encodeURIComponent(purchaseToken)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const sub = await r.json();
  if (!r.ok) throw Object.assign(new Error('Google could not find this purchase.'), { status: 400 });
  const ent = entitlementFromGoogle(sub, productId);
  // Unacknowledged purchases are refunded by Google after 3 days.
  if (ent.needsAck && ent.active) {
    await fetch(`${base}/${encodeURIComponent(ent.productId)}/tokens/${encodeURIComponent(purchaseToken)}:acknowledge`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{}',
    }).catch(() => {});
  }
  return { ...ent, storeRef: purchaseToken, raw: sub };
}

// ── Apple ────────────────────────────────────────────────────────────────────

function appleJwt() {
  const iat = Math.floor(Date.now() / 1000);
  const unsigned = `${b64url({ alg: 'ES256', kid: process.env.APPLE_IAP_KEY_ID, typ: 'JWT' })}.${b64url({
    iss: process.env.APPLE_IAP_ISSUER_ID,
    iat,
    exp: iat + 1800,
    aud: 'appstoreconnect-v1',
    bid: BUNDLE(),
  })}`;
  const key = Buffer.from(process.env.APPLE_IAP_PRIVATE_KEY_B64, 'base64').toString('utf8');
  const sig = crypto.sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `${unsigned}.${sig}`;
}

const APPLE_HOSTS = ['https://api.storekit.itunes.apple.com', 'https://api.storekit-sandbox.itunes.apple.com'];

/** Latest state of the subscription that [transactionId] belongs to. */
async function verifyApple({ transactionId }) {
  const jwt = appleJwt();
  for (const [i, host] of APPLE_HOSTS.entries()) {
    const r = await fetch(`${host}/inApps/v1/subscriptions/${encodeURIComponent(transactionId)}`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      // Production answers 404 for TestFlight purchases, and 401 until the
      // app is live on the App Store: either way, ask the sandbox next.
      console.error('[store] apple', host, r.status, j.errorCode || '');
      if (i < APPLE_HOSTS.length - 1) continue;
      throw Object.assign(new Error('Apple could not find this purchase.'), { status: 400 });
    }
    const last = (j.data || []).flatMap((g) => g.lastTransactions || []);
    // Newest transaction across the group.
    let best = null;
    for (const lt of last) {
      const tx = decodeJws(lt.signedTransactionInfo);
      if (tx && (!best || Number(tx.expiresDate || 0) > Number(best.tx.expiresDate || 0))) {
        best = { tx, renewal: decodeJws(lt.signedRenewalInfo) };
      }
    }
    if (!best) break;
    const ent = entitlementFromApple(best.tx, best.renewal);
    return { ...ent, storeRef: ent.originalTransactionId, raw: { environment: j.environment, transaction: best.tx } };
  }
  throw Object.assign(new Error('Apple could not find this purchase.'), { status: 400 });
}

// ── Apply to the account ─────────────────────────────────────────────────────

/** Highest active plan per side from the user's store rows. */
function bestPlans(rows, now = new Date()) {
  const best = { helper: null, newcomer: null };
  for (const r of rows || []) {
    const exp = r.expires_at ? new Date(r.expires_at) : null;
    if (r.status === 'revoked' || !exp || exp <= now) continue;
    const cur = best[r.side];
    if (!cur || TIER_RANK[r.tier] > TIER_RANK[cur.tier] ||
        (TIER_RANK[r.tier] === TIER_RANK[cur.tier] && exp > new Date(cur.expires_at))) {
      best[r.side] = r;
    }
  }
  return best;
}

async function applyEntitlement(userId, platform, ent) {
  if (!ent.product) throw Object.assign(new Error('Unknown product.'), { status: 400 });
  const now = new Date().toISOString();
  const { error } = await supabaseAdmin.from('store_subscriptions').upsert({
    user_id: userId,
    platform,
    product_id: ent.productId,
    side: ent.product.side,
    tier: ent.product.tier,
    store_ref: ent.storeRef,
    status: ent.active ? 'active' : ent.status,
    expires_at: ent.expiresAt ? ent.expiresAt.toISOString() : null,
    auto_renew: ent.autoRenew,
    raw: ent.raw || null,
    updated_at: now,
  }, { onConflict: 'store_ref' });
  if (error) throw error;

  // The profile reflects the best plan still running on each side, so one
  // lapsed subscription doesn't cancel another that is still paid.
  const { data: rows } = await supabaseAdmin.from('store_subscriptions')
    .select('side, tier, status, expires_at').eq('user_id', userId);
  const best = bestPlans(rows);
  const side = ent.product.side;
  const update = side === 'helper'
    ? best.helper
      ? { subscription_tier: best.helper.tier, subscription_expiry: best.helper.expires_at }
      : { subscription_tier: 'free', subscription_expiry: null }
    : best.newcomer
      ? { newcomer_tier: best.newcomer.tier, newcomer_expiry: best.newcomer.expires_at }
      : { newcomer_tier: null, newcomer_expiry: null };
  await supabaseAdmin.from('profiles').update(update).eq('id', userId);

  // Upgrades bring parked listings/groups back; lapses park the extras.
  const { enforceListings, enforceGroups } = require('./planEnforcement');
  await Promise.all([enforceListings(userId), enforceGroups(userId)]).catch((e) =>
    console.error('[store] enforce', userId, e.message));

  return { side, tier: ent.product.tier, active: ent.active, expires_at: update.subscription_expiry ?? update.newcomer_expiry ?? null };
}

module.exports = {
  configured,
  decodeJws,
  entitlementFromGoogle,
  entitlementFromApple,
  bestPlans,
  verifyGoogle,
  verifyApple,
  applyEntitlement,
};
