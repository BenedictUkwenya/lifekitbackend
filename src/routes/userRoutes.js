// src/routes/userRoutes.js
const express = require('express');
const router = express.Router();
// CHANGE 1: Import supabaseAdmin to bypass RLS for updates
const { supabase, supabaseAdmin } = require('../config/supabase');
const { heldInApp } = require('../config/payments');
const { captureDueCardBookings } = require('../services/paymentGateway');
const { describePrefs, CATEGORIES } = require('../config/notificationChannels');
const authenticateToken = require('../middleware/authMiddleware');
const { translateText } = require('../utils/autoTranslate');
const { getDeletionBlocker, deleteAccount } = require('../services/accountDeletionService');
const { getSettings } = require('../config/settings');
const { BOOKING_STATUS } = require('../config/bookingStatus');

// ── i18n helper ───────────────────────────────────────────────────────────────
function getLang(req) {
  const raw = req.headers['accept-language'] || 'en';
  const code = raw.split(',')[0].split('-')[0].toLowerCase().trim();
  return ['en', 'ka', 'ru'].includes(code) ? code : 'en';
}

/**
 * Translate every day's `task` field of an onboarding_plan into the target
 * language. Reads / writes the cached translations from a sibling JSONB column
 * `onboarding_plan_translations` on the profiles table, e.g.
 *   { ka: [...plan with ka task strings...], ru: [...] }
 * so subsequent fetches are instant and don't hit MyMemory again.
 * Falls back to the original plan if anything fails.
 */
async function localiseOnboardingPlan(profile, lang) {
  if (!profile || lang === 'en') return profile;
  const plan = profile.onboarding_plan;
  if (!Array.isArray(plan) || plan.length === 0) return profile;

  // Translations only ever supply the task text. Everything else (day,
  // action_route, started_at, done_at — i.e. progress) comes from the
  // canonical plan, so progress is identical in every language.
  const withTasks = (tasks) =>
    plan.map((day, i) => ({ ...day, task: tasks[i] || day?.task || '' }));

  const cache = profile.onboarding_plan_translations || {};
  if (cache[lang] && Array.isArray(cache[lang]) && cache[lang].length === plan.length) {
    return { ...profile, onboarding_plan: withTasks(cache[lang].map((d) => d?.task)) };
  }

  try {
    const translatedTasks = await Promise.all(
      plan.map(async (day) => (day?.task ? translateText(day.task, lang) : ''))
    );
    const translatedPlan = withTasks(translatedTasks);

    const newCache = { ...cache, [lang]: translatedPlan };
    supabaseAdmin
      .from('profiles')
      .update({ onboarding_plan_translations: newCache })
      .eq('id', profile.id)
      .then(({ error }) => {
        if (error) console.warn('[i18n] Failed to cache onboarding plan translations:', error.message);
      });

    return { ...profile, onboarding_plan: translatedPlan };
  } catch (err) {
    console.warn('[i18n] localiseOnboardingPlan failed:', err.message);
    return profile;
  }
}

// =============================================================================
// 1. GET PROFILE
// =============================================================================
router.get('/profile', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  const lang = getLang(req);

  try {
    const { data: profile, error } = await supabase
      .from('profiles')
      .select('*')
      .eq('id', userId)
      .single();

    if (error) {
      if (error.code === 'PGRST116') { 
        return res.status(404).json({ error: 'User profile not found.' });
      }
      console.error('Supabase fetch profile error:', error.message);
      return res.status(500).json({ error: 'Failed to fetch user profile.' });
    }

    const localised = await localiseOnboardingPlan(profile, lang);

    res.status(200).json({
      message: 'User profile fetched successfully!',
      profile: localised,
    });

  } catch (error) {
    console.error('Unexpected error fetching user profile:', error.message);
    res.status(500).json({ error: 'Internal server error fetching user profile.' });
  }
});

