// src/services/payouts.js — brief task 11 (payouts) and the certificate
// part of task 6. Called by the daily crons in cronRoutes.js.
//
// Payouts: Flitt pays every captured card payment into Rosclan's TBC account.
// Each business morning this collects the bookings completed before today
// whose card payment was captured and that have no payout yet, groups them per
// provider and writes one payout batch. Grace downloads the batch as a bulk
// transfer file (plan B) and marks it sent, which marks the bookings Paid out.
// Plan A (a TBC transfer API) or Flitt split payments would replace only
// sendBatch(); the calculation stays the same.
const { supabaseAdmin } = require('../config/supabase');
const { getSettings } = require('../config/settings');
const { BOOKING_STATUS } = require('../config/bookingStatus');
const { notifyUser } = require('./notificationService');
const { commissionPercentFor } = require('../config/plans');
const {
  payoutLine, round2, tbilisiDayStart, tbilisiDate, isBusinessDay, certificateState,
} = require('./compliance');

// Only money that actually reached Rosclan through Flitt is paid out.
const PAID_OUT_METHODS = ['card'];

async function buildDailyPayouts(now = new Date(), { force = false } = {}) {
  if (!force && !isBusinessDay(now)) return { skipped: 'weekend' };
  const payoutDate = tbilisiDate(now);
  const { data: existing } = await supabaseAdmin.from('payout_batches').select('id, status')
    .eq('payout_date', payoutDate).maybeSingle();
  if (existing) return { batch_id: existing.id, already_built: true };

  const settings = await getSettings();
  const cutoff = tbilisiDayStart(now).toISOString();
  const { data: bookings, error } = await supabaseAdmin.from('bookings')
    .select('id, provider_id, status, service_price, total_price, service_fee, total_amount, captured_amount, payment_method, completed_at, cancelled_at')
    .in('status', [BOOKING_STATUS.COMPLETED, BOOKING_STATUS.LATE_CANCELLED])
    .in('payment_method', PAID_OUT_METHODS)
    // Only money Flitt actually took (a hold is not money yet).
    .in('payment_status', ['captured', 'partially_captured'])
    .is('payout_id', null)
    .limit(2000);
  if (error) throw error;

  // Completed (or late-cancelled, which the provider is paid for) before today.
  const due = (bookings || []).filter((b) => {
    const at = b.status === BOOKING_STATUS.LATE_CANCELLED ? b.cancelled_at : b.completed_at;
    return at && at < cutoff && Number(b.captured_amount ?? b.total_amount) > 0;
  });
  if (!due.length) return { payout_date: payoutDate, payouts: 0, total: 0 };

  // Commission: the launch rate for each Helper's first N days, then the
  // after-launch rate (config/plans.js commissionPercentFor).
  const dueProviderIds = [...new Set(due.map((b) => b.provider_id))];
  const { data: commissionProfiles } = await supabaseAdmin.from('profiles')
    .select('id, created_at, provider_submitted_at, provider_reviewed_at').in('id', dueProviderIds);
  const commissionProfileOf = new Map((commissionProfiles || []).map((p) => [p.id, p]));

  const byProvider = new Map();
  for (const b of due) {
    const at = b.status === BOOKING_STATUS.LATE_CANCELLED ? b.cancelled_at : b.completed_at;
    const percent = commissionPercentFor(commissionProfileOf.get(b.provider_id), at, settings);
    const line = payoutLine(b, percent);
    const agg = byProvider.get(b.provider_id) || { amount: 0, commission: 0, booking_ids: [] };
    agg.amount = round2(agg.amount + line.amount);
    agg.commission = round2(agg.commission + line.commission);
    agg.booking_ids.push(b.id);
    byProvider.set(b.provider_id, agg);
  }

  const providerIds = [...byProvider.keys()];
  const [{ data: accounts }, { data: profiles }] = await Promise.all([
    supabaseAdmin.from('payout_accounts').select('user_id, holder_name, iban, status').in('user_id', providerIds),
    supabaseAdmin.from('profiles').select('id, provider_suspended_at').in('id', providerIds),
  ]);
  const accountOf = new Map((accounts || []).map((a) => [a.user_id, a]));
  const suspended = new Set((profiles || []).filter((p) => p.provider_suspended_at).map((p) => p.id));

  const total = round2([...byProvider.values()].reduce((s, p) => s + p.amount, 0));
  const { data: batch, error: bErr } = await supabaseAdmin.from('payout_batches')
    .insert({ payout_date: payoutDate, total_amount: total }).select().single();
  if (bErr) {
    if (bErr.code === '23505') return { payout_date: payoutDate, already_built: true }; // a parallel run won
    throw bErr;
  }

  let ready = 0;
  let held = 0;
  for (const [providerId, agg] of byProvider) {
    const account = accountOf.get(providerId);
    let holdReason = null;
    if (!account) holdReason = 'no_payout_account';
    else if (account.status !== 'approved') holdReason = 'payout_account_not_approved';
    else if (suspended.has(providerId)) holdReason = 'provider_suspended';
    const { data: payout, error: pErr } = await supabaseAdmin.from('payouts').insert({
      batch_id: batch.id,
      provider_id: providerId,
      amount: agg.amount,
      commission: agg.commission,
      holder_name: account?.holder_name || null,
      iban: account?.iban || null,
      booking_ids: agg.booking_ids,
      status: holdReason ? 'held' : 'ready',
      hold_reason: holdReason,
    }).select('id').single();
    if (pErr) throw pErr;
    await supabaseAdmin.from('bookings').update({ payout_id: payout.id }).in('id', agg.booking_ids);
    if (holdReason) held += 1; else ready += 1;
  }
  return { payout_date: payoutDate, batch_id: batch.id, payouts: ready + held, ready, held, total };
}

