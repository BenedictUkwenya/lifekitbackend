// src/services/planEnforcement.js
//
// Brief "LifeKit Plans and Pricing": on a downgrade, extra listings and
// groups stay saved but hidden until the person upgrades or chooses which
// stay live. Hidden items use the existing hidden status with
// hidden_reason = 'plan_limit' (listings) / groups.hidden_reason (groups),
// so every public query that shows only live items already leaves them out.
//
// Nothing is hidden while paid plans are switched off (paid_plans_enabled):
// nobody could upgrade to get their listings back. Groups need the column
// from migrations/20261203_plan_hidden_groups.sql; run it before switching
// paid plans on.
const { supabaseAdmin } = require('../config/supabase');
const { getSettings } = require('../config/settings');
const { listingLimit, groupCreateLimit, PLAN_HIDDEN, planVisibility, withNewcomerPlan } = require('../config/plans');

const PROFILE_COLS = 'id, subscription_tier, subscription_expiry, trial_end_date';

async function loadProfile(userId) {
  const { data } = await supabaseAdmin.from('profiles').select(PROFILE_COLS).eq('id', userId).maybeSingle();
  return withNewcomerPlan(supabaseAdmin, data || { id: userId }, userId);
}

/** Hide / restore one Helper's listings to fit their plan. */
async function enforceListings(providerId, { settings, profile, keepIds = null } = {}) {
  settings = settings || (await getSettings());
  if (!settings.paid_plans_enabled) return { skipped: 'paid_plans_off' };
  profile = profile || (await loadProfile(providerId));
  const { limit } = listingLimit(profile, settings);

  const { data: services, error } = await supabaseAdmin.from('services')
    .select('id, status, hidden_reason, created_at').eq('provider_id', providerId);
  if (error) throw error;
  const items = (services || []).map((s) => ({
    id: s.id,
    created_at: s.created_at,
    live: s.status === 'active',
    parked: s.status === 'hidden' && s.hidden_reason === PLAN_HIDDEN,
  }));
  const { hide, restore } = planVisibility(items, limit, keepIds);
  if (hide.length) {
    await supabaseAdmin.from('services').update({ status: 'hidden', hidden_reason: PLAN_HIDDEN }).in('id', hide);
  }
  if (restore.length) {
    await supabaseAdmin.from('services').update({ status: 'active', hidden_reason: null })
      .in('id', restore).eq('hidden_reason', PLAN_HIDDEN);
  }
  return { limit, hidden: hide.length, restored: restore.length };
}

/** Hide / restore the groups someone created to fit their plan. */
async function enforceGroups(userId, { settings, profile, keepIds = null } = {}) {
  settings = settings || (await getSettings());
  if (!settings.paid_plans_enabled) return { skipped: 'paid_plans_off' };
  profile = profile || (await loadProfile(userId));
  const limit = groupCreateLimit(profile, settings);

  const { data: groups, error } = await supabaseAdmin.from('groups')
    .select('id, hidden_reason, created_at').eq('creator_id', userId);
  if (error) throw error;
  const items = (groups || []).map((g) => ({
    id: g.id,
    created_at: g.created_at,
    live: !g.hidden_reason,
    parked: g.hidden_reason === PLAN_HIDDEN,
  }));
  const { hide, restore } = planVisibility(items, limit, keepIds);
  if (hide.length) await supabaseAdmin.from('groups').update({ hidden_reason: PLAN_HIDDEN }).in('id', hide);
  if (restore.length) {
    await supabaseAdmin.from('groups').update({ hidden_reason: null }).in('id', restore).eq('hidden_reason', PLAN_HIDDEN);
  }
  return { limit, hidden: hide.length, restored: restore.length };
}

/** Daily sweep (cron): everyone whose plan may have changed. */
async function enforceAllPlans() {
  const settings = await getSettings();
  if (!settings.paid_plans_enabled) return { skipped: 'paid_plans_off' };
  const [{ data: providers }, { data: creators }] = await Promise.all([
    supabaseAdmin.from('profiles').select(PROFILE_COLS).eq('is_service_provider', true).limit(5000),
    supabaseAdmin.from('groups').select('creator_id').limit(10000),
  ]);
  const result = { listings_hidden: 0, listings_restored: 0, groups_hidden: 0, groups_restored: 0, errors: 0 };
  for (const profile of providers || []) {
    try {
      const r = await enforceListings(profile.id, { settings, profile });
      result.listings_hidden += r.hidden || 0;
      result.listings_restored += r.restored || 0;
    } catch (e) {
      result.errors++;
      console.error('[plans] listings', profile.id, e.message);
    }
  }
  const creatorIds = [...new Set((creators || []).map((g) => g.creator_id).filter(Boolean))];
  for (const id of creatorIds) {
    try {
      const r = await enforceGroups(id, { settings });
      result.groups_hidden += r.hidden || 0;
      result.groups_restored += r.restored || 0;
    } catch (e) {
      result.errors++;
      console.error('[plans] groups', id, e.message);
    }
  }
  return result;
}

module.exports = { enforceListings, enforceGroups, enforceAllPlans };
