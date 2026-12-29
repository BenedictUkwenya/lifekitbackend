// src/services/planCheckout.js
//
// Plans bought on the website (lifekithub.com) by card through Flitt.
//
// Google Play can't sell subscriptions in Georgia, so Android users buy a
// plan on the web and the app only shows it. Store rules forbid pointing to
// this from inside the app; we tell people by email instead (a receipt now,
// a reminder before the period ends).
//
// A paid checkout becomes a store_subscriptions row with platform 'web'.
// planGrants.recomputePlan then picks the best plan across Apple, Google,
// web and admin grants, and planEnforcement parks/unparks listings.
// Web plans don't renew on their own: each payment buys one period.
const crypto = require('crypto');
const { supabaseAdmin } = require('../config/supabase');
const { getSettings } = require('../config/settings');
const { planCatalog } = require('../config/plans');
const flitt = require('./flitt');
// Whole modules (not destructured) so tests can stub them.
const planGrants = require('./planGrants');
const emailService = require('./emailService');

const ORDER_PREFIX = 'lkp-';
const WEB_URL = process.env.APP_WEB_URL || 'https://www.lifekithub.com';
const REMIND_DAYS = 3;

const isPlanOrder = (orderId) => String(orderId || '').startsWith(ORDER_PREFIX);

/** Plans can be bought on the web: paid plans on and Flitt keys present. */
function webPlansOpen(settings) {
  return settings?.paid_plans_enabled === true && flitt.configured();
}

/** Price for side/tier/period from the live catalog, or null if not sold. */
function priceFor(settings, side, tier, period) {
  if (!['helper', 'newcomer'].includes(side) || !['month', 'year'].includes(period)) return null;
  const list = planCatalog(settings)[side] || [];
  const plan = list.find((p) => p.id === tier && p.id !== 'free');
  if (!plan) return null;
  const amount = period === 'year' ? plan.yearly : plan.monthly;
  return amount > 0 ? Math.round(amount * 100) / 100 : null;
}

/** End of a period that starts at [from]: same day next month / year. */
function periodEnd(from, period) {
  const d = new Date(from);
  if (period === 'year') d.setUTCFullYear(d.getUTCFullYear() + 1);
  else d.setUTCMonth(d.getUTCMonth() + 1);
  return d;
}

async function startPlanCheckout({ userId, email, side, tier, period, lang }) {
  const settings = await getSettings();
  if (!webPlansOpen(settings)) return { status: 409, error: 'Plans can not be bought yet.', code: 'plans_closed' };
  const amount = priceFor(settings, side, tier, period);
  if (!amount) return { status: 400, error: 'Unknown plan.', code: 'unknown_plan' };

  // Verified accounts only: customer checks for LifeKit Plus, a verified
  // identity for Helper plans (same rule as the app).
  const checks = await require('./accountChecks').getAccountChecks(userId);
  const verified = side === 'helper' ? checks?.steps?.identity === true : checks?.customer_ready === true;
  if (!verified) {
    return { status: 403, error: 'Please verify your account in the LifeKit app first.', code: 'verification_required' };
  }

  const id = crypto.randomUUID();
  const orderId = `${ORDER_PREFIX}${id}`;
  const expiresAt = new Date(Date.now() + 3600 * 1000).toISOString();
  const { error } = await supabaseAdmin.from('plan_checkouts').insert({
    id, user_id: userId, side, tier, period, amount, flitt_order_id: orderId, expires_at: expiresAt,
  });
  if (error) throw error;

  const names = { helper: { plus: 'Helper Plus', pro: 'Helper Pro' }, newcomer: { plus: 'LifeKit Plus' } };
  try {
    const res = await flitt.createCheckout({
      orderId,
      amountGel: amount,
      description: `LifeKit ${names[side]?.[tier] || tier} (${period === 'year' ? '1 year' : '1 month'})`,
      email,
      lang,
      preauth: false,
      lifetimeSeconds: 3600,
      // Flitt returns with a form POST, which the static website refuses (405),
      // so the browser goes through our return page, which redirects to /plans.
      responseUrl: `${flitt.publicUrl()}/payments/flitt/return?plan=${id}`,
    });
    return { id, checkout_url: res.checkout_url, amount, expires_at: expiresAt };
  } catch (e) {
    await supabaseAdmin.from('plan_checkouts').update({ status: 'failed', error: e.message.slice(0, 500) }).eq('id', id);
    console.error('[plans] checkout failed', id, e.message);
    return { status: 502, error: 'The payment page could not be opened. Please try again.', code: 'checkout_failed' };
  }
}

