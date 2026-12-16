// src/routes/adminGrowthRoutes.js
// Recruiting and monitoring for the admin (mounted at /admin/growth).
//
//   GET   /admin/growth/overview?days=30&include_test=0   website traffic (PostHog) + sign-ups (DB)
//   GET   /admin/growth/live                               the latest website events
//   GET   /admin/growth/leads?type=waitlist|provider|contact|service|city&status=&q=&include_test=0
//   PATCH /admin/growth/leads/:type/:id                    { status?, notes?, is_test? }
//   GET   /admin/growth/journey?ph_id=...                  one visitor's website events
//   GET   /admin/growth/users/:id/timeline                 everything one app user did (DB)
//   PATCH /admin/growth/users/:id                          { is_test }
//
// Test, demo and team rows carry is_test = true and are left out unless
// include_test=1. Website events from the team's own browsers carry the
// lk_internal property (set by visiting the site with ?lk_internal=1) and are
// always left out.
const express = require('express');
const router = express.Router();
const { supabaseAdmin } = require('../config/supabase');
const authenticateAdmin = require('../middleware/adminMiddleware');
const { hogql, isConfigured } = require('../services/posthog');

router.use(authenticateAdmin);

const DAY = 24 * 3600 * 1000;
const clampDays = (v) => Math.min(Math.max(parseInt(v, 10) || 30, 1), 180);
const truthy = (v) => v === '1' || v === 'true';
const LEAD_KINDS = ['provider', 'contact', 'service', 'city'];
const LEAD_STATUS = {
  waitlist: ['new', 'contacted', 'joined', 'spam'],
  request: ['new', 'contacted', 'approved', 'handled', 'spam'],
};
// Website events from the team's own browsers are never counted.
const REAL = 'properties.lk_internal IS NULL';
const CTA_EVENTS = ['hero_cta', 'nav_cta', 'dock_cta', 'footer_cta', 'provider_cta', 'partner_cta'];

/** Groups a source (utm_source or referring domain) into a channel. */
function channelOf(source, medium) {
  const s = String(source || '').toLowerCase();
  const m = String(medium || '').toLowerCase();
  if (/cpc|paid|ppc|ads?$/.test(m)) return 'Paid';
  if (!s || s === '$direct') return 'Direct';
  if (/instagram|facebook|fb\.|tiktok|t\.co|twitter|x\.com|linkedin|lnkd|telegram|t\.me|whatsapp|wa\.me|youtube|threads|reddit|vk\.com|snapchat|pinterest/.test(s)) return 'Social';
  if (/google|bing|yandex|duckduckgo|yahoo|ecosia|baidu|brave/.test(s)) return 'Search';
  if (/mail|newsletter|gmail|outlook/.test(s)) return 'Email';
  return 'Referral';
}

/** Counts per yyyy-mm-dd from rows with created_at. */
function perDay(rows) {
  const out = {};
  for (const r of rows || []) {
    const d = String(r.created_at || '').slice(0, 10);
    if (d) out[d] = (out[d] || 0) + 1;
  }
  return out;
}

/** Every day in the range, oldest first. */
function dayList(days, now = new Date()) {
  const list = [];
  for (let i = days - 1; i >= 0; i--) list.push(new Date(now.getTime() - i * DAY).toISOString().slice(0, 10));
  return list;
}