/**
 * Plan B: Grace uploaded the bulk file to TBC and approved it. Marks ready
 * payouts sent and their bookings Paid out, and tells each provider.
 */
async function markBatchSent(batchId, adminId) {
  const { data: payouts, error } = await supabaseAdmin.from('payouts')
    .select('id, provider_id, amount, booking_ids').eq('batch_id', batchId).eq('status', 'ready');
  if (error) throw error;
  const sentAt = new Date().toISOString();
  for (const p of payouts || []) {
    await supabaseAdmin.from('payouts').update({ status: 'sent', sent_at: sentAt }).eq('id', p.id);
    await supabaseAdmin.from('bookings').update({ status: BOOKING_STATUS.PAID_OUT }).in('id', p.booking_ids || []);
    await notifyUser({
      userId: p.provider_id,
      title: 'Payout sent',
      message: `${Number(p.amount).toFixed(2)} GEL is on its way to your bank account.`,
      type: 'payout',
      referenceId: p.id,
    }).catch(() => {});
  }
  const { data: stillHeld } = await supabaseAdmin.from('payouts').select('id', { count: 'exact' })
    .eq('batch_id', batchId).eq('status', 'held');
  await supabaseAdmin.from('payout_batches')
    .update({ status: stillHeld?.length ? 'ready' : 'sent', sent_at: sentAt, sent_by: adminId })
    .eq('id', batchId);
  return { sent: (payouts || []).length, still_held: stillHeld?.length || 0 };
}

/** A held payout whose account is now approved moves back to ready. */
async function releaseHeldPayouts(providerId) {
  const { data: account } = await supabaseAdmin.from('payout_accounts')
    .select('holder_name, iban, status').eq('user_id', providerId).maybeSingle();
  if (account?.status !== 'approved') return 0;
  const { data } = await supabaseAdmin.from('payouts')
    .update({ status: 'ready', hold_reason: null, holder_name: account.holder_name, iban: account.iban })
    .eq('provider_id', providerId).eq('status', 'held')
    .in('hold_reason', ['no_payout_account', 'payout_account_not_approved'])
    .select('id');
  return data?.length || 0;
}

/**
 * Criminal record certificates: remind once inside the reminder window, and
 * on expiry hide the provider's listings until a new certificate is approved.
 */
async function runCertificateChecks(now = new Date()) {
  const settings = await getSettings();
  const { data: certs, error } = await supabaseAdmin.from('provider_documents')
    .select('id, user_id, expires_on, reminder_sent_at, status')
    .eq('kind', 'criminal_record').in('status', ['pending', 'approved']);
  if (error) throw error;
  const result = { reminded: 0, expired: 0, hidden_listings: 0 };
  for (const c of certs || []) {
    const state = certificateState(c.expires_on, now, settings);
    if (state === 'expiring' && !c.reminder_sent_at) {
      await notifyUser({
        userId: c.user_id,
        title: 'Renew your certificate',
        message: `Your certificate of no criminal record expires on ${c.expires_on}. Upload a new one before then to keep your listings visible.`,
        type: 'certificate_reminder',
        referenceId: c.id,
      }).catch(() => {});
      await supabaseAdmin.from('provider_documents').update({ reminder_sent_at: now.toISOString() }).eq('id', c.id);
      result.reminded += 1;
    } else if (state === 'expired') {
      result.expired += 1;
      const { data: hidden } = await supabaseAdmin.from('services')
        .update({ status: 'hidden', hidden_reason: 'certificate_expired' })
        .eq('provider_id', c.user_id).eq('status', 'active')
        .select('id');
      if (hidden?.length) {
        result.hidden_listings += hidden.length;
        await notifyUser({
          userId: c.user_id,
          title: 'Listings hidden',
          message: 'Your certificate of no criminal record has expired, so your listings are hidden. Upload a new certificate to show them again.',
          type: 'certificate_expired',
          referenceId: c.id,
        }).catch(() => {});
      }
    }
  }
  return result;
}

/** After Grace approves a new certificate, show listings hidden for expiry again. */
async function restoreCertificateListings(userId) {
  const { data } = await supabaseAdmin.from('services')
    .update({ status: 'active', hidden_reason: null })
    .eq('provider_id', userId).eq('status', 'hidden').eq('hidden_reason', 'certificate_expired')
    .select('id');
  return data?.length || 0;
}

module.exports = {
  buildDailyPayouts, markBatchSent, releaseHeldPayouts,
  runCertificateChecks, restoreCertificateListings, PAID_OUT_METHODS,
};