async function profileFor(userId) {
  const { data } = await supabaseAdmin.from('profiles')
    .select('email, full_name, language').eq('id', userId).maybeSingle();
  return data || {};
}

const COPY = {
  paid: {
    en: (p, end) => [`${p} is active`, `Thank you! Your ${p} plan is active until ${end}. Payments on lifekithub.com are one period at a time, so nothing renews without you.`],
    ka: (p, end) => [`${p} აქტიურია`, `გმადლობთ! თქვენი ${p} გეგმა აქტიურია ${end}-მდე. lifekithub.com-ზე გადახდა ერთ პერიოდზეა, ავტომატურად არაფერი განახლდება.`],
    ru: (p, end) => [`${p} активен`, `Спасибо! Ваш план ${p} активен до ${end}. Оплата на lifekithub.com за один период, ничего не продлевается без вас.`],
  },
  remind: {
    en: (p, end) => [`Your ${p} plan ends on ${end}`, `Your ${p} plan ends on ${end}. To keep it, renew on lifekithub.com before then. If you do nothing, your account moves to the free plan and extra listings are hidden, not deleted.`],
    ka: (p, end) => [`თქვენი ${p} გეგმა მთავრდება ${end}`, `თქვენი ${p} გეგმა მთავრდება ${end}. შესანარჩუნებლად განაახლეთ lifekithub.com-ზე. თუ არაფერს გააკეთებთ, ანგარიში გადავა უფასო გეგმაზე და დამატებითი განცხადებები დაიმალება (არ წაიშლება).`],
    ru: (p, end) => [`Ваш план ${p} заканчивается ${end}`, `Ваш план ${p} заканчивается ${end}. Чтобы сохранить его, продлите на lifekithub.com. Иначе аккаунт перейдёт на бесплатный план, а лишние объявления будут скрыты, не удалены.`],
  },
};

const PLAN_NAMES = { 'helper:plus': 'Helper Plus', 'helper:pro': 'Helper Pro', 'newcomer:plus': 'LifeKit Plus' };

function sendPlanEmail(kind, profile, side, tier, endIso) {
  if (!profile?.email) return Promise.resolve({ skipped: true });
  const lang = ['ka', 'ru'].includes(profile.language) ? profile.language : 'en';
  const end = new Date(endIso).toLocaleDateString({ ka: 'ka-GE', ru: 'ru-RU', en: 'en-GB' }[lang], {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Tbilisi',
  });
  const [title, message] = COPY[kind][lang](PLAN_NAMES[`${side}:${tier}`] || tier, end);
  return emailService.sendNotificationEmail({
    email: profile.email,
    fullName: profile.full_name,
    title,
    message,
    lang,
    actionUrl: `${WEB_URL}/plans`,
    type: 'system',
  });
}

/**
 * Applies a Flitt order (callback or status check) to its plan checkout.
 * Idempotent: a paid checkout is only turned into a plan once.
 */