// ── PostHog part of the overview ─────────────────────────────────────────────
async function websiteStats(days) {
  const since = `timestamp > now() - INTERVAL ${days} DAY`; // days is a clamped integer
  const pv = `event = '$pageview' AND ${since} AND ${REAL}`;
  const ctaList = CTA_EVENTS.map((e) => `'${e}'`).join(', ');
  const q = {
    totals: `SELECT count(DISTINCT distinct_id) AS visitors, count(DISTINCT properties.$session_id) AS sessions, count() AS pageviews FROM events WHERE ${pv}`,
    daily: `SELECT toString(toDate(timestamp)) AS day, count(DISTINCT distinct_id) AS visitors, count() AS pageviews FROM events WHERE ${pv} GROUP BY day ORDER BY day`,
    sources: `SELECT src AS source, med AS medium, camp AS campaign, count() AS sessions FROM (
        SELECT properties.$session_id AS sid,
          argMin(coalesce(nullIf(properties.utm_source, ''), nullIf(properties.$referring_domain, ''), '$direct'), timestamp) AS src,
          argMin(properties.utm_medium, timestamp) AS med,
          argMin(properties.utm_campaign, timestamp) AS camp
        FROM events WHERE ${pv} GROUP BY sid)
      GROUP BY source, medium, campaign ORDER BY sessions DESC LIMIT 40`,
    pages: `SELECT properties.$pathname AS path, count() AS views, count(DISTINCT distinct_id) AS visitors FROM events WHERE ${pv} GROUP BY path ORDER BY views DESC LIMIT 25`,
    countries: `SELECT coalesce(properties.$geoip_country_name, 'Unknown') AS name, count(DISTINCT distinct_id) AS visitors FROM events WHERE ${pv} GROUP BY name ORDER BY visitors DESC LIMIT 15`,
    cities: `SELECT coalesce(properties.$geoip_city_name, 'Unknown') AS name, count(DISTINCT distinct_id) AS visitors FROM events WHERE ${pv} GROUP BY name ORDER BY visitors DESC LIMIT 15`,
    devices: `SELECT coalesce(properties.$device_type, 'Unknown') AS name, count(DISTINCT distinct_id) AS visitors FROM events WHERE ${pv} GROUP BY name ORDER BY visitors DESC`,
    browsers: `SELECT coalesce(properties.$browser, 'Unknown') AS name, count(DISTINCT distinct_id) AS visitors FROM events WHERE ${pv} GROUP BY name ORDER BY visitors DESC LIMIT 8`,
    languages: `SELECT coalesce(properties.lang, 'en') AS name, count(DISTINCT distinct_id) AS visitors FROM events WHERE ${pv} GROUP BY name ORDER BY visitors DESC`,
    actions: `SELECT event, count() AS times, count(DISTINCT distinct_id) AS people FROM events
      WHERE ${since} AND ${REAL} AND NOT startsWith(event, '$') GROUP BY event ORDER BY times DESC LIMIT 40`,
    funnel: `SELECT
        count(DISTINCT if(event = '$pageview', distinct_id, NULL)) AS visited,
        count(DISTINCT if(event IN (${ctaList}), distinct_id, NULL)) AS clicked,
        count(DISTINCT if(event = 'form_started', distinct_id, NULL)) AS started,
        count(DISTINCT if(event IN ('waitlist_submitted', 'provider_application'), distinct_id, NULL)) AS finished
      FROM events WHERE ${since} AND ${REAL}`,
    consent: `SELECT properties.choice AS choice, count() AS times FROM events WHERE event = 'cookie_consent' AND ${since} AND ${REAL} GROUP BY choice`,
    engagement: `SELECT avg(dur) AS avg_seconds, countIf(n = 1) AS bounced, count() AS sessions FROM (
        SELECT properties.$session_id AS sid, dateDiff('second', min(timestamp), max(timestamp)) AS dur, countIf(event = '$pageview') AS n
        FROM events WHERE ${since} AND ${REAL} AND properties.$session_id IS NOT NULL GROUP BY sid)`,
  };
  const keys = Object.keys(q);
  const settled = await Promise.allSettled(keys.map((k) => hogql(q[k])));
  const out = {};
  const errors = [];
  keys.forEach((k, i) => {
    if (settled[i].status === 'fulfilled') out[k] = settled[i].value;
    else { out[k] = []; errors.push(`${k}: ${settled[i].reason?.message}`); }
  });
  out.sources = out.sources.map((r) => ({ ...r, channel: channelOf(r.source, r.medium) }));
  const channels = {};
  for (const r of out.sources) channels[r.channel] = (channels[r.channel] || 0) + Number(r.sessions || 0);
  out.channels = Object.entries(channels).map(([name, sessions]) => ({ name, sessions })).sort((a, b) => b.sessions - a.sessions);
  return { ...out, errors };
}

