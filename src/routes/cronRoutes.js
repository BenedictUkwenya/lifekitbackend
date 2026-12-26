// src/routes/cronRoutes.js
// Vercel Cron Jobs — runs daily via vercel.json schedule.
// Endpoints are protected by a secret header so they cannot be triggered
// by arbitrary HTTP requests in production.
//
// Required env var: CRON_SECRET  (set in Vercel project settings)
//
// Jobs:
//   GET /cron/check-trials           — trial expiry warnings + post-trial notification
//   GET /cron/check-inactivity       — nudge inactive providers to post / accept work
//   GET /cron/check-user-inactivity  — "we miss you" email for all inactive users

const express = require('express');
const { enforceAllPlans } = require('../services/planEnforcement');
const { recheckEndedPlans } = require('../services/planGrants');
const { planCronTick } = require('../services/planCheckout');
const router = express.Router();
const { supabaseAdmin } = require('../config/supabase');
const { t, getUserLang } = require('../utils/translate');
const { notifyUser, notifyAdmins } = require('../services/notificationService');
const { getSettings } = require('../config/settings');
const { BOOKING_STATUS } = require('../config/bookingStatus');
const chatRoutes = require('./chatRoutes');
const { captureDueCardBookings, releaseDueCardBookings } = require('../services/paymentGateway');
const { syncStaleCheckouts } = require('../services/cardCheckout');
const { runSwapCron } = require('../services/swapLifecycle');
const { remindUpcomingSessions, remindPendingRequests, expireStaleRequests, nudgeAfterService } = require('../services/bookingLifecycle');
const {
  buildDailyPayouts, runCertificateChecks, submitBatchToBank, checkBankPayouts,
} = require('../services/payouts');

function verifyCronSecret(req, res) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      res.status(403).json({ error: t('errors.cronSecretMissing') });
      return false;
    }
    return true;
  }
  const provided = req.headers['authorization'];
  if (provided !== `Bearer ${secret}`) {
    res.status(401).json({ error: t('errors.unauthorized') });
    return false;
  }
  return true;
}

function formatDate(date, lang) {
  const localeMap = { en: 'en-US', ka: 'ka-GE', ru: 'ru-RU' };
  const locale = localeMap[lang] || 'en-US';
  return date.toLocaleDateString(locale, { month: 'short', day: 'numeric', year: 'numeric' });
}

router.get('/check-trials', async (req, res) => {
  if (!verifyCronSecret(req, res)) return;

  try {
    const now = new Date();

    const { data: profiles, error } = await supabaseAdmin
      .from('profiles')
      .select('id, full_name, trial_end_date, language')
      .not('trial_end_date', 'is', null);

    if (error) throw error;

    const results = { warnings: 0, expired: 0, skipped: 0 };

    for (const profile of profiles) {
      const lang = getUserLang(profile);
      const trialEnd = new Date(profile.trial_end_date);
      const msLeft = trialEnd - now;
      const daysLeft = Math.ceil(msLeft / (1000 * 60 * 60 * 24));

      let warningType = null;
      let warningDays = null;

      if (daysLeft === 7)      { warningType = 'trial_warning_7d'; warningDays = 7; }
      else if (daysLeft === 3) { warningType = 'trial_warning_3d'; warningDays = 3; }
      else if (daysLeft === 1) { warningType = 'trial_warning_1d'; warningDays = 1; }

      if (warningType) {
        const { count } = await supabaseAdmin
          .from('notifications')
          .select('id', { count: 'exact', head: true })
          .eq('user_id', profile.id)
          .eq('type', warningType)
          .gte('created_at', new Date(now.toDateString()).toISOString());

        if (count === 0) {
          await notifyUser({
            userId: profile.id,
            title: t('notifications.trialWarning.title', lang, {
              days: warningDays,
              plural: warningDays > 1 ? 's' : '',
            }),
            message: t('notifications.trialWarning.message', lang, {
              date: formatDate(trialEnd, lang),
            }),
            type: warningType,
          });
          results.warnings++;
        } else {
          results.skipped++;
        }
        continue;
      }

      if (daysLeft <= 0 && daysLeft > -1) {
        const { count } = await supabaseAdmin
          .from('notifications')
          .select('id', { count: 'exact', head: true })
          .eq('user_id', profile.id)
          .eq('type', 'trial_expired')
          .gte('created_at', new Date(now.toDateString()).toISOString());

        if (count === 0) {
          await notifyUser({
            userId: profile.id,
            title: t('notifications.trialExpired.title', lang),
            message: t('notifications.trialExpired.message', lang),
            type: 'trial_expired',
          });
          results.expired++;
        } else {
          results.skipped++;
        }
      }
    }

    // A plan that ended may hide another one still running (a given plan
    // ending under a store subscription, or the reverse): re-pick the best.
    try {
      results.plansRechecked = await recheckEndedPlans();
    } catch (e) {
      console.error('[CRON] plan recheck failed:', e.message);
    }

    // Website plan payments: settle missed callbacks, email renewal reminders.
    try {
      results.webPlans = await planCronTick();
    } catch (e) {
      console.error('[CRON] web plans failed:', e.message);
    }

    // Trials and paid periods end here: park listings / groups over the
    // plan (saved but hidden). No-op while paid plans are switched off.
    try {
      results.plans = await enforceAllPlans();
    } catch (e) {
      console.error('[CRON] plan enforcement failed:', e.message);
    }

    console.log('[CRON] check-trials completed:', results);
    return res.json({ ok: true, ...results });
  } catch (err) {
    console.error('[CRON] check-trials error:', err);
    return res.status(500).json({ error: err.message });
  }
});

