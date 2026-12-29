/**
 * LifeKit plans (brief "LifeKit Plans and Pricing", 3 Dec 2026).
 *
 * Two sides on one account:
 *   - Newcomer (seeker): LifeKit Free / LifeKit Plus
 *   - Helper (provider): Helper Free / Helper Plus / Helper Pro
 * profiles.subscription_tier holds the Helper plan (free|plus|pro; legacy
 * "business" counts as pro). Helper Pro includes LifeKit Plus. A separate
 * newcomer plan column is only needed once paid plans switch on.
 *
 * Every price and limit comes from settings (see config/settings.js), so the
 * team can change them without a release. Paid plans stay behind
 * paid_plans_enabled until the launch date.
 */

const HELPER_TIERS = ['free', 'plus', 'pro'];

function helperTier(profile, now = new Date()) {
  // A paid plan whose period has ended is a downgrade to Free.
  if (profile?.subscription_expiry && new Date(profile.subscription_expiry) <= now) return 'free';
  const raw = typeof profile?.subscription_tier === 'string' ? profile.subscription_tier.toLowerCase() : 'free';
  if (raw === 'business') return 'pro';
  return HELPER_TIERS.includes(raw) ? raw : 'free';
}

function isTrialActive(profile, now = new Date()) {
  return !!(profile?.trial_end_date && new Date(profile.trial_end_date) > now);
}

/** Newcomer side: LifeKit Plus bought on its own (newcomer_tier), or
 *  included in Helper Pro. */
function newcomerTier(profile, now = new Date()) {
  if (helperTier(profile, now) === 'pro') return 'plus';
  const own = typeof profile?.newcomer_tier === 'string' ? profile.newcomer_tier.toLowerCase() : null;
  const live = !profile?.newcomer_expiry || new Date(profile.newcomer_expiry) > now;
  return own === 'plus' && live ? 'plus' : 'free';
}

/** Gracy the assistant (chat, discovery, skill swaps): LifeKit Plus, Helper
 *  Pro (includes it) or a running trial. */
function hasGracy(profile, now = new Date()) {
  return newcomerTier(profile, now) === 'plus' || isTrialActive(profile, now);
}

/** Gracy writing listings and suggesting prices: Helper Plus and up, or a trial. */
function hasGracyListings(profile, now = new Date()) {
  return helperTier(profile, now) !== 'free' || isTrialActive(profile, now);
}

/** Helper Pro's extras, or a trial. */
function hasProTools(profile, now = new Date()) {
  return helperTier(profile, now) === 'pro' || isTrialActive(profile, now);
}

/** Adds newcomer_tier/newcomer_expiry to [profile] when the columns exist
 *  (migrations/20261205_store_billing.sql); harmless before that. */
async function withNewcomerPlan(client, profile, userId) {
  if (!profile || !userId) return profile;
  const { data, error } = await client.from('profiles')
    .select('newcomer_tier, newcomer_expiry').eq('id', userId).maybeSingle();
  return error || !data ? profile : { ...profile, ...data };
}

/** Listing limit for a Helper right now. The launch trial counts as Helper Plus. */
function listingLimit(profile, settings, now = new Date()) {
  const byTier = {
    free: settings.free_plan_services,
    plus: settings.helper_plus_listings,
    pro: Infinity,
  };
  let tier = helperTier(profile, now);
  const trial = isTrialActive(profile, now);
  if (trial && byTier[tier] < byTier.plus) tier = 'plus';
  return { tier, isTrial: trial, limit: byTier[tier] };
}

/** How many groups someone may create (joining is unlimited on every plan). */
function groupCreateLimit(profile, settings, now = new Date()) {
  return newcomerTier(profile, now) === 'plus' ? Infinity : settings.free_groups_created;
}

/**
 * Commission on a Helper's booking: one standard rate on every successful
 * transaction (decided 17 Dec 2026: no launch period, no automatic increase).
 * profile and at are kept so callers don't change if the rule ever does.
 */