// =============================================================================
// 1b. DAILY PLAN PROGRESS — mark a 7-day-plan day done / not done
// Body: { day: 1-7, done: boolean }
// =============================================================================
router.post('/onboarding-plan/progress', authenticateToken, async (req, res) => {
  const day = Number(req.body?.day);
  const done = req.body?.done !== false;
  if (!Number.isInteger(day) || day < 1 || day > 7) {
    return res.status(400).json({ error: 'day must be an integer from 1 to 7.' });
  }

  try {
    const { data: profile, error } = await supabaseAdmin
      .from('profiles')
      .select('id, onboarding_plan, onboarding_plan_translations, created_at')
      .eq('id', req.user.id)
      .single();
    if (error || !profile) return res.status(404).json({ error: 'Profile not found.' });

    const plan = Array.isArray(profile.onboarding_plan) ? profile.onboarding_plan : [];
    const idx = plan.findIndex((d, i) => Number(d?.day ?? i + 1) === day);
    if (idx === -1) return res.status(404).json({ error: 'No plan for that day.' });

    // Older plans have no start date — pin it to the account creation date.
    const startedAt = plan[0]?.started_at || profile.created_at || new Date().toISOString();
    const updated = plan.map((d, i) => ({
      ...d,
      day: Number(d?.day ?? i + 1),
      started_at: d?.started_at || startedAt,
      done_at: i === idx ? (done ? new Date().toISOString() : null) : d?.done_at ?? null,
    }));

    const { error: upErr } = await supabaseAdmin
      .from('profiles')
      .update({ onboarding_plan: updated })
      .eq('id', req.user.id);
    if (upErr) throw upErr;

    const localised = await localiseOnboardingPlan({ ...profile, onboarding_plan: updated }, getLang(req));
    res.json({ onboarding_plan: localised.onboarding_plan });
  } catch (error) {
    console.error('Plan progress error:', error.message);
    res.status(500).json({ error: 'Failed to save progress.' });
  }
});

// =============================================================================
// 2. UPDATE PROFILE (Fixed: Ensures Email exists for Upsert)
// =============================================================================
router.put('/profile', authenticateToken, async (req, res) => {
  const { full_name, profile_picture_url, username, phone_number, bio, job_title, email_notifications_enabled, nationality } = req.body;
  const userId = req.user.id;

  try {
    // 1. Prepare Data
    const updateData = { id: userId };

    if (full_name !== undefined) {
      const name = String(full_name ?? '').trim();
      if (!name) return res.status(400).json({ error: 'Please enter your name.' });
      updateData.full_name = name;
    }
    if (profile_picture_url !== undefined) updateData.profile_picture_url = profile_picture_url;
    // Blank optional fields are stored as null, not '': the app shows its
    // "No bio added" hint (and similar) only for null.
    const blankToNull = (v) => (typeof v === 'string' && v.trim() === '' ? null : v);
    if (username !== undefined) updateData.username = blankToNull(username);
    if (phone_number !== undefined) updateData.phone_number = blankToNull(phone_number);
    if (bio !== undefined) updateData.bio = blankToNull(bio);
    if (nationality !== undefined) {
      // ISO 3166 code (e.g. 'GE'); empty clears it.
      const code = typeof nationality === 'string' ? nationality.trim().toUpperCase() : '';
      if (code && !/^[A-Z]{2}$/.test(code)) {
        return res.status(400).json({ error: 'Invalid nationality.', code: 'invalid_nationality' });
      }
      updateData.nationality = code || null;
    }
    if (job_title !== undefined) updateData.job_title = job_title;
    if (typeof email_notifications_enabled === 'boolean') {
      updateData.email_notifications_enabled = email_notifications_enabled;
    }

    // 2. SAFETY NET for upsert: a NEW profile row needs email + name. Only
    // fill them in when the row doesn't exist yet — otherwise a partial update
    // (e.g. just a setting) would overwrite a name the user changed later.
    const { data: existing } = await supabaseAdmin
      .from('profiles')
      .select('id')
      .eq('id', userId)
      .maybeSingle();

    if (!existing) {
      const { data: userData } = await supabaseAdmin.auth.admin.getUserById(userId);
      if (userData && userData.user) {
        updateData.email = userData.user.email;
        if (!updateData.full_name) {
          updateData.full_name = userData.user.user_metadata.full_name || "LifeKit User";
        }
      }
    }

    // 3. Existing profile: UPDATE only the sent fields. An upsert checks NOT
    // NULL columns on its INSERT half even when the row exists, so a
    // photo-only save ({ profile_picture_url }) failed with
    // 'null value in column "full_name"'. New profiles still upsert.
    const { id: _id, ...fields } = updateData;
    const { data, error } = existing
      ? await supabaseAdmin.from('profiles').update(fields).eq('id', userId).select().single()
      : await supabaseAdmin.from('profiles').upsert(updateData).select().single();

    if (error) {
      console.error('Supabase profile update error:', error.message);
      // Don't show raw database messages to users.
      return res.status(400).json({ error: 'Could not save your profile. Please try again.' });
    }

    res.status(200).json({
      message: 'Profile updated successfully!',
      profile: data,
    });

  } catch (error) {
    console.error('Unexpected profile update error:', error.message);
    res.status(500).json({ error: 'Internal server error during profile update.' });
  }
});

