// src/services/bookingAnnounce.js
//
// Tells the provider about a new booking request. Used when a booking is
// created directly and when a card booking is created after Flitt confirms
// the hold (services/cardCheckout.js).
const { supabaseAdmin } = require('../config/supabase');
const { notifyUser } = require('./notificationService');
const { t, getUserLang } = require('../utils/translate');

async function announceBookingRequest(booking, serviceTitle) {
  const [{ data: providerProfile }, { data: clientProfile }] = await Promise.all([
    supabaseAdmin.from('profiles').select('language').eq('id', booking.provider_id).maybeSingle(),
    supabaseAdmin.from('profiles').select('full_name').eq('id', booking.client_id).maybeSingle(),
  ]);
  const providerLang = getUserLang(providerProfile);
  const isSwap = parseFloat(booking.total_price) === 0;

  await notifyUser({
    userId: booking.provider_id,
    title: isSwap
      ? t('notifications.bookingRequest.titleSwap', providerLang)
      : t('notifications.bookingRequest.title', providerLang),
    message: t('notifications.bookingRequest.message', providerLang, {
      service: serviceTitle,
      name: clientProfile?.full_name || 'A client',
    }),
    type: 'booking_request',
    referenceId: booking.id,
  });
}

module.exports = { announceBookingRequest };
