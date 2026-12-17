// src/routes/enquiryRoutes.js — "Ask a question" before booking.
//
// A customer messages a provider about a listing without booking first. One
// thread per customer + provider (the listing asked about is remembered).
// Contact details are always hidden here (services/contactMask.js): people
// agree the job in LifeKit and swap details once a booking is confirmed.
const express = require('express');
const router = express.Router();
const { supabaseAdmin } = require('../config/supabase');
const authenticateToken = require('../middleware/authMiddleware');
const { t, getUserLang } = require('../utils/translate');
const { maskContacts } = require('../services/contactMask');

router.use(authenticateToken);

const PROFILE_FIELDS = 'id, full_name, profile_picture_url';
const MAX_LENGTH = 2000;

async function isBlockedBetween(a, b) {
  try {
    const { data } = await supabaseAdmin
      .from('user_blocks')
      .select('blocker_id')
      .or(`and(blocker_id.eq.${a},blocked_id.eq.${b}),and(blocker_id.eq.${b},blocked_id.eq.${a})`)
      .limit(1);
    return (data || []).length > 0;
  } catch {
    return false; // fail open if the table isn't there
  }
}

/** The thread, only for its customer or provider. */
async function loadOwnEnquiry(id, userId) {
  if (!id) return null;
  const { data } = await supabaseAdmin.from('enquiries').select('*').eq('id', id).maybeSingle();
  if (!data || (data.client_id !== userId && data.provider_id !== userId)) return null;
  return data;
}

/** Shapes a thread for the person asking: the other person, unread count. */
function threadView(e, userId, { people, services, lastByThread, unreadByThread }) {
  const iAmClient = e.client_id === userId;
  const otherId = iAmClient ? e.provider_id : e.client_id;
  const service = services.get(e.service_id) || null;
  return {
    id: e.id,
    role: iAmClient ? 'client' : 'provider',
    other_user: people.get(otherId) || { id: otherId },
    provider_id: e.provider_id,
    service: service ? { id: service.id, title: service.title } : null,
    last_message: lastByThread.get(e.id) || null,
    last_message_at: e.last_message_at,
    unread_count: unreadByThread.get(e.id) || 0,
  };
}

/**
 * POST /enquiries { service_id } — open (or reopen) the thread with the
 * listing's provider. Returns the thread.
 */
router.post('/', async (req, res) => {
  const userId = req.user.id;
  const serviceId = req.body?.service_id;
  if (!serviceId) return res.status(400).json({ error: 'service_id is required.', code: 'service_required' });
  try {
    const { data: service } = await supabaseAdmin
      .from('services').select('id, title, provider_id, status').eq('id', serviceId).maybeSingle();
    if (!service || service.status !== 'active') {
      return res.status(404).json({ error: 'This listing is not available.', code: 'service_unavailable' });
    }
    if (service.provider_id === userId) {
      return res.status(400).json({ error: 'This is your own listing.', code: 'own_listing' });
    }
    if (await isBlockedBetween(userId, service.provider_id)) {
      return res.status(403).json({ error: 'You can’t message this person.', code: 'blocked' });
    }

    const { data: existing } = await supabaseAdmin
      .from('enquiries').select('*')
      .eq('client_id', userId).eq('provider_id', service.provider_id).maybeSingle();
    let enquiry = existing;
    if (enquiry) {
      if (enquiry.service_id !== service.id) {
        const { data } = await supabaseAdmin.from('enquiries')
          .update({ service_id: service.id }).eq('id', enquiry.id).select('*').single();
        enquiry = data || enquiry;
      }
    } else {
      const { data, error } = await supabaseAdmin.from('enquiries')
        .insert({ client_id: userId, provider_id: service.provider_id, service_id: service.id })
        .select('*').single();
      if (error) throw error;
      enquiry = data;
    }

    const { data: provider } = await supabaseAdmin
      .from('profiles').select(PROFILE_FIELDS).eq('id', service.provider_id).maybeSingle();
    res.status(enquiry === existing ? 200 : 201).json({
      enquiry: threadView(enquiry, userId, {
        people: new Map(provider ? [[provider.id, provider]] : []),
        services: new Map([[service.id, service]]),
        lastByThread: new Map(),
        unreadByThread: new Map(),
      }),
    });
  } catch (error) {
    console.error('Enquiry open error:', error.message);
    res.status(500).json({ error: 'Could not open the conversation.' });
  }
});