router.get('/check-inactivity', async (req, res) => {
  if (!verifyCronSecret(req, res)) return;

  try {
    const now = new Date();
    const sevenDaysAgo = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();
    const results = { nudged: 0, skipped: 0 };

    const { data: activeProviders } = await supabaseAdmin
      .from('profiles')
      .select('id, language')
      .eq('is_service_provider', true);

    if (activeProviders) {
      for (const provider of activeProviders) {
        const lang = getUserLang(provider);

        const { count: recentBookings } = await supabaseAdmin
          .from('bookings')
          .select('id', { count: 'exact', head: true })
          .eq('provider_id', provider.id)
          .gte('created_at', sevenDaysAgo);

        const { count: serviceCount } = await supabaseAdmin
          .from('services')
          .select('id', { count: 'exact', head: true })
          .eq('provider_id', provider.id);

        if (serviceCount === 0) {
          const { count: alreadyNotified } = await supabaseAdmin
            .from('notifications')
            .select('id', { count: 'exact', head: true })
            .eq('user_id', provider.id)
            .eq('type', 'ai_nudge_no_services')
            .gte('created_at', sevenDaysAgo);

          if (alreadyNotified === 0) {
            await notifyUser({
              userId: provider.id,
              title: t('notifications.nudgeNoServices.title', lang),
              message: t('notifications.nudgeNoServices.message', lang),
              type: 'ai_nudge_no_services',
            });
            results.nudged++;
          } else {
            results.skipped++;
          }
        } else if (recentBookings === 0) {
          const { count: alreadyNotified } = await supabaseAdmin
            .from('notifications')
            .select('id', { count: 'exact', head: true })
            .eq('user_id', provider.id)
            .eq('type', 'ai_nudge_inactive')
            .gte('created_at', sevenDaysAgo);

          if (alreadyNotified === 0) {
            await notifyUser({
              userId: provider.id,
              title: t('notifications.nudgeInactive.title', lang),
              message: t('notifications.nudgeInactive.message', lang),
              type: 'ai_nudge_inactive',
            });
            results.nudged++;
          } else {
            results.skipped++;
          }
        }
      }
    }

    console.log('[CRON] check-inactivity completed:', results);
    return res.json({ ok: true, ...results });
  } catch (err) {
    console.error('[CRON] check-inactivity error:', err);
    return res.status(500).json({ error: err.message });
  }
});

