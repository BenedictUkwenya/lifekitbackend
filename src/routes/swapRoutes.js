const express = require('express');
const router = express.Router();
const { supabaseAdmin } = require('../config/supabase');
const authenticateToken = require('../middleware/authMiddleware');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { t, getUserLang } = require('../utils/translate');
const { notifyUser } = require('../services/notificationService');
const { BOOKING_STATUS } = require('../config/bookingStatus');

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

// ─────────────────────────────────────────────────────────────────────────────
// POST /swap-requests
// Propose a swap: I offer my service, targeting another provider's service/category
// ─────────────────────────────────────────────────────────────────────────────
router.post('/', authenticateToken, async (req, res) => {
  const proposerId = req.user.id;
  const {
    proposer_service_id,
    target_user_id,
    target_service_id,       // optional – they may not have picked yet
    target_category_id,
    target_category_name,
    service_type = 'Default',
    notes,
    scheduled_time,
    ai_match_score = 0,
    ai_match_reason = '',
  } = req.body;

  // Clamp to column precision NUMERIC(5,2) — max 999.99, store as 0–100
  const clampedScore = Math.min(Math.max(Number(ai_match_score) || 0, 0), 100);

  if (!proposer_service_id || !target_user_id) {
    return res.status(400).json({ error: 'proposer_service_id and target_user_id are required.' });
  }
  if (proposerId === target_user_id) {
    return res.status(400).json({ error: 'You cannot swap with yourself.' });
  }

  try {
    // Verify proposer's service belongs to them
    const { data: myService, error: svcErr } = await supabaseAdmin
      .from('services')
      .select('id, title, provider_id')
      .eq('id', proposer_service_id)
      .single();

    if (svcErr || !myService || myService.provider_id !== proposerId) {
      return res.status(403).json({ error: 'You do not own this service.' });
    }

    // Check for duplicate pending proposal
    const { data: existing } = await supabaseAdmin
      .from('swap_requests')
      .select('id')
      .eq('proposer_id', proposerId)
      .eq('proposer_service_id', proposer_service_id)
      .eq('target_user_id', target_user_id)
      .eq('status', 'pending')
      .maybeSingle();

    if (existing) {
      return res.status(409).json({ error: 'You already have a pending proposal for this match.' });
    }

    const { data: swap, error: insertErr } = await supabaseAdmin
      .from('swap_requests')
      .insert({
        proposer_id: proposerId,
        proposer_service_id,
        target_user_id,
        target_service_id: target_service_id || null,
        target_category_id: target_category_id || null,
        target_category_name: target_category_name || null,
        service_type,
        notes: notes || null,
        scheduled_time: scheduled_time || null,
        ai_match_score: clampedScore,
        ai_match_reason,
        status: 'pending',
      })
      .select()
      .single();

    if (insertErr) throw insertErr;

    const { data: targetProfile } = await supabaseAdmin
      .from('profiles')
      .select('language')
      .eq('id', target_user_id)
      .maybeSingle();
    const targetLang = getUserLang(targetProfile);
    const proposerName = req.user.full_name || 'Someone';
    await notifyUser({
      userId: target_user_id,
      title: t('notifications.swapProposal.title', targetLang),
      message: t('notifications.swapProposal.message', targetLang, {
        name: proposerName,
        service: myService.title,
      }),
      type: 'swap_proposal',
      referenceId: swap.id,
    });

    return res.status(201).json({ swap });
  } catch (err) {
    console.error('POST /swap-requests error:', err);
    return res.status(500).json({ error: 'Failed to create swap request.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /swap-requests/incoming
// Proposals that other people sent TO me
// ─────────────────────────────────────────────────────────────────────────────
router.get('/incoming', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  try {
    const { data, error } = await supabaseAdmin
      .from('swap_requests')
      .select(`
        *,
        proposer:profiles!proposer_id ( id, full_name, profile_picture_url ),
        proposer_service:services!proposer_service_id ( id, title, image_urls, price ),
        target_service:services!target_service_id ( id, title, image_urls, price ),
        booking:bookings!booking_id ( status, client_confirmed, provider_confirmed ),
        reverse_booking:bookings!reverse_booking_id ( status, client_confirmed, provider_confirmed )
      `)
      .eq('target_user_id', userId)
      .in('status', ['pending', 'accepted'])
      .order('created_at', { ascending: false });

    if (error) throw error;
    return res.json({ swaps: data || [] });
  } catch (err) {
    console.error('GET /swap-requests/incoming error:', err);
    return res.status(500).json({ error: 'Failed to fetch incoming swaps.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /swap-requests/outgoing
// Proposals I sent to others
// ─────────────────────────────────────────────────────────────────────────────
router.get('/outgoing', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  try {
    const { data, error } = await supabaseAdmin
      .from('swap_requests')
      .select(`
        *,
        target_user:profiles!target_user_id ( id, full_name, profile_picture_url ),
        proposer_service:services!proposer_service_id ( id, title, image_urls, price ),
        target_service:services!target_service_id ( id, title, image_urls, price ),
        booking:bookings!booking_id ( status, client_confirmed, provider_confirmed ),
        reverse_booking:bookings!reverse_booking_id ( status, client_confirmed, provider_confirmed )
      `)
      .eq('proposer_id', userId)
      .order('created_at', { ascending: false });

    if (error) throw error;
    return res.json({ swaps: data || [] });
  } catch (err) {
    console.error('GET /swap-requests/outgoing error:', err);
    return res.status(500).json({ error: 'Failed to fetch outgoing swaps.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /swap-requests/available-services
// Services from OTHER providers that have is_skill_swap_available = true.
// Used in the Discover tab alongside posted swap proposals.
// ─────────────────────────────────────────────────────────────────────────────
router.get('/available-services', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  try {
    const { data, error } = await supabaseAdmin
      .from('services')
      .select(`
        id, title, description, price, pricing_type, image_urls, category_id,
        provider:profiles!provider_id ( id, full_name, profile_picture_url ),
        category:service_categories!category_id ( id, name )
      `)
      .eq('is_skill_swap_available', true)
      .eq('status', 'active')
      .neq('provider_id', userId)
      .order('created_at', { ascending: false })
      .limit(40);

    if (error) throw error;
    return res.json({ services: data || [] });
  } catch (err) {
    console.error('GET /swap-requests/available-services error:', err);
    return res.status(500).json({ error: 'Failed to load swap-available services.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /swap-requests/board
// Public swap board – recent pending proposals with offer & want info
// Used for the "Swap Board" discovery feed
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
      // Proposals aimed at a specific person are private to the two of them.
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
// PUT /swap-requests/:id/accept
// Target accepts the proposal → creates a $0 booking on the proposer's service
// ─────────────────────────────────────────────────────────────────────────────
router.put('/:id/accept', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  const { id: swapId } = req.params;
  const { target_service_id, scheduled_time } = req.body;

  try {
    const { data: swap, error: fetchErr } = await supabaseAdmin
      .from('swap_requests')
      .select('*')
      .eq('id', swapId)
      .eq('target_user_id', userId)
      .eq('status', 'pending')
      .single();

    if (fetchErr || !swap) {
      return res.status(404).json({ error: 'Swap request not found or already processed.' });
    }

    const finalScheduledTime = scheduled_time || swap.scheduled_time || new Date().toISOString();

    // Create a $0 booking on the proposer's service (client = target, provider = proposer)
    const { data: booking, error: bookingErr } = await supabaseAdmin
      .from('bookings')
      .insert({
        service_id:       swap.proposer_service_id,
        client_id:        userId,
        provider_id:      swap.proposer_id,
        scheduled_time:   finalScheduledTime,
        total_price:      0,
        payment_method:   'direct',
        location_details: `Skill Swap`,
        service_type:     swap.service_type || 'Default',
        status:           BOOKING_STATUS.BOOKED,
        comments:         swap.notes || 'Skill Swap',
      })
      .select()
      .single();

    if (bookingErr) throw bookingErr;

    // Send a system message into the new booking chat
    await supabaseAdmin.from('messages').insert({
      booking_id: booking.id,
      sender_id: null,
      content: `🤝 Skill Swap accepted! This is a $0 swap booking. Both parties are committed.`,
      type: 'system',
    });

    // The other half of the swap: the proposer receives the accepter's service.
    // Only when a real service of the accepter's is known (a category alone can't be booked).
    const returnServiceId = target_service_id || swap.target_service_id || null;
    let reverseBooking = null;
    if (returnServiceId) {
      const { data: returnService } = await supabaseAdmin
        .from('services')
        .select('id, provider_id')
        .eq('id', returnServiceId)
        .maybeSingle();
      if (returnService && returnService.provider_id === userId) {
        const { data: rb, error: rbErr } = await supabaseAdmin
          .from('bookings')
          .insert({
            service_id:       returnServiceId,
            client_id:        swap.proposer_id,
            provider_id:      userId,
            scheduled_time:   finalScheduledTime,
            total_price:      0,
            payment_method:   'direct',
            location_details: 'Skill Swap',
            service_type:     swap.service_type || 'Default',
            status:           BOOKING_STATUS.BOOKED,
            comments:         swap.notes || 'Skill Swap',
          })
          .select()
          .single();
        if (rbErr) {
          console.error('Swap reverse booking failed:', rbErr.message);
        } else {
          reverseBooking = rb;
          await supabaseAdmin.from('messages').insert({
            booking_id: rb.id,
            sender_id: null,
            content: `🤝 Skill Swap accepted! This is a $0 swap booking. Both parties are committed.`,
            type: 'system',
          });
        }
      }
    }

    // Update swap record (conditional, so two simultaneous accepts can't both win)
    const { data: updatedSwap, error: updateErr } = await supabaseAdmin
      .from('swap_requests')
      .update({
        status:             'accepted',
        target_service_id:  returnServiceId,
        booking_id:         booking.id,
        reverse_booking_id: reverseBooking?.id || null,
        scheduled_time:     finalScheduledTime,
        updated_at:         new Date().toISOString(),
      })
      .eq('id', swapId)
      .eq('status', 'pending')
      .select()
      .maybeSingle();

    if (updateErr || !updatedSwap) {
      const extra = [booking.id, reverseBooking?.id].filter(Boolean);
      await supabaseAdmin.from('messages').delete().in('booking_id', extra);
      await supabaseAdmin.from('bookings').delete().in('id', extra);
      if (updateErr) throw updateErr;
      return res.status(404).json({ error: 'Swap request not found or already processed.' });
    }

    const { data: proposerProfile } = await supabaseAdmin
      .from('profiles')
      .select('language')
      .eq('id', swap.proposer_id)
      .maybeSingle();
    const proposerLang = getUserLang(proposerProfile);

    await notifyUser({
      userId: swap.proposer_id,
      title: t('notifications.swapAccepted.title', proposerLang),
      message: t('notifications.swapAccepted.message', proposerLang),
      type: 'swap_accepted',
      referenceId: swapId,
    });

    return res.json({ swap: updatedSwap, booking, reverse_booking: reverseBooking });
  } catch (err) {
    console.error('PUT /swap-requests/:id/accept error:', err);
    return res.status(500).json({ error: 'Failed to accept swap.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// PUT /swap-requests/:id/decline
// ─────────────────────────────────────────────────────────────────────────────
router.put('/:id/decline', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  const { id: swapId } = req.params;
  try {
    const { data: swap } = await supabaseAdmin
      .from('swap_requests')
      .select('*')
      .eq('id', swapId)
      .eq('target_user_id', userId)
      .eq('status', 'pending')
      .single();

    if (!swap) return res.status(404).json({ error: 'Swap not found.' });

    await supabaseAdmin
      .from('swap_requests')
      .update({ status: 'declined', updated_at: new Date().toISOString() })
      .eq('id', swapId);

    const { data: proposerProfile } = await supabaseAdmin
      .from('profiles')
      .select('language')
      .eq('id', swap.proposer_id)
      .maybeSingle();
    const proposerLang = getUserLang(proposerProfile);

    await notifyUser({
      userId: swap.proposer_id,
      title: t('notifications.swapDeclined.title', proposerLang),
      message: t('notifications.swapDeclined.message', proposerLang),
      type: 'swap_declined',
      referenceId: swapId,
    });

    return res.json({ message: 'Swap declined.' });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to decline swap.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// PUT /swap-requests/:id/cancel
// Proposer cancels their own pending proposal
// ─────────────────────────────────────────────────────────────────────────────
router.put('/:id/cancel', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  const { id: swapId } = req.params;
  try {
    const { error } = await supabaseAdmin
      .from('swap_requests')
      .update({ status: 'cancelled', updated_at: new Date().toISOString() })
      .eq('id', swapId)
      .eq('proposer_id', userId)
      .in('status', ['pending']);

    if (error) throw error;
    return res.json({ message: 'Swap cancelled.' });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to cancel swap.' });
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
// Fetch a single swap request by ID (for deep-link or chat context)
// ─────────────────────────────────────────────────────────────────────────────
router.get('/:id', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  const { id: swapId } = req.params;
  try {
    const { data: swap, error } = await supabaseAdmin
      .from('swap_requests')
      .select(`
        *,
        proposer:profiles!proposer_id ( id, full_name, profile_picture_url ),
        target_user:profiles!target_user_id ( id, full_name, profile_picture_url ),
        proposer_service:services!proposer_service_id ( id, title, image_urls, price, description ),
        target_service:services!target_service_id ( id, title, image_urls, price ),
        booking:bookings!booking_id ( status, client_confirmed, provider_confirmed ),
        reverse_booking:bookings!reverse_booking_id ( status, client_confirmed, provider_confirmed )
      `)
      .eq('id', swapId)
      .or(`proposer_id.eq.${userId},target_user_id.eq.${userId}`)
      .single();

    if (error || !swap) return res.status(404).json({ error: 'Swap request not found.' });
    return res.json({ swap });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to fetch swap request.' });
  }
});

module.exports = router;