// ── Database part of the overview ────────────────────────────────────────────
async function signupStats(days, includeTest) {
  const since = new Date(Date.now() - days * DAY).toISOString();
  const real = (qb) => (includeTest ? qb : qb.eq('is_test', false));
  const [wl, req, users, wlAll, provAll] = await Promise.all([
    real(supabaseAdmin.from('waitlist').select('id, email, created_at, attribution, source, referred_by, ph_id, lang').gte('created_at', since)),
    real(supabaseAdmin.from('website_requests').select('id, email, name, created_at, kind, category, city, attribution, source, ph_id, lang').gte('created_at', since)),
    real(supabaseAdmin.from('profiles').select('created_at, is_service_provider').gte('created_at', since)),
    real(supabaseAdmin.from('waitlist').select('*', { count: 'exact', head: true })),
    real(supabaseAdmin.from('website_requests').select('*', { count: 'exact', head: true }).eq('kind', 'provider')),
  ]);
  for (const r of [wl, req, users]) if (r.error) throw r.error;
  const waitlist = wl.data || [];
  const providers = (req.data || []).filter((r) => r.kind === 'provider');

  // Which sources bring sign-ups (from our own records: works without cookies).
  const bySource = {};
  const add = (row, field) => {
    const a = row.attribution || {};
    const src = a.utm_source || a.referrer_domain || (row.source && row.source !== 'website' ? row.source : '$direct');
    const key = `${src}|${a.utm_campaign || ''}`;
    bySource[key] ||= { source: src, campaign: a.utm_campaign || null, channel: channelOf(src, a.utm_medium), waitlist: 0, providers: 0 };
    bySource[key][field] += 1;
  };
  waitlist.forEach((r) => add(r, 'waitlist'));
  providers.forEach((r) => add(r, 'providers'));
  const referrals = {};
  for (const r of waitlist) if (r.referred_by) referrals[r.referred_by] = (referrals[r.referred_by] || 0) + 1;

  // Newest sign-ups with their emails, so the team knows exactly who joined.
  const recent = [
    ...waitlist.map((r) => ({ type: 'waitlist', id: r.id, email: r.email, name: null, detail: null, created_at: r.created_at, ph_id: r.ph_id, lang: r.lang, attribution: r.attribution, source: r.source })),
    ...(req.data || []).map((r) => ({ type: r.kind, id: r.id, email: r.email, name: r.name, detail: [r.category, r.city].filter(Boolean).join(' · ') || null, created_at: r.created_at, ph_id: r.ph_id, lang: r.lang, attribution: r.attribution, source: r.source })),
  ].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 25);

  return {
    recent,
    totals: {
      waitlist: waitlist.length,
      providers: providers.length,
      other_requests: (req.data || []).length - providers.length,
      app_signups: (users.data || []).length,
      app_providers: (users.data || []).filter((u) => u.is_service_provider).length,
      waitlist_all_time: wlAll.count || 0,
      providers_all_time: provAll.count || 0,
    },
    perDay: { waitlist: perDay(waitlist), providers: perDay(providers), app_signups: perDay(users.data) },
    signupSources: Object.values(bySource).sort((a, b) => (b.waitlist + b.providers) - (a.waitlist + a.providers)),
    topReferrers: Object.entries(referrals).map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count).slice(0, 10),
  };
}

