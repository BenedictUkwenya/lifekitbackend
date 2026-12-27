// src/routes/eventRoutes.js  ── UPDATED to support categories + featured events
const express = require('express');
const { edgeCache } = require('../middleware/edgeCache');
const router = express.Router();
const { supabaseAdmin, supabase } = require('../config/supabase');
const authenticateAdmin  = require('../middleware/adminMiddleware');
const authenticateToken  = require('../middleware/authMiddleware');
const { requireInAppPayments } = require('../config/payments');
const { getSetting } = require('../config/settings');

/** Today's date in Tbilisi as YYYY-MM-DD (events are stored as local dates). */
function tbilisiToday(now = new Date()) {
  return now.toLocaleDateString('en-CA', { timeZone: 'Asia/Tbilisi' });
}

/**
 * Admin event fields, whitelisted and checked. Returns { value } or { error }.
 * ticket_url: where people buy tickets while LifeKit can't sell them
 * (e.g. tkt.ge, biletebi.ge); http(s) only.
 */
function cleanEventInput(body = {}, { partial = false } = {}) {
  const out = {};
  const str = (v) => (v == null ? null : String(v).trim() || null);
  for (const k of ['title', 'description', 'image_url', 'location', 'address', 'category']) {
    if (k in body) out[k] = str(body[k]);
  }
  if ('event_date' in body) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(body.event_date || ''))) return { error: 'event_date must be YYYY-MM-DD.' };
    out.event_date = body.event_date;
  }
  if ('event_time' in body) out.event_time = str(body.event_time);
  if ('price' in body) {
    const p = Number(body.price);
    if (!Number.isFinite(p) || p < 0) return { error: 'Price must be 0 or more.' };
    out.price = Math.round(p * 100) / 100;
  }
  if ('ticket_url' in body) {
    const u = str(body.ticket_url);
    if (u && !/^https?:\/\/[^\s/]+\.[^\s]+/i.test(u)) return { error: 'Ticket link must start with https://' };
    out.ticket_url = u;
  }
  if ('is_featured' in body) out.is_featured = body.is_featured === true;
  if (!partial) {
    if (!out.title) return { error: 'Title is required.' };
    if (!out.event_date) return { error: 'Date is required.' };
    if (out.price == null) out.price = 0;
  }
  return { value: out };
}

// =============================================================================
// PUBLIC / USER ROUTES
// =============================================================================

/**
 * GET /feeds/events
 * Now returns: category, event_time, is_featured columns
 * Mobile uses this for the Figma-style events tab
 */
