// src/services/bookingLifecycle.js
//
// Booking nudges the daily cron sends, so nothing waits in silence:
//   - "Your session is coming up" to both sides of every booked session
//     starting within session_reminder_hours (swap halves included).
//   - "A customer is waiting" to a provider who hasn't answered a request
//     for request_reminder_hours.
//   - A request nobody answered before its time is closed: the customer is
//     told (and anything held is released) instead of it hanging forever.
//   - After a completed booking the customer gets one "leave a review or
//     book again" nudge, unless they already reviewed it.
// Each nudge is sent once: we look for an earlier notification of the same
// type for the same booking and person before sending.

const { supabaseAdmin } = require('../config/supabase');
const { notifyUser } = require('./notificationService');
const { t, getUserLang } = require('../utils/translate');
const { BOOKING_STATUS } = require('../config/bookingStatus');
const { settle } = require('./paymentGateway');
const { PAYMENT_ACTION } = require('./bookingRules');

const HOUR = 3600 * 1000;

async function languages(userIds) {
  const ids = [...new Set(userIds.filter(Boolean))];
  if (!ids.length) return {};
  const { data } = await supabaseAdmin.from('profiles').select('id, language').in('id', ids);
  const map = {};
  (data || []).forEach((p) => { map[p.id] = getUserLang(p); });
  return map;
}

/** Set of `${user_id}:${reference_id}` already sent this notification type. */
async function alreadySent(type, bookingIds) {
  if (!bookingIds.length) return new Set();
  const { data } = await supabaseAdmin.from('notifications')
    .select('user_id, reference_id').eq('type', type).in('reference_id', bookingIds);
  return new Set((data || []).map((n) => `${n.user_id}:${n.reference_id}`));
}

function timeLabel(iso, lang) {
  const locale = { ka: 'ka-GE', ru: 'ru-RU' }[lang] || 'en-GB';
  try {
    return new Date(iso).toLocaleString(locale, {
      timeZone: 'Asia/Tbilisi', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
    });
  } catch {
    return new Date(iso).toISOString().slice(0, 16).replace('T', ' ');
  }
}

async function remindUpcomingSessions({ now = new Date(), hours = 24 } = {}) {
  const until = new Date(now.getTime() + hours * HOUR).toISOString();
  const { data: rows, error } = await supabaseAdmin.from('bookings')
    .select('id, client_id, provider_id, scheduled_time, total_price, services(title)')
    .eq('status', BOOKING_STATUS.BOOKED)
    .gt('scheduled_time', now.toISOString())
    .lte('scheduled_time', until)
    .limit(500);
  if (error) return { error: error.message };
  if (!rows?.length) return { sent: 0 };

  const sent = await alreadySent('booking_session_reminder', rows.map((b) => b.id));
  const langs = await languages(rows.flatMap((b) => [b.client_id, b.provider_id]));
  let count = 0;
  for (const b of rows) {
    for (const userId of [b.client_id, b.provider_id]) {
      if (!userId || sent.has(`${userId}:${b.id}`)) continue;
      const lang = langs[userId] || 'en';
      const role = userId === b.client_id ? 'Client' : 'Provider';
      try {
        await notifyUser({
          userId,
          title: t('notifications.sessionReminder.title', lang),
          message: t(`notifications.sessionReminder.message${role}`, lang, {
            service: b.services?.title || 'your booking',
            time: timeLabel(b.scheduled_time, lang),
          }),
          type: 'booking_session_reminder',
          referenceId: b.id,
        });
        count++;
      } catch (e) {
        console.warn('session reminder not sent:', e.message);
      }
    }
  }
  return { sent: count };
}

async function remindPendingRequests({ now = new Date(), hours = 12 } = {}) {
  const before = new Date(now.getTime() - hours * HOUR).toISOString();
  const { data: rows, error } = await supabaseAdmin.from('bookings')
    .select('id, provider_id, scheduled_time, services(title)')
    .eq('status', BOOKING_STATUS.REQUESTED)
    .lte('created_at', before)
    .gt('scheduled_time', now.toISOString())
    .limit(500);
  if (error) return { error: error.message };
  if (!rows?.length) return { sent: 0 };
  const sent = await alreadySent('booking_request_reminder', rows.map((b) => b.id));
  const langs = await languages(rows.map((b) => b.provider_id));
  let count = 0;
  for (const b of rows) {
    if (sent.has(`${b.provider_id}:${b.id}`)) continue;
    const lang = langs[b.provider_id] || 'en';
    await notifyUser({
      userId: b.provider_id,
      title: t('notifications.requestReminder.title', lang),
      message: t('notifications.requestReminder.message', lang, {
        service: b.services?.title || 'a service', time: timeLabel(b.scheduled_time, lang),
      }),
      type: 'booking_request_reminder',
      referenceId: b.id,
    }).catch((e) => console.warn('request reminder not sent:', e.message));
    count++;
  }
  return { sent: count };
}