function commissionPercentFor(_profile, _at, settings) {
  return Number(settings.provider_commission_percent) || 0;
}

/** Marks listings / groups parked by a downgrade ("saved but hidden"). */
const PLAN_HIDDEN = 'plan_limit';

/**
 * Downgrade rule (brief): extra items stay saved but hidden until the person
 * upgrades or chooses which stay live. Given someone's items, returns which
 * to hide and which parked ones to bring back.
 *   items: [{ id, live: bool, parked: bool, created_at }]
 *   keepIds: the person's choice of what stays live (optional)
 * Without a choice, the items already live stay live first, oldest first.
 */
function planVisibility(items, limit, keepIds = null) {
  const keep = keepIds ? new Set(keepIds) : null;
  const pool = items.filter((i) => i.live || i.parked);
  const rank = (i) => [keep ? (keep.has(i.id) ? 0 : 1) : 0, i.live ? 0 : 1, Date.parse(i.created_at || '') || 0];
  pool.sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let k = 0; k < ra.length; k++) if (ra[k] !== rb[k]) return ra[k] - rb[k];
    return 0;
  });
  const max = limit === Infinity || limit == null ? pool.length : Math.max(0, limit);
  return {
    hide: pool.slice(max).filter((i) => i.live).map((i) => i.id),
    restore: pool.slice(0, max).filter((i) => i.parked).map((i) => i.id),
  };
}

/** Yearly price = this many months of the monthly price. */
function yearly(monthly, settings) {
  return Math.round(monthly * settings.plan_yearly_months * 100) / 100;
}

/**
 * The public plan catalog for the app and website. Feature text lives in the
 * clients (translated); here we send ids, prices, limits and feature keys.
 */
function planCatalog(settings) {
  const plan = (id, monthly, extra = {}) => ({
    id,
    monthly,
    yearly: monthly ? yearly(monthly, settings) : 0,
    ...extra,
  });
  return {
    paid_plans_enabled: settings.paid_plans_enabled === true,
    // Store product ids per plan (App Store / Google Play).
    store_products: require('./storeProducts').productIdsBySide(),
    currency: settings.currency || 'GEL',
    yearly_months: settings.plan_yearly_months,
    service_fee_percent: settings.service_fee_percent,
    bank_fee_percent: settings.bank_fee_percent,
    commission_percent: settings.provider_commission_percent,
    newcomer: [
      plan('free', 0, {
        groups_created: settings.free_groups_created,
        gracy_daily_limit: settings.gracy_daily_limit_free || null,
        // Gracy is only listed on Free once it has a daily allowance.
        features: [...(settings.gracy_daily_limit_free > 0 ? ['gracy_limited'] : []), 'join_groups', 'create_groups', 'book_helpers', 'skill_swap', 'explore_places'],
      }),
      plan('plus', settings.plan_lifekit_plus_monthly, {
        groups_created: null,
        gracy_daily_limit: null,
        features: ['gracy_unlimited', 'settling_plan', 'unlimited_groups', 'early_events'],
      }),
    ],
    helper: [
      plan('free', 0, {
        listings: settings.free_plan_services,
        features: ['community', 'helper_profile', 'reviews'],
      }),
      plan('plus', settings.plan_helper_plus_monthly, {
        listings: settings.helper_plus_listings,
        popular: true,
        features: ['booking_insights', 'gracy_listings'],
      }),
      plan('pro', settings.plan_helper_pro_monthly, {
        listings: null,
        includes_lifekit_plus: true,
        features: ['featured_spot', 'early_tools', 'lifekit_plus_included'],
      }),
    ],
    always_free: ['verification', 'reviews', 'fair_price_checks'],
  };
}

module.exports = {
  withNewcomerPlan,
  hasGracy,
  hasGracyListings,
  hasProTools,
  helperTier,
  newcomerTier,
  isTrialActive,
  listingLimit,
  groupCreateLimit,
  commissionPercentFor,
  PLAN_HIDDEN,
  planVisibility,
  planCatalog,
};