// =============================================================================
// NOTIFICATION PREFERENCES (which categories go by push / email)
// =============================================================================
router.get('/notification-prefs', authenticateToken, async (req, res) => {
  try {
    const { data } = await supabaseAdmin
      .from('profiles').select('notification_prefs, email_notifications_enabled')
      .eq('id', req.user.id).maybeSingle();
    const prefs = data?.notification_prefs || {};
    res.json({
      email_master: data?.email_notifications_enabled !== false,
      push_master: prefs.push_master !== false,
      categories: describePrefs(prefs),
    });
  } catch (error) {
    res.status(500).json({ error: 'Could not load notification settings.' });
  }
});

router.put('/notification-prefs', authenticateToken, async (req, res) => {
  const { push = {}, email = {}, push_master, email_master } = req.body || {};
  try {
    const { data } = await supabaseAdmin
      .from('profiles').select('notification_prefs').eq('id', req.user.id).maybeSingle();
    const prefs = { ...(data?.notification_prefs || {}) };
    prefs.push = { ...(prefs.push || {}) };
    prefs.email = { ...(prefs.email || {}) };
    // Only known categories, only booleans.
    for (const cat of Object.keys(CATEGORIES)) {
      if (typeof push[cat] === 'boolean') prefs.push[cat] = push[cat];
      if (typeof email[cat] === 'boolean') prefs.email[cat] = email[cat];
    }
    if (typeof push_master === 'boolean') prefs.push_master = push_master;
    const update = { notification_prefs: prefs };
    if (typeof email_master === 'boolean') update.email_notifications_enabled = email_master;
    const { data: saved, error } = await supabaseAdmin
      .from('profiles').update(update).eq('id', req.user.id)
      .select('notification_prefs, email_notifications_enabled').single();
    if (error) throw error;
    res.json({
      email_master: saved.email_notifications_enabled !== false,
      push_master: saved.notification_prefs?.push_master !== false,
      categories: describePrefs(saved.notification_prefs),
    });
  } catch (error) {
    console.error('Notification prefs save error:', error.message);
    res.status(500).json({ error: 'Could not save notification settings.' });
  }
});

// =============================================================================
// DELETE PROFILE
// =============================================================================
const DELETION_BLOCKED_MESSAGES = {
  wallet_balance: {
    en: 'Withdraw your wallet balance before deleting your account, or contact hello@lifekithub.com.',
    ka: 'ანგარიშის წაშლამდე გაიტანეთ საფულის ნაშთი ან დაგვიკავშირდით: hello@lifekithub.com.',
    ru: 'Перед удалением аккаунта выведите средства из кошелька или напишите на hello@lifekithub.com.',
  },
  open_booking: {
    en: 'Finish or cancel your open bookings before deleting your account.',
    ka: 'ანგარიშის წაშლამდე დაასრულეთ ან გააუქმეთ აქტიური ჯავშნები.',
    ru: 'Перед удалением аккаунта завершите или отмените активные бронирования.',
  },
  open_dispute: {
    en: 'You have an open dispute. Please wait for it to be resolved before deleting your account.',
    ka: 'თქვენ გაქვთ ღია დავა. ანგარიშის წაშლამდე დაელოდეთ მის გადაწყვეტას.',
    ru: 'У вас есть открытый спор. Дождитесь его решения, прежде чем удалять аккаунт.',
  },
};

