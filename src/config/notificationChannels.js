// src/config/notificationChannels.js
//
// Which channel each notification uses. Every notification always appears in
// the in-app list; on top of that it may go by push and/or email depending on
// its category and the user's preferences (profiles.notification_prefs).
//
// Rule of thumb: quick, chatty things (messages, comments) → push only;
// things people may need to find later (bookings, swaps, account) → both.

const CATEGORIES = {
  messages:  { push: { allowed: true, default: true }, email: { allowed: false, default: false } },
  bookings:  { push: { allowed: true, default: true }, email: { allowed: true, default: true } },
  swaps:     { push: { allowed: true, default: true }, email: { allowed: true, default: true } },
  reminders: { push: { allowed: true, default: true }, email: { allowed: true, default: false } },
  community: { push: { allowed: true, default: true }, email: { allowed: true, default: false } },
  account:   { push: { allowed: true, default: true }, email: { allowed: true, default: true } },
  tips:      { push: { allowed: true, default: true }, email: { allowed: true, default: true } },
};

const CATEGORY_BY_TYPE = {
  chat_message: 'messages',

  booking_request: 'bookings',
  booking_update: 'bookings',
  booking_completed: 'bookings',
  booking_dispute: 'bookings',
  dispute_resolved: 'bookings',
  booking_overdue_nudge: 'bookings',
  admin_overdue_nudge: 'bookings',
  auto_release: 'bookings',

  swap_proposal: 'swaps',
  swap_accepted: 'swaps',
  swap_declined: 'swaps',
  swap_countered: 'swaps',
  swap_cancelled: 'swaps',
  swap_note: 'swaps',

  reminder_48h: 'reminders',
  reminder_24h: 'reminders',
  reminder_2h: 'reminders',

  post_comment: 'community',
  group_comment: 'community',
  event_comment: 'community',

  trial_warning_7d: 'account',
  trial_warning_3d: 'account',
  trial_warning_1d: 'account',
  trial_expired: 'account',
  account_onboarding: 'account',
  post_deleted: 'account',
  identity_check: 'account',
  provider_verification: 'account',
  provider_document: 'account',
  payout_account: 'account',
  service_review: 'account',
  moderation_warning: 'account',
  moderation_suspended: 'account',
  moderation_restored: 'account',
  moderation_removed: 'account',

  ai_nudge_no_services: 'tips',
  ai_nudge_inactive: 'tips',
  we_miss_you: 'tips',
  opportunity: 'tips',
  admin_alert: 'tips',

  // Admin queues (notificationService.notifyAdmins): pushed and emailed by default.
  admin_listing: 'account',
  admin_verification: 'account',
  admin_dispute: 'account',
  admin_report: 'account',
  admin_payout_account: 'account',
  admin_document: 'account',
  admin_request: 'account',
  admin_support: 'account',
  admin_payment_alert: 'account',
  admin_certificate: 'account',
  admin_payout_batch: 'account',
  system: 'tips',
};

// Shown in the in-app list only (never pushed or emailed).
const IN_APP_ONLY = new Set(['ai_city_pulse']);

const categoryOf = (type) =>
  CATEGORY_BY_TYPE[type] || (String(type || '').startsWith('trial_warning_') ? 'account' : 'tips');

/**
 * @param {string} type        notification type
 * @param {object} prefs       profiles.notification_prefs ({ push: {cat: bool}, email: {cat: bool} })
 * @param {boolean} emailMaster profiles.email_notifications_enabled (false = no emails at all)
 */
function channelsFor(type, prefs = {}, emailMaster = true) {
  if (IN_APP_ONLY.has(type)) return { push: false, email: false, category: categoryOf(type) };
  const category = categoryOf(type);
  const cfg = CATEGORIES[category];
  const pick = (channel) => {
    if (!cfg[channel].allowed) return false;
    const v = prefs?.[channel]?.[category];
    return typeof v === 'boolean' ? v : cfg[channel].default;
  };
  return {
    category,
    push: pick('push') && prefs?.push_master !== false,
    email: emailMaster !== false && pick('email'),
  };
}

/** The settings screen's view of a user's preferences. */
function describePrefs(prefs = {}) {
  return Object.entries(CATEGORIES).map(([key, cfg]) => ({
    key,
    push: { allowed: cfg.push.allowed, enabled: cfg.push.allowed && (prefs?.push?.[key] ?? cfg.push.default) },
    email: { allowed: cfg.email.allowed, enabled: cfg.email.allowed && (prefs?.email?.[key] ?? cfg.email.default) },
  }));
}

module.exports = { CATEGORIES, channelsFor, describePrefs, categoryOf };
