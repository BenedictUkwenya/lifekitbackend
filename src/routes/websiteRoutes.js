// src/routes/websiteRoutes.js
// Forms on lifekithub.com other than the waitlist. Public, no account needed;
// rate limited at the mount point (formLimiter).
//
//   POST /website/requests  { kind, email, lang?, source?, consent?, ...fields }
//     kind = provider  Founding Provider interest: name, provider_type, category, city, website?
//            contact   name, topic, message
//            service   a service we don't list yet: category, city, message
//            city      LifeKit in another city: country, city, interests[]
//
// Rows go to public.website_requests (service role only, see
// migrations/20261219_website_forms.sql). Provider interest and contact messages
// also alert the admins. ID documents are never collected here: identity checks
// happen later, inside the app.
const express = require('express');
const router = express.Router();
const { supabaseAdmin } = require('../config/supabase');
const { notifyAdmins } = require('../services/notificationService');
const { afterResponse } = require('../utils/background');
const { cleanAttribution, cleanPhId, missingColumn } = require('../utils/attribution');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const LANGS = ['en', 'ka', 'ru'];
const SERVICE_CATS = ['accommodation', 'documentation', 'interpreters', 'transportation', 'legal', 'communities', 'other'];
const PROVIDER_CATS = ['accommodation', 'documentation', 'interpreters', 'transportation', 'legal', 'home', 'beauty', 'tutoring', 'other'];
const PROVIDER_CITIES = ['tbilisi', 'batumi', 'kutaisi', 'other'];
const PROVIDER_TYPES = ['individual', 'business'];
const TOPICS = ['question', 'support', 'concern', 'partnership', 'guide', 'press'];
const INTERESTS = ['accommodation', 'documentation', 'interpreters', 'transportation', 'legal', 'communities', 'places', 'skills', 'opportunities'];
const THANKS = 'Thanks, we got it.';

const line = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const para = (v, max) => String(v ?? '').replace(/\r\n?/g, '\n').trim().slice(0, max);
const oneOf = (v, list, fallback) => (list.includes(v) ? v : fallback);
const fail = (error, code) => ({ error, code });
const NEED_CONSENT = fail('Please tick the box so we can email you about this.', 'consent_required');

/** Validates one submission. Returns { row } to store, or { error, code }. */
function buildRow(kind, b) {
  const email = line(b.email, 300).toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254) return fail('Please enter a valid email address.', 'invalid_email');
  const base = {
    kind,
    email,
    lang: oneOf(b.lang, LANGS, 'en'),
    source: line(b.source || 'website', 40),
    consent: b.consent === true,
  };

  if (kind === 'provider') {
    const name = line(b.name, 120);
    const website = line(b.website, 300);
    if (!name) return fail('Please tell us your name.', 'missing_name');
    if (website && !/^https?:\/\/[^\s/]+\.[^\s]+$/i.test(website)) return fail('Please enter the full website address, starting with https://', 'invalid_website');
    if (!base.consent) return NEED_CONSENT;
    return {
      row: {
        ...base, name,
        category: oneOf(b.category, PROVIDER_CATS, 'other'),
        city: oneOf(b.city, PROVIDER_CITIES, 'other'),
        details: { provider_type: oneOf(b.provider_type, PROVIDER_TYPES, 'individual'), website: website || null },
      },
    };
  }
  if (kind === 'contact') {
    const name = line(b.name, 120);
    const message = para(b.message, 3000);
    if (!name) return fail('Please tell us your name.', 'missing_name');
    if (message.length < 10) return fail('Please write a little more so we can help.', 'message_too_short');
    return { row: { ...base, name, message, details: { topic: oneOf(b.topic, TOPICS, 'question') } } };
  }
  if (kind === 'service') {
    const message = para(b.message, 1500);
    if (message.length < 3) return fail('Please describe what you need.', 'message_too_short');
    if (!base.consent) return NEED_CONSENT;
    return { row: { ...base, category: oneOf(b.category, SERVICE_CATS, 'other'), city: line(b.city, 80) || null, message } };
  }
  if (kind === 'city') {
    const country = line(b.country, 80);
    const city = line(b.city, 80);
    if (!country || !city) return fail('Please tell us your country and city.', 'missing_place');
    if (!base.consent) return NEED_CONSENT;
    const interests = [...new Set((Array.isArray(b.interests) ? b.interests : []).filter((x) => INTERESTS.includes(x)))];
    return { row: { ...base, country, city, details: { interests } } };
  }
  return fail('Unknown form.', 'unknown_kind');
}

router.post('/requests', async (req, res) => {
  const b = req.body || {};
  // Honeypot field: people never fill it, bots do. Answer as if it worked.
  if (b.company) return res.status(201).json({ message: THANKS });

  const kind = String(b.kind || '');
  const { row, error, code } = buildRow(kind, b);
  if (error) return res.status(400).json({ error, code });

  try {
    // Where they came from + their website visitor id (20261220_growth_tracking.sql).
    const tracking = { ph_id: cleanPhId(b.ph_id), attribution: cleanAttribution(b.attribution), ...(b.internal === true && { is_test: true }) };
    let { error: dbError } = await supabaseAdmin.from('website_requests').insert({ ...row, ...tracking });
    if (missingColumn(dbError)) ({ error: dbError } = await supabaseAdmin.from('website_requests').insert(row));
    if (dbError) throw dbError;

    if (kind === 'provider') {
      afterResponse(notifyAdmins({
        type: 'admin_request',
        title: 'New Founding Provider interest',
        message: `${row.name} · ${row.category} · ${row.city} (${row.details.provider_type})`,
      }), 'website-provider-alert');
    } else if (kind === 'contact') {
      afterResponse(notifyAdmins({
        type: 'admin_support',
        title: 'New message from the website',
        message: `${row.details.topic}: ${row.name}`,
      }), 'website-contact-alert');
    }
    res.status(201).json({ message: THANKS });
  } catch (e) {
    console.error('Website request error:', e.message);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

module.exports = router;
module.exports.buildRow = buildRow;
