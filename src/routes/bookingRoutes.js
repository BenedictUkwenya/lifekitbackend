const express = require('express');
const { afterResponse } = require('../utils/background');
const router = express.Router();
const { supabase, supabaseAdmin } = require('../config/supabase');
const authenticateToken = require('../middleware/authMiddleware');
const { isBlockedBetween, BLOCKED } = require('../services/blocks');
const chatRoutes = require('./chatRoutes');
const { t, getUserLang } = require('../utils/translate');
const { notifyUser, notifyUsers, notifyAdmins } = require('../services/notificationService');
const { IN_APP_PAYMENTS, CARD_PAYMENTS, heldInApp } = require('../config/payments');
const { startCardCheckout } = require('../services/cardCheckout');
const { announceBookingRequest } = require('../services/bookingAnnounce');
const { getSettings } = require('../config/settings');
const { hasStarted, isOverdue } = require('../utils/bookingTiming');
const { priceBooking, chargedAmount } = require('../services/pricing');
const { BLOCKING_STATUSES, SLOT_TAKEN, bookingDuration, blockedSlots, isSlotTaken } = require('../services/availability');
const {
  BOOKING_STATUS,
  normalizeBookingStatus,
} = require('../config/bookingStatus');
const {
  PAYMENT_ACTION,
  DISPUTE_REASONS,
  PROVIDER_DISPUTE_REASONS,
  RuleError,
  cancellationOutcome,
  disputeWindow,
} = require('../services/bookingRules');
const { settle, captureDueCardBookings, PaymentNotAvailableError } = require('../services/paymentGateway');
const { getAccountChecks } = require('../services/accountChecks');

// Dispute photos: private bucket, stored as paths, signed when read.
const { cleanDisputePhotos, withSignedPhotos } = require('../services/disputePhotos');
const { optionSubsetTotals } = require('../services/serviceOptions');

/** Turn rule/payment errors into the API's error shape. */
function sendRuleError(res, err) {
  if (err instanceof RuleError) return res.status(err.status).json({ error: err.message, code: err.code });
  if (err instanceof PaymentNotAvailableError) return res.status(503).json({ error: err.message, code: err.code });
  return null;
}

/** What a late cancel really costs through LifeKit; direct bookings cost nothing here. */
const lateCharge = (booking) => (booking.payment_method === 'direct' ? 0 : chargedAmount(booking));

/** { title, message } of notifications.<key> in that person's language. */
async function noticeFor(userId, key, vars = {}) {
  const { data } = await supabaseAdmin.from('profiles').select('language').eq('id', userId).maybeSingle();
  const lang = getUserLang(data);
  return { title: t(`notifications.${key}.title`, lang, vars), message: t(`notifications.${key}.message`, lang, vars) };
}

const appendVirtualOverdueStatus = (bookings, now, graceHours) =>
  bookings.map((booking) => ({
    ...booking,
    is_overdue: isOverdue(booking, now, graceHours)
  }));

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The last moment a booking may be placed for: the end of the calendar day
 * `horizonDays` ahead, in UTC or Tbilisi, whichever ends later (between 00:00
 * and 04:00 Tbilisi is already a day ahead of UTC). Comparing
 * whole days keeps this rule and the app's date picker in agreement whatever
 * time of day the client checks out.
 */
function bookingHorizonEnd(now, horizonDays) {
  const endOf = (offsetMs) => {
    const local = new Date(now.getTime() + offsetMs);
    const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
    return midnight + (horizonDays + 1) * DAY_MS - 1 - offsetMs;
  };
  return new Date(Math.max(endOf(0), endOf(4 * 60 * 60 * 1000)));
}

/** True when `scheduledTime` is in the future and inside the booking horizon. */
function isWithinBookingHorizon(scheduledTime, now, horizonDays) {
  const when = new Date(scheduledTime);
  if (Number.isNaN(when.getTime())) return false;
  // Five minutes of slack so a slow checkout doesn't reject "now".
  if (when.getTime() < now.getTime() - 5 * 60 * 1000) return false;
  return when.getTime() <= bookingHorizonEnd(now, horizonDays).getTime();
}

const sendOverdueNudgesIfNeeded = async (bookings = []) => {
  const overdueBookings = bookings.filter((booking) => booking.is_overdue);
  if (overdueBookings.length === 0) return;

  const overdueBookingIds = overdueBookings.map((booking) => booking.id);
  const { data: existingNotifications, error: existingNotificationsError } = await supabaseAdmin
    .from('notifications')
    .select('reference_id, user_id')
    .eq('type', 'booking_overdue_nudge')
    .in('reference_id', overdueBookingIds);

  if (existingNotificationsError) {
    throw existingNotificationsError;
  }

  const sentNotificationKeys = new Set(
    (existingNotifications || []).map(
      (notification) => `${notification.reference_id}:${notification.user_id}`
    )
  );

  const userIds = new Set();
  overdueBookings.forEach((booking) => {
    userIds.add(booking.provider_id);
    userIds.add(booking.client_id);
  });

  const { data: profiles } = await supabaseAdmin
    .from('profiles')
    .select('id, language')
    .in('id', [...userIds]);

  const langMap = {};
  (profiles || []).forEach((p) => {
    langMap[p.id] = getUserLang(p);
  });

  for (const booking of overdueBookings) {
    const serviceTitle = booking?.services?.title || 'Service';
    const providerKey = `${booking.id}:${booking.provider_id}`;
    const clientKey = `${booking.id}:${booking.client_id}`;

    if (!sentNotificationKeys.has(providerKey)) {
      const lang = langMap[booking.provider_id] || 'en';
      await notifyUser({
        userId: booking.provider_id,
        title: t('notifications.bookingOverdue.titleProvider', lang),
        message: t('notifications.bookingOverdue.messageProvider', lang, { service: serviceTitle }),
        type: 'booking_overdue_nudge',
        referenceId: booking.id,
      });
    }

    if (!sentNotificationKeys.has(clientKey)) {
      const lang = langMap[booking.client_id] || 'en';
      await notifyUser({
        userId: booking.client_id,
        title: t('notifications.bookingOverdue.titleClient', lang),
        message: t('notifications.bookingOverdue.messageClient', lang, { service: serviceTitle }),
        type: 'booking_overdue_nudge',
        referenceId: booking.id,
      });
    }
  }
};

// Base route: /bookings

