/**
 * notificationService.js — Central in-app notification + email delivery.
 */

const { supabaseAdmin } = require('../config/supabase');
const { getUserLang } = require('../utils/translate');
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
 * Notify multiple users (e.g. booking completed for both parties).
 */
async function notifyUsers(notifications) {
  await Promise.all(notifications.map((n) => notifyUser(n)));
}

module.exports = {
  notifyUser,
  notifyUsers,
};