router.get('/check-user-inactivity', async (req, res) => {
  if (!verifyCronSecret(req, res)) return;

  try {
    const now = new Date();
    const fourteenDaysAgo = new Date(now - 14 * 24 * 60 * 60 * 1000);
    const fourteenDaysAgoIso = fourteenDaysAgo.toISOString();
    const results = { nudged: 0, skipped: 0 };

    const { data: profiles, error } = await supabaseAdmin
      .from('profiles')
      .select('id, language, last_active_at, email')
      .not('email', 'is', null)
      .or('status.is.null,status.neq.deleted');

    if (error) throw error;

    const authLastSignIn = {};
    let page = 1;
    while (true) {
      const { data: authData, error: authError } = await supabaseAdmin.auth.admin.listUsers({
        page,
        perPage: 1000,
      });
      if (authError) throw authError;
      authData.users.forEach((u) => {
        authLastSignIn[u.id] = u.last_sign_in_at;
      });
      if (authData.users.length < 1000) break;
      page += 1;
    }

    for (const profile of profiles || []) {
      const lastActive = profile.last_active_at || authLastSignIn[profile.id];
      if (!lastActive) continue;

      const lastActiveDate = new Date(lastActive);
      if (lastActiveDate > fourteenDaysAgo) continue;

      const { count: alreadyNotified } = await supabaseAdmin
        .from('notifications')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', profile.id)
        .eq('type', 'we_miss_you')
        .gte('created_at', fourteenDaysAgoIso);

      if (alreadyNotified > 0) {
        results.skipped++;
        continue;
      }

      const lang = getUserLang(profile);
      await notifyUser({
        userId: profile.id,
        title: t('notifications.weMissYou.title', lang),
        message: t('notifications.weMissYou.message', lang),
        type: 'we_miss_you',
      });
      results.nudged++;
    }

    console.log('[CRON] check-user-inactivity completed:', results);
    return res.json({ ok: true, ...results });
  } catch (err) {
    console.error('[CRON] check-user-inactivity error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// ── Booking lifecycle (task 3) ────────────────────────────────────────────────
// Moves a booking forward once its service time has passed:
//   booked                -> awaiting_confirmation, and asks the customer to confirm
//   awaiting_confirmation -> one reminder after `confirmation_reminder_hours`
//   awaiting_confirmation -> completed after `auto_complete_hours` (48h)
// A dispute moves the booking out of both lists, so its money stays held.
router.get('/check-bookings', async (req, res) => {
  if (!verifyCronSecret(req, res)) return;

  try {
    const { auto_complete_hours, confirmation_reminder_hours } = await getSettings();
    const now = new Date();
    const results = { awaiting: 0, reminded: 0, completed: 0, failed: 0 };

    const { data: bookings, error } = await supabaseAdmin
      .from('bookings')
      .select('id, client_id, provider_id, scheduled_time, status, services(title)')
      .in('status', [BOOKING_STATUS.BOOKED, BOOKING_STATUS.AWAITING_CONFIRMATION])
      .lte('scheduled_time', now.toISOString())
      .limit(500);
    if (error) throw error;
    // No early return: the card sweeps below must run even on a quiet day.

    // One reminder per booking, however often the cron runs.
    const { data: sentReminders } = await supabaseAdmin
      .from('notifications')
      .select('reference_id')
      .eq('type', 'booking_confirm_reminder')
      .in('reference_id', (bookings || []).map((b) => b.id));
    const reminded = new Set((sentReminders || []).map((n) => n.reference_id));

    // Everyone's language, fetched once.
    const userIds = [...new Set((bookings || []).flatMap((b) => [b.client_id, b.provider_id]))];
    const { data: profiles } = await supabaseAdmin
      .from('profiles').select('id, language').in('id', userIds);
    const langMap = {};
    (profiles || []).forEach((p) => { langMap[p.id] = getUserLang(p); });

    const reminderDue = new Date(now.getTime() - confirmation_reminder_hours * 60 * 60 * 1000);
    const completeDue = new Date(now.getTime() - auto_complete_hours * 60 * 60 * 1000);

    for (const booking of bookings || []) {
      try {
        const scheduledAt = new Date(booking.scheduled_time);
        if (Number.isNaN(scheduledAt.getTime())) continue;
        const service = booking.services?.title || 'your booking';
        const clientLang = langMap[booking.client_id] || 'en';

        if (booking.status === BOOKING_STATUS.BOOKED) {
          const { data: moved } = await supabaseAdmin
            .from('bookings')
            .update({ status: BOOKING_STATUS.AWAITING_CONFIRMATION })
            .eq('id', booking.id)
            .eq('status', BOOKING_STATUS.BOOKED)
            .select('id')
            .maybeSingle();
          if (!moved) continue;

          results.awaiting++;
          await chatRoutes.insertSystemStatusMessage(booking.id, BOOKING_STATUS.AWAITING_CONFIRMATION);
          await notifyUser({
            userId: booking.client_id,
            title: t('notifications.bookingConfirm.title', clientLang),
            message: t('notifications.bookingConfirm.message', clientLang, { service, hours: auto_complete_hours }),
            type: 'booking_awaiting_confirmation',
            referenceId: booking.id,
          });
          continue;
        }

        if (scheduledAt <= completeDue) {
          // Conditional on the status, so a confirmation arriving at the same
          // moment cannot complete (and later pay out) the booking twice.
          const { data: completed } = await supabaseAdmin
            .from('bookings')
            .update({ status: BOOKING_STATUS.COMPLETED, completed_at: new Date().toISOString() })
            .eq('id', booking.id)
            .eq('status', BOOKING_STATUS.AWAITING_CONFIRMATION)
            .select('id')
            .maybeSingle();
          if (!completed) continue;

          results.completed++;
          await chatRoutes.insertSystemStatusMessage(booking.id, BOOKING_STATUS.COMPLETED);
          // Card bookings: take the held money now (the daily cron retries failures).
          await captureDueCardBookings({ bookingId: booking.id }).catch((e) => console.error('[flitt] capture', booking.id, e.message));
          await notifyUser({
            userId: booking.client_id,
            title: t('notifications.bookingCompleted.titleClient', clientLang),
            message: t('notifications.bookingCompleted.messageClient', clientLang, { service }),
            type: 'booking_completed',
            referenceId: booking.id,
          });
          await notifyUser({
            userId: booking.provider_id,
            title: t('notifications.bookingCompleted.titleProvider', langMap[booking.provider_id] || 'en'),
            message: t('notifications.bookingCompleted.messageProvider', langMap[booking.provider_id] || 'en', { service }),
            type: 'booking_completed',
            referenceId: booking.id,
          });
        } else if (scheduledAt <= reminderDue && !reminded.has(booking.id)) {
          await notifyUser({
            userId: booking.client_id,
            title: t('notifications.bookingConfirm.reminderTitle', clientLang),
            message: t('notifications.bookingConfirm.reminderMessage', clientLang, { service }),
            type: 'booking_confirm_reminder',
            referenceId: booking.id,
          });
          results.reminded++;
        }
      } catch (e) {
        results.failed++;
        console.error(`[CRON] check-bookings failed for ${booking.id}:`, e.message);
      }
    }

    // Card payments: take money for finished bookings still only held, and
    // settle checkouts whose Flitt callback never arrived.
    results.cardCaptures = await captureDueCardBookings().catch((e) => ({ error: e.message }));
    results.cardReleases = await releaseDueCardBookings().catch((e) => ({ error: e.message }));
    results.cardCheckouts = await syncStaleCheckouts(now).catch((e) => ({ error: e.message }));

    // Card holds about to run out (day 27 of 30): tell the admins.
    try {
      const { preauth_alert_day: alertDay } = await getSettings();
      const cutoff = new Date(now.getTime() - (alertDay - 1) * 24 * 3600 * 1000).toISOString();
      const { count } = await supabaseAdmin.from('bookings')
        .select('id', { count: 'exact', head: true })
        .eq('payment_method', 'card')
        .in('status', ['requested', 'booked', 'awaiting_confirmation', 'disputed'])
        .lte('created_at', cutoff);
      results.holdAlerts = count || 0;
      if (count > 0) {
        await notifyAdmins({
          type: 'admin_payment_alert',
          title: 'Card holds running out',
          message: `${count} booking(s) are on day ${alertDay} of the card hold. Capture or release them before day 30.`,
        });
      }
    } catch (e) {
      results.holdAlerts = { error: e.message };
    }

    console.log('[CRON] check-bookings completed:', results);
    return res.json({ ok: true, ...results });
  } catch (err) {
    console.error('[CRON] check-bookings error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// ── Sessions + Skill Swaps: reminders, unanswered requests, swap states ──
// Daily. Each step runs on its own so one failure doesn't stop the rest.
router.get('/check-swaps', async (req, res) => {
  if (!verifyCronSecret(req, res)) return;
  const now = new Date();
  const settings = await getSettings();
  const step = (fn) => fn().catch((e) => ({ error: e.message }));
  const results = {
    swaps: await step(() => runSwapCron({ now, settings })),
    sessionReminders: await step(() => remindUpcomingSessions({ now, hours: settings.session_reminder_hours })),
    requestReminders: await step(() => remindPendingRequests({ now, hours: settings.request_reminder_hours })),
    expiredRequests: await step(() => expireStaleRequests({ now })),
    afterService: await step(() => nudgeAfterService({ now })),
  };
  console.log('[CRON] check-swaps completed:', JSON.stringify(results));
  return res.json({ ok: true, ...results });
});

// ── Brief task 11: build today's payouts (business days, 10:00 Tbilisi) ──
router.get('/payouts', async (req, res) => {
  if (!verifyCronSecret(req, res)) return;
  try {
    // 1) Settle earlier batches first, 2) build today's, 3) send it to TBC.
    const checked = await checkBankPayouts().catch((e) => ({ error: e.message }));
    const built = await buildDailyPayouts(new Date());
    let bank = null;
    const settings = await getSettings();
    if (built.batch_id && !built.already_built && settings.payout_auto_submit !== false) {
      bank = await submitBatchToBank(built.batch_id).catch((e) => ({ error: e.message }));
    }
    res.json({ ok: true, ...built, bank, checked });
  } catch (error) {
    console.error('[cron] payouts error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// ── Task 11: ask TBC which payout transfers went through (afternoon) ──
router.get('/payout-status', async (req, res) => {
  if (!verifyCronSecret(req, res)) return;
  try {
    res.json({ ok: true, ...(await checkBankPayouts()) });
  } catch (error) {
    console.error('[cron] payout-status error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// ── Brief task 6: certificate reminders and auto-hiding ──
router.get('/certificates', async (req, res) => {
  if (!verifyCronSecret(req, res)) return;
  try {
    const result = await runCertificateChecks(new Date());
    if (result?.expired > 0) {
      await notifyAdmins({
        type: 'admin_certificate',
        title: 'Certificates expired',
        message: `${result.expired} provider certificate(s) expired today; ${result.hidden_listings} listing(s) were hidden.`,
      });
    }
    res.json({ ok: true, ...result });
  } catch (error) {
    console.error('[cron] certificates error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