async function applyPlanOrder(order) {
  const { data: checkout } = await supabaseAdmin.from('plan_checkouts')
    .select('*').eq('flitt_order_id', order.order_id).maybeSingle();
  if (!checkout) return { status: 'unknown' };
  if (checkout.status === 'paid') return { status: 'paid' };

  const st = order.order_status;
  if (st === 'declined' || st === 'expired' || st === 'reversed') {
    const next = st === 'declined' ? 'declined' : 'expired';
    await supabaseAdmin.from('plan_checkouts').update({ status: next, updated_at: new Date().toISOString() })
      .eq('id', checkout.id).eq('status', 'pending');
    return { status: next };
  }
  if (st !== 'approved') return { status: checkout.status };

  if (Number(order.amount) !== flitt.toTetri(checkout.amount) || (order.currency && order.currency !== 'GEL')) {
    console.error('[plans] amount mismatch', checkout.id, order.amount, checkout.amount);
    await flitt.reverse(checkout.flitt_order_id, flitt.toGel(order.amount), { comment: 'Amount mismatch' })
      .catch((e) => console.error('[plans] refund after mismatch failed', checkout.id, e.message));
    await supabaseAdmin.from('plan_checkouts').update({ status: 'failed', error: 'amount_mismatch' }).eq('id', checkout.id);
    return { status: 'failed' };
  }

  // Claim it once (callback and the website's status check can race).
  const now = new Date();
  const { data: claimed } = await supabaseAdmin.from('plan_checkouts')
    .update({ status: 'paid', paid_at: now.toISOString(), updated_at: now.toISOString() })
    .eq('id', checkout.id).in('status', ['pending', 'expired']).select('id');
  if (!claimed?.length) return { status: 'paid' };

  // Paying again before the end extends the current web period of that plan.
  const { data: current } = await supabaseAdmin.from('store_subscriptions')
    .select('expires_at').eq('user_id', checkout.user_id).eq('platform', 'web')
    .eq('side', checkout.side).eq('tier', checkout.tier).eq('status', 'active')
    .gt('expires_at', now.toISOString()).order('expires_at', { ascending: false }).limit(1);
  const start = current?.[0]?.expires_at ? new Date(current[0].expires_at) : now;
  const expiresAt = periodEnd(start, checkout.period).toISOString();

  const { error } = await supabaseAdmin.from('store_subscriptions').upsert({
    user_id: checkout.user_id,
    platform: 'web',
    product_id: `web.${checkout.side}.${checkout.tier}.${checkout.period}`,
    side: checkout.side,
    tier: checkout.tier,
    store_ref: checkout.flitt_order_id,
    status: 'active',
    expires_at: expiresAt,
    auto_renew: false,
    raw: { flitt: { order_id: order.order_id, payment_id: order.payment_id, amount: order.amount } },
    updated_at: now.toISOString(),
  }, { onConflict: 'store_ref' });
  if (error) {
    // Money taken but no plan: leave it for a retry (Flitt re-sends on 500).
    await supabaseAdmin.from('plan_checkouts').update({ status: 'pending', paid_at: null }).eq('id', checkout.id);
    throw error;
  }

  await planGrants.recomputePlan(checkout.user_id);
  sendPlanEmail('paid', await profileFor(checkout.user_id), checkout.side, checkout.tier, expiresAt)
    .catch((e) => console.error('[plans] receipt email', checkout.id, e.message));
  return { status: 'paid', expires_at: expiresAt };
}

/** Asks Flitt about a pending checkout (the website polls after paying). */
async function syncPlanCheckout(checkout) {
  const order = await flitt.orderStatus(checkout.flitt_order_id);
  if (!flitt.verify(order)) throw new Error('Status response signature did not verify.');
  return applyPlanOrder(order);
}

/** Daily: settle checkouts the callback missed, then email renewal reminders. */
async function planCronTick(now = new Date()) {
  const out = { synced: 0, reminded: 0 };
  const { data: stale } = await supabaseAdmin.from('plan_checkouts')
    .select('*').eq('status', 'pending').lte('expires_at', now.toISOString()).limit(50);
  for (const c of stale || []) {
    await syncPlanCheckout(c).then(() => { out.synced++; })
      .catch(async (e) => {
        console.error('[plans] stale sync', c.id, e.message);
        await supabaseAdmin.from('plan_checkouts').update({ status: 'expired' }).eq('id', c.id).eq('status', 'pending');
      });
  }

  const soon = new Date(now.getTime() + REMIND_DAYS * 86400000).toISOString();
  const { data: ending } = await supabaseAdmin.from('store_subscriptions')
    .select('id, user_id, side, tier, expires_at, reminded_at')
    .eq('platform', 'web').eq('status', 'active')
    .gt('expires_at', now.toISOString()).lte('expires_at', soon)
    .is('reminded_at', null).limit(200);
  for (const s of ending || []) {
    // Skip if a later web period of the same plan already follows this one.
    const { data: later } = await supabaseAdmin.from('store_subscriptions')
      .select('id').eq('user_id', s.user_id).eq('platform', 'web').eq('side', s.side)
      .gt('expires_at', s.expires_at).limit(1);
    await supabaseAdmin.from('store_subscriptions').update({ reminded_at: now.toISOString() }).eq('id', s.id);
    if (later?.length) continue;
    await sendPlanEmail('remind', await profileFor(s.user_id), s.side, s.tier, s.expires_at)
      .then(() => { out.reminded++; })
      .catch((e) => console.error('[plans] reminder', s.id, e.message));
  }
  return out;
}

module.exports = {
  ORDER_PREFIX,
  isPlanOrder,
  webPlansOpen,
  priceFor,
  periodEnd,
  startPlanCheckout,
  applyPlanOrder,
  syncPlanCheckout,
  planCronTick,
};
