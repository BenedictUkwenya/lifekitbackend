const express = require('express');
const router = express.Router();
const { supabaseAdmin } = require('../config/supabase');
const authenticateToken = require('../middleware/authMiddleware');
const { isBlockedBetween, BLOCKED } = require('../services/blocks');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { t, getUserLang } = require('../utils/translate');
const { notifyUser } = require('../services/notificationService');
const { BOOKING_STATUS } = require('../config/bookingStatus');
const { getSettings } = require('../config/settings');
const {
  SwapError, cleanTerms, diffTerms, roleOf, otherUserId, turnOf, assertCanRespond,
  expiryFrom, placeLabel, matchesWants, sessionHappened,
} = require('../services/swaps');
const { syncSwaps } = require('../services/swapLifecycle');
const { maskContacts } = require('../services/contactMask');

// Before a swap is agreed, contact details stay hidden (same rule as
// enquiries and booking requests), so people can't arrange it off LifeKit.
const masked = (text) => (text ? maskContacts(text).text : text);

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// ── Language helper (Accept-Language → en|ka|ru) ────────────────────────────
function swapGetLang(req) {
  const raw = (req.headers['accept-language'] || '')
    .toString()
    .toLowerCase()
    .split(',')[0]
    .split('-')[0]
    .trim();
  return ['en', 'ka', 'ru'].includes(raw) ? raw : 'en';
}

function swapLanguageName(lang) {
  if (lang === 'ka') return 'Georgian (ქართული)';
  if (lang === 'ru') return 'Russian (Русский)';
  return 'English';
}

function swapLanguageInstruction(lang) {
  if (lang === 'en') return 'Write all human-readable strings in clear, natural English.';
  return `IMPORTANT: Write every human-readable string value in ${swapLanguageName(lang)}.
Use proper native grammar and phrasing. Do NOT translate JSON keys.`;
}

const SWAP_FALLBACK_MODELS = [
  'gemini-flash-latest',
  'gemini-flash-lite-latest',
  'gemini-2.5-flash',
];

