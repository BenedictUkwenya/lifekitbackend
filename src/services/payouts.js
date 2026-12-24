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
const { notifyUser, notifyAdmins } = require('./notificationService');
const bank = require('./tbcBis');
const { commissionPercentFor } = require('../config/plans');
const {
  payoutLine, round2, tbilisiDayStart, tbilisiDate, isBusinessDay, certificateState,
} = require('./compliance');

// Paused (Dec 2026 brief): customers pay providers directly and Flitt only
// takes LifeKit's booking fee, so there is no provider money to pay out.
// Card bookings must never be paid out: their captured amount is our fee.
const PAID_OUT_METHODS = [];

async function buildDailyPayouts(now = new Date(), { force = false } = {}) {
  if (!force && !isBusinessDay(now)) return { skipped: 'weekend' };
  if (!PAID_OUT_METHODS.length) return { skipped: 'payouts_paused' };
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

  // Commission: one standard rate on every successful booking
  // (config/plans.js commissionPercentFor).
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

// ── Plan A: TBC BIS Transfers API ────────────────────────────────────────

const gelText = (n) => `${Number(n).toFixed(2)} GEL`;

/** A payout reached the provider: mark it and its bookings, tell the provider. */
async function markPayoutPaid(p, { sentAt = new Date().toISOString(), bankStatus = null } = {}) {
  await supabaseAdmin.from('payouts').update({
    status: 'sent', sent_at: sentAt, bank_status: bankStatus, bank_error: null,
  }).eq('id', p.id);
  await supabaseAdmin.from('bookings').update({ status: BOOKING_STATUS.PAID_OUT }).in('id', p.booking_ids || []);
  await notifyUser({
    userId: p.provider_id,
    title: 'Payout sent',
    message: `${gelText(p.amount)} has been sent to your bank account.`,
    type: 'payout',
    referenceId: p.id,
  }).catch(() => {});
}

/**
 * Send a batch's ready payouts to TBC as one bank batch, then tell admins to
 * approve it in TBC internet banking (push + email). Safe to call twice: the
 * external id makes TBC refuse a duplicate and we pick up the existing batch.
 */
async function submitBatchToBank(batchId) {
  if (!bank.isConfigured()) return { skipped: 'bank_not_configured' };
  const { data: batch, error } = await supabaseAdmin.from('payout_batches').select('*').eq('id', batchId).maybeSingle();
  if (error) throw error;
  if (!batch) throw Object.assign(new Error('Batch not found.'), { status: 404 });
  if (batch.bank_batch_id) return { already_submitted: true, bank_batch_id: batch.bank_batch_id };

  const { data: payouts, error: pErr } = await supabaseAdmin.from('payouts')
    .select('*').eq('batch_id', batchId).eq('status', 'ready').order('amount', { ascending: false });
  if (pErr) throw pErr;
  const ready = (payouts || []).filter((p) => p.iban && p.holder_name && Number(p.amount) > 0);
  if (!ready.length) return { submitted: 0 };
  if (ready.length > bank.MAX_BATCH) throw new Error(`More than ${bank.MAX_BATCH} payouts in one day; split needed.`);

  const description = `LifeKit payout ${batch.payout_date}`;
  const externalId = batch.bank_external_id || `lifekit-${batch.payout_date}-${String(batch.id).slice(0, 8)}`;
  const orders = ready.map((p, i) => bank.batchOrder(p, i + 1, description));
  // Remember the external id first, so a crash after TBC accepted can be recovered.
  await supabaseAdmin.from('payout_batches').update({ bank_external_id: externalId }).eq('id', batchId);

  let result;
  try {
    result = await bank.createBatch({ externalId, name: description, orders });
  } catch (err) {
    await supabaseAdmin.from('payout_batches').update({ bank_error: err.message.slice(0, 500) }).eq('id', batchId);
    await notifyAdmins({
      type: 'admin_payout_batch',
      title: 'Payout batch not sent to TBC',
      message: `${ready.length} payouts (${gelText(batch.total_amount)}) could not be sent: ${err.message}`,
      referenceId: batchId,
    }).catch(() => {});
    throw err;
  }

  const now = new Date().toISOString();
  for (const [i, p] of ready.entries()) {
    await supabaseAdmin.from('payouts').update({ status: 'submitted', bank_position: i + 1 }).eq('id', p.id);
  }
  const total = ready.reduce((sum, p) => sum + Number(p.amount), 0);
  await supabaseAdmin.from('payout_batches').update({
    status: 'submitted', bank_batch_id: result.bankBatchId, bank_status: 'registered',
    bank_submitted_at: now, bank_error: null,
  }).eq('id', batchId);

  await notifyAdmins({
    type: 'admin_payout_batch',
    title: 'Payouts ready to approve in TBC',
    message: `Today's payout batch is in TBC Business Online: ${ready.length} provider${ready.length === 1 ? '' : 's'}, ${gelText(total)} in total. Please approve it in TBC internet banking.`,
    referenceId: batchId,
  }).catch(() => {});
  return { submitted: ready.length, total: round2(total), bank_batch_id: result.bankBatchId, duplicate: result.duplicate };
}

/**
 * Ask TBC how submitted batches (and retried single transfers) are doing.
 * Finished transfers become Paid out; failed ones are flagged for admins.
 */
async function checkBankPayouts() {
  if (!bank.isConfigured()) return { skipped: 'bank_not_configured' };
  const out = { batches: 0, paid: 0, failed: 0, pending: 0 };
  const { data: batches } = await supabaseAdmin.from('payout_batches')
    .select('*').eq('status', 'submitted').not('bank_batch_id', 'is', null).limit(30);

  for (const b of batches || []) {
    out.batches += 1;
    let st;
    try {
      st = await bank.batchStatus(b.bank_batch_id);
    } catch (err) {
      await supabaseAdmin.from('payout_batches').update({ bank_error: err.message.slice(0, 500), bank_checked_at: new Date().toISOString() }).eq('id', b.id);
      continue;
    }
    const { data: payouts } = await supabaseAdmin.from('payouts').select('*').eq('batch_id', b.id).eq('status', 'submitted');
    const byPos = new Map(st.transfers.map((t) => [t.position, t]));
    const newlyFailed = [];
    for (const p of payouts || []) {
      const t = byPos.get(p.bank_position);
      if (!t) continue;
      const outcome = bank.transferOutcome(t.status);
      if (outcome === 'sent') {
        await supabaseAdmin.from('payouts').update({ bank_transfer_id: t.transferId }).eq('id', p.id);
        await markPayoutPaid(p, { bankStatus: t.status });
        out.paid += 1;
      } else if (outcome === 'failed') {
        await supabaseAdmin.from('payouts').update({
          status: 'failed', bank_transfer_id: t.transferId, bank_status: t.status,
          bank_error: t.error || `TBC status: ${t.status}`, failed_at: new Date().toISOString(),
        }).eq('id', p.id);
        newlyFailed.push({ ...p, error: t.error || t.status });
        out.failed += 1;
      } else {
        await supabaseAdmin.from('payouts').update({ bank_transfer_id: t.transferId, bank_status: t.status }).eq('id', p.id);
        out.pending += 1;
      }
    }
    // The whole batch was cancelled/failed before any transfer ran.
    if (!st.transfers.length && ['failed', 'cancelled', 'error'].includes(st.status)) {
      for (const p of payouts || []) {
        await supabaseAdmin.from('payouts').update({
          status: 'failed', bank_status: st.status, bank_error: `Batch ${st.status} at TBC`, failed_at: new Date().toISOString(),
        }).eq('id', p.id);
        newlyFailed.push({ ...p, error: `batch ${st.status}` });
        out.failed += 1;
      }
    }
    const { data: left } = await supabaseAdmin.from('payouts').select('status').eq('batch_id', b.id);
    const stillOpen = (left || []).some((p) => p.status === 'submitted');
    const anyFailed = (left || []).some((p) => p.status === 'failed');
    const anyHeld = (left || []).some((p) => p.status === 'held' || p.status === 'ready');
    await supabaseAdmin.from('payout_batches').update({
      bank_status: st.status,
      bank_checked_at: new Date().toISOString(),
      bank_error: null,
      ...(stillOpen ? {} : {
        status: anyFailed ? (left.every((p) => p.status === 'failed') ? 'failed' : 'partly_failed') : (anyHeld ? 'ready' : 'sent'),
        sent_at: new Date().toISOString(),
      }),
    }).eq('id', b.id);

    if (newlyFailed.length) {
      await notifyAdmins({
        type: 'admin_payout_batch',
        title: `${newlyFailed.length} payout${newlyFailed.length === 1 ? '' : 's'} failed at TBC`,
        message: newlyFailed.slice(0, 3).map((p) => `${p.holder_name}: ${gelText(p.amount)} (${p.error})`).join('; ') +
          '. Check Payouts in the admin dashboard and retry.',
        referenceId: b.id,
      }).catch(() => {});
    }
  }

  // Failed payouts retried on their own as single transfers.
  const { data: singles } = await supabaseAdmin.from('payouts')
    .select('*').eq('status', 'submitted').is('bank_position', null).not('bank_transfer_id', 'is', null).limit(100);
  for (const p of singles || []) {
    try {
      const st = await bank.singleStatus(p.bank_transfer_id);
      const outcome = bank.transferOutcome(st.status);
      if (outcome === 'sent') { await markPayoutPaid(p, { bankStatus: st.status }); out.paid += 1; }
      else if (outcome === 'failed') {
        await supabaseAdmin.from('payouts').update({
          status: 'failed', bank_status: st.status, bank_error: st.error || st.status, failed_at: new Date().toISOString(),
        }).eq('id', p.id);
        out.failed += 1;
      } else {
        await supabaseAdmin.from('payouts').update({ bank_status: st.status }).eq('id', p.id);
        out.pending += 1;
      }
    } catch { /* try again next check */ }
  }
  out.confirmed = await confirmWithStatement().catch(() => 0);
  return out;
}

/**
 * Accounts API: find each recently paid payout's debit in our account
 * statement (same IBAN and amount) and store the movement id, so the admin
 * sees the money really left the account.
 */
async function confirmWithStatement(now = new Date()) {
  const since = new Date(now.getTime() - 10 * 864e5).toISOString();
  const { data: paid } = await supabaseAdmin.from('payouts')
    .select('id, iban, amount, sent_at').eq('status', 'sent').is('bank_movement_id', null)
    .not('bank_status', 'is', null).gte('sent_at', since).limit(1000);
  if (!paid?.length) return 0;
  const from = paid.map((p) => p.sent_at).sort()[0].slice(0, 10);
  const rows = await bank.movements({ from: tbilisiDate(new Date(new Date(from).getTime() - 864e5)), to: tbilisiDate(now) });
  const debits = rows.filter((m) => m.isDebit);
  const used = new Set();
  let confirmed = 0;
  for (const p of paid) {
    const iban = String(p.iban || '').replace(/\s/g, '').toUpperCase();
    const m = debits.find((d) => !used.has(d.movementId) &&
      String(d.partnerAccountInfo?.accountIban || '').replace(/\s/g, '').toUpperCase() === iban &&
      Math.abs(Math.abs(Number(d.amount)) - Number(p.amount)) < 0.005);
    if (!m) continue;
    used.add(m.movementId);
    await supabaseAdmin.from('payouts').update({ bank_movement_id: String(m.movementId) }).eq('id', p.id);
    confirmed += 1;
  }
  return confirmed;
}

/** Send one failed payout again, on its own, with the provider's current account. */
async function retryPayout(payoutId) {
  if (!bank.isConfigured()) throw Object.assign(new Error('TBC is not connected.'), { status: 400 });
  const { data: p } = await supabaseAdmin.from('payouts').select('*').eq('id', payoutId).maybeSingle();
  if (!p) throw Object.assign(new Error('Payout not found.'), { status: 404 });
  if (p.status !== 'failed') throw Object.assign(new Error('Only failed payouts can be retried.'), { status: 400 });
  // The provider may have fixed their bank details since.
  const { data: account } = await supabaseAdmin.from('payout_accounts')
    .select('holder_name, iban, status').eq('user_id', p.provider_id).maybeSingle();
  if (account?.status !== 'approved') {
    throw Object.assign(new Error('The provider has no approved bank account.'), { status: 400 });
  }
  const attempt = (p.retry_count || 0) + 1;
  const payout = { ...p, holder_name: account.holder_name, iban: account.iban };
  const { transferId } = await bank.createSingle({
    externalId: `lifekit-payout-${p.id}-r${attempt}`,
    payout,
    description: 'LifeKit payout (retry)',
  });
  await supabaseAdmin.from('payouts').update({
    status: 'submitted', holder_name: account.holder_name, iban: account.iban,
    bank_position: null, bank_transfer_id: transferId, bank_status: 'registered',
    bank_error: null, retry_count: attempt, failed_at: null,
  }).eq('id', p.id);
  return { ok: true, transfer_id: transferId, attempt };
}

module.exports = {
  submitBatchToBank,
  checkBankPayouts,
  confirmWithStatement,
  retryPayout,
  markPayoutPaid,
  buildDailyPayouts, markBatchSent, releaseHeldPayouts,
  runCertificateChecks, restoreCertificateListings, PAID_OUT_METHODS,
};