/**
 * 1. POST /bookings - Client creates a new booking request
 * Logic: Check Balance -> Deduct Money (Hold) -> Create Booking -> Notify Provider
 */
/**
 * True when `total` is a price the client could legitimately compute for
 * this service: fixed price, hourly price × 1–24h, or the sum of any subset
 * of the service's options — times a cart quantity of 1–20.
 */
function isValidServiceTotal(service, total) {
  const base = Number(service.price) || 0;
  const options = Array.isArray(service.service_options) ? service.service_options : [];

  let units = new Set();
  if (options.some((o) => Number(o?.price) > 0)) {
    // Any mix of the listing's services (each priced per service, hour or
    // session; the cart quantity counts the units).
    units = optionSubsetTotals(options);
  } else if (service.pricing_type === 'hourly') {
    for (let h = 1; h <= 24; h++) units.add(Math.round(base * h * 100));
  } else {
    units.add(Math.round(base * 100));
  }

  const cents = Math.round(total * 100);
  for (const unit of units) {
    if (unit === 0 ? cents === 0 : cents % unit === 0 && cents / unit >= 1 && cents / unit <= 20) {
      return true;
    }
  }
  return false;
}

router.post('/', authenticateToken, async (req, res) => {
  const { service_id, scheduled_time, location_details, service_type, comments } = req.body;
  // Re-assigned below to the server-validated amount (also used by the rollback)
  let { total_price } = req.body;
  const clientId = req.user.id;

  if (!service_id || !scheduled_time || total_price === undefined) {
    return res.status(400).json({ error: 'Service ID, scheduled time, and price are required.' });
  }

  // Brief task 5: email, phone and 18+ before the first booking.
  try {
    const { customer_checks_required: required } = await getSettings();
    if (required) {
      const checks = await getAccountChecks(clientId);
      if (!checks.customer_ready) {
        return res.status(403).json({
          error: 'Please finish your account checks (Verification) before booking.',
          code: 'account_checks_required',
          missing: checks.missing_customer,
        });
      }
    }
  } catch (e) {
    console.error('Account check failed:', e.message);
    return res.status(503).json({ error: 'Could not check your account. Please try again.' });
  }

  let walletId = null;
  let deducted = false;
  let chargeAmount = 0; // what the wallet is debited, so the rollback is exact

  try {
    const { data: service, error: serviceError } = await supabaseAdmin 
      .from('services')
      .select('provider_id, price, title, pricing_type, service_options, status')
      .eq('id', service_id)
      .single();

    if (serviceError || !service) {
      return res.status(404).json({ error: 'Service not found.' });
    }
    if (service.provider_id === clientId) {
      return res.status(400).json({ error: 'You cannot book your own service.', code: 'own_service' });
    }
    if (await isBlockedBetween(clientId, service.provider_id)) return res.status(403).json(BLOCKED);
    // Drafts, hidden, rejected and suspended listings can't be booked by id.
    if (service.status !== 'active') {
      return res.status(409).json({ error: 'This service is not available right now.', code: 'service_unavailable' });
    }

    // Never trust the client's amount — negative or free-form values would
    // let a client credit their own wallet. It must match a price this
    // service can actually produce (see CartProvider.calculateServiceTotal).
    const claimed = Number(total_price);
    if (!Number.isFinite(claimed) || claimed < 0 || !isValidServiceTotal(service, claimed)) {
      return res.status(400).json({ error: 'Price does not match the service. Please refresh and try again.' });
    }
    const price = Math.round(claimed * 100) / 100;
    total_price = price;

    // Booking rules come from settings so Grace can change them without a
    // release; the app's calendar uses the same horizon from GET /settings.
    const { booking_horizon_days } = await getSettings();
    if (!isWithinBookingHorizon(scheduled_time, new Date(), booking_horizon_days)) {
      return res.status(400).json({
        error: `Bookings can be made up to ${booking_horizon_days} days ahead. Please choose an earlier date.`,
        code: 'outside_booking_horizon',
      });
    }

    const duration = bookingDuration(service, price);
    if (await isSlotTaken(supabaseAdmin, {
      providerId: service.provider_id, clientId, serviceId: service_id, wanted: { scheduled_time, ...duration },
    })) return res.status(409).json(SLOT_TAKEN);

    // The customer pays the service price plus the platform fee. Both are
    // computed here from settings; the client's arithmetic is only a preview.
    // Clients pay providers directly unless in-app payments are switched on
    // (see config/payments.js). Free bookings (swaps) never touch a wallet.
    // Paying in the app adds the bank's card commission (customer pays it).
    // Only builds with the fee-only checkout (provider paid directly, card
    // charged just the booking fee, Terms tick) send fee_checkout. Older
    // builds sent card_checkout for a full-price card flow that no longer
    // exists, so they keep booking with direct payment.
    const cardCapable = CARD_PAYMENTS && req.body.fee_checkout === true;
    const quote = await priceBooking(price, { inApp: (cardCapable || IN_APP_PAYMENTS) && Number(price) > 0 });
    chargeAmount = quote.total_amount;
    const payByCard = cardCapable && quote.card_amount > 0;

    // Every paid booking goes through Flitt (the booking fee) while card
    // payments are on. Older builds can't do the fee checkout: ask them to update.
    if (CARD_PAYMENTS && !cardCapable && quote.service_fee > 0) {
      return res.status(426).json({
        error: 'Please update the LifeKit app to book. Bookings now include a small booking fee paid by card.',
        code: 'update_required',
      });
    }
    const payInApp = !payByCard && IN_APP_PAYMENTS && quote.total_amount > 0;

    // How the customer pays the provider (Dec 2026 brief): cash or bank
    // transfer, one of the methods the provider accepts. Sent by new builds.
    let providerPaymentMethod = null;
    if (req.body.provider_payment_method != null) {
      providerPaymentMethod = String(req.body.provider_payment_method);
      if (!['cash', 'transfer'].includes(providerPaymentMethod)) {
        return res.status(400).json({ error: 'Choose cash or bank transfer.', code: 'bad_provider_payment_method' });
      }
      const { data: accepts } = await supabaseAdmin.from('payment_details')
        .select('accepts_cash, accepts_transfer').eq('user_id', service.provider_id).maybeSingle();
      // A provider who hasn't chosen yet takes cash.
      const ok = providerPaymentMethod === 'cash' ? (!accepts || accepts.accepts_cash) : !!accepts?.accepts_transfer;
      if (!ok) {
        return res.status(400).json({ error: 'This provider does not accept that payment method.', code: 'provider_payment_method_not_accepted' });
      }
    }

    // Flitt requires the customer to agree to the Terms and the refund policy
    // before the booking fee is charged.
    if (payByCard && req.body.terms_accepted !== true) {
      return res.status(400).json({ error: 'Please agree to the Terms and Privacy Policy to continue.', code: 'terms_required' });
    }

    if (payInApp) {
    const { data: clientWallet, error: walletFetchError } = await supabaseAdmin
      .from('wallets')
      .select('id, balance')
      .eq('user_id', clientId)
      .single();

    if (walletFetchError || !clientWallet || parseFloat(clientWallet.balance) < chargeAmount) {
      return res.status(402).json({ error: 'Insufficient wallet balance.' });
    }

    walletId = clientWallet.id;
    const newBalance = Math.round((parseFloat(clientWallet.balance) - chargeAmount) * 100) / 100;

    // Only applies if the balance is unchanged since we read it, so two
    // bookings placed at once can't overdraw the wallet.
    const { data: debited, error: walletUpdateError } = await supabaseAdmin
      .from('wallets')
      .update({ balance: newBalance })
      .eq('id', walletId)
      .eq('balance', clientWallet.balance)
      .select('id')
      .maybeSingle();

    if (walletUpdateError) throw new Error('Failed to deduct funds.');
    if (!debited) {
      return res.status(409).json({ error: 'Your balance just changed. Please try again.' });
    }
    deducted = true;

    await supabaseAdmin.from('transactions').insert({
      wallet_id: walletId,
      type: 'hold',
      amount: chargeAmount,
      status: 'success',
      description: `Funds held for booking service: ${service.title}`
    });
    }

    const row = {
        client_id: clientId,
        provider_id: service.provider_id,
        service_id,
        scheduled_time,
        ...duration,
        location_details,
        total_price,
        service_price: quote.service_price,
        service_fee: quote.service_fee,
        total_amount: quote.total_amount,
        // Only sent when non-zero, so bookings keep working before the
        // bank_fee column migration (20261203_plans_and_fees.sql) is applied.
        ...(quote.bank_fee > 0 ? { bank_fee: quote.bank_fee } : {}),
        currency: quote.currency,
        service_type,
        comments,
        status: BOOKING_STATUS.REQUESTED,
        client_confirmed: false,
        provider_confirmed: false,
        payment_method: payByCard ? 'card' : payInApp ? 'wallet' : 'direct',
        // Only sent when present, so older builds keep working before the
        // 20261224_fee_only_payments.sql migration is applied.
        ...(providerPaymentMethod ? { provider_payment_method: providerPaymentMethod } : {}),
        ...(req.body.terms_accepted === true ? { terms_accepted_at: new Date().toISOString() } : {}),
    };

    // Card: the booking is created only once Flitt confirms the hold
    // (routes/paymentRoutes.js), so providers never see unpaid requests.
    if (payByCard) {
      const checkout = await startCardCheckout({ row, clientId, serviceTitle: service.title, lang: req.headers['accept-language'], web: req.body.web === true });
      if (checkout.error) return res.status(checkout.status).json(checkout.error);
      return res.status(201).json({ message: 'Complete the payment to send your booking.', payment_required: true, checkout });
    }

    const { data: booking, error: bookingError } = await supabaseAdmin
      .from('bookings')
      .insert(row)
      .select()
      .single();

    if (bookingError) {
      console.error('Booking insert failed:', bookingError);
      throw new Error('Failed to create booking record.');
    }

    await announceBookingRequest(booking, service.title);

    res.status(201).json({ message: 'Booking request sent.', booking });

  } catch (error) {
    console.error('Booking flow error:', error.message);
    
    if (deducted && walletId) {
      try {
        const { data: w } = await supabaseAdmin.from('wallets').select('balance').eq('id', walletId).single();
        await supabaseAdmin.from('wallets').update({ balance: parseFloat(w.balance) + chargeAmount }).eq('id', walletId);
        await supabaseAdmin.from('transactions').insert({
          wallet_id: walletId,
          type: 'refund',
          amount: chargeAmount,
          status: 'success',
          description: 'Automatic rollback refund'
        });
      } catch (rollbackError) {
        console.error('Critical: Rollback failed', rollbackError);
      }
    }
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/**
 * 1.5 POST /bookings/:id/dispute - either side reports a problem (brief task 4)
 * The customer reports a service that didn't happen or wasn't as described;
 * the provider can report that the customer didn't show (client_no_show).
 * Body: { reason_code, description, photos[] }. Older app builds send only
 * { reason } as free text; that is stored as reason_code 'other'.
 * Open from the booking time until dispute_window_hours after it. The money
 * stays held (status 'disputed') until an admin decides.
 */
router.post('/:id/dispute', authenticateToken, async (req, res) => {
  const { id } = req.params;
  const userId = req.user.id;
  const legacyReason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
  const description = String(req.body.description ?? legacyReason).trim().slice(0, 2000);

  try {
    const { data: booking } = await supabaseAdmin
      .from('bookings').select('*').eq('id', id).maybeSingle();
    if (!booking || (booking.client_id !== userId && booking.provider_id !== userId)) {
      return res.status(404).json({ error: 'Booking not found.' });
    }
    const asProvider = booking.provider_id === userId;
    const reasons = asProvider ? PROVIDER_DISPUTE_REASONS : DISPUTE_REASONS;
    const reasonCode = reasons.includes(req.body.reason_code)
      ? req.body.reason_code
      : (!asProvider && legacyReason ? 'other' : null);
    if (!reasonCode) {
      return res.status(400).json({
        error: asProvider ? 'Providers can report that the customer did not come.' : 'Choose what went wrong.',
        code: 'reason_required',
      });
    }
    if (description.length < 10) {
      return res.status(400).json({ error: 'Please describe the problem in a few words (at least 10 characters).', code: 'description_too_short' });
    }

    const settings = await getSettings();
    const window = disputeWindow(booking, new Date(), settings);
    if (!window.open) {
      const msg = {
        too_early: 'You can report a problem once the booking time has started.',
        window_closed: `Problems can be reported up to ${settings.dispute_window_hours} hours after the booking time.`,
      }[window.reason] || `This booking is ${normalizeBookingStatus(booking.status)} and can't be disputed.`;
      return res.status(409).json({ error: msg, code: `dispute_${window.reason}` });
    }

    // Claim the booking so the cron can't auto-complete it underneath us.
    const { data: claimed } = await supabaseAdmin
      .from('bookings')
      .update({ status: BOOKING_STATUS.DISPUTED, updated_at: new Date().toISOString() })
      .eq('id', id)
      .in('status', [booking.status])
      .select('id').maybeSingle();
    if (!claimed) return res.status(409).json({ error: 'This booking was just updated. Please refresh.' });

    const base = { booking_id: id, initiator_id: userId, reason: description, status: 'open' };
    let { data: dispute, error: disputeError } = await supabaseAdmin
      .from('disputes')
      .insert({ ...base, reason_code: reasonCode, description, photos: cleanDisputePhotos(req.body.photos, userId) })
      .select().single();
    if (disputeError) {
      // Schema before 20261205: keep the dispute, lose only the new fields.
      ({ data: dispute, error: disputeError } = await supabaseAdmin.from('disputes').insert(base).select().single());
    }
    if (disputeError) {
      await supabaseAdmin.from('bookings').update({ status: booking.status }).eq('id', id);
      return res.status(500).json({ error: 'Failed to create dispute.' });
    }

    await chatRoutes.insertSystemStatusMessage(id, BOOKING_STATUS.DISPUTED);

    const otherId = asProvider ? booking.client_id : booking.provider_id;
    const { data: otherProfile } = await supabaseAdmin
      .from('profiles').select('language').eq('id', otherId).maybeSingle();
    const lang = getUserLang(otherProfile);
    const key = asProvider ? 'notifications.bookingNoShowReported' : 'notifications.bookingDispute';
    await notifyUser({
      userId: otherId,
      title: t(`${key}.title`, lang),
      message: t(`${key}.message`, lang),
      type: 'booking_dispute',
      referenceId: id,
    });

    afterResponse(notifyAdmins({
      type: 'admin_dispute',
      title: asProvider ? 'Provider reported a no-show' : 'New dispute',
      message: asProvider
        ? 'A provider says the customer did not come. Check both sides before deciding.'
        : 'A customer reported a problem with a booking. The money stays held until you decide.',
      referenceId: id,
    }), 'admin alert');
    res.status(201).json({ message: 'Dispute opened.', dispute: await withSignedPhotos(dispute) });
  } catch (error) {
    console.error('Dispute error:', error.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/**
 * 1.6 GET /bookings/:id/dispute - the latest dispute, for either party.
 */
router.get('/:id/dispute', authenticateToken, async (req, res) => {
  const { id } = req.params;
  const userId = req.user.id;
  try {
    const { data: booking } = await supabaseAdmin
      .from('bookings').select('id, client_id, provider_id, status, scheduled_time').eq('id', id).maybeSingle();
    if (!booking || (booking.client_id !== userId && booking.provider_id !== userId)) {
      return res.status(404).json({ error: 'Booking not found.' });
    }
    const { data: dispute } = await supabaseAdmin
      .from('disputes').select('*').eq('booking_id', id)
      .order('created_at', { ascending: false }).limit(1).maybeSingle();
    const settings = await getSettings();
    const window = disputeWindow(booking, new Date(), settings);
    const role = booking.client_id === userId ? 'client' : 'provider';
    const openedBy = !dispute ? null : (dispute.initiator_id === booking.provider_id ? 'provider' : 'client');
    res.json({
      dispute: dispute ? { ...(await withSignedPhotos(dispute)), opened_by: openedBy } : null,
      can_open: window.open,
      my_role: role,
      reasons: role === 'provider' ? PROVIDER_DISPUTE_REASONS : DISPUTE_REASONS,
      window_closes_at: window.closesAt,
      // The side that didn't open the report gives their account, once.
      can_respond: !!dispute && dispute.status === 'open' && !dispute.provider_response &&
        dispute.initiator_id !== userId,
    });
  } catch (error) {
    console.error('Get dispute error:', error.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/**
 * 1.7 POST /bookings/:id/dispute/response - the provider's side.
 * Body: { response, photos[] }. One reply while the dispute is open.
 */
router.post('/:id/dispute/response', authenticateToken, async (req, res) => {
  const { id } = req.params;
  const userId = req.user.id;
  const response = String(req.body.response ?? '').trim().slice(0, 2000);
  if (response.length < 10) {
    return res.status(400).json({ error: 'Please explain your side in a few words (at least 10 characters).', code: 'response_too_short' });
  }
  try {
    const { data: booking } = await supabaseAdmin
      .from('bookings').select('id, client_id, provider_id').eq('id', id).maybeSingle();
    if (!booking || (booking.provider_id !== userId && booking.client_id !== userId)) {
      return res.status(404).json({ error: 'Booking not found.' });
    }
    // The reply comes from whichever side didn't open the report
    // (stored in provider_response; the column predates provider reports).

    const { data: updated, error } = await supabaseAdmin
      .from('disputes')
      .update({
        provider_response: response,
        provider_photos: cleanDisputePhotos(req.body.photos, userId),
        provider_responded_at: new Date().toISOString(),
      })
      .eq('booking_id', id)
      .eq('status', 'open')
      .is('provider_response', null)
      .neq('initiator_id', userId)
      .select().maybeSingle();
    if (error) return res.status(500).json({ error: 'Could not save your reply.' });
    if (!updated) return res.status(409).json({ error: 'There is no open dispute waiting for your reply.', code: 'no_open_dispute' });

    const repliedAsProvider = booking.provider_id === userId;
    await notifyUser({
      userId: repliedAsProvider ? booking.client_id : booking.provider_id,
      ...(await noticeFor(
        repliedAsProvider ? booking.client_id : booking.provider_id,
        repliedAsProvider ? 'disputeReplyProvider' : 'disputeReplyClient',
      )),
      type: 'booking_dispute',
      referenceId: id,
    });
    afterResponse(notifyAdmins({
      type: 'admin_dispute',
      title: 'Provider replied to a dispute',
      message: 'Both sides are in. The dispute is ready for your decision.',
      referenceId: req.params.id,
    }), 'admin alert');
    res.json({ message: 'Reply saved.', dispute: await withSignedPhotos(updated) });
  } catch (error) {
    console.error('Dispute response error:', error.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/**
 * 2. PUT /bookings/:id/status - Provider Accepts or Rejects
 * Logic: If Cancelled/Rejected -> REFUND THE CLIENT
 */
router.put('/:id/status', authenticateToken, async (req, res) => {
  const { id } = req.params;
  const providerId = req.user.id;
  // Older app builds send 'confirmed'; the canonical name is stored either way.
  const status = normalizeBookingStatus(req.body.status);

  if (![BOOKING_STATUS.BOOKED, BOOKING_STATUS.CANCELLED].includes(status)) {
    return res.status(400).json({ error: 'Invalid status.' });
  }

  try {
    const { data: booking } = await supabaseAdmin
      .from('bookings')
      .select('*')
      .eq('id', id)
      .eq('provider_id', providerId)
      .single();

    if (!booking) return res.status(404).json({ error: 'Booking not found or unauthorized.' });

    // A provider accepts or declines a new request, or cancels one they
    // accepted. Anything else (completed, cancelled, disputed) is final —
    // otherwise a cancel would refund the client a second time.
    const allowedFrom = status === BOOKING_STATUS.BOOKED
      ? [BOOKING_STATUS.REQUESTED]
      : [BOOKING_STATUS.REQUESTED, BOOKING_STATUS.BOOKED];
    if (!allowedFrom.includes(booking.status)) {
      return res.status(409).json({ error: `This booking is already ${booking.status}.` });
    }
    if (status === BOOKING_STATUS.CANCELLED && booking.status === BOOKING_STATUS.BOOKED &&
        new Date(booking.scheduled_time) <= new Date()) {
      return res.status(409).json({
        error: 'The booking time has passed. If something went wrong, the customer can report a problem.',
        code: 'service_time_passed',
      });
    }

    // Conditional on the status so two taps at once can't both go through.
    const { data: updatedBooking, error } = await supabaseAdmin
      .from('bookings')
      .update({ status: status })
      .eq('id', id)
      .in('status', allowedFrom)
      .select()
      .maybeSingle();

    if (error) return res.status(500).json({ error: 'Failed to update status.' });
    if (!updatedBooking) {
      return res.status(409).json({ error: 'This booking was just updated. Please refresh.' });
    }

    // A cancel is announced only after its money has been released (below).
    if (status === BOOKING_STATUS.BOOKED) await chatRoutes.insertSystemStatusMessage(id, status);

    const { data: clientProfile } = await supabaseAdmin
      .from('profiles')
      .select('language')
      .eq('id', booking.client_id)
      .maybeSingle();
    const clientLang = getUserLang(clientProfile);

    if (status === BOOKING_STATUS.CANCELLED) {
        // Provider cancels or declines: full release, service fee included.
        await supabaseAdmin.from('bookings')
          .update({ cancelled_at: new Date().toISOString(), cancelled_by: 'provider' }).eq('id', id);
        let money;
        try {
          money = await settle(booking, PAYMENT_ACTION.RELEASE, { note: `Refund for Booking #${booking.id}` });
        } catch (err) {
          // Nothing was released: put the booking back so it can be retried.
          await supabaseAdmin.from('bookings')
            .update({ status: booking.status, cancelled_at: null, cancelled_by: null }).eq('id', id);
          if (sendRuleError(res, err)) return;
          throw err;
        }
        const refunded = money.moved;
        await chatRoutes.insertSystemStatusMessage(id, status);

        // Declining a request and cancelling an accepted booking read differently.
        let key = 'notifications.bookingUpdateDeclined';
        let vars = {};
        if (booking.status === BOOKING_STATUS.BOOKED) {
          key = 'notifications.bookingCancelledByProvider';
          const [{ data: prov }, { data: svc }] = await Promise.all([
            supabaseAdmin.from('profiles').select('full_name').eq('id', booking.provider_id).maybeSingle(),
            supabaseAdmin.from('services').select('title').eq('id', booking.service_id).maybeSingle(),
          ]);
          vars = { name: prov?.full_name || 'Your Helper', service: svc?.title || 'a service' };
        }

        await notifyUser({
            userId: booking.client_id,
            title: t(`${key}.title`, clientLang, vars),
            message: t(refunded ? `${key}.messageRefunded` : `${key}.message`, clientLang, vars),
            type: 'booking_update',
            referenceId: id,
        });
    } else {
        await notifyUser({
            userId: booking.client_id,
            title: t('notifications.bookingUpdateConfirmed.title', clientLang),
            message: t('notifications.bookingUpdateConfirmed.message', clientLang),
            type: 'booking_update',
            referenceId: id,
        });
    }

    res.status(200).json({ message: `Booking ${status}`, booking: updatedBooking });

  } catch (error) {
    console.error('Status update error:', error.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/**
 * 2b. PUT /bookings/:id/details - client edits time, address or notes
 * Only while the provider hasn't answered yet (status 'pending').
 */
router.put('/:id/details', authenticateToken, async (req, res) => {
  const { id } = req.params;
  const clientId = req.user.id;
  const { scheduled_time, location_details, comments } = req.body;

  const update = {};
  if (scheduled_time !== undefined) {
    const when = new Date(scheduled_time);
    if (Number.isNaN(when.getTime()) || when < new Date(Date.now() - 5 * 60 * 1000)) {
      return res.status(400).json({ error: 'Please choose a time in the future.' });
    }
    // Same horizon as a new booking: a card hold only lasts 30 days.
    const { booking_horizon_days } = await getSettings();
    if (!isWithinBookingHorizon(when, new Date(), booking_horizon_days)) {
      return res.status(400).json({
        error: `Bookings can be made up to ${booking_horizon_days} days ahead. Please choose an earlier date.`,
        code: 'outside_booking_horizon',
      });
    }
    update.scheduled_time = when.toISOString();
  }
  if (location_details !== undefined) update.location_details = String(location_details).trim().slice(0, 300) || 'Address via Chat';
  if (comments !== undefined) update.comments = String(comments).trim().slice(0, 1000);
  if (!Object.keys(update).length) return res.status(400).json({ error: 'Nothing to change.' });

  try {
    const { data: booking } = await supabaseAdmin
      .from('bookings').select('id, client_id, provider_id, status, pricing_type, duration_hours, services(title)')
      .eq('id', id).maybeSingle();
    if (!booking || booking.client_id !== clientId) {
      return res.status(404).json({ error: 'Booking not found.' });
    }
    if (normalizeBookingStatus(booking.status) !== BOOKING_STATUS.REQUESTED) {
      return res.status(409).json({ error: 'The provider has already responded, so this booking can no longer be edited. Message them instead.' });
    }
    if (update.scheduled_time && await isSlotTaken(supabaseAdmin, {
      providerId: booking.provider_id, clientId, ignoreId: id, wanted: { ...booking, scheduled_time: update.scheduled_time },
    })) return res.status(409).json(SLOT_TAKEN);

    const { data: updated } = await supabaseAdmin
      .from('bookings').update({ ...update, updated_at: new Date().toISOString() })
      .eq('id', id).eq('status', BOOKING_STATUS.REQUESTED)
      .select().maybeSingle();
    if (!updated) return res.status(409).json({ error: 'This booking was just updated. Please refresh.' });

    await notifyUser({
      userId: booking.provider_id,
      ...(await noticeFor(booking.provider_id, 'bookingEdited', { service: booking.services?.title || 'a booking' })),
      type: 'booking_update',
      referenceId: id,
    });

    res.json({ message: 'Booking updated.', booking: updated });
  } catch (error) {
    console.error('Booking edit error:', error.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/**
 * 2c. GET /bookings/:id/cancellation - what cancelling now would mean, so the
 * app can say it honestly before the customer taps (brief task 4).
 */
router.get('/:id/cancellation', authenticateToken, async (req, res) => {
  const { id } = req.params;
  const userId = req.user.id;
  try {
    const { data: booking } = await supabaseAdmin
      .from('bookings').select('id, client_id, provider_id, status, scheduled_time, total_price, total_amount, service_fee, bank_fee, payment_method')
      .eq('id', id).maybeSingle();
    if (!booking || (booking.client_id !== userId && booking.provider_id !== userId)) {
      return res.status(404).json({ error: 'Booking not found.' });
    }
    const actor = booking.client_id === userId ? 'client' : 'provider';
    const settings = await getSettings();
    try {
      const o = cancellationOutcome(booking, actor, new Date(), settings);
      res.json({
        allowed: true,
        status: o.status,
        late: o.late,
        charged_amount: o.action === PAYMENT_ACTION.CAPTURE ? lateCharge(booking) : 0,
        free_cancellation_hours: settings.free_cancellation_hours,
        hours_before: Number.isFinite(o.hoursBefore) ? Math.round(o.hoursBefore * 10) / 10 : null,
      });
    } catch (err) {
      if (!(err instanceof RuleError)) throw err;
      res.json({ allowed: false, reason: err.message, code: err.code });
    }
  } catch (error) {
    console.error('Cancellation preview error:', error.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/**
 * 2d. PUT /bookings/:id/cancel - the customer cancels (brief task 4).
 *   >= free_cancellation_hours before: 'cancelled', hold released.
 *   later than that: 'late_cancelled', full amount captured, provider paid.
 * Body may carry { accept_late: true }; a late cancellation without it is
 * refused with code 'late_cancellation' so the app can ask first.
 */
router.put('/:id/cancel', authenticateToken, async (req, res) => {
  const { id } = req.params;
  const clientId = req.user.id;

  try {
    const { data: booking } = await supabaseAdmin
      .from('bookings').select('id, client_id, provider_id, status, scheduled_time, total_price, total_amount, service_fee, bank_fee, payment_method, services(title)')
      .eq('id', id).maybeSingle();
    if (!booking || booking.client_id !== clientId) {
      return res.status(404).json({ error: 'Booking not found.' });
    }

    const settings = await getSettings();
    let outcome;
    try {
      outcome = cancellationOutcome(booking, 'client', new Date(), settings);
    } catch (err) {
      if (sendRuleError(res, err)) return;
      throw err;
    }
    if (outcome.late && req.body?.accept_late !== true) {
      return res.status(409).json({
        error: `This booking starts in less than ${settings.free_cancellation_hours} hours, so the booking fee won't be returned.`,
        code: 'late_cancellation',
        charged_amount: lateCharge(booking),
      });
    }

    // Claim the booking first so money can only move once.
    const now = new Date().toISOString();
    const { data: cancelled } = await supabaseAdmin
      .from('bookings').update({ status: outcome.status, updated_at: now })
      .eq('id', id).eq('status', booking.status)
      .select('id').maybeSingle();
    if (!cancelled) return res.status(409).json({ error: 'This booking was just updated. Please refresh.' });
    // Optional columns (20261205); ignore if not migrated yet.
    await supabaseAdmin.from('bookings').update({ cancelled_at: now, cancelled_by: 'client' }).eq('id', id);

    let money;
    try {
      money = await settle(booking, outcome.action, { note: `Refund: you cancelled Booking #${id}` });
    } catch (err) {
      // Put the booking back: nothing was released or captured.
      await supabaseAdmin.from('bookings').update({ status: booking.status }).eq('id', id);
      if (sendRuleError(res, err)) return;
      throw err;
    }

    await chatRoutes.insertSystemStatusMessage(id, outcome.status);
    await notifyUser({
      userId: booking.provider_id,
      ...(await noticeFor(booking.provider_id, outcome.late ? 'bookingCancelledLateByClient' : 'bookingCancelledByClient', {
        service: booking.services?.title || 'a service', hours: settings.free_cancellation_hours,
      })),
      type: 'booking_update',
      referenceId: id,
    });

    res.json({
      message: outcome.late ? 'Booking cancelled. The booking fee is not returned.' : 'Booking cancelled. You pay nothing.',
      status: outcome.status,
      late: outcome.late,
      refunded: money.moved ? money.refunded_amount : 0,
    });
  } catch (error) {
    console.error('Client cancel error:', error.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/**
 * 2e. PUT /bookings/:id/paid - shared payment record for direct bookings.
 * The client taps "I've paid", the provider taps "Payment received".
 * No money moves through LifeKit; this is only a record both sides can see.
 */
router.put('/:id/paid', authenticateToken, async (req, res) => {
  const { id } = req.params;
  const userId = req.user.id;
  try {
    const { data: booking } = await supabaseAdmin
      .from('bookings')
      .select('id, client_id, provider_id, status, total_price, payment_method, client_marked_paid_at, provider_confirmed_paid_at, services(title)')
      .eq('id', id).maybeSingle();
    if (!booking || (booking.client_id !== userId && booking.provider_id !== userId)) {
      return res.status(404).json({ error: 'Booking not found.' });
    }
    // Card bookings hold only LifeKit's fee; the service price is still paid directly.
    if (!['direct', 'card'].includes(booking.payment_method) || !(Number(booking.total_price) > 0)) {
      return res.status(409).json({ error: 'This booking has no direct payment to record.' });
    }
    // awaiting_confirmation = the service just happened: exactly when people pay.
    if (![BOOKING_STATUS.BOOKED, BOOKING_STATUS.AWAITING_CONFIRMATION, BOOKING_STATUS.COMPLETED, BOOKING_STATUS.DISPUTED].includes(normalizeBookingStatus(booking.status))) {
      return res.status(409).json({ error: 'The provider has to accept this booking first.' });
    }

    const isClient = userId === booking.client_id;
    const field = isClient ? 'client_marked_paid_at' : 'provider_confirmed_paid_at';
    if (booking[field]) {
      return res.json({ message: 'Already recorded.', booking });
    }
    const { data: updated } = await supabaseAdmin
      .from('bookings')
      .update({ [field]: new Date().toISOString() })
      .eq('id', id).is(field, null)
      .select().maybeSingle();
    if (!updated) return res.json({ message: 'Already recorded.' });

    const otherId = isClient ? booking.provider_id : booking.client_id;
    const { data: other } = await supabaseAdmin
      .from('profiles').select('language').eq('id', otherId).maybeSingle();
    const lang = getUserLang(other);
    const service = booking.services?.title || 'your booking';
    await notifyUser({
      userId: otherId,
      title: t(isClient ? 'notifications.bookingPaid.clientMarkedTitle' : 'notifications.bookingPaid.providerConfirmedTitle', lang),
      message: t(isClient ? 'notifications.bookingPaid.clientMarkedMessage' : 'notifications.bookingPaid.providerConfirmedMessage', lang, { service }),
      type: 'booking_update',
      referenceId: id,
    });

    res.json({ message: isClient ? 'Marked as paid.' : 'Payment confirmed.', booking: updated });
  } catch (error) {
    console.error('Mark paid error:', error.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/**
 * 3. PUT /bookings/:id/complete - DUAL CONFIRMATION
 */
router.put('/:id/complete', authenticateToken, async (req, res) => {
  const { id } = req.params;
  const userId = req.user.id;

  try {
    const { data: booking } = await supabaseAdmin.from('bookings').select('*').eq('id', id).single();
    if (!booking) return res.status(404).json({ error: 'Booking not found.' });
    if (booking.client_id !== userId && booking.provider_id !== userId) {
      return res.status(403).json({ error: 'Unauthorized action.' });
    }

    // Only an accepted booking can be completed. Completed ones must not pay
    // out again, and disputed ones wait for an admin decision.
    const currentStatus = normalizeBookingStatus(booking.status);
    if (![BOOKING_STATUS.BOOKED, BOOKING_STATUS.AWAITING_CONFIRMATION].includes(currentStatus)) {
      const reason = {
        [BOOKING_STATUS.COMPLETED]: 'This booking is already completed.',
        [BOOKING_STATUS.DISPUTED]: 'This booking is under review. Our team will resolve the dispute.',
        [BOOKING_STATUS.CANCELLED]: 'This booking was cancelled.',
        [BOOKING_STATUS.LATE_CANCELLED]: 'This booking was cancelled.',
        [BOOKING_STATUS.REFUNDED]: 'This booking was refunded.',
        [BOOKING_STATUS.REQUESTED]: 'The provider has to accept this booking first.',
      }[currentStatus] || `This booking is ${currentStatus}.`;
      return res.status(409).json({ error: reason });
    }

    // Nobody can confirm a service that hasn't happened yet.
    if (!hasStarted(booking)) {
      return res.status(409).json({
        error: 'You can confirm the service once its scheduled time has started.',
        code: 'not_started',
      });
    }

    let updateData = {};
    // updated_at is stamped here so the 48-hour ghosted-escrow timer starts
    // the moment a party confirms (not when the booking was originally created).
    if (userId === booking.client_id) {
      updateData = { client_confirmed: true, updated_at: new Date().toISOString() };
    } else if (userId === booking.provider_id) {
      updateData = { provider_confirmed: true, updated_at: new Date().toISOString() };
    } else {
      return res.status(403).json({ error: 'Unauthorized action.' });
    }

    const { data: updatedBooking } = await supabaseAdmin
      .from('bookings')
      .update(updateData)
      .eq('id', id)
      .select()
      .single();

    if (updatedBooking.client_confirmed && updatedBooking.provider_confirmed) {
        // Only the request that actually flips the booking to completed pays
        // the provider, so simultaneous confirmations can't pay twice.
        const { data: justCompleted } = await supabaseAdmin
          .from('bookings')
          .update({ status: BOOKING_STATUS.COMPLETED, completed_at: new Date().toISOString() })
          .eq('id', id)
          .in('status', [BOOKING_STATUS.BOOKED, BOOKING_STATUS.AWAITING_CONFIRMATION])
          .select('id')
          .maybeSingle();
        if (!justCompleted) {
          return res.json({ message: 'Booking already completed.', status: BOOKING_STATUS.COMPLETED });
        }
        await chatRoutes.insertSystemStatusMessage(id, BOOKING_STATUS.COMPLETED);
        // Card bookings: take the held fee now (the daily cron retries failures).
        // Awaited: Vercel freezes work still running after the response.
        await captureDueCardBookings({ bookingId: id }).catch((e) => console.error('[flitt] capture', id, e.message));

        // Pay the provider only when the client's money was held in the app;
        // direct bookings were paid to the provider outside LifeKit.
        if (heldInApp(booking)) {
            // Fetch provider's trial status to determine commission rate
            const { data: providerProfile } = await supabaseAdmin
                .from('profiles')
                .select('trial_end_date')
                .eq('id', booking.provider_id)
                .single();

            const isTrialActive = providerProfile?.trial_end_date &&
                new Date(providerProfile.trial_end_date) > new Date();
            const commissionRate = isTrialActive ? 0.03 : 0.08;
            const earnings = parseFloat((parseFloat(booking.total_price) * (1 - commissionRate)).toFixed(2));

            const { data: providerWallet } = await supabaseAdmin.from('wallets').select('*').eq('user_id', booking.provider_id).single();
            const newBalance = parseFloat(providerWallet.balance) + earnings;
            await supabaseAdmin.from('wallets').update({ balance: newBalance }).eq('id', providerWallet.id);
            
            await supabaseAdmin.from('transactions').insert({
                wallet_id: providerWallet.id,
                type: 'earning',
                amount: earnings,
                status: 'success',
                description: `Earning from Booking #${id} (Commission: ${commissionRate * 100}%)`
            });
        }

        const { data: partyProfiles } = await supabaseAdmin
          .from('profiles')
          .select('id, language')
          .in('id', [booking.client_id, booking.provider_id]);

        const langMap = {};
        (partyProfiles || []).forEach((p) => {
          langMap[p.id] = getUserLang(p);
        });
        const { data: completedService } = await supabaseAdmin
          .from('services').select('title').eq('id', booking.service_id).maybeSingle();
        const completedTitle = completedService?.title || 'your booking';

        await notifyUsers([
            {
              userId: booking.client_id,
              title: t('notifications.bookingCompleted.titleClient', langMap[booking.client_id] || 'en'),
              message: t('notifications.bookingCompleted.messageClient', langMap[booking.client_id] || 'en', { service: completedTitle }),
              type: 'booking_completed',
              referenceId: id,
            },
            {
              userId: booking.provider_id,
              title: t('notifications.bookingCompleted.titleProvider', langMap[booking.provider_id] || 'en'),
              message: t('notifications.bookingCompleted.messageProvider', langMap[booking.provider_id] || 'en', { service: completedTitle }),
              type: 'booking_completed',
              referenceId: id,
            },
        ]);

        return res.json({
          message: heldInApp(booking) ? 'Booking fully completed. Funds released.' : 'Booking fully completed.',
          status: 'completed',
        });
    }

    res.json({ message: 'Confirmation recorded. Waiting for the other party.', status: 'waiting_other' });

  } catch (error) {
    console.error('Completion error:', error.message);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/**
 * Standard Getters
 */

router.get('/client', authenticateToken, async (req, res) => {
  const clientId = req.user.id;
  try {
    const { data: bookings, error } = await supabaseAdmin 
      .from('bookings')
      .select('*, services(title, image_urls), profiles!provider_id(id, full_name, profile_picture_url)')
      .eq('client_id', clientId)
      .order('created_at', { ascending: false });

    if (error) return res.status(400).json({ error: error.message });

    const now = new Date();
    const bookingsWithOverdueStatus = appendVirtualOverdueStatus(bookings || [], now, (await getSettings()).overdue_after_hours);

    try {
      await sendOverdueNudgesIfNeeded(bookingsWithOverdueStatus);
    } catch (nudgeError) {
      console.error('Overdue nudge error:', nudgeError.message);
    }

    res.status(200).json({ bookings: bookingsWithOverdueStatus });
  } catch (e) { 
    res.status(500).json({ error: e.message }); 
  }
});

router.get('/provider', authenticateToken, async (req, res) => {
  const providerId = req.user.id;
  try {
    const { data: requests, error } = await supabaseAdmin 
      .from('bookings')
      .select('*, services(title, image_urls), profiles!client_id(id, full_name, profile_picture_url)')
      .eq('provider_id', providerId)
      .order('created_at', { ascending: false });

    if (error) return res.status(400).json({ error: error.message });

    const now = new Date();
    const requestsWithOverdueStatus = appendVirtualOverdueStatus(requests || [], now, (await getSettings()).overdue_after_hours);

    try {
      await sendOverdueNudgesIfNeeded(requestsWithOverdueStatus);
    } catch (nudgeError) {
      console.error('Overdue nudge error:', nudgeError.message);
    }

    res.status(200).json({ requests: requestsWithOverdueStatus });
  } catch (e) { 
    res.status(500).json({ error: e.message }); 
  }
});

router.get('/availability/:providerId', async (req, res) => {
  res.json({ message: "Availability endpoint placeholder" }); 
});

// GET /bookings/provider-schedule/:providerId
router.get('/provider-schedule/:providerId', async (req, res) => {
  const { providerId } = req.params;
  try {
    const { data: bookings, error } = await supabaseAdmin
      .from('bookings')
      .select('scheduled_time, status, duration_hours, pricing_type')
      .eq('provider_id', providerId)
      .in('status', BLOCKING_STATUSES)
      // Past days can't be booked anyway.
      .gte('scheduled_time', new Date(Date.now() - 2 * DAY_MS).toISOString());

    if (error) throw error;

    res.status(200).json({ schedule: (bookings || []).flatMap(blockedSlots) });
  } catch (error) {
    console.error('Provider schedule error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

/**
 * GET /bookings/:id - Get a single booking by ID (must be client or provider)
 * NOTE: Must be defined AFTER all specific named routes to avoid shadowing /client, /provider etc.
 */
router.get('/:id', authenticateToken, async (req, res) => {
  const { id } = req.params;
  const userId = req.user.id;
  try {
    const { data: booking, error } = await supabaseAdmin
      .from('bookings')
      .select('*, services(title, image_urls), provider:profiles!provider_id(id, full_name, profile_picture_url), client:profiles!client_id(id, full_name, profile_picture_url)')
      .eq('id', id)
      .or(`client_id.eq.${userId},provider_id.eq.${userId}`)
      .single();
    if (error || !booking) return res.status(404).json({ error: 'Booking not found.' });
    // `profiles` is the OTHER person, matching /bookings/client and
    // /bookings/provider (the app shows it as "who you're dealing with").
    const { provider, client, ...rest } = booking;
    // Lets the app hide "Rate" once this user has reviewed (it showed again
    // on every visit and the submit failed with "already reviewed").
    const { data: myReview } = await supabaseAdmin
      .from('reviews').select('id').eq('booking_id', id).eq('reviewer_id', userId).maybeSingle();
    // Free bookings may be half of a skill swap: link back to it.
    let swapId = null;
    if (Number(booking.total_price) === 0) {
      const { data: sw } = await supabaseAdmin.from('swap_requests').select('id')
        .or(`booking_id.eq.${id},reverse_booking_id.eq.${id}`).limit(1).maybeSingle();
      swapId = sw?.id || null;
    }
    return res.json({
      booking: { ...rest, i_reviewed: !!myReview, swap_id: swapId, profiles: userId === booking.client_id ? provider : client },
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to fetch booking.' });
  }
});

module.exports = router;
module.exports.isValidServiceTotal = isValidServiceTotal;
module.exports.isWithinBookingHorizon = isWithinBookingHorizon;
module.exports.bookingHorizonEnd = bookingHorizonEnd;
