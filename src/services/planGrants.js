// src/services/planGrants.js
//
// One account can hold a plan from two places: a store subscription
// (store_subscriptions) and a plan given by an admin (profiles.granted_*).
// The profile's effective columns (subscription_tier/expiry for Helpers,
// newcomer_tier/expiry for LifeKit Plus) always hold the higher of the two,
// so a store renewal or lapse never lowers a plan someone was given.
const { supabaseAdmin } = require('../config/supabase');

const RANK = { free: 0, plus: 1, pro: 2 };

const norm = (t) => {
  const v = String(t || 'free').toLowerCase();
  return v === 'business' ? 'pro' : RANK[v] != null ? v : 'free';
};

const live = (expiry, now) => !expiry || new Date(expiry) > now;

/** Better of two { tier, expires_at } options (null expiry = no end). */
function better(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (RANK[a.tier] !== RANK[b.tier]) return RANK[a.tier] > RANK[b.tier] ? a : b;
  if (!a.expires_at) return a;
  if (!b.expires_at) return b;
  return new Date(a.expires_at) >= new Date(b.expires_at) ? a : b;
}

/** Pure: effective plan per side from a profile's grants and store rows. */
function effectivePlans(profile, storeRows, now = new Date()) {
  const out = { helper: null, newcomer: null };
  for (const r of storeRows || []) {
    if (r.status === 'revoked' || !r.expires_at || new Date(r.expires_at) <= now) continue;
    if (r.side in out) out[r.side] =better(out[r.side], { tier: norm(r.tier), expires_at: r.expires_at });
  }
  const gHelper = norm(profile?.granted_tier);
  if (gHelper !== 'free' && live(profile?.granted_expiry, now)) {
    out.helper = better(out.helper, { tier: gHelper, expires_at: profile.granted_expiry || null });
  }
  const gNew = norm(profile?.granted_newcomer_tier);
  if (gNew !== 'free' && live(profile?.granted_newcomer_expiry, now)) {
    out.newcomer = better(out.newcomer, { tier: 'plus', expires_at: profile.granted_newcomer_expiry || null });
  }
  return out;
}

/** Writes the effective plan to the profile and parks/unparks extras. */
async function recomputePlan(userId, now = new Date()) {
  const [{ data: profile }, { data: rows }] = await Promise.all([
    supabaseAdmin.from('profiles')
      .select('granted_tier, granted_expiry, granted_newcomer_tier, granted_newcomer_expiry')
      .eq('id', userId).maybeSingle(),
    supabaseAdmin.from('store_subscriptions')
      .select('side, tier, status, expires_at').eq('user_id', userId),
  ]);
  const eff = effectivePlans(profile, rows, now);
  const update = {
    subscription_tier: eff.helper ? eff.helper.tier : 'free',
    subscription_expiry: eff.helper ? eff.helper.expires_at : null,
    newcomer_tier: eff.newcomer ? 'plus' : null,
    newcomer_expiry: eff.newcomer ? eff.newcomer.expires_at : null,
  };
  const { error } = await supabaseAdmin.from('profiles').update(update).eq('id', userId);
  if (error) throw error;

  // Upgrades bring parked listings/groups back; lapses park the extras.
  const { enforceListings, enforceGroups } = require('./planEnforcement');
  await Promise.all([enforceListings(userId), enforceGroups(userId)]).catch((e) =>
    console.error('[plans] enforce', userId, e.message));
  return { ...update, effective: eff };
}

/**
 * Daily: accounts whose shown plan has ended but that still hold another
 * plan (a grant or a store subscription) get the best remaining one back.
 * Only those accounts are touched; a plan that simply ended is left to
 * planEnforcement as before.
 */
async function recheckEndedPlans(now = new Date()) {
  const nowIso = now.toISOString();
  const [{ data: helperEnded }, { data: plusEnded }] = await Promise.all([
    supabaseAdmin.from('profiles')
      .select('id, granted_tier, granted_expiry, granted_newcomer_tier, granted_newcomer_expiry')
      .neq('subscription_tier', 'free').lte('subscription_expiry', nowIso),
    supabaseAdmin.from('profiles')
      .select('id, granted_tier, granted_expiry, granted_newcomer_tier, granted_newcomer_expiry')
      .not('newcomer_tier', 'is', null).lte('newcomer_expiry', nowIso),
  ]);
  const candidates = new Map();
  for (const p of [...(helperEnded || []), ...(plusEnded || [])]) candidates.set(p.id, p);
  if (!candidates.size) return { checked: 0, restored: 0 };

  const { data: rows } = await supabaseAdmin.from('store_subscriptions')
    .select('user_id, side, tier, status, expires_at').in('user_id', [...candidates.keys()]);
  let restored = 0;
  for (const [id, profile] of candidates) {
    const eff = effectivePlans(profile, (rows || []).filter((r) => r.user_id === id), now);
    if (!eff.helper && !eff.newcomer) continue; // nothing else running
    await recomputePlan(id, now).then(() => { restored++; })
      .catch((e) => console.error('[plans] recheck', id, e.message));
  }
  return { checked: candidates.size, restored };
}

module.exports = { effectivePlans, recomputePlan, recheckEndedPlans, norm };