router.get('/overview', async (req, res) => {
  const days = clampDays(req.query.days);
  const includeTest = truthy(req.query.include_test);
  try {
    const [db, web] = await Promise.all([
      signupStats(days, includeTest),
      isConfigured() ? websiteStats(days).catch((e) => ({ errors: [e.message] })) : Promise.resolve(null),
    ]);
    const webDaily = Object.fromEntries((web?.daily || []).map((r) => [r.day, r]));
    const daily = dayList(days).map((d) => ({
      day: d,
      visitors: Number(webDaily[d]?.visitors || 0),
      pageviews: Number(webDaily[d]?.pageviews || 0),
      waitlist: db.perDay.waitlist[d] || 0,
      providers: db.perDay.providers[d] || 0,
      app_signups: db.perDay.app_signups[d] || 0,
    }));
    res.json({
      days,
      posthog: isConfigured(),
      daily,
      totals: { ...db.totals, ...(web?.totals?.[0] || {}) },
      signupSources: db.signupSources,
      recent: db.recent,
      topReferrers: db.topReferrers,
      web: web && {
        funnel: web.funnel?.[0] || null,
        channels: web.channels,
        sources: web.sources,
        pages: web.pages,
        countries: web.countries,
        cities: web.cities,
        devices: web.devices,
        browsers: web.browsers,
        languages: web.languages,
        actions: web.actions,
        consent: web.consent,
        engagement: web.engagement?.[0] || null,
        errors: web.errors,
      },
    });
  } catch (e) {
    console.error('Growth overview error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

router.get('/live', async (req, res) => {
  if (!isConfigured()) return res.json({ posthog: false, events: [] });
  try {
    const events = await hogql(`SELECT timestamp, event, distinct_id, properties.$pathname AS path,
        properties.$geoip_city_name AS city, properties.$geoip_country_code AS country,
        properties.$device_type AS device, properties.lang AS lang
      FROM events WHERE timestamp > now() - INTERVAL 2 DAY AND ${REAL}
        AND event NOT IN ('$pageleave', '$web_vitals', '$set', '$identify', '$feature_flag_called', '$rageclick', '$dead_click')
      ORDER BY timestamp DESC LIMIT 80`, {}, { cacheMs: 15000 });
    res.json({ posthog: true, events: await withPeople(events) });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

/** Adds the email/name of visitors who filled in a form (matched on their PostHog id). */
async function withPeople(events) {
  const ids = [...new Set(events.map((e) => e.distinct_id).filter(Boolean))];
  if (!ids.length) return events;
  const [wl, req] = await Promise.all([
    supabaseAdmin.from('waitlist').select('email, ph_id').in('ph_id', ids),
    supabaseAdmin.from('website_requests').select('email, name, kind, ph_id').in('ph_id', ids),
  ]);
  const who = {};
  for (const r of wl.data || []) who[r.ph_id] = { email: r.email, kind: 'waitlist' };
  for (const r of req.data || []) who[r.ph_id] = { email: r.email, name: r.name, kind: r.kind };
  return events.map((e) => (who[e.distinct_id] ? { ...e, person: who[e.distinct_id] } : e));
}

// One visitor's website journey (their PostHog id is stored on the lead).
router.get('/journey', async (req, res) => {
  const id = String(req.query.ph_id || '').slice(0, 200);
  if (!id) return res.status(400).json({ error: 'ph_id is required', code: 'missing_ph_id' });
  if (!isConfigured()) return res.json({ posthog: false, events: [] });
  try {
    const events = await hogql(`SELECT timestamp, event, properties.$pathname AS path, properties.$referring_domain AS referrer,
        properties.utm_source AS utm_source, properties.utm_campaign AS utm_campaign, properties.$geoip_city_name AS city,
        properties.$geoip_country_name AS country, properties.$device_type AS device, properties.$browser AS browser,
        properties.$os AS os, properties.lang AS lang, properties.$el_text AS clicked
      FROM events WHERE distinct_id = {id} OR person_id = (SELECT person_id FROM person_distinct_ids WHERE distinct_id = {id} LIMIT 1)
      ORDER BY timestamp DESC LIMIT 400`, { id });
    res.json({ posthog: true, events });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// ── Leads ─────────────────────────────────────────────────────────────────────
router.get('/leads', async (req, res) => {
  const type = String(req.query.type || 'waitlist');
  const isWaitlist = type === 'waitlist';
  if (!isWaitlist && !LEAD_KINDS.includes(type)) return res.status(400).json({ error: 'Unknown lead type', code: 'bad_type' });
  try {
    let qb = isWaitlist
      ? supabaseAdmin.from('waitlist').select('id, email, role, lang, source, interests, ref_code, referred_by, place, user_type, pref_lang, challenge, created_at, updated_at, status, notes, is_test, ph_id, attribution')
      : supabaseAdmin.from('website_requests').select('*').eq('kind', type);
    if (!truthy(req.query.include_test)) qb = qb.eq('is_test', false);
    if (req.query.status) qb = qb.eq('status', String(req.query.status));
    const q = String(req.query.q || '').trim().replace(/[%,()]/g, '').slice(0, 80);
    if (q) qb = qb.or(isWaitlist ? `email.ilike.%${q}%` : `email.ilike.%${q}%,name.ilike.%${q}%`);
    const { data, error } = await qb.order('created_at', { ascending: false }).limit(1000);
    if (error) throw error;

    // Who referred most people (waitlist share codes).
    let referralCounts = {};
    if (isWaitlist) {
      for (const r of data) if (r.referred_by) referralCounts[r.referred_by] = (referralCounts[r.referred_by] || 0) + 1;
    }
    // Leads that already have an app account.
    const emails = [...new Set(data.map((r) => r.email))];
    const accounts = {};
    for (let i = 0; i < emails.length; i += 200) {
      const { data: profs } = await supabaseAdmin.from('profiles').select('id, email, is_service_provider').in('email', emails.slice(i, i + 200));
      for (const p of profs || []) accounts[p.email] = { id: p.id, is_service_provider: p.is_service_provider };
    }
    res.json({
      type,
      statuses: LEAD_STATUS[isWaitlist ? 'waitlist' : 'request'],
      leads: data.map((r) => ({ ...r, account: accounts[r.email] || null, referrals: isWaitlist ? referralCounts[r.ref_code] || 0 : undefined })),
    });
  } catch (e) {
    console.error('Leads error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

router.patch('/leads/:type/:id', async (req, res) => {
  const isWaitlist = req.params.type === 'waitlist';
  if (!isWaitlist && !LEAD_KINDS.includes(req.params.type)) return res.status(400).json({ error: 'Unknown lead type', code: 'bad_type' });
  const b = req.body || {};
  const patch = {};
  if (b.status !== undefined) {
    if (!LEAD_STATUS[isWaitlist ? 'waitlist' : 'request'].includes(b.status)) return res.status(400).json({ error: 'Unknown status', code: 'bad_status' });
    patch.status = b.status;
  }
  if (b.notes !== undefined) patch.notes = String(b.notes || '').slice(0, 4000) || null;
  if (b.is_test !== undefined) patch.is_test = b.is_test === true;
  if (!Object.keys(patch).length) return res.status(400).json({ error: 'Nothing to change', code: 'empty_patch' });
  if (isWaitlist) patch.updated_at = new Date().toISOString();
  try {
    const { data, error } = await supabaseAdmin.from(isWaitlist ? 'waitlist' : 'website_requests')
      .update(patch).eq('id', req.params.id).select('id, status, notes, is_test').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Lead not found', code: 'not_found' });
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── App users ─────────────────────────────────────────────────────────────────
router.patch('/users/:id', async (req, res) => {
  if (typeof req.body?.is_test !== 'boolean') return res.status(400).json({ error: 'is_test must be true or false', code: 'bad_is_test' });
  const { data, error } = await supabaseAdmin.from('profiles').update({ is_test: req.body.is_test }).eq('id', req.params.id).select('id, is_test').maybeSingle();
  if (error) return res.status(500).json({ error: error.message });
  if (!data) return res.status(404).json({ error: 'User not found', code: 'not_found' });
  res.json(data);
});

/** Builds a newest-first list of what one user did, from the database. */
function buildTimeline({ profile, services, asClient, asProvider, reviews, tickets, swaps, reports, groups, waitlist, requests }) {
  const t = [];
  const push = (at, kind, title, detail = null, ref = null) => { if (at) t.push({ at, kind, title, detail, ref }); };
  if (profile) push(profile.created_at, 'account', 'Created an account', profile.signup_platform ? `on ${profile.signup_platform}` : null);
  if (profile?.provider_submitted_at) push(profile.provider_submitted_at, 'provider', 'Applied to become a provider');
  if (profile?.provider_reviewed_at) push(profile.provider_reviewed_at, 'provider', `Provider review: ${profile.provider_review_status}`, profile.provider_review_reason);
  if (profile?.phone_verified_at) push(profile.phone_verified_at, 'account', 'Verified their phone');
  if (profile?.last_active_at) push(profile.last_active_at, 'active', 'Last active in the app');
  for (const w of waitlist || []) push(w.created_at, 'website', 'Joined the waitlist', [w.source, w.attribution?.utm_campaign].filter(Boolean).join(' · ') || null);
  for (const r of requests || []) push(r.created_at, 'website', `Website form: ${r.kind}`, r.category || r.message || null);
  for (const s of services || []) push(s.created_at, 'listing', `Created listing "${s.title}"`, `${s.status}${s.price != null ? ` · ${s.price} ${s.currency || 'GEL'}` : ''}`, s.id);
  for (const b of asClient || []) push(b.created_at, 'booking', `Booked "${b.services?.title || 'a service'}"`, `${b.status} · ${b.total_amount ?? b.total_price ?? '?'} GEL`, b.id);
  for (const b of asProvider || []) push(b.created_at, 'booking', `Received a booking for "${b.services?.title || 'a service'}"`, b.status, b.id);
  for (const b of [...(asClient || []), ...(asProvider || [])]) {
    if (b.completed_at) push(b.completed_at, 'booking', 'Booking completed', b.services?.title || null, b.id);
    if (b.cancelled_at) push(b.cancelled_at, 'booking', 'Booking cancelled', b.services?.title || null, b.id);
  }
  for (const r of reviews || []) push(r.created_at, 'review', `Left a ${r.rating}★ review`, r.comment);
  for (const s of tickets || []) push(s.created_at, 'support', `Support ticket: ${s.subject}`, s.status);
  for (const s of swaps || []) push(s.created_at, 'swap', 'Proposed a skill swap', s.status);
  for (const r of reports || []) push(r.created_at, 'report', 'Reported someone', r.reason);
  for (const g of groups || []) push(g.joined_at, 'group', `Joined group "${g.groups?.name || ''}"`);
  return t.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

router.get('/users/:id/timeline', async (req, res) => {
  const id = req.params.id;
  try {
    const { data: profile, error } = await supabaseAdmin.from('profiles').select('*').eq('id', id).maybeSingle();
    if (error) throw error;
    if (!profile) return res.status(404).json({ error: 'User not found', code: 'not_found' });
    const safe = (p) => p.then((r) => r.data || []).catch(() => []);
    const bookingCols = 'id, created_at, status, total_amount, total_price, completed_at, cancelled_at, services(title)';
    const [services, asClient, asProvider, reviews, tickets, swaps, reports, groups, waitlist, requests] = await Promise.all([
      safe(supabaseAdmin.from('services').select('id, created_at, title, status, price, currency').eq('provider_id', id)),
      safe(supabaseAdmin.from('bookings').select(bookingCols).eq('client_id', id)),
      safe(supabaseAdmin.from('bookings').select(bookingCols).eq('provider_id', id)),
      safe(supabaseAdmin.from('reviews').select('created_at, rating, comment').eq('reviewer_id', id)),
      safe(supabaseAdmin.from('support_tickets').select('created_at, subject, status').eq('user_id', id)),
      safe(supabaseAdmin.from('swap_requests').select('created_at, status').eq('proposer_id', id)),
      safe(supabaseAdmin.from('user_reports').select('created_at, reason').eq('reporter_id', id)),
      safe(supabaseAdmin.from('group_members').select('joined_at, groups(name)').eq('user_id', id)),
      profile.email ? safe(supabaseAdmin.from('waitlist').select('created_at, source, attribution, ph_id').eq('email', profile.email)) : [],
      profile.email ? safe(supabaseAdmin.from('website_requests').select('created_at, kind, category, message, ph_id').eq('email', profile.email)) : [],
    ]);
    const timeline = buildTimeline({ profile, services, asClient, asProvider, reviews, tickets, swaps, reports, groups, waitlist, requests });
    const phIds = [...new Set([...waitlist, ...requests].map((r) => r.ph_id).filter(Boolean))];
    res.json({
      profile,
      counts: {
        listings: services.length, bookings_made: asClient.length, bookings_received: asProvider.length,
        reviews: reviews.length, tickets: tickets.length, swaps: swaps.length, groups: groups.length,
      },
      ph_ids: phIds,
      timeline,
    });
  } catch (e) {
    console.error('User timeline error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
module.exports.channelOf = channelOf;
module.exports.buildTimeline = buildTimeline;
module.exports.dayList = dayList;
module.exports.websiteStats = websiteStats;
