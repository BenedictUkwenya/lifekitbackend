process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';
process.env.FLITT_TEST = 'true';

const test = require('node:test');
const assert = require('node:assert/strict');
const { supabaseAdmin } = require('../src/config/supabase');
const settingsMod = require('../src/config/settings');
const flitt = require('../src/services/flitt');
const planGrants = require('../src/services/planGrants');
const emailService = require('../src/services/emailService');
const plans = require('../src/services/planCheckout');

const SETTINGS = {
  ...Object.fromEntries(Object.entries(settingsMod.DEFAULTS || {}).map(([k, v]) => [k, v.value])),
  paid_plans_enabled: true,
  plan_helper_plus_monthly: 15,
  plan_helper_pro_monthly: 39,
  plan_lifekit_plus_monthly: 12,
  plan_yearly_months: 10,
};

test('only plan orders use the lkp- prefix', () => {
  assert.equal(plans.isPlanOrder('lkp-123'), true);
  assert.equal(plans.isPlanOrder('lk-123'), false);
  assert.equal(plans.isPlanOrder(undefined), false);
});

test('prices come from settings; yearly charges plan_yearly_months; free is not sold', () => {
  assert.equal(plans.priceFor(SETTINGS, 'helper', 'plus', 'month'), 15);
  assert.equal(plans.priceFor(SETTINGS, 'helper', 'pro', 'year'), 390);
  assert.equal(plans.priceFor(SETTINGS, 'newcomer', 'plus', 'month'), 12);
  assert.equal(plans.priceFor(SETTINGS, 'helper', 'free', 'month'), null);
  assert.equal(plans.priceFor(SETTINGS, 'newcomer', 'pro', 'month'), null);
  assert.equal(plans.priceFor(SETTINGS, 'helper', 'plus', 'week'), null);
});

test('a period ends on the same day next month / year', () => {
  assert.equal(plans.periodEnd('2026-12-07T10:00:00Z', 'month').toISOString(), '2027-01-07T10:00:00.000Z');
  assert.equal(plans.periodEnd('2026-12-07T10:00:00Z', 'year').toISOString(), '2027-12-07T10:00:00.000Z');
});

test('web plans need paid plans switched on', () => {
  assert.equal(plans.webPlansOpen({ ...SETTINGS, paid_plans_enabled: false }), false);
  assert.equal(plans.webPlansOpen(SETTINGS), true); // FLITT_TEST counts as configured
});

// ── applyPlanOrder with a small fake database ───────────────────────────
let rows;
let calls;
function fakeDb() {
  supabaseAdmin.from = (name) => {
    rows[name] = rows[name] || [];
    const q = { f: [], update: null, upsert: null, single: false, sel: false };
    const ok = (r) => q.f.every(([k, op, v]) =>
      op === 'eq' ? r[k] === v
        : op === 'in' ? v.includes(r[k])
          : op === 'gt' ? r[k] > v
            : op === 'lte' ? r[k] <= v
              : op === 'is' ? (r[k] ?? null) === v : true);
    const run = () => {
      if (q.upsert) {
        const i = rows[name].findIndex((r) => r.store_ref === q.upsert.store_ref);
        if (i >= 0) rows[name][i] = { ...rows[name][i], ...q.upsert };
        else rows[name].push({ id: `s${rows[name].length + 1}`, ...q.upsert });
        return { data: null, error: null };
      }
      const hit = rows[name].filter(ok);
      if (q.update) hit.forEach((r) => Object.assign(r, q.update));
      return { data: q.single ? hit[0] || null : hit, error: null };
    };
    const c = {
      select: () => c, limit: () => c, order: () => c,
      eq: (k, v) => { q.f.push([k, 'eq', v]); return c; },
      in: (k, v) => { q.f.push([k, 'in', v]); return c; },
      gt: (k, v) => { q.f.push([k, 'gt', v]); return c; },
      lte: (k, v) => { q.f.push([k, 'lte', v]); return c; },
      is: (k, v) => { q.f.push([k, 'is', v]); return c; },
      update: (u) => { q.update = u; return c; },
      upsert: (u) => { q.upsert = u; return c; },
      maybeSingle: () => { q.single = true; return Promise.resolve(run()); },
      then: (a, b) => Promise.resolve(run()).then(a, b),
    };
    return c;
  };
}
function reset() {
  rows = {
    plan_checkouts: [{
      id: 'c1', user_id: 'u1', side: 'helper', tier: 'pro', period: 'month', amount: 39,
      flitt_order_id: 'lkp-c1', status: 'pending',
    }],
    profiles: [{ id: 'u1', email: 'h@example.com', full_name: 'Helper', language: 'en' }],
    store_subscriptions: [],
  };
  calls = [];
  fakeDb();
  planGrants.recomputePlan = async (id) => { calls.push(['recompute', id]); };
  emailService.sendNotificationEmail = async (p) => { calls.push(['email', p.title]); };
  flitt.reverse = async (id, amount) => { calls.push(['reverse', id, amount]); };
}

