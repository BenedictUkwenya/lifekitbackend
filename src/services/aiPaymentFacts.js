// What the AI prompts say about payments. The numbers come from settings and
// the wording follows the card payments switch, so Gracy matches checkout.

/** Payment rules for a prompt: `settings` from getSettings(), `cardPayments` = CARD_PAYMENTS. */
function paymentFacts(settings, cardPayments) {
  const direct = 'Clients pay the service price directly to the provider, in cash or by bank transfer, whichever the provider accepts. LifeKit never holds the service price.';
  const never = 'Never mention a wallet, top-ups or in-app payouts.';
  const percent = Number(settings.service_fee_percent) || 0;
  if (!cardPayments || percent <= 0) return `${direct} ${never}`;

  const min = Number(settings.service_fee_min_gel) || 0;
  const bank = Number(settings.bank_fee_percent) || 0;
  const hours = Number(settings.free_cancellation_hours) || 0;
  return [
    direct,
    `For paid services, LifeKit charges the client a separate booking fee of ${percent}% of the price${min > 0 ? ` (at least ${min} GEL)` : ''}, by card in the app when booking${bank > 0 ? `, plus a ${bank}% bank card fee` : ''}.`,
    'The fee is held on the card and only taken when the booking is completed.',
    `It is released if the provider cancels, or if the client cancels at least ${hours} hours before the start; after that the booking fee is not returned.`,
    'Never say that LifeKit takes no payments or that booking has no fee, and never say the service price is paid by card in the app.',
    never,
  ].join(' ');
}

module.exports = { paymentFacts };