router.delete('/profile', authenticateToken, async (req, res) => {
  const userId = req.user.id;

  try {
    const blocker = await getDeletionBlocker(userId);
    if (blocker) {
      return res.status(409).json({
        error: DELETION_BLOCKED_MESSAGES[blocker][getLang(req)],
        code: blocker,
      });
    }

    await deleteAccount(userId);

    res.status(200).json({ message: 'Account deleted successfully' });
  } catch (error) {
    console.error('Account deletion failed:', error.message);
    res.status(500).json({ error: 'Internal server error deleting account.' });
  }
});

// =============================================================================
// 3. GET NOTIFICATIONS (Merged & Fixed)
// =============================================================================
router.get('/notifications', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  try {
    const { data: notifications, error } = await supabaseAdmin // FIXED: Use Admin
      .from('notifications')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false });

    if (error) throw error;
    res.status(200).json({ notifications: notifications });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =============================================================================
// 4. MARK NOTIFICATION AS READ
// =============================================================================
router.put('/notifications/:notificationId/read', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  const { notificationId } = req.params;

  try {
    const { data, error } = await supabaseAdmin // Changed to Admin to be safe
      .from('notifications')
      .update({ is_read: true })
      .eq('id', notificationId)
      .eq('user_id', userId)
      .select()
      .single();

    if (error) {
      if (error.code === 'PGRST116') {
        return res.status(404).json({ error: 'Notification not found.' });
      }
      return res.status(500).json({ error: error.message });
    }

    res.status(200).json({
      message: 'Notification marked as read successfully!',
      notification: data,
    });

  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =============================================================================
// 5. ONBOARD PROVIDER
// =============================================================================
router.put('/onboard-provider', authenticateToken, async (req, res) => {
  const userId = req.user.id;

  try {
    // Use supabaseAdmin to ensure we can write to the protected role/status fields
    const { data, error } = await supabaseAdmin
      .from('profiles')
      .update({ is_service_provider: true })
      .eq('id', userId)
      .select()
      .single();

    if (error) {
      console.error('Supabase onboarding error:', error.message);
      return res.status(500).json({ error: 'Failed to update provider status.' });
    }

    res.status(200).json({
      message: 'Account successfully upgraded to Service Provider!',
      profile: data,
    });

  } catch (error) {
    console.error('Unexpected onboarding error:', error.message);
    res.status(500).json({ error: 'Internal server error during provider onboarding.' });
  }
});


// GET /users/schedule/:providerId
// Fetch the weekly schedule for a specific provider
router.get('/schedule/:providerId', async (req, res) => {
  const { providerId } = req.params;

  try {
    const { data, error } = await supabaseAdmin
      .from('provider_schedules')
      .select('*')
      .eq('provider_id', providerId);

    if (error) throw error;

    res.status(200).json({ schedule: data || [] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =============================================================================
// 6. GET COUNTS (Merged & Fixed)
// =============================================================================
router.get('/counts', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  try {
    // 1. Notification Count
    const { count: notifCount, error: notifError } = await supabaseAdmin // FIXED: Use Admin
      .from('notifications')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('is_read', false);

    if (notifError) throw notifError;

    // 2. Chat Count
    // First, find active bookings I'm involved in
    const { data: myBookings } = await supabaseAdmin // FIXED: Use Admin
        .from('bookings')
        .select('id')
        .or(`client_id.eq.${userId},provider_id.eq.${userId}`)
        .not('status', 'in', '("completed","cancelled")'); 
    
    const bookingIds = myBookings ? myBookings.map(b => b.id) :[];

    let chatCount = 0;
    if (bookingIds.length > 0) {
        const { count, error: chatError } = await supabaseAdmin // FIXED: Use Admin
            .from('messages')
            .select('*', { count: 'exact', head: true })
            .in('booking_id', bookingIds)
            .neq('sender_id', userId)
            .eq('is_read', false);
        
        if (!chatError) chatCount = count;
    }

    const { count: activeBookingsCount, error: activeBookingsError } =
        await supabaseAdmin
          .from('bookings')
          .select('*', { count: 'exact', head: true })
          .or(`client_id.eq.${userId},provider_id.eq.${userId}`)
          .in('status', [
            BOOKING_STATUS.REQUESTED,
            BOOKING_STATUS.BOOKED,
            BOOKING_STATUS.AWAITING_CONFIRMATION,
          ]);

    if (activeBookingsError) throw activeBookingsError;

    // ── Lazy ghosted-escrow auto-release (48-hour rule) ───────────────────
    // Awaited (errors are caught inside): on Vercel, work left running after
    // the response is frozen, so a fire-and-forget release never happened.
    await (async () => {
      try {
        const { auto_complete_hours } = await getSettings();
        const now    = new Date();
        const cutoff = new Date(now.getTime() - auto_complete_hours * 60 * 60 * 1000);

        // The brief's rule: 48h after the booking time, with no confirmation
        // and no dispute, the booking completes itself.
        const { data: ghostedBookings } = await supabaseAdmin
          .from('bookings')
          .select('id, client_id, provider_id, total_price, payment_method, services(title)')
          .or(`client_id.eq.${userId},provider_id.eq.${userId}`)
          .eq('status', BOOKING_STATUS.AWAITING_CONFIRMATION)
          .lte('scheduled_time', cutoff.toISOString());

        if (!ghostedBookings || ghostedBookings.length === 0) return;

        for (const booking of ghostedBookings) {
          try {
            const serviceTitle = booking.services?.title || 'Service';

            // 1. Mark booking as completed — conditionally, so two requests
            // arriving together can't both release (and double-pay) it.
            const { data: released } = await supabaseAdmin
              .from('bookings')
              .update({ status: BOOKING_STATUS.COMPLETED, completed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
              .eq('id', booking.id)
              .eq('status', BOOKING_STATUS.AWAITING_CONFIRMATION)
              .select('id')
              .maybeSingle();
            if (!released) continue;
            // Card bookings: take the held money now (the daily cron retries failures).
            await captureDueCardBookings({ bookingId: booking.id }).catch((e) => console.error('[flitt] capture', booking.id, e.message));

            // 2. Transfer funds to provider's wallet — only when the client's
            // money was held in the app (direct bookings were paid outside).
            const paidOut = heldInApp(booking);
            if (paidOut) {
              const { data: providerWallet } = await supabaseAdmin
                .from('wallets')
                .select('id, balance')
                .eq('user_id', booking.provider_id)
                .single();

              if (providerWallet) {
                // Same commission as a normal completion (bookingRoutes).
                const { data: providerProfile } = await supabaseAdmin
                  .from('profiles')
                  .select('trial_end_date')
                  .eq('id', booking.provider_id)
                  .maybeSingle();
                const isTrialActive = providerProfile?.trial_end_date &&
                  new Date(providerProfile.trial_end_date) > new Date();
                const commissionRate = isTrialActive ? 0.03 : 0.08;
                const earnings = parseFloat(
                  (parseFloat(booking.total_price) * (1 - commissionRate)).toFixed(2),
                );
                const newBalance = parseFloat(providerWallet.balance) + earnings;
                await supabaseAdmin
                  .from('wallets')
                  .update({ balance: newBalance })
                  .eq('id', providerWallet.id);

                await supabaseAdmin.from('transactions').insert({
                  wallet_id: providerWallet.id,
                  type: 'earning',
                  amount: earnings,
                  status: 'success',
                  description: `Auto-released funds for Booking #${booking.id} (client inactive 48h, commission ${commissionRate * 100}%)`,
                });
              }
            }

            // 3. Notify both parties
            await supabaseAdmin.from('notifications').insert([
              {
                user_id: booking.provider_id,
                title: paidOut ? 'Funds Auto-Released 💰' : 'Booking Auto-Completed',
                message: paidOut
                  ? `Your funds for "${serviceTitle}" were automatically released. The client did not respond within 48 hours.`
                  : `"${serviceTitle}" was automatically marked as completed. The client did not respond within 48 hours.`,
                type: 'auto_release',
                reference_id: booking.id,
                is_read: false,
              },
              {
                user_id: booking.client_id,
                title: 'Booking Auto-Completed',
                message: `Your booking for "${serviceTitle}" was automatically marked as completed. The provider confirmed 48+ hours ago.`,
                type: 'auto_release',
                reference_id: booking.id,
                is_read: false,
              },
            ]);
          } catch (singleErr) {
            console.error(
              `Auto-release failed for booking ${booking.id}:`,
              singleErr.message
            );
          }
        }
      } catch (escrowErr) {
        console.error('Ghosted escrow check error:', escrowErr.message);
      }
    })();
    // ── End ghosted-escrow auto-release ───────────────────────────────────

    // ── Lazy proactive reminders ───────────────────────────────────────────
    // Awaited for the same reason; failures are caught inside and never block.
    await (async () => {
      try {
        const now = new Date();
        const h2  = new Date(now.getTime() + 2  * 60 * 60 * 1000);
        const h24 = new Date(now.getTime() + 24 * 60 * 60 * 1000);
        const h48 = new Date(now.getTime() + 48 * 60 * 60 * 1000);

        // Fetch all confirmed bookings for this user in the 0-48 h window.
        const { data: upcomingBookings } = await supabaseAdmin
          .from('bookings')
          .select('id, scheduled_time, client_id, provider_id, services(title)')
          .or(`client_id.eq.${userId},provider_id.eq.${userId}`)
          .eq('status', BOOKING_STATUS.BOOKED)
          .gte('scheduled_time', now.toISOString())
          .lte('scheduled_time', h48.toISOString());

        if (!upcomingBookings || upcomingBookings.length === 0) return;

        // Determine which reminder type each booking needs.
        const candidates = upcomingBookings.map((b) => {
          const t = new Date(b.scheduled_time);
          let type;
          if (t <= h2)        type = 'reminder_2h';
          else if (t <= h24)  type = 'reminder_24h';
          else                type = 'reminder_48h';

          const labels = {
            reminder_2h:  'Service in less than 2 hours!',
            reminder_24h: 'Service reminder: Tomorrow',
            reminder_48h: 'Upcoming service in 2 days',
          };
          return { booking: b, type, message: labels[type] };
        });

        // Check which (booking_id, type) combos already have a notification.
        const bookingIds  = candidates.map(c => c.booking.id);
        const reminderTypes = ['reminder_2h', 'reminder_24h', 'reminder_48h'];

        const { data: existing } = await supabaseAdmin
          .from('notifications')
          .select('reference_id, type')
          .in('reference_id', bookingIds)
          .in('type', reminderTypes)
          .eq('user_id', userId);

        const sentKeys = new Set(
          (existing || []).map(n => `${n.reference_id}:${n.type}`)
        );

        const toInsert = candidates
          .filter(c => !sentKeys.has(`${c.booking.id}:${c.type}`))
          .map(c => ({
            user_id:      userId,
            title:        c.type === 'reminder_2h'
                            ? '⏰ Service Starting Soon!'
                            : c.type === 'reminder_24h'
                              ? '📅 Service Tomorrow'
                              : '🗓️ Upcoming Service',
            message:      `${c.message}: "${c.booking.services?.title || 'Service'}"`,
            type:         c.type,
            reference_id: c.booking.id,
            is_read:      false,
          }));

        if (toInsert.length > 0) {
          await supabaseAdmin.from('notifications').insert(toInsert);
        }
      } catch (reminderErr) {
        console.error('Reminder nudge error:', reminderErr.message);
      }
    })();
    // ── End lazy reminders ─────────────────────────────────────────────────

    res.status(200).json({
      notifications: notifCount || 0,
      chats: chatCount || 0,
      active_bookings: activeBookingsCount || 0,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// PUT /users/notifications/read-all - Mark ALL as read
router.put('/notifications/read-all', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  try {
    const { error } = await supabaseAdmin
      .from('notifications')
      .update({ is_read: true })
      .eq('user_id', userId)
      .eq('is_read', false); // Only update unread ones

    if (error) throw error;
    res.status(200).json({ message: 'All marked as read' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// DELETE /users/notifications/:id - Delete a notification
router.delete('/notifications/:id', authenticateToken, async (req, res) => {
  const { id } = req.params;
  const userId = req.user.id;

  try {
    const { error } = await supabaseAdmin
      .from('notifications')
      .delete()
      .eq('id', id)
      .eq('user_id', userId); // Security check

    if (error) throw error;
    res.status(200).json({ message: 'Deleted' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


// GET /users/provider-stats - Dashboard Analytics
router.get('/provider-stats', authenticateToken, async (req, res) => {
  const userId = req.user.id;

  try {
    // 1. Get All Completed Bookings
    const { data: bookings, error } = await supabase
      .from('bookings')
      .select('total_price, created_at')
      .eq('provider_id', userId)
      .eq('status', 'completed');

    if (error) throw error;

    // 2. Calculate Totals
    let totalEarnings = 0;
    let completedJobs = bookings.length;
    
    // 3. Prepare Chart Data (Last 7 Days)
    const chartData = Array(7).fill(0); // [0, 0, 0, 0, 0, 0, 0]
    const today = new Date();
    
    bookings.forEach(b => {
      totalEarnings += parseFloat(b.total_price);

      // Check if booking was in the last 7 days
      const bookingDate = new Date(b.created_at);
      const diffTime = Math.abs(today - bookingDate);
      const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24)); 

      if (diffDays <= 7) {
        // Map to array index (7 days ago = index 0, Today = index 6)
        const index = 7 - diffDays; 
        if (index >= 0) chartData[index] += parseFloat(b.total_price);
      }
    });

    // 4. Get Review Stats
    const { data: reviews } = await supabase
      .from('reviews')
      .select('rating')
      .eq('provider_id', userId);
      
    const reviewCount = reviews.length;
    const avgRating = reviewCount > 0 
        ? (reviews.reduce((a, b) => a + b.rating, 0) / reviewCount).toFixed(1) 
        : "0.0";

    // 5. Get Trial Info
    const { data: providerProfile } = await supabase
      .from('profiles')
      .select('trial_end_date')
      .eq('id', userId)
      .single();

    const trialEndDate = providerProfile?.trial_end_date || null;
    const isTrialActive = trialEndDate ? new Date(trialEndDate) > new Date() : false;
    const trialDaysLeft = isTrialActive
      ? Math.ceil((new Date(trialEndDate) - new Date()) / (1000 * 60 * 60 * 24))
      : 0;

    res.json({
      totalEarnings,
      completedJobs,
      avgRating,
      reviewCount,
      chartData, // e.g., [50, 0, 120, 30, 0, 200, 0]
      trialEndDate,
      isTrialActive,
      trialDaysLeft,
    });

  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


// =============================================================================
// BLOCK / UNBLOCK USERS (App Store Guideline 1.2)
// =============================================================================
router.post('/blocks/:id', authenticateToken, async (req, res) => {
  const blockerId = req.user.id;
  const blockedId = req.params.id;
  if (blockedId === blockerId) return res.status(400).json({ error: 'You cannot block yourself.' });
  try {
    const { error } = await supabaseAdmin
      .from('user_blocks')
      .upsert({ blocker_id: blockerId, blocked_id: blockedId }, { onConflict: 'blocker_id,blocked_id' });
    if (error) throw error;
    res.json({ message: 'User blocked.' });
  } catch (error) {
    console.error('Block user error:', error.message);
    res.status(500).json({ error: 'Failed to block user.' });
  }
});

router.get('/blocks', authenticateToken, async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('user_blocks')
      .select('blocked_id, created_at, profile:profiles!user_blocks_blocked_id_fkey(id, full_name, username, profile_picture_url)')
      .eq('blocker_id', req.user.id)
      .order('created_at', { ascending: false });
    if (error) throw error;
    res.json((data || []).map((b) => ({
      id: b.blocked_id,
      blocked_at: b.created_at,
      full_name: b.profile?.full_name || null,
      username: b.profile?.username || null,
      profile_picture_url: b.profile?.profile_picture_url || null,
    })));
  } catch (error) {
    console.error('List blocks error:', error.message);
    res.status(500).json({ error: 'Failed to load blocked users.' });
  }
});

router.delete('/blocks/:id', authenticateToken, async (req, res) => {
  try {
    const { error } = await supabaseAdmin
      .from('user_blocks')
      .delete()
      .eq('blocker_id', req.user.id)
      .eq('blocked_id', req.params.id);
    if (error) throw error;
    res.json({ message: 'User unblocked.' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to unblock user.' });
  }
});

module.exports = router;
