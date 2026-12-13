const express = require('express');
const { afterResponse } = require('../utils/background');
const { notifyAdmins } = require('../services/notificationService');
const router = express.Router();
const { supabaseAdmin } = require('../config/supabase');
const authenticateToken = require('../middleware/authMiddleware');

router.post('/', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  const { subject, message } = req.body;

  try {
    if (!subject || !message) {
      return res.status(400).json({ error: 'Subject and message are required' });
    }

    // A double tap sent the same ticket twice: an identical ticket from the
    // same user within a minute returns the existing one instead.
    const since = new Date(Date.now() - 60 * 1000).toISOString();
    const { data: dupe } = await supabaseAdmin
      .from('support_tickets')
      .select('*')
      .eq('user_id', userId)
      .eq('subject', subject)
      .eq('message', message)
      .gte('created_at', since)
      .limit(1)
      .maybeSingle();
    if (dupe) return res.status(201).json({ ticket: dupe, duplicate: true });

    const { data, error } = await supabaseAdmin
      .from('support_tickets')
      .insert({
        user_id: userId,
        subject,
        message,
        status: 'open'
      })
      .select()
      .single();

    if (error) throw error;
    afterResponse(notifyAdmins({ type: 'admin_support', title: 'New support message', message: 'Someone contacted LifeKit support.' }), 'admin alert');
    res.status(201).json({ ticket: data });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/my-tickets', authenticateToken, async (req, res) => {
  const userId = req.user.id;

  try {
    const { data, error } = await supabaseAdmin
      .from('support_tickets')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false });

    if (error) throw error;
    res.json({ tickets: data });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/report', authenticateToken, async (req, res) => {
  const reporterId = req.user.id;
  const { reason, details, service_id } = req.body;
  let { reported_user_id } = req.body;

  try {
    // A listing report names the service; its provider is the reported user.
    if (service_id) {
      const { data: service } = await supabaseAdmin.from('services').select('provider_id').eq('id', service_id).maybeSingle();
      if (!service) return res.status(404).json({ error: 'Listing not found.' });
      reported_user_id = service.provider_id;
    }
    if (!reported_user_id || !reason || !String(reason).trim()) {
      return res.status(400).json({ error: 'Choose what is wrong and add a reason.', code: 'reason_required' });
    }
    if (reported_user_id === reporterId) {
      return res.status(400).json({ error: 'You cannot report yourself.' });
    }

    const { data, error } = await supabaseAdmin
      .from('user_reports')
      .insert({
        reporter_id: reporterId,
        reported_user_id,
        service_id: service_id || null,
        reason: String(reason).trim().slice(0, 100),
        details: details ? String(details).trim().slice(0, 1000) : null,
        status: 'pending'
      })
      .select()
      .single();

    if (error) throw error;
    afterResponse(notifyAdmins({ type: 'admin_report', title: 'New report', message: 'A listing or user was reported.', referenceId: data?.id || null }), 'admin alert');
    res.status(201).json({ report: data });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