/** Requests still unanswered when their time came: close them. */
async function expireStaleRequests({ now = new Date() } = {}) {
  const { data: rows, error } = await supabaseAdmin.from('bookings')
    .select('*, services(title)')
    .eq('status', BOOKING_STATUS.REQUESTED)
    .lte('scheduled_time', now.toISOString())
    .limit(500);
  if (error) return { error: error.message };
  const langs = await languages((rows || []).flatMap((b) => [b.client_id, b.provider_id]));
  let closed = 0;
  for (const b of rows || []) {
    const stamp = now.toISOString();
    const { data: moved } = await supabaseAdmin.from('bookings')
      .update({ status: BOOKING_STATUS.CANCELLED, updated_at: stamp })
      .eq('id', b.id).eq('status', BOOKING_STATUS.REQUESTED).select('id').maybeSingle();
    if (!moved) continue;
    closed++;
    // 'system' = nobody cancelled it; the request ran out of time.
    await supabaseAdmin.from('bookings').update({ cancelled_at: stamp, cancelled_by: 'system' }).eq('id', b.id);
    try {
      await settle(b, PAYMENT_ACTION.RELEASE, { note: `Request #${b.id} expired without an answer` });
    } catch (e) {
      console.error('[CRON] release for expired request failed', b.id, e.message);
    }
    await supabaseAdmin.from('messages').insert({
      booking_id: b.id, sender_id: null, type: 'system',
      content: '⌛ This request expired: the provider did not answer before the booking time.',
    });
    const service = b.services?.title || 'your booking';
    const cl = langs[b.client_id] || 'en';
    const pl = langs[b.provider_id] || 'en';
    await notifyUser({
      userId: b.client_id,
      title: t('notifications.requestExpired.titleClient', cl),
      message: t('notifications.requestExpired.messageClient', cl, { service }),
      type: 'booking_update',
      referenceId: b.id,
    }).catch(() => {});
    await notifyUser({
      userId: b.provider_id,
      title: t('notifications.requestExpired.titleProvider', pl),
      message: t('notifications.requestExpired.messageProvider', pl, { service }),
      type: 'booking_update',
      referenceId: b.id,
    }).catch(() => {});
  }
  return { closed };
}

/** Completed in the last `days` days, not reviewed by the customer: one nudge each. */
async function nudgeAfterService({ now = new Date(), days = 3 } = {}) {
  const since = new Date(now.getTime() - days * 24 * HOUR).toISOString();
  const { data: rows, error } = await supabaseAdmin.from('bookings')
    .select('id, client_id, services(title)')
    .eq('status', BOOKING_STATUS.COMPLETED)
    .gte('completed_at', since)
    .limit(500);
  if (error) return { error: error.message };
  if (!rows?.length) return { sent: 0 };
  const ids = rows.map((b) => b.id);
  const sent = await alreadySent('booking_review_nudge', ids);
  const { data: reviewed } = await supabaseAdmin.from('reviews').select('booking_id, reviewer_id').in('booking_id', ids);
  const done = new Set((reviewed || []).map((r) => `${r.reviewer_id}:${r.booking_id}`));
  const langs = await languages(rows.map((b) => b.client_id));
  let count = 0;
  for (const b of rows) {
    const key = `${b.client_id}:${b.id}`;
    if (!b.client_id || sent.has(key) || done.has(key)) continue;
    const lang = langs[b.client_id] || 'en';
    await notifyUser({
      userId: b.client_id,
      title: t('notifications.afterService.title', lang),
      message: t('notifications.afterService.message', lang, { service: b.services?.title || 'your booking' }),
      type: 'booking_review_nudge',
      referenceId: b.id,
    }).then(() => { count++; }).catch((e) => console.warn('after-service nudge not sent:', e.message));
  }
  return { sent: count };
}

module.exports = { remindUpcomingSessions, remindPendingRequests, expireStaleRequests, nudgeAfterService, timeLabel };
