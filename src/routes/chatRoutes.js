const express = require('express');
const router = express.Router();
const { supabaseAdmin } = require('../config/supabase'); // Using Admin to bypass RLS
const authenticateToken = require('../middleware/authMiddleware');
const { isBlockedBetween, BLOCKED } = require('../services/blocks');
const { t, getUserLang } = require('../utils/translate');
const { maskContacts } = require('../services/contactMask');
const {
  BOOKING_STATUS,
  normalizeBookingStatus,
  OPEN_BOOKING_STATUSES,
} = require('../config/bookingStatus');

const STATUS_EVENT_MESSAGES = {
  [BOOKING_STATUS.REQUESTED]: 'Booking requested',
  [BOOKING_STATUS.BOOKED]: 'Booking confirmed',
  [BOOKING_STATUS.AWAITING_CONFIRMATION]: 'Service time reached — please confirm it happened',
  [BOOKING_STATUS.COMPLETED]: 'Service marked as completed',
  [BOOKING_STATUS.CANCELLED]: 'Booking cancelled',
  [BOOKING_STATUS.LATE_CANCELLED]: 'Booking cancelled inside the free-cancellation window',
  [BOOKING_STATUS.DISPUTED]: 'Booking moved to dispute review',
  [BOOKING_STATUS.REFUNDED]: 'Booking refunded',
};

const insertSystemStatusMessage = async (bookingId, status) => {
  const normalizedStatus = normalizeBookingStatus(status);
  const content = STATUS_EVENT_MESSAGES[normalizedStatus];
  if (!content || !bookingId) return;

  const { error } = await supabaseAdmin
    .from('messages')
    .insert({
      booking_id: bookingId,
      sender_id: null, // null = system-generated message
      content,
      is_read: true      // system pills don't need read receipts
    });

  if (error) {
    throw error;
  }
};

/** Loads a booking only if the user is its client or provider. */
async function loadOwnBooking(bookingId, userId, columns = 'id, status, client_id, provider_id, services(title)') {
  if (!bookingId) return null;
  const { data: booking } = await supabaseAdmin
    .from('bookings')
    .select(columns)
    .eq('id', bookingId)
    .maybeSingle();
  if (!booking || (booking.client_id !== userId && booking.provider_id !== userId)) return null;
  return booking;
}

// Placeholder text stored with photo messages so chat-list previews (which
// only read `content`) still show something meaningful.
const PHOTO_PLACEHOLDER = '📷 Photo';