/** GET /enquiries — my question threads, newest first. */
router.get('/', async (req, res) => {
  const userId = req.user.id;
  try {
    const { data: threads, error } = await supabaseAdmin
      .from('enquiries').select('*')
      .or(`client_id.eq.${userId},provider_id.eq.${userId}`)
      .order('last_message_at', { ascending: false })
      .limit(100);
    if (error) throw error;
    const list = threads || [];
    if (!list.length) return res.json({ enquiries: [] });

    const ids = list.map((e) => e.id);
    const peopleIds = [...new Set(list.flatMap((e) => [e.client_id, e.provider_id]))];
    const serviceIds = [...new Set(list.map((e) => e.service_id).filter(Boolean))];
    const [{ data: people }, { data: services }, { data: messages }] = await Promise.all([
      supabaseAdmin.from('profiles').select(PROFILE_FIELDS).in('id', peopleIds),
      serviceIds.length
        ? supabaseAdmin.from('services').select('id, title').in('id', serviceIds)
        : Promise.resolve({ data: [] }),
      supabaseAdmin.from('enquiry_messages')
        .select('enquiry_id, sender_id, content, created_at')
        .in('enquiry_id', ids)
        .order('created_at', { ascending: false })
        .limit(1000),
    ]);

    const byId = new Map(list.map((e) => [e.id, e]));
    const lastByThread = new Map();
    const unreadByThread = new Map();
    for (const m of messages || []) {
      if (!lastByThread.has(m.enquiry_id)) lastByThread.set(m.enquiry_id, m);
      const e = byId.get(m.enquiry_id);
      const readAt = e.client_id === userId ? e.client_last_read_at : e.provider_last_read_at;
      if (m.sender_id !== userId && (!readAt || m.created_at > readAt)) {
        unreadByThread.set(m.enquiry_id, (unreadByThread.get(m.enquiry_id) || 0) + 1);
      }
    }

    res.json({
      enquiries: list
        .filter((e) => lastByThread.has(e.id)) // an opened thread with no message yet stays hidden
        .map((e) => threadView(e, userId, {
          people: new Map((people || []).map((p) => [p.id, p])),
          services: new Map((services || []).map((s) => [s.id, s])),
          lastByThread,
          unreadByThread,
        })),
    });
  } catch (error) {
    console.error('Enquiry list error:', error.message);
    res.status(500).json({ error: 'Could not load your questions.' });
  }
});

/** GET /enquiries/:id/messages — the thread's messages; marks them read. */
router.get('/:id/messages', async (req, res) => {
  const userId = req.user.id;
  try {
    const enquiry = await loadOwnEnquiry(req.params.id, userId);
    if (!enquiry) return res.status(404).json({ error: 'Conversation not found.' });
    const { data: messages, error } = await supabaseAdmin
      .from('enquiry_messages')
      .select('id, sender_id, content, masked, created_at')
      .eq('enquiry_id', enquiry.id)
      .order('created_at', { ascending: true })
      .limit(500);
    if (error) throw error;
    const readField = enquiry.client_id === userId ? 'client_last_read_at' : 'provider_last_read_at';
    await supabaseAdmin.from('enquiries').update({ [readField]: new Date().toISOString() }).eq('id', enquiry.id);
    res.json({ messages: messages || [] });
  } catch (error) {
    console.error('Enquiry messages error:', error.message);
    res.status(500).json({ error: 'Could not load messages.' });
  }
});

/** POST /enquiries/:id/messages { content } — send; contact details hidden. */
router.post('/:id/messages', async (req, res) => {
  const userId = req.user.id;
  const text = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
  if (!text) return res.status(400).json({ error: 'Message is empty.', code: 'empty_message' });
  if (text.length > MAX_LENGTH) return res.status(400).json({ error: 'Message is too long.', code: 'message_too_long' });
  try {
    const enquiry = await loadOwnEnquiry(req.params.id, userId);
    if (!enquiry) return res.status(404).json({ error: 'Conversation not found.' });
    const receiverId = enquiry.client_id === userId ? enquiry.provider_id : enquiry.client_id;
    if (await isBlockedBetween(userId, receiverId)) {
      return res.status(403).json({ error: 'You can’t message this person.', code: 'blocked' });
    }

    const { text: content, masked } = maskContacts(text);
    const now = new Date().toISOString();
    const { data: message, error } = await supabaseAdmin
      .from('enquiry_messages')
      .insert({ enquiry_id: enquiry.id, sender_id: userId, content, masked })
      .select('id, sender_id, content, masked, created_at')
      .single();
    if (error) throw error;
    const readField = enquiry.client_id === userId ? 'client_last_read_at' : 'provider_last_read_at';
    await supabaseAdmin.from('enquiries').update({ last_message_at: now, [readField]: now }).eq('id', enquiry.id);

    // Notify the other person, in their language.
    const [{ data: people }, { data: service }] = await Promise.all([
      supabaseAdmin.from('profiles').select('id, full_name, language').in('id', [userId, receiverId]),
      enquiry.service_id
        ? supabaseAdmin.from('services').select('title').eq('id', enquiry.service_id).maybeSingle()
        : Promise.resolve({ data: null }),
    ]);
    const sender = (people || []).find((p) => p.id === userId);
    const receiver = (people || []).find((p) => p.id === receiverId);
    const lang = getUserLang(receiver);
    const preview = content.length > 60 ? `${content.substring(0, 60)}…` : content;
    await supabaseAdmin.from('notifications').insert({
      user_id: receiverId,
      title: t('notifications.enquiryMessage.title', lang),
      message: t('notifications.enquiryMessage.message', lang, {
        name: (sender?.full_name || '').split(' ')[0] || 'LifeKit',
        service: service?.title || 'LifeKit',
        text: preview,
      }),
      type: 'enquiry_message',
      reference_id: enquiry.id,
      is_read: false,
    });

    res.status(201).json({ message, masked });
  } catch (error) {
    console.error('Enquiry send error:', error.message);
    res.status(500).json({ error: 'Could not send the message.' });
  }
});

module.exports = router;
