// src/services/swapLifecycle.js
//
// Moves Skill Swaps along when nobody taps anything:
//   pending  → expired   (no answer in time, or the proposed time passed)
//   accepted → completed / partial / cancelled  (from its two sessions)
// and sends one "offer expires soon" reminder. Used lazily when a list is
// loaded and by the daily cron, so both people always see the same state.
// Every move is conditional on the old status, so two runs can't both act
// (and nobody is notified twice).

const { supabaseAdmin } = require('../config/supabase');
const { notifyUser } = require('./notificationService');
const { t, getUserLang } = require('../utils/translate');
const { isExpired, swapOutcome, turnOf } = require('./swaps');

const HOUR = 3600 * 1000;

const SYNC_SELECT = `
  *,
  proposer_service:services!proposer_service_id ( id, title ),
  target_service:services!target_service_id ( id, title ),
  booking:bookings!booking_id ( id, status, scheduled_time ),
  reverse_booking:bookings!reverse_booking_id ( id, status, scheduled_time )
`;

async function langOf(userId) {
  const { data } = await supabaseAdmin.from('profiles').select('language').eq('id', userId).maybeSingle();
  return getUserLang(data);
}

async function tell(userId, key, vars, type, swapId) {
  if (!userId) return;
  try {
    const lang = await langOf(userId);
    await notifyUser({
      userId,
      title: t(`notifications.${key}.title`, lang, vars),
      message: t(`notifications.${key}.message`, lang, vars),
      type,
      referenceId: swapId,
    });
  } catch (e) {
    console.warn('swap notice not sent:', e.message);
  }
}

async function logEvent(swapId, kind, note = null) {
  const { error } = await supabaseAdmin.from('swap_events')
    .insert({ swap_id: swapId, actor_id: null, kind, note });
  if (error) console.warn('swap event not saved:', error.message);
}

const serviceName = (s) => s?.target_service?.title || s?.proposer_service?.title || s?.target_category_name || 'Skill Swap';

/**
 * Bring these swaps up to date and return them with their new status.
 * Rows need booking / reverse_booking joined for the accepted → end moves.
 */
async function syncSwaps(rows, { now = new Date(), settings = {} } = {}) {
  const out = [];
  for (const swap of rows || []) {
    let next = null;
    if (isExpired(swap, now, settings)) next = 'expired';
    else if (swap.status === 'accepted') next = swapOutcome(swap, now);

    if (!next) { out.push(swap); continue; }

    const stamp = now.toISOString();
    const patch = { status: next, turn_user_id: null, updated_at: stamp };
    if (next === 'completed' || next === 'partial') patch.completed_at = stamp;
    let { data: moved, error } = await supabaseAdmin.from('swap_requests')
      .update(patch).eq('id', swap.id).eq('status', swap.status).select('id').maybeSingle();
    if (error && next === 'partial') {
      // Before migration 20261223 'partial' isn't allowed: count it as completed.
      ({ data: moved } = await supabaseAdmin.from('swap_requests')
        .update({ ...patch, status: 'completed' }).eq('id', swap.id).eq('status', swap.status).select('id').maybeSingle());
      next = 'completed';
    }
    if (!moved) { out.push(swap); continue; }

    await logEvent(swap.id, next);
    const vars = { service: serviceName(swap) };
    if (next === 'expired') {
      await tell(swap.proposer_id, 'swapExpired', vars, 'swap_expired', swap.id);
      await tell(swap.target_user_id, 'swapExpired', vars, 'swap_expired', swap.id);
    } else if (next === 'completed') {
      await tell(swap.proposer_id, 'swapCompleted', vars, 'swap_completed', swap.id);
      await tell(swap.target_user_id, 'swapCompleted', vars, 'swap_completed', swap.id);
    } else if (next === 'partial') {
      await tell(swap.proposer_id, 'swapPartial', vars, 'swap_update', swap.id);
      await tell(swap.target_user_id, 'swapPartial', vars, 'swap_update', swap.id);
    }
    out.push({ ...swap, status: next, turn_user_id: null });
  }
  return out;
}

/**
 * Remind whoever has to answer a pending offer, once, when less than
 * `hoursLeft` remain before it expires.
 */
async function remindExpiringOffers({ now = new Date(), hoursLeft = 24 } = {}) {
  const until = new Date(now.getTime() + hoursLeft * HOUR).toISOString();
  const { data: rows, error } = await supabaseAdmin.from('swap_requests')
    .select(SYNC_SELECT)
    .eq('status', 'pending')
    .is('expiry_reminded_at', null)
    .gt('expires_at', now.toISOString())
    .lte('expires_at', until)
    .limit(500);
  if (error) return { error: error.message };
  let sent = 0;
  for (const swap of rows || []) {
    const { data: claimed } = await supabaseAdmin.from('swap_requests')
      .update({ expiry_reminded_at: now.toISOString() })
      .eq('id', swap.id).is('expiry_reminded_at', null).select('id').maybeSingle();
    if (!claimed) continue;
    const hours = Math.max(1, Math.round((Date.parse(swap.expires_at) - now.getTime()) / HOUR));
    await tell(turnOf(swap), 'swapExpiring', { service: serviceName(swap), hours }, 'swap_reminder', swap.id);
    sent++;
  }
  return { sent };
}

/** The daily pass: every open swap, then the reminders. */
async function runSwapCron({ now = new Date(), settings = {} } = {}) {
  const { data: rows, error } = await supabaseAdmin.from('swap_requests')
    .select(SYNC_SELECT)
    .in('status', ['pending', 'accepted'])
    .limit(1000);
  if (error) throw error;
  const synced = await syncSwaps(rows || [], { now, settings });
  const changed = synced.filter((s, i) => s.status !== rows[i].status);
  const count = (st) => changed.filter((s) => s.status === st).length;
  const reminders = await remindExpiringOffers({ now });
  return {
    checked: rows.length,
    expired: count('expired'),
    completed: count('completed'),
    partial: count('partial'),
    cancelled: count('cancelled'),
    reminders,
  };
}

module.exports = { syncSwaps, remindExpiringOffers, runSwapCron, SYNC_SELECT };