// =============================================================================
// 1. GET /chats - Get List of Conversations (Grouped by User)
// =============================================================================
router.get('/', authenticateToken, async (req, res) => {
  const userId = req.user.id;

  try {
    const { data: bookings, error } = await supabaseAdmin
      .from('bookings')
      .select(`
        *,
        services (id, title, image_urls),
        client:profiles!client_id (id, full_name, profile_picture_url),
        provider:profiles!provider_id (id, full_name, profile_picture_url)
      `)
      .or(`client_id.eq.${userId},provider_id.eq.${userId}`)
      .order('updated_at', { ascending: false }); // Ensure recently active chats come first

    if (error) throw error;

    const bookingIds = (bookings || []).map((b) => b.id);
    let messages = [];

    if (bookingIds.length > 0) {
      const { data: messageRows, error: messagesError } = await supabaseAdmin
        .from('messages')
        .select('booking_id, sender_id, content, is_read, created_at')
        .in('booking_id', bookingIds)
        .order('created_at', { ascending: false });

      if (messagesError) throw messagesError;
      messages = messageRows || [];
    }

    const messagesByBooking = new Map();
    messages.forEach((message) => {
      if (!messagesByBooking.has(message.booking_id)) {
        messagesByBooking.set(message.booking_id, []);
      }
      messagesByBooking.get(message.booking_id).push(message);
    });

    const conversationsMap = new Map();
    const activeStatuses = new Set([...OPEN_BOOKING_STATUSES, 'overdue']);

    bookings.forEach(booking => {
      let otherUser;
      if (booking.client_id === userId) {
        otherUser = booking.provider;
      } else {
        otherUser = booking.client;
      }

      if (!otherUser) return;

      const otherUserId = otherUser.id;
      const bookingMessages = messagesByBooking.get(booking.id) || [];
      const unreadForBooking = bookingMessages.filter(
        (msg) => msg.sender_id !== userId && msg.is_read === false
      ).length;
      const newestMessage = bookingMessages.length > 0 ? bookingMessages[0] : null;
      const status = String(booking.status || '').toLowerCase();

      if (!conversationsMap.has(otherUserId)) {
        conversationsMap.set(otherUserId, {
          other_user: otherUser,
          bookings: [],
          unread_count: 0,
          last_message: null,
          last_message_time: null,
          is_active: false
        });
      }

      const conversation = conversationsMap.get(otherUserId);
      // Per-booking counts let the app open the booking that actually has the
      // unread / latest messages (several bookings with one person share a row).
      conversation.bookings.push({
        ...booking,
        unread_count: unreadForBooking,
        last_message_at: newestMessage?.created_at || null,
      });
      conversation.unread_count += unreadForBooking;
      if (activeStatuses.has(normalizeBookingStatus(status))) {
        conversation.is_active = true;
      }

      if (newestMessage) {
        const currentLastTime = conversation.last_message_time
          ? new Date(conversation.last_message_time).getTime()
          : 0;
        const newestTime = newestMessage.created_at
          ? new Date(newestMessage.created_at).getTime()
          : 0;

        if (!conversation.last_message_time || newestTime > currentLastTime) {
          conversation.last_message = newestMessage.content || '';
          conversation.last_message_time = newestMessage.created_at;
        }
      }
    });

    const conversations = Array.from(conversationsMap.values());
    // First booking = the one the chat opens on: unread first, then the
    // newest message, then the most recently updated booking.
    const ts = (v) => (v ? new Date(v).getTime() : 0);
    conversations.forEach((c) => {
      c.bookings.sort((a, b) =>
        (b.unread_count > 0) - (a.unread_count > 0) ||
        ts(b.last_message_at) - ts(a.last_message_at) ||
        ts(b.updated_at) - ts(a.updated_at));
    });

    res.status(200).json({ conversations });

  } catch (error) {
    console.error('Chat list error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// =============================================================================
// 2. PUT /chats/:bookingId/read - Mark conversation messages as read
// =============================================================================
router.put('/:bookingId/read', authenticateToken, async (req, res) => {
  const { bookingId } = req.params;
  const userId = req.user.id;

  try {
    const { data: booking, error: bookingError } = await supabaseAdmin
      .from('bookings')
      .select('id, client_id, provider_id')
      .eq('id', bookingId)
      .maybeSingle();

    if (bookingError) throw bookingError;
    if (!booking) return res.status(404).json({ error: 'Booking not found' });

    if (booking.client_id !== userId && booking.provider_id !== userId) {
      return res.status(403).json({ error: 'Unauthorized access to this conversation' });
    }

    const { error: updateError } = await supabaseAdmin
      .from('messages')
      .update({ is_read: true })
      .eq('booking_id', bookingId)
      .neq('sender_id', userId)
      .eq('is_read', false);

    if (updateError) throw updateError;

    res.status(200).json({ message: 'Messages marked as read' });
  } catch (error) {
    console.error('Mark chat as read error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// =============================================================================
// 3. GET /chats/:bookingId - Get Messages for a specific Booking
// =============================================================================
router.get('/:bookingId', authenticateToken, async (req, res) => {
  const { bookingId } = req.params;

  try {
    // Only the booking's client or provider may read its conversation.
    if (!(await loadOwnBooking(bookingId, req.user.id, 'id, client_id, provider_id'))) {
      return res.status(404).json({ error: 'Conversation not found.' });
    }

    const { data: messages, error } = await supabaseAdmin
      .from('messages')
      .select('*')
      .eq('booking_id', bookingId)
      .order('created_at', { ascending: true });

    if (error) throw error;

    res.status(200).json({ messages });

  } catch (error) {
    console.error('Fetch messages error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// =============================================================================
// 4. POST /chats/message - Send Message & Notify (With Status Check)
// =============================================================================
router.post('/message', authenticateToken, async (req, res) => {
  const { booking_id } = req.body;
  const senderId = req.user.id;
  const text = typeof req.body.content === 'string' ? req.body.content.trim() : '';
  const imageUrl = typeof req.body.image_url === 'string' ? req.body.image_url.trim() : '';

  // Photos must come from our own storage bucket (uploaded via /storage).
  const storagePrefix = `${process.env.SUPABASE_URL}/storage/v1/object/public/`;
  if (imageUrl && !imageUrl.startsWith(storagePrefix)) {
    return res.status(400).json({ error: 'Invalid image.' });
  }
  if (!text && !imageUrl) return res.status(400).json({ error: 'Message is empty.' });
  if (text.length > 2000) return res.status(400).json({ error: 'Message is too long.' });
  let content = text || PHOTO_PLACEHOLDER;
  let masked = false;

  try {
    // 1. Fetch Booking — and make sure the sender is part of it.
    const booking = await loadOwnBooking(booking_id, senderId);
    if (!booking) return res.status(404).json({ error: "Booking not found" });

    // 2. SECURITY CHECK: Is the booking active?
    // Prevent messaging if the service is already finished or cancelled
    const normalizedStatus = String(booking.status || '').toLowerCase();
    const closedStatuses = new Set(['completed', 'cancelled']);

    if (closedStatuses.has(normalizedStatus)) {
      return res.status(403).json({ error: "This conversation is closed because the service is finished." });
    }

    // Until the provider confirms, contact details stay hidden so the deal
    // (and its protection) stays on LifeKit.
    if (text && normalizeBookingStatus(booking.status) === BOOKING_STATUS.REQUESTED) {
      ({ text: content, masked } = maskContacts(text));
    }

    // 3. Determine Receiver
    const receiverId = (senderId === booking.client_id) ? booking.provider_id : booking.client_id;
    if (await isBlockedBetween(senderId, receiverId)) return res.status(403).json(BLOCKED);

    // 4. Insert Message
    const { error: msgError } = await supabaseAdmin
      .from('messages')
      .insert({
        booking_id,
        sender_id: senderId,
        content,
        is_read: false,
        ...(imageUrl ? { image_url: imageUrl } : {}),
      });

    if (msgError) throw msgError;

    // 5. Notify Receiver
    // Written in the receiver's language; shown as an in-app popup.
    const { data: people } = await supabaseAdmin
      .from('profiles').select('id, full_name, language').in('id', [senderId, receiverId]);
    const sender = (people || []).find((p) => p.id === senderId);
    const receiver = (people || []).find((p) => p.id === receiverId);
    const lang = getUserLang(receiver);
    const preview = content.length > 60 ? `${content.substring(0, 60)}…` : content;
    await supabaseAdmin.from('notifications').insert({
      user_id: receiverId,
      title: t('notifications.chatMessage.title', lang),
      message: t('notifications.chatMessage.message', lang, {
        name: (sender?.full_name || '').split(' ')[0] || 'LifeKit',
        service: booking.services?.title || 'LifeKit',
        text: preview,
      }),
      type: 'chat_message',
      reference_id: booking_id,
      is_read: false
    });

    // 6. Update Booking Timestamp (to bubble conversation to top)
    await supabaseAdmin.from('bookings').update({ updated_at: new Date() }).eq('id', booking_id);

    res.status(201).json({ message: "Sent", masked, content });

  } catch (error) {
    console.error("Chat Error:", error);
    res.status(500).json({ error: error.message });
  }
});

router.insertSystemStatusMessage = insertSystemStatusMessage;
module.exports = router;