async function generateSwapAI(systemInstruction, userPrompt) {
  let lastError;
  for (const modelName of SWAP_FALLBACK_MODELS) {
    try {
      const model = genAI.getGenerativeModel({ model: modelName, systemInstruction });
      const result = await model.generateContent(userPrompt);
      return result.response.text();
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

function stripFences(text) {
  return text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
}
// ── Shared helpers (v2) ─────────────────────────────────────────────────────
const SWAP_SELECT = `
  *,
  proposer:profiles!proposer_id ( id, full_name, profile_picture_url ),
  target_user:profiles!target_user_id ( id, full_name, profile_picture_url ),
  proposer_service:services!proposer_service_id ( id, title, image_urls, price, description, category_id, location_text ),
  target_service:services!target_service_id ( id, title, image_urls, price, description, category_id, location_text ),
  booking:bookings!booking_id ( id, status, client_confirmed, provider_confirmed, scheduled_time ),
  reverse_booking:bookings!reverse_booking_id ( id, status, client_confirmed, provider_confirmed, scheduled_time )
`;

function sendSwapError(res, err, fallback) {
  if (err instanceof SwapError) return res.status(err.status).json({ error: err.message, code: err.code });
  console.error(fallback, err?.message || err);
  return res.status(500).json({ error: fallback });
}

async function loadSwap(id) {
  const { data } = await supabaseAdmin.from('swap_requests').select('*').eq('id', id).maybeSingle();
  return data;
}

async function profileBasics(userId) {
  const { data } = await supabaseAdmin.from('profiles')
    .select('id, full_name, language').eq('id', userId).maybeSingle();
  return data || {};
}

async function logEvent(swapId, actorId, kind, { changes = null, note = null } = {}) {
  const { error } = await supabaseAdmin.from('swap_events')
    .insert({ swap_id: swapId, actor_id: actorId, kind, changes, note });
  if (error) console.warn('swap event not saved:', error.message);
}

async function notifySwap(userId, key, vars, type, swapId) {
  const p = await profileBasics(userId);
  const lang = getUserLang(p);
  await notifyUser({
    userId,
    title: t(`notifications.${key}.title`, lang, vars),
    message: t(`notifications.${key}.message`, lang, vars),
    type,
    referenceId: swapId,
  });
}

/**
 * Bring swaps up to date before showing them: expire unanswered offers and
 * close accepted swaps whose sessions are over (completed / partial).
 */
async function tidySwaps(rows) {
  const settings = await getSettings();
  // Sessions normally arrive joined; fetch any that didn't.
  const missing = rows.flatMap((s) => [
    s.booking_id && !s.booking ? s.booking_id : null,
    s.reverse_booking_id && !s.reverse_booking ? s.reverse_booking_id : null,
  ]).filter(Boolean);
  if (missing.length) {
    const { data } = await supabaseAdmin.from('bookings')
      .select('id, status, client_confirmed, provider_confirmed, scheduled_time').in('id', missing);
    const byId = Object.fromEntries((data || []).map((b) => [b.id, b]));
    rows = rows.map((s) => ({
      ...s,
      booking: s.booking || byId[s.booking_id] || null,
      reverse_booking: s.reverse_booking || byId[s.reverse_booking_id] || null,
    }));
  }
  return syncSwaps(rows, { now: new Date(), settings });
}

/** Adds what the app needs to draw a swap from the viewer's side. */
function viewFor(swap, userId) {
  const role = roleOf(swap, userId);
  const happened = swap.status === 'accepted' && sessionHappened(swap);
  return {
    ...swap,
    my_role: role,
    // Once a session took place nobody can cancel the swap (the other person
    // would have given theirs for nothing); report a problem instead.
    can_cancel: ['pending', 'accepted'].includes(swap.status) && !happened,
    cancel_blocked: happened ? 'session_happened' : null,
    turn_user_id: swap.status === 'pending' ? turnOf(swap) : null,
    my_turn: swap.status === 'pending' && turnOf(swap) === userId,
  };
}

/** Check a counter's service choices belong to the right people. */
async function assertServices(swap, terms) {
  const ids = ['proposer_service_id', 'target_service_id'].filter((k) => terms[k]);
  for (const k of ids) {
    const owner = k === 'proposer_service_id' ? swap.proposer_id : swap.target_user_id;
    const { data: svc } = await supabaseAdmin.from('services')
      .select('id, provider_id, status').eq('id', terms[k]).maybeSingle();
    if (!svc || svc.provider_id !== owner) throw new SwapError('That service is not theirs to swap.', 'bad_service', 403);
    if (svc.status && svc.status !== 'active') throw new SwapError('That service is not available right now.', 'service_inactive', 409);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /swap-requests
// Propose a swap: I offer my service for one of theirs (or a category).
// Each half can carry its own time, place and length.
// ─────────────────────────────────────────────────────────────────────────────
router.post('/', authenticateToken, async (req, res) => {
  const proposerId = req.user.id;
  const {
    proposer_service_id,
    target_user_id,
    target_service_id,
    target_category_id,
    target_category_name,
    service_type = 'Default',
    notes,
    scheduled_time,
    ai_match_score = 0,
    ai_match_reason = '',
  } = req.body;

  const clampedScore = Math.min(Math.max(Number(ai_match_score) || 0, 0), 100);

  if (!proposer_service_id || !target_user_id) {
    return res.status(400).json({ error: 'proposer_service_id and target_user_id are required.' });
  }
  if (proposerId === target_user_id) {
    return res.status(400).json({ error: 'You cannot swap with yourself.' });
  }
  if (await isBlockedBetween(proposerId, target_user_id)) return res.status(403).json(BLOCKED);

  try {
    // Older app versions send one scheduled_time: use it for both halves.
    const terms = cleanTerms({
      proposer_time: scheduled_time,
      target_time: scheduled_time,
      ...req.body,
    });

    const { data: myService, error: svcErr } = await supabaseAdmin
      .from('services')
      .select('id, title, provider_id')
      .eq('id', proposer_service_id)
      .single();
    if (svcErr || !myService || myService.provider_id !== proposerId) {
      return res.status(403).json({ error: 'You do not own this service.' });
    }
    if (target_service_id) {
      await assertServices({ proposer_id: proposerId, target_user_id }, { target_service_id });
    }

    const { data: existing } = await supabaseAdmin
      .from('swap_requests')
      .select('id')
      .eq('proposer_id', proposerId)
      .eq('proposer_service_id', proposer_service_id)
      .eq('target_user_id', target_user_id)
      .eq('status', 'pending')
      .maybeSingle();
    if (existing) {
      return res.status(409).json({ error: 'You already have a pending proposal for this match.', code: 'duplicate', swap_id: existing.id });
    }

    const settings = await getSettings();
    const { data: swap, error: insertErr } = await supabaseAdmin
      .from('swap_requests')
      .insert({
        ...terms,
        proposer_id: proposerId,
        proposer_service_id,
        target_user_id,
        target_service_id: target_service_id || null,
        target_category_id: target_category_id || null,
        target_category_name: target_category_name || null,
        service_type,
        notes: notes ? masked(String(notes).slice(0, 1000)) : null,
        scheduled_time: terms.target_time || terms.proposer_time || null,
        ai_match_score: clampedScore,
        ai_match_reason,
        status: 'pending',
        turn_user_id: target_user_id,
        round: 1,
        expires_at: expiryFrom(new Date(), settings),
      })
      .select()
      .single();
    if (insertErr) throw insertErr;

    await logEvent(swap.id, proposerId, 'proposed', { note: swap.notes });

    const me = await profileBasics(proposerId);
    await notifySwap(target_user_id, 'swapProposal', {
      name: me.full_name || req.user.full_name || 'Someone',
      service: myService.title,
    }, 'swap_proposal', swap.id);

    return res.status(201).json({ swap });
  } catch (err) {
    return sendSwapError(res, err, 'Failed to create swap request.');
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /swap-requests/incoming   — swaps other people started with me
// GET /swap-requests/outgoing   — swaps I started
// Both include every status so the app can show active and past swaps.
// ─────────────────────────────────────────────────────────────────────────────
async function listSwaps(req, res, column) {
  const userId = req.user.id;
  try {
    const { data, error } = await supabaseAdmin
      .from('swap_requests')
      .select(SWAP_SELECT)
      .eq(column, userId)
      .order('updated_at', { ascending: false })
      .limit(100);
    if (error) throw error;
    const rows = await tidySwaps(data || []);
    return res.json({ swaps: rows.map((s) => viewFor(s, userId)) });
  } catch (err) {
    console.error(`GET /swap-requests (${column}) error:`, err.message);
    return res.status(500).json({ error: 'Failed to fetch swaps.' });
  }
}
router.get('/incoming', authenticateToken, (req, res) => listSwaps(req, res, 'target_user_id'));
router.get('/outgoing', authenticateToken, (req, res) => listSwaps(req, res, 'proposer_id'));

// ─────────────────────────────────────────────────────────────────────────────
// Wants list — skills someone is looking for. Easy to add/remove any time.
// GET /swap-requests/wants          → mine
// POST /swap-requests/wants         { label, category_id? }
// DELETE /swap-requests/wants/:id
// ─────────────────────────────────────────────────────────────────────────────
async function wantsOf(userIds) {
  if (!userIds.length) return {};
  const { data } = await supabaseAdmin.from('swap_wants')
    .select('id, user_id, label, category_id, created_at')
    .in('user_id', userIds).order('created_at', { ascending: true });
  const out = {};
  for (const w of data || []) (out[w.user_id] ||= []).push(w);
  return out;
}

// GET /swap-requests/stats/:userId → { swaps_completed }
// A trust signal on listings: how many swaps this person has finished.
router.get('/stats/:userId', authenticateToken, async (req, res) => {
  try {
    const userId = String(req.params.userId);
    if (!/^[0-9a-f-]{36}$/i.test(userId)) return res.status(400).json({ error: 'Invalid user.' });
    const { count } = await supabaseAdmin.from('swap_requests')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'completed')
      .or(`proposer_id.eq.${userId},target_user_id.eq.${userId}`);
    return res.json({ swaps_completed: count || 0 });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to load swap stats.' });
  }
});

router.get('/wants', authenticateToken, async (req, res) => {
  try {
    const map = await wantsOf([req.user.id]);
    return res.json({ wants: map[req.user.id] || [] });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to load your wants.' });
  }
});

router.post('/wants', authenticateToken, async (req, res) => {
  const label = String(req.body?.label || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  if (!label) return res.status(400).json({ error: 'Type what you are looking for.', code: 'empty' });
  try {
    const { count } = await supabaseAdmin.from('swap_wants')
      .select('id', { count: 'exact', head: true }).eq('user_id', req.user.id);
    if ((count || 0) >= 20) return res.status(409).json({ error: 'You can keep up to 20 wants. Remove one first.', code: 'too_many' });
    const { data, error } = await supabaseAdmin.from('swap_wants')
      .insert({ user_id: req.user.id, label, category_id: req.body?.category_id ? String(req.body.category_id) : null })
      .select().single();
    if (error) {
      if (error.code === '23505') return res.status(409).json({ error: 'Already on your list.', code: 'duplicate' });
      throw error;
    }
    return res.status(201).json({ want: data });
  } catch (err) {
    console.error('POST /swap-requests/wants error:', err.message);
    return res.status(500).json({ error: 'Failed to save.' });
  }
});

// GET /swap-requests/wants/of/:userId — someone's wants (shown on their profile).
router.get('/wants/of/:userId', authenticateToken, async (req, res) => {
  try {
    const map = await wantsOf([req.params.userId]);
    return res.json({ wants: (map[req.params.userId] || []).map((w) => ({ id: w.id, label: w.label })) });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to load wants.' });
  }
});

router.delete('/wants/:wantId', authenticateToken, async (req, res) => {
  try {
    await supabaseAdmin.from('swap_wants').delete().eq('id', req.params.wantId).eq('user_id', req.user.id);
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to remove.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /swap-requests/available-services
// Services from OTHER providers open for swaps. Mutual matches come first:
//   matches_my_wants   — it's something on my wants list
//   wants_what_i_offer — its owner wants one of my services
// ─────────────────────────────────────────────────────────────────────────────
router.get('/available-services', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  try {
    const [{ data, error }, { data: mine }] = await Promise.all([
      supabaseAdmin
        .from('services')
        .select(`
          id, title, description, price, pricing_type, image_urls, category_id, location_text, average_rating, total_reviews,
          provider:profiles!provider_id ( id, full_name, profile_picture_url ),
          category:service_categories!category_id ( id, name )
        `)
        .eq('is_skill_swap_available', true)
        .eq('status', 'active')
        .neq('provider_id', userId)
        .order('created_at', { ascending: false })
        .limit(60),
      supabaseAdmin.from('services')
        .select('id, title, category_id, category:service_categories!category_id ( id, name )')
        .eq('provider_id', userId).eq('status', 'active'),
    ]);
    if (error) throw error;

    const providerIds = [...new Set((data || []).map((s) => s.provider?.id).filter(Boolean))];
    const wants = await wantsOf([userId, ...providerIds]);
    const myWants = wants[userId] || [];

    const services = (data || []).map((s) => {
      const theirWants = wants[s.provider?.id] || [];
      const matches_my_wants = matchesWants(s, myWants);
      const wants_what_i_offer = (mine || []).some((m) => matchesWants(m, theirWants));
      return {
        ...s,
        provider_wants: theirWants.map((w) => w.label),
        matches_my_wants,
        wants_what_i_offer,
        mutual_match: matches_my_wants && wants_what_i_offer,
      };
    });
    const rank = (s) => (s.mutual_match ? 0 : s.matches_my_wants ? 1 : s.wants_what_i_offer ? 2 : 3);
    services.sort((a, b) => rank(a) - rank(b));
    return res.json({ services: services.slice(0, 40), my_wants: myWants });
  } catch (err) {
    console.error('GET /swap-requests/available-services error:', err);
    return res.status(500).json({ error: 'Failed to load swap-available services.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /swap-requests/board
// Public swap board – recent pending proposals with offer & want info
// ─────────────────────────────────────────────────────────────────────────────
router.get('/board', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  const { limit = 30, offset = 0 } = req.query;
  try {
    const { data, error } = await supabaseAdmin
      .from('swap_requests')
      .select(`
        id, target_category_name, service_type, notes, ai_match_score, ai_match_reason, created_at,
        proposer:profiles!proposer_id ( id, full_name, profile_picture_url ),
        proposer_service:services!proposer_service_id ( id, title, image_urls, price, description )
      `)
      .eq('status', 'pending')
      .is('target_user_id', null)
      .neq('proposer_id', userId)
      .order('created_at', { ascending: false })
      .range(Number(offset), Number(offset) + Number(limit) - 1);

    if (error) throw error;
    return res.json({ board: data || [] });
  } catch (err) {
    console.error('GET /swap-requests/board error:', err);
    return res.status(500).json({ error: 'Failed to load swap board.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// PUT /swap-requests/:id/counter
// The person whose turn it is changes the terms; the other person answers next.
// Body: any of proposer_/target_ service_id, time, place_type, place, minutes,
//       plus note. kind: 'asked_instead' when asking for another of their services.
// ─────────────────────────────────────────────────────────────────────────────
router.put('/:id/counter', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  try {
    const swap = await loadSwap(req.params.id);
    if (!swap) throw new SwapError('Swap not found.', 'not_found', 404);
    assertCanRespond(swap, userId);

    const terms = cleanTerms(req.body);
    await assertServices(swap, terms);
    const changes = diffTerms(swap, terms);
    const note = req.body?.note ? masked(String(req.body.note).trim().slice(0, 1000)) : null;
    if (!Object.keys(changes).length && !note) {
      throw new SwapError('Change something or add a message first.', 'no_changes');
    }

    const other = otherUserId(swap, userId);
    const settings = await getSettings();
    const update = { updated_at: new Date().toISOString(), turn_user_id: other, round: (swap.round || 1) + 1, expires_at: expiryFrom(new Date(), settings) };
    for (const k of Object.keys(changes)) update[k] = terms[k];
    if (update.target_time || update.proposer_time) {
      update.scheduled_time = update.target_time || swap.target_time || update.proposer_time || swap.scheduled_time;
    }

    const { data: updated } = await supabaseAdmin.from('swap_requests')
      .update(update).eq('id', swap.id).eq('status', 'pending').eq('round', swap.round || 1)
      .select().maybeSingle();
    if (!updated) throw new SwapError('This swap was just updated. Please refresh.', 'stale', 409);

    const askedInstead = req.body?.kind === 'asked_instead' && (changes.target_service_id || changes.proposer_service_id);
    await logEvent(swap.id, userId, askedInstead ? 'asked_instead' : 'countered', { changes, note });

    const me = await profileBasics(userId);
    if (askedInstead) {
      const wantedId = (roleOf(swap, userId) === 'target') ? terms.proposer_service_id : terms.target_service_id;
      const { data: svc } = await supabaseAdmin.from('services').select('title').eq('id', wantedId || '').maybeSingle();
      await notifySwap(other, 'swapAskedInstead', { name: me.full_name || 'Someone', service: svc?.title || '' }, 'swap_countered', swap.id);
    } else {
      await notifySwap(other, 'swapCountered', { name: me.full_name || 'Someone' }, 'swap_countered', swap.id);
    }

    return res.json({ swap: viewFor(updated, userId) });
  } catch (err) {
    return sendSwapError(res, err, 'Failed to send your counter offer.');
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// PUT /swap-requests/:id/accept
// The person whose turn it is agrees. Two free bookings are created, one per
// half, each with its own time and place.
// ─────────────────────────────────────────────────────────────────────────────
router.put('/:id/accept', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  const { id: swapId } = req.params;

  try {
    const swap = await loadSwap(swapId);
    if (!swap) throw new SwapError('Swap request not found or already processed.', 'not_found', 404);
    assertCanRespond(swap, userId);

    // The target may still pick which of their services they give.
    let targetServiceId = swap.target_service_id;
    if (!targetServiceId && req.body?.target_service_id && roleOf(swap, userId) === 'target') {
      await assertServices(swap, { target_service_id: req.body.target_service_id });
      targetServiceId = String(req.body.target_service_id);
    }
    if (!targetServiceId) {
      throw new SwapError('Pick which of your services you will give in return.', 'needs_target_service');
    }

    // Times: fall back to the other half's time, then the legacy one.
    const fallback = req.body?.scheduled_time || swap.scheduled_time || null;
    const proposerTime = swap.proposer_time || swap.target_time || fallback;
    const targetTime = swap.target_time || swap.proposer_time || fallback;
    if (!proposerTime || !targetTime) {
      throw new SwapError('Agree on a time for each session first (send a counter offer with times).', 'needs_time');
    }
    const now = Date.now();
    if (new Date(proposerTime).getTime() < now - 5 * 60 * 1000 || new Date(targetTime).getTime() < now - 5 * 60 * 1000) {
      throw new SwapError('One of the session times has passed. Suggest a new time with a counter offer.', 'time_in_past', 409);
    }

    const [proposer, target] = await Promise.all([profileBasics(swap.proposer_id), profileBasics(swap.target_user_id)]);

    // Claim the swap first so two taps can't both create bookings.
    const { data: claimed } = await supabaseAdmin.from('swap_requests')
      .update({ status: 'accepted', target_service_id: targetServiceId, updated_at: new Date().toISOString(), turn_user_id: null })
      .eq('id', swapId).eq('status', 'pending').eq('round', swap.round || 1)
      .select().maybeSingle();
    if (!claimed) throw new SwapError('This swap was just updated. Please refresh.', 'stale', 409);

    const half = (serviceId, clientId, providerId, when, placeType, place, providerName, clientName) => ({
      service_id: serviceId,
      client_id: clientId,
      provider_id: providerId,
      scheduled_time: new Date(when).toISOString(),
      total_price: 0,
      payment_method: 'direct',
      location_details: `Skill Swap · ${placeLabel(placeType, place, { providerName, clientName })}`.slice(0, 300),
      service_type: swap.service_type || 'Default',
      status: BOOKING_STATUS.BOOKED,
      comments: swap.notes || 'Skill Swap',
    });

    let booking;
    let reverseBooking;
    try {
      // Proposer's half: proposer gives, target receives.
      const { data: b1, error: e1 } = await supabaseAdmin.from('bookings')
        .insert(half(swap.proposer_service_id, swap.target_user_id, swap.proposer_id, proposerTime,
          swap.proposer_place_type, swap.proposer_place, proposer.full_name, target.full_name))
        .select().single();
      if (e1) throw e1;
      booking = b1;
      // Target's half: target gives, proposer receives.
      const { data: b2, error: e2 } = await supabaseAdmin.from('bookings')
        .insert(half(targetServiceId, swap.proposer_id, swap.target_user_id, targetTime,
          swap.target_place_type, swap.target_place, target.full_name, proposer.full_name))
        .select().single();
      if (e2) throw e2;
      reverseBooking = b2;
    } catch (err) {
      // Roll back so the swap can be answered again.
      const made = [booking?.id].filter(Boolean);
      if (made.length) await supabaseAdmin.from('bookings').delete().in('id', made);
      await supabaseAdmin.from('swap_requests').update({ status: 'pending', turn_user_id: swap.turn_user_id || swap.target_user_id }).eq('id', swapId);
      throw err;
    }

    const msg = '🤝 Skill Swap agreed! This session is free — you are swapping skills. Use this chat to sort out the details.';
    await supabaseAdmin.from('messages').insert([
      { booking_id: booking.id, sender_id: null, content: msg, type: 'system' },
      { booking_id: reverseBooking.id, sender_id: null, content: msg, type: 'system' },
    ]);

    const { data: updatedSwap } = await supabaseAdmin.from('swap_requests')
      .update({
        booking_id: booking.id,
        reverse_booking_id: reverseBooking.id,
        proposer_time: new Date(proposerTime).toISOString(),
        target_time: new Date(targetTime).toISOString(),
        scheduled_time: new Date(targetTime).toISOString(),
      })
      .eq('id', swapId).select().maybeSingle();

    await logEvent(swapId, userId, 'accepted');
    await notifySwap(otherUserId(swap, userId), 'swapAccepted', {}, 'swap_accepted', swapId);

    return res.json({ swap: viewFor(updatedSwap || claimed, userId), booking, reverse_booking: reverseBooking });
  } catch (err) {
    return sendSwapError(res, err, 'Failed to accept swap.');
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// PUT /swap-requests/:id/decline   { reason? }
// The person whose turn it is says no.
// ─────────────────────────────────────────────────────────────────────────────
router.put('/:id/decline', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  try {
    const swap = await loadSwap(req.params.id);
    if (!swap) throw new SwapError('Swap not found.', 'not_found', 404);
    assertCanRespond(swap, userId);
    const reason = req.body?.reason ? masked(String(req.body.reason).trim().slice(0, 300)) : null;

    const { data: updated } = await supabaseAdmin.from('swap_requests')
      .update({ status: 'declined', decline_reason: reason, turn_user_id: null, updated_at: new Date().toISOString() })
      .eq('id', swap.id).eq('status', 'pending').select().maybeSingle();
    if (!updated) throw new SwapError('This swap was just updated. Please refresh.', 'stale', 409);

    await logEvent(swap.id, userId, 'declined', { note: reason });
    await notifySwap(otherUserId(swap, userId), 'swapDeclined', {}, 'swap_declined', swap.id);
    return res.json({ message: 'Swap declined.', swap: viewFor(updated, userId) });
  } catch (err) {
    return sendSwapError(res, err, 'Failed to decline swap.');
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// PUT /swap-requests/:id/cancel   { reason? }
// Either person can cancel at any time before the swap is done. Sessions not
// yet finished are cancelled with it.
// ─────────────────────────────────────────────────────────────────────────────
router.put('/:id/cancel', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  try {
    const swap = await loadSwap(req.params.id);
    if (!swap || !roleOf(swap, userId)) throw new SwapError('Swap not found.', 'not_found', 404);
    if (!['pending', 'accepted'].includes(swap.status)) {
      throw new SwapError(`This swap is already ${swap.status}.`, 'not_cancellable', 409);
    }
    if (swap.status === 'accepted') {
      const ids = [swap.booking_id, swap.reverse_booking_id].filter(Boolean);
      const { data: halves } = ids.length
        ? await supabaseAdmin.from('bookings').select('id, status, scheduled_time').in('id', ids)
        : { data: [] };
      const byId = Object.fromEntries((halves || []).map((b) => [b.id, b]));
      if (sessionHappened({ ...swap, booking: byId[swap.booking_id], reverse_booking: byId[swap.reverse_booking_id] })) {
        throw new SwapError(
          'One of the sessions has already taken place, so this swap can no longer be cancelled. If the other session did not happen, report a problem on it.',
          'session_happened', 409,
        );
      }
    }
    const reason = req.body?.reason ? masked(String(req.body.reason).trim().slice(0, 300)) : null;
    const now = new Date().toISOString();

    const { data: updated } = await supabaseAdmin.from('swap_requests')
      .update({ status: 'cancelled', cancelled_by: userId, cancel_reason: reason, turn_user_id: null, updated_at: now })
      .eq('id', swap.id).eq('status', swap.status).select().maybeSingle();
    if (!updated) throw new SwapError('This swap was just updated. Please refresh.', 'stale', 409);

    // Cancel sessions that haven't happened yet (free bookings: no money moves).
    const bookingIds = [swap.booking_id, swap.reverse_booking_id].filter(Boolean);
    if (bookingIds.length) {
      const { data: open } = await supabaseAdmin.from('bookings')
        .select('id, client_id').in('id', bookingIds)
        .in('status', [BOOKING_STATUS.REQUESTED, BOOKING_STATUS.BOOKED]);
      for (const b of open || []) {
        await supabaseAdmin.from('bookings').update({ status: BOOKING_STATUS.CANCELLED, updated_at: now }).eq('id', b.id);
        await supabaseAdmin.from('bookings')
          .update({ cancelled_at: now, cancelled_by: b.client_id === userId ? 'client' : 'provider' }).eq('id', b.id);
        await supabaseAdmin.from('messages').insert({
          booking_id: b.id, sender_id: null, type: 'system',
          content: `❌ This skill swap was cancelled${reason ? `: "${reason}"` : '.'}`,
        });
      }
    }

    await logEvent(swap.id, userId, 'cancelled', { note: reason });
    const me = await profileBasics(userId);
    await notifySwap(otherUserId(swap, userId), 'swapCancelled', { name: me.full_name || 'Someone' }, 'swap_cancelled', swap.id);
    return res.json({ message: 'Swap cancelled.', swap: viewFor(updated, userId) });
  } catch (err) {
    return sendSwapError(res, err, 'Failed to cancel swap.');
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /swap-requests/:id/note   { note }
// A quick message on the swap's timeline (questions before agreeing).
// ─────────────────────────────────────────────────────────────────────────────
router.post('/:id/note', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  try {
    const swap = await loadSwap(req.params.id);
    if (!swap || !roleOf(swap, userId)) throw new SwapError('Swap not found.', 'not_found', 404);
    if (!['pending', 'accepted'].includes(swap.status)) throw new SwapError('This swap is closed.', 'closed', 409);
    const raw = String(req.body?.note || '').trim().slice(0, 1000);
    if (!raw) throw new SwapError('Write a message first.', 'empty');
    const hide = swap.status === 'pending' ? maskContacts(raw) : { text: raw, masked: false };
    const note = hide.text;

    await logEvent(swap.id, userId, 'note', { note });
    await supabaseAdmin.from('swap_requests').update({ updated_at: new Date().toISOString() }).eq('id', swap.id);
    const me = await profileBasics(userId);
    await notifySwap(otherUserId(swap, userId), 'swapNote',
      { name: me.full_name || 'Someone', note: note.length > 120 ? `${note.slice(0, 117)}…` : note }, 'swap_note', swap.id);
    return res.status(201).json({ ok: true, masked: hide.masked, note });
  } catch (err) {
    return sendSwapError(res, err, 'Failed to send your message.');
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /swap-requests/board/ai-ranked
// Returns the public swap board sorted by AI relevance to the current user's services.
// Adds an `ai_relevance_score` and `ai_relevance_reason` to each board entry.
// ─────────────────────────────────────────────────────────────────────────────
router.get('/board/ai-ranked', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  const { limit = 40 } = req.query;

  try {
    // 1. Fetch board (pending proposals NOT from me)
    const { data: board, error: boardErr } = await supabaseAdmin
      .from('swap_requests')
      .select(`
        id, target_category_name, service_type, notes, ai_match_score, ai_match_reason, created_at,
        proposer:profiles!proposer_id ( id, full_name, profile_picture_url ),
        proposer_service:services!proposer_service_id ( id, title, image_urls, price, description )
      `)
      .eq('status', 'pending')
      // Proposals aimed at a specific person are private to the two of them.
      .is('target_user_id', null)
      .neq('proposer_id', userId)
      .order('created_at', { ascending: false })
      .limit(Number(limit));

    if (boardErr) throw boardErr;
    if (!board || board.length === 0) return res.json({ board: [] });

    // 2. Fetch my own services for context
    const { data: myServices } = await supabaseAdmin
      .from('services')
      .select('id, title, description')
      .eq('provider_id', userId)
      .eq('status', 'active')
      .limit(5);

    if (!myServices || myServices.length === 0) {
      // No services yet — return board as-is with default score
      const fallback = swapGetLang(req) === 'ka'
        ? 'შესაძლო თავსებადობა'
        : swapGetLang(req) === 'ru'
          ? 'Возможное соответствие'
          : 'Potential match';
      return res.json({ board: board.map(b => ({ ...b, ai_relevance_score: 50, ai_relevance_reason: fallback })) });
    }

    // 3. Ask Gemini to score each board item against my services
    const lang = swapGetLang(req);
    const systemPrompt = `You are a Skill Swap relevance engine for the LifeKit app.
I will give you a list of "swap posts" (people offering a skill and wanting another in return) and the current user's own services.
Score each swap post 0-100 for how relevant/useful it would be for this user to engage with, based on complementarity.
Return ONLY a JSON array (no markdown, no explanation):
[{"id":"...", "score": number, "reason": "1 short sentence"}]

${swapLanguageInstruction(lang)}
The "reason" field is the only human-readable text — write it in the user's language.`;

    const userPrompt = `MY SERVICES:\n${(myServices || []).map(s => `- "${s.title}": ${s.description || 'N/A'}`).join('\n')}\n\nSWAP BOARD POSTS:\n${board.map(b => `[${b.id}] Offering "${b.proposer_service?.title}" — Wants "${b.target_category_name || 'anything'}"`).join('\n')}`;

    let scores = [];
    try {
      const raw = await generateSwapAI(systemPrompt, userPrompt);
      const parsed = JSON.parse(stripFences(raw));
      if (Array.isArray(parsed)) scores = parsed;
    } catch (_) {
      // Fallback: all 50
    }

    const scoreMap = {};
    scores.forEach(s => { scoreMap[s.id] = s; });

    const fallbackReason = lang === 'ka'
      ? 'შესაძლო თავსებადობა'
      : lang === 'ru'
        ? 'Возможное соответствие'
        : 'Potential match';
    const ranked = board
      .map(b => ({
        ...b,
        ai_relevance_score: scoreMap[b.id]?.score ?? 50,
        ai_relevance_reason: scoreMap[b.id]?.reason ?? fallbackReason,
      }))
      .sort((a, b) => b.ai_relevance_score - a.ai_relevance_score);

    return res.json({ board: ranked });
  } catch (err) {
    console.error('GET /swap-requests/board/ai-ranked error:', err);
    return res.status(500).json({ error: 'Failed to load AI-ranked swap board.' });
  }
});


// ─────────────────────────────────────────────────────────────────────────────
// GET /swap-requests/:id
// Everything the swap screen needs: both people (rating, swaps done, wants),
// both services, both halves, the timeline, and each side's services for
// counter offers ("can you offer this instead?").
// ─────────────────────────────────────────────────────────────────────────────
async function personCard(userId) {
  const [{ data: p }, { data: services }, { count: swapsDone }] = await Promise.all([
    supabaseAdmin.from('profiles')
      .select('id, full_name, profile_picture_url, bio, job_title, created_at, last_active_at, phone_verified_at')
      .eq('id', userId).maybeSingle(),
    supabaseAdmin.from('services')
      .select('id, title, image_urls, price, description, category_id, location_text, average_rating, total_reviews, is_skill_swap_available')
      .eq('provider_id', userId).eq('status', 'active').order('created_at', { ascending: false }).limit(30),
    supabaseAdmin.from('swap_requests')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'completed')
      .or(`proposer_id.eq.${userId},target_user_id.eq.${userId}`),
  ]);
  const rated = (services || []).filter((s) => Number(s.total_reviews) > 0);
  const reviews = rated.reduce((n, s) => n + Number(s.total_reviews || 0), 0);
  const rating = reviews
    ? rated.reduce((sum, s) => sum + Number(s.average_rating || 0) * Number(s.total_reviews || 0), 0) / reviews
    : null;
  return {
    ...(p || { id: userId }),
    rating: rating ? Math.round(rating * 10) / 10 : null,
    reviews,
    swaps_completed: swapsDone || 0,
    services: services || [],
  };
}

router.get('/:id', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  const { id: swapId } = req.params;
  try {
    const { data: row, error } = await supabaseAdmin
      .from('swap_requests')
      .select(SWAP_SELECT)
      .eq('id', swapId)
      .or(`proposer_id.eq.${userId},target_user_id.eq.${userId}`)
      .maybeSingle();
    if (error || !row) return res.status(404).json({ error: 'Swap request not found.' });

    const [swap] = await tidySwaps([row]);
    const [proposer, target, wants, { data: events }] = await Promise.all([
      personCard(swap.proposer_id),
      personCard(swap.target_user_id),
      wantsOf([swap.proposer_id, swap.target_user_id]),
      supabaseAdmin.from('swap_events')
        .select('id, actor_id, kind, changes, note, created_at')
        .eq('swap_id', swap.id).order('created_at', { ascending: true }).limit(200),
    ]);
    proposer.wants = (wants[swap.proposer_id] || []).map((w) => w.label);
    target.wants = (wants[swap.target_user_id] || []).map((w) => w.label);

    return res.json({
      swap: {
        ...viewFor(swap, userId),
        proposer_card: proposer,
        target_card: target,
        events: events || [],
      },
    });
  } catch (err) {
    console.error('GET /swap-requests/:id error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch swap request.' });
  }
});

module.exports = router;