router.get('/events', edgeCache(120, { byLanguage: true }), async (req, res) => {
  try {
    const { category } = req.query; // optional ?category=Theatre

    let query = supabaseAdmin
      .from('events')
      .select('*')
      .eq('is_active', true)
      // Past events stay in the table for records but never reach the app.
      .gte('event_date', tbilisiToday())
      .order('event_date', { ascending: true });

    if (category && category !== 'All') {
      query = query.ilike('category', category);
    }

    const { data, error } = await query;
    if (error) throw error;

    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * GET /feeds/events/featured
 * Returns only featured events for the hero carousel
 */
router.get('/events/featured', edgeCache(120, { byLanguage: true }), async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('events')
      .select('*')
      .eq('is_active', true)
      .eq('is_featured', true)
      .gte('event_date', tbilisiToday())
      .order('event_date', { ascending: true })
      .limit(6);

    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * GET /feeds/events/categories
 * Returns distinct category list for the category filter chips
 */
router.get('/events/categories', edgeCache(600, { byLanguage: true }), async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('events')
      .select('category')
      .eq('is_active', true)
      .not('category', 'is', null);

    if (error) throw error;

    // Return unique categories
    const unique = [...new Set(data.map(e => e.category).filter(Boolean))];
    res.json(unique);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =============================================================================
// ADMIN ROUTES
// =============================================================================

router.get('/', authenticateAdmin, async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('events')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) throw error;

    const today = tbilisiToday();
    const eventsWithStatus = data.map(event => {
      const eventDateTime = new Date(`${event.event_date}T${event.event_time || '00:00:00'}`);
      const isPast = String(event.event_date) < today;
      return {
        ...event,
        is_past: isPast,
        status: (event.is_active && !isPast) ? 'Active' : 'Inactive',
        raw_datetime: eventDateTime
      };
    });

    res.json(eventsWithStatus);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * POST /admin/events  — now accepts: category, is_featured
 */
router.post('/', authenticateAdmin, async (req, res) => {
  const { value, error: bad } = cleanEventInput(req.body);
  if (bad) return res.status(400).json({ error: bad, code: 'invalid_event' });
  try {
    const { data, error } = await supabaseAdmin
      .from('events')
      .insert({ ...value, is_featured: value.is_featured ?? false, is_active: true })
      .select()
      .single();
    if (error) throw error;
    res.status(201).json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/** PUT /:id — admin edits an event (only the fields sent). */
router.put('/:id', authenticateAdmin, async (req, res) => {
  const { value, error: bad } = cleanEventInput(req.body, { partial: true });
  if (bad) return res.status(400).json({ error: bad, code: 'invalid_event' });
  if (!Object.keys(value).length) return res.status(400).json({ error: 'Nothing to update.' });
  try {
    const { data, error } = await supabaseAdmin
      .from('events').update(value).eq('id', req.params.id).select().maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Event not found.' });
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/:id/status', authenticateAdmin, async (req, res) => {
  const { id } = req.params;
  const { is_active } = req.body;
  try {
    const { data, error } = await supabaseAdmin
      .from('events').update({ is_active }).eq('id', id).select().single();
    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * PUT /:id/featured  — Toggle featured status
 */
router.put('/:id/featured', authenticateAdmin, async (req, res) => {
  const { id } = req.params;
  const { is_featured } = req.body;
  try {
    const { data, error } = await supabaseAdmin
      .from('events').update({ is_featured }).eq('id', id).select().single();
    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/:id', authenticateAdmin, async (req, res) => {
  const { id } = req.params;
  try {
    const { error } = await supabaseAdmin.from('events').delete().eq('id', id);
    if (error) throw error;
    res.json({ message: "Event deleted successfully" });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =============================================================================
// BUY TICKET (unchanged logic, kept here)
// =============================================================================
function startOfToday() {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

router.post('/buy-ticket', authenticateToken, requireInAppPayments, async (req, res) => {
  const { event_id } = req.body;
  const quantity = Number(req.body.quantity);
  const userId = req.user.id;

  if (!event_id || !Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
    return res.status(400).json({ error: 'Missing ticket details' });
  }

  try {
    // Price is computed server-side — a client-supplied total (e.g. negative)
    // would otherwise let buyers pay nothing or even credit their wallet.
    const { data: event } = await supabaseAdmin
      .from('events').select('id, price, is_active, event_date').eq('id', event_id).maybeSingle();
    // Events stay on sale until the end of their day (UTC).
    const ended = event?.event_date && new Date(event.event_date) < startOfToday();
    if (!event || event.is_active === false || ended) {
      return res.status(404).json({ error: 'This event is no longer available.' });
    }
    // Per-order fee from platform settings (the app shows the same value).
    const TICKET_SERVICE_FEE = Number(await getSetting('event_ticket_fee')) || 0;
    const total_price = Math.round(((Number(event.price) || 0) * quantity + TICKET_SERVICE_FEE) * 100) / 100;

    const { data: wallet } = await supabaseAdmin
      .from('wallets').select('*').eq('user_id', userId).single();

    if (!wallet || parseFloat(wallet.balance) < parseFloat(total_price)) {
      return res.status(402).json({ error: 'Insufficient wallet balance.' });
    }

    const newBalance = parseFloat(wallet.balance) - parseFloat(total_price);
    const { error: walletError } = await supabaseAdmin
      .from('wallets').update({ balance: newBalance }).eq('id', wallet.id);
    if (walletError) throw walletError;

    const ticketCode = 'TKT-' + Math.random().toString(36).substr(2, 8).toUpperCase();

    const { data: ticket, error: ticketError } = await supabaseAdmin
      .from('event_tickets')
      .insert({ user_id: userId, event_id, quantity, total_price, ticket_code: ticketCode, status: 'confirmed' })
      .select('*, events(title, location, event_date, event_time)')
      .single();

    if (ticketError) throw ticketError;

    await supabaseAdmin.from('transactions').insert({
      wallet_id: wallet.id, type: 'payment', amount: total_price,
      status: 'success', description: `Ticket for ${ticket.events.title}`
    });

    await supabaseAdmin.from('notifications').insert({
      user_id: userId,
      title: 'Ticket Purchased! 🎟️',
      message: `You bought ${quantity} ticket(s) for ${ticket.events.title}.`,
      type: 'event_ticket', reference_id: ticket.id
    });

    res.status(201).json({ message: 'Ticket purchased successfully!', ticket });
  } catch (error) {
    res.status(500).json({ error: 'Transaction failed.' });
  }
});

module.exports = router;
module.exports.cleanEventInput = cleanEventInput;
module.exports.tbilisiToday = tbilisiToday;
