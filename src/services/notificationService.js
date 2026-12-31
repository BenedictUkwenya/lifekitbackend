/**
 * notificationService.js — Central in-app notification + email delivery.
 */

const { supabaseAdmin } = require('../config/supabase');
const { t, getUserLang } = require('../utils/translate');
const emailService = require('./emailService');
const { channelsFor } = require('../config/notificationChannels');

const APP_WEB_URL = process.env.APP_WEB_URL || 'https://www.lifekithub.com';

function defaultActionUrl(type, referenceId) {
  if (!referenceId) return APP_WEB_URL;
  switch (type) {
    case 'swap_proposal':
    case 'swap_accepted':
    case 'swap_declined':
      return `${APP_WEB_URL}/dashboard/swaps`;
    case 'booking_request':
    case 'booking_update':
    case 'booking_completed':
    case 'booking_dispute':
    case 'booking_overdue_nudge':
      return `${APP_WEB_URL}/dashboard/bookings`;
    default:
      return APP_WEB_URL;
  }
}

async function loadProfile(userId) {
  const { data, error } = await supabaseAdmin
    .from('profiles')
    .select('email, full_name, language, email_notifications_enabled, notification_prefs')
    .eq('id', userId)
    .single();

  if (error || !data) return null;
  return data;
}

/**
 * Insert in-app notification and optionally send email via Resend.
 */
async function notifyUser({
  userId,
  title,
  message,
  type,
  referenceId = null,
  actionUrl = null,
  skipEmail = false,
}) {
  const payload = {
    user_id: userId,
    title,
    message,
    type,
    is_read: false,
  };
  if (referenceId) payload.reference_id = referenceId;

  try {
    const { error } = await supabaseAdmin.from('notifications').insert(payload);
    if (error) {
      console.error(`[notificationService] DB insert error for ${userId}:`, error.message);
    }
  } catch (err) {
    console.error(`[notificationService] DB insert failed for ${userId}:`, err.message);
  }

  if (skipEmail) return;

  try {
    const profile = await loadProfile(userId);
    if (!profile?.email) return;
    // Category + the user's preferences decide whether this one is emailed
    // (see config/notificationChannels.js). Push is decided in /push/dispatch.
    if (!channelsFor(type, profile.notification_prefs, profile.email_notifications_enabled).email) return;

    const lang = getUserLang(profile);
    const url = actionUrl || defaultActionUrl(type, referenceId);

    // Awaited so Vercel doesn't freeze the function before the email is sent.
    await emailService.sendNotificationEmail({
      email: profile.email,
      fullName: profile.full_name,
      title,
      message,
      lang,
      actionUrl: url,
      type,
    }).catch((err) => {
      console.error(`[notificationService] Email failed for ${userId}:`, err.message);
    });
  } catch (err) {
    console.error(`[notificationService] Email lookup failed for ${userId}:`, err.message);
  }
}

/**
 * Same, with the text in the user's own language: notifications.<key>.title and
 * .message in src/i18n. Never throws, so it can't undo the action it reports.
 */
async function notifyUserKey({ userId, key, vars = {}, type, referenceId = null }) {
  try {
    const { data } = await supabaseAdmin.from('profiles').select('language').eq('id', userId).maybeSingle();
    const lang = getUserLang(data);
    await notifyUser({
      userId, type, referenceId,
      title: t(`notifications.${key}.title`, lang, vars),
      message: t(`notifications.${key}.message`, lang, vars),
    });
  } catch (err) {
    console.error(`[notificationService] ${key} failed for ${userId}:`, err.message);
  }
}

/**
 * Notify multiple users (e.g. booking completed for both parties).
 */
async function notifyUsers(notifications) {
  await Promise.all(notifications.map((n) => notifyUser(n)));
}

/**
 * Tell every admin that something needs their attention (push + in-app, and
 * email if they allow it). type is one of ADMIN_TYPES: the app opens the
 * matching admin screen when the notification is tapped.
 * A repeat of the same type to the same admin within 10 minutes is skipped,
 * so a burst of listings or reports doesn't spam the phone.
 */
const ADMIN_TYPES = [
  'admin_listing', 'admin_verification', 'admin_dispute', 'admin_report',
  'admin_payout_account', 'admin_document', 'admin_request', 'admin_support',
  'admin_payment_alert', 'admin_certificate', 'admin_payout_batch',
];

async function notifyAdmins({ type, title, message, referenceId = null }) {
  try {
    const { data: admins } = await supabaseAdmin.from('profiles').select('id').eq('role', 'admin');
    if (!admins?.length) return { sent: 0 };
    const since = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    let sent = 0;
    for (const a of admins) {
      const { data: recent } = await supabaseAdmin.from('notifications')
        .select('id').eq('user_id', a.id).eq('type', type).eq('is_read', false)
        .gte('created_at', since).limit(1);
      if (recent?.length) continue;
      await notifyUser({ userId: a.id, type, title, message, referenceId, actionUrl: 'https://admin.lifekithub.com' });
      sent++;
    }
    return { sent };
  } catch (err) {
    // Never let an admin alert break the action that triggered it.
    console.error('[notificationService] notifyAdmins failed:', err.message);
    return { sent: 0 };
  }
}

/** Fire-and-forget wrapper for routes. */
function alertAdmins(args) {
  notifyAdmins(args).catch(() => {});
}

module.exports = {
  notifyUser,
  notifyUserKey,
  notifyUsers,
  notifyAdmins,
  alertAdmins,
  ADMIN_TYPES,
};
