// src/routes/waitlistRoutes.js
// The website waitlist (lifekithub.com/early-access). Public, no account needed;
// rate limited at the mount point (formLimiter).
//
//   POST /waitlist          { email, role?, lang?, source?, ref?, interests? }
//                           → 201 { message, token, ref_code } for a new sign-up,
//                             200 { message, already: true, ref_code } if the email is already on the list
//   POST /waitlist/profile  { email, token, place?, user_type?, pref_lang?, interests?, challenge? }
//                           the optional questionnaire, authorised by the one-time token
//
// Needs migrations/20261219_website_forms.sql for referrals and the questionnaire.
// Before that migration runs, sign-ups still work (stored without the new fields).
const crypto = require('crypto');
const express = require('express');
const router = express.Router();
const { supabaseAdmin } = require('../config/supabase');
const { cleanAttribution, cleanPhId } = require('../utils/attribution');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const LANGS = ['en', 'ka', 'ru'];
const PREF_LANGS = ['en', 'ka', 'ru', 'ar', 'hi'];
const INTERESTS = ['accommodation', 'documentation', 'interpreters', 'transportation', 'legal', 'communities', 'places', 'skills', 'opportunities'];
const PLACES = ['tbilisi', 'batumi', 'kutaisi', 'georgia_other', 'abroad'];
const USER_TYPES = ['student', 'newcomer', 'local', 'other'];
const REF_RE = /^[a-z0-9]{4,16}$/i;
const TOKEN_RE = /^[a-f0-9]{48}$/;
const TOKEN_HOURS = 24;
const CODE_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789'; // no 0/o, 1/l/i

const clean = (v, max) => String(v ?? '').trim().slice(0, max);
const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');
const pickInterests = (v) => [...new Set((Array.isArray(v) ? v : []).filter((x) => INTERESTS.includes(x)))];
const newRefCode = () => Array.from({ length: 6 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('');
// The table doesn't have the new columns yet (migration not run).
const missingColumn = (e) => e && (e.code === 'PGRST204' || e.code === '42703');
const ON_LIST = "You're on the list!";
const ALREADY = "You're already on the list.";

// The email is already on the list: say so and give back their own share link.
// No token, so nobody can edit someone else's answers (the form limiter stops scanning).
async function alreadyOnList(res, email) {
  const { data } = await supabaseAdmin.from('waitlist').select('ref_code').eq('email', email).limit(1);
  const ref_code = data?.[0]?.ref_code || undefined;
  return res.status(200).json({ message: ALREADY, already: true, ...(ref_code && { ref_code }) });
}

router.post('/', async (req, res) => {
  const b = req.body || {};
  const email = clean(b.email, 300).toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254) {
    return res.status(400).json({ error: 'Please enter a valid email address.', code: 'invalid_email' });
  }
  const basic = {
    email,
    role: b.role === 'provider' ? 'provider' : 'customer',
    lang: LANGS.includes(b.lang) ? b.lang : 'en',
    source: clean(b.source || 'website', 40),
  };
  const extra = {
    interests: pickInterests(b.interests),
    referred_by: REF_RE.test(String(b.ref || '')) ? String(b.ref).toLowerCase() : null,
  };
  // Where they came from + their website visitor id (20261220_growth_tracking.sql).
  // internal: sent by the team's own browsers (?lk_internal=1), kept out of the numbers.
  let tracking = { ph_id: cleanPhId(b.ph_id), attribution: cleanAttribution(b.attribution), ...(b.internal === true && { is_test: true }) };

  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const token = crypto.randomBytes(24).toString('hex');
      const ref_code = newRefCode();
      const { error } = await supabaseAdmin
        .from('waitlist')
        .insert({ ...basic, ...extra, ...tracking, ref_code, edit_token: hashToken(token) });
      if (!error) return res.status(201).json({ message: ON_LIST, token, ref_code });

      if (missingColumn(error) && Object.keys(tracking).length) { tracking = {}; continue; }
      if (missingColumn(error)) {
        const { error: e2 } = await supabaseAdmin.from('waitlist').insert(basic);
        if (e2 && e2.code !== '23505') throw e2;
        if (e2) return alreadyOnList(res, email);
        return res.status(201).json({ message: ON_LIST });
      }
      if (error.code !== '23505') throw error;
      // A clash on the referral code: try another one. Otherwise the email is already
      // on the list: same answer, no token, so nobody learns who signed up or edits their answers.
      if (!/ref_code/.test(`${error.message} ${error.details || ''}`)) return alreadyOnList(res, email);
    }
    throw new Error('could not allocate a referral code');
  } catch (error) {
    console.error('Waitlist error:', error.message);
    res.status(500).json({ error: 'Could not join the waitlist. Please try again.' });
  }
});

router.post('/profile', async (req, res) => {
  const b = req.body || {};
  const email = clean(b.email, 300).toLowerCase();
  const token = clean(b.token, 100);
  if (!EMAIL_RE.test(email) || !TOKEN_RE.test(token)) {
    return res.status(400).json({ error: 'Invalid request.', code: 'invalid_request' });
  }
  const patch = {
    place: PLACES.includes(b.place) ? b.place : null,
    user_type: USER_TYPES.includes(b.user_type) ? b.user_type : null,
    pref_lang: PREF_LANGS.includes(b.pref_lang) ? b.pref_lang : null,
    interests: pickInterests(b.interests),
    challenge: clean(b.challenge, 1000) || null,
    edit_token: null, // one use only
    updated_at: new Date().toISOString(),
  };

  try {
    const since = new Date(Date.now() - TOKEN_HOURS * 3600 * 1000).toISOString();
    const { data, error } = await supabaseAdmin
      .from('waitlist')
      .update(patch)
      .eq('email', email)
      .eq('edit_token', hashToken(token))
      .gte('created_at', since)
      .select('id');
    if (error) throw error;
    if (!data?.length) {
      return res.status(404).json({ error: 'This link has expired, but you are still on the list.', code: 'token_expired' });
    }
    res.json({ message: 'Thanks! Your answers are saved.' });
  } catch (error) {
    console.error('Waitlist profile error:', error.message);
    res.status(500).json({ error: 'Could not save your answers. Please try again.' });
  }
});

module.exports = router;