test('an approved payment becomes a one-month web plan, once', async () => {
  reset();
  const order = { order_id: 'lkp-c1', order_status: 'approved', amount: '3900', currency: 'GEL' };
  const r = await plans.applyPlanOrder(order);
  assert.equal(r.status, 'paid');
  assert.equal(rows.plan_checkouts[0].status, 'paid');
  const sub = rows.store_subscriptions[0];
  assert.equal(sub.platform, 'web');
  assert.equal(sub.tier, 'pro');
  assert.equal(sub.auto_renew, false);
  assert.ok(new Date(sub.expires_at) > new Date(Date.now() + 27 * 86400000));
  assert.deepEqual(calls.map((c) => c[0]), ['recompute', 'email']);

  // Flitt retries the callback: nothing happens twice.
  await plans.applyPlanOrder(order);
  assert.equal(rows.store_subscriptions.length, 1);
  assert.equal(calls.filter((c) => c[0] === 'recompute').length, 1);
});

test('paying before the end extends the current period', async () => {
  reset();
  const end = new Date(Date.now() + 10 * 86400000).toISOString();
  rows.store_subscriptions.push({
    id: 'old', user_id: 'u1', platform: 'web', side: 'helper', tier: 'pro', status: 'active',
    store_ref: 'lkp-old', expires_at: end,
  });
  await plans.applyPlanOrder({ order_id: 'lkp-c1', order_status: 'approved', amount: '3900', currency: 'GEL' });
  const added = rows.store_subscriptions.find((s) => s.store_ref === 'lkp-c1');
  assert.equal(added.expires_at, plans.periodEnd(end, 'month').toISOString());
});

test('a wrong amount is refunded and no plan is given', async () => {
  reset();
  const r = await plans.applyPlanOrder({ order_id: 'lkp-c1', order_status: 'approved', amount: '100', currency: 'GEL' });
  assert.equal(r.status, 'failed');
  assert.equal(rows.store_subscriptions.length, 0);
  assert.deepEqual(calls[0], ['reverse', 'lkp-c1', 1]);
});

test('a declined payment marks the checkout and gives nothing', async () => {
  reset();
  const r = await plans.applyPlanOrder({ order_id: 'lkp-c1', order_status: 'declined' });
  assert.equal(r.status, 'declined');
  assert.equal(rows.plan_checkouts[0].status, 'declined');
  assert.equal(rows.store_subscriptions.length, 0);
});

test('reminder emails go once, 3 days before a web plan ends', async () => {
  reset();
  const now = new Date();
  rows.plan_checkouts = [];
  rows.store_subscriptions.push({
    id: 'w1', user_id: 'u1', platform: 'web', side: 'helper', tier: 'plus', status: 'active',
    expires_at: new Date(now.getTime() + 2 * 86400000).toISOString(), reminded_at: null,
  });
  const first = await plans.planCronTick(now);
  assert.equal(first.reminded, 1);
  const second = await plans.planCronTick(now);
  assert.equal(second.reminded, 0);
});
