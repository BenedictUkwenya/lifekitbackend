process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

// Admin alerts: recorded instead of sent.
const alerts = [];
const ns = require('../src/services/notificationService');
ns.notifyAdmins = async (a) => { alerts.push(a); return { sent: 1 }; };

const express = require('express');
const { supabaseAdmin } = require('../src/config/supabase');
const waitlistRoutes = require('../src/routes/waitlistRoutes');
const websiteRoutes = require('../src/routes/websiteRoutes');

// ── tiny in-memory Supabase: insert / update with eq + gte filters ──────────
const NEW_COLUMNS = ['interests', 'ref_code', 'referred_by', 'edit_token', 'place', 'user_type', 'pref_lang', 'challenge', 'updated_at'];
let db;
let legacy; // true = the waitlist migration hasn't run yet
let seq = 0;
function table(name) {
  const rows = db[name] || (db[name] = []);
  const q = { filters: [], op: null, rows: null, patch: null };
  const run = () => {
    if (q.op === 'insert') {
      for (const r of q.rows) {
        if (name === 'waitlist') {
          const extra = legacy && Object.keys(r).find((k) => NEW_COLUMNS.includes(k));
          if (extra) return { error: { code: 'PGRST204', message: `Could not find the '${extra}' column of 'waitlist' in the schema cache` } };
          if (rows.some((x) => x.email.toLowerCase() === r.email.toLowerCase())) {
            return { error: { code: '23505', message: 'duplicate key value violates unique constraint "waitlist_email_key"' } };
          }
        }
      }
      rows.push(...q.rows.map((r) => ({ id: ++seq, created_at: new Date().toISOString(), ...r })));
      return { data: null, error: null };
    }
    const hit = rows.filter((r) => q.filters.every((f) => f(r)));
    if (q.op === 'update') hit.forEach((r) => Object.assign(r, q.patch));
    return { data: q.op ? hit.map((r) => ({ id: r.id })) : hit, error: null };
  };
  const api = {
    insert: (x) => { q.op = 'insert'; q.rows = Array.isArray(x) ? x : [x]; return api; },
    update: (p) => { q.op = 'update'; q.patch = p; return api; },
    select: () => api,
    eq: (k, v) => { q.filters.push((r) => r[k] === v); return api; },
    gte: (k, v) => { q.filters.push((r) => r[k] >= v); return api; },
    limit: () => api,
    then: (ok, no) => Promise.resolve().then(run).then(ok, no),
  };
  return api;
}

function reset() {
  db = { waitlist: [], website_requests: [] };
  legacy = false;
  alerts.length = 0;
  supabaseAdmin.from = table;
}

let server;
let base;
test.before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/waitlist', waitlistRoutes);
  app.use('/website', websiteRoutes);
  await new Promise((ok) => { server = app.listen(0, ok); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

async function post(url, body) {
  const r = await fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');

test('waitlist: new sign-up gets a one-time token and a share code', async () => {
  reset();
  const r = await post('/waitlist', {
    email: ' Test.User@Example.com ', lang: 'ka', source: 'tiktok', ref: 'FRND42',
    interests: ['documentation', 'hacking', 'documentation', 'skills'],
  });
  assert.equal(r.status, 201);
  assert.match(r.body.token, /^[a-f0-9]{48}$/);
  assert.match(r.body.ref_code, /^[a-z2-9]{6}$/);
  const row = db.waitlist[0];
  assert.equal(row.email, 'test.user@example.com');
  assert.equal(row.lang, 'ka');
  assert.equal(row.source, 'tiktok');
  assert.equal(row.referred_by, 'frnd42');
  assert.deepEqual(row.interests, ['documentation', 'skills']);
  assert.equal(row.ref_code, r.body.ref_code);
  assert.equal(row.edit_token, sha(r.body.token)); // only the hash is stored
});

test('waitlist: an email already on the list is told so and gets its share code back, without a token', async () => {
  reset();
  const first = await post('/waitlist', { email: 'a@example.com' });
  const again = await post('/waitlist', { email: 'A@example.com' });
  assert.equal(again.status, 200);
  assert.equal(again.body.already, true);
  assert.equal(again.body.ref_code, first.body.ref_code);
  assert.equal(again.body.token, undefined);
  assert.equal(db.waitlist.length, 1);
});

test('waitlist: rejects a bad email and ignores a malformed referral code', async () => {
  reset();
  const bad = await post('/waitlist', { email: 'not-an-email' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, 'invalid_email');
  await post('/waitlist', { email: 'b@example.com', ref: '<script>' });
  assert.equal(db.waitlist[0].referred_by, null);
});

test('waitlist: still signs people up before the migration has run', async () => {
  reset();
  legacy = true;
  const r = await post('/waitlist', { email: 'old@example.com', interests: ['legal'] });
  assert.equal(r.status, 201);
  assert.equal(r.body.token, undefined);
  assert.deepEqual(Object.keys(db.waitlist[0]).sort(), ['created_at', 'email', 'id', 'lang', 'role', 'source']);
});

test('waitlist profile: the token works once, for that email only', async () => {
  reset();
  const { body } = await post('/waitlist', { email: 'q@example.com' });
  const answers = {
    email: 'q@example.com', token: body.token, place: 'batumi', user_type: 'student', pref_lang: 'ar',
    interests: ['places', 'nope'], challenge: '  Finding a flat  ',
  };
  const wrongEmail = await post('/waitlist/profile', { ...answers, email: 'other@example.com' });
  assert.equal(wrongEmail.status, 404);

  const ok = await post('/waitlist/profile', answers);
  assert.equal(ok.status, 200);
  const row = db.waitlist[0];
  assert.equal(row.place, 'batumi');
  assert.equal(row.user_type, 'student');
  assert.equal(row.pref_lang, 'ar');
  assert.deepEqual(row.interests, ['places']);
  assert.equal(row.challenge, 'Finding a flat');
  assert.equal(row.edit_token, null);

  const reuse = await post('/waitlist/profile', answers);
  assert.equal(reuse.status, 404);
  assert.equal(reuse.body.code, 'token_expired');
});

test('waitlist profile: unknown values are dropped and a malformed token is refused', async () => {
  reset();
  const { body } = await post('/waitlist', { email: 'r@example.com' });
  const ok = await post('/waitlist/profile', { email: 'r@example.com', token: body.token, place: 'Mars', user_type: 'admin', pref_lang: 'xx' });
  assert.equal(ok.status, 200);
  assert.equal(db.waitlist[0].place, null);
  assert.equal(db.waitlist[0].user_type, null);
  assert.equal(db.waitlist[0].pref_lang, null);
  const bad = await post('/waitlist/profile', { email: 'r@example.com', token: 'abc' });
  assert.equal(bad.status, 400);
});

test('provider interest: needs consent, stores the row and alerts the admins', async () => {
  reset();
  const form = {
    kind: 'provider', email: 'Nino@Example.com', name: 'Nino  Test', provider_type: 'business',
    category: 'legal', city: 'batumi', website: '', lang: 'ru',
  };
  const noConsent = await post('/website/requests', form);
  assert.equal(noConsent.status, 400);
  assert.equal(noConsent.body.code, 'consent_required');

  const badSite = await post('/website/requests', { ...form, consent: true, website: 'my site' });
  assert.equal(badSite.body.code, 'invalid_website');

  const ok = await post('/website/requests', { ...form, consent: true });
  assert.equal(ok.status, 201);
  const row = db.website_requests[0];
  assert.equal(row.kind, 'provider');
  assert.equal(row.email, 'nino@example.com');
  assert.equal(row.name, 'Nino Test');
  assert.equal(row.category, 'legal');
  assert.equal(row.city, 'batumi');
  assert.equal(row.lang, 'ru');
  assert.deepEqual(row.details, { provider_type: 'business', website: null });
  await new Promise((r) => setImmediate(r));
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].type, 'admin_request');
});

test('contact: message length checked, topic normalised, admins alerted', async () => {
  reset();
  const short = await post('/website/requests', { kind: 'contact', email: 'c@example.com', name: 'C', message: 'hi' });
  assert.equal(short.body.code, 'message_too_short');
  const ok = await post('/website/requests', {
    kind: 'contact', email: 'c@example.com', name: 'Uni Partner', topic: 'world-domination',
    message: 'Hello,\r\nwe would like to partner with LifeKit.',
  });
  assert.equal(ok.status, 201);
  const row = db.website_requests[0];
  assert.equal(row.details.topic, 'question');
  assert.equal(row.message, 'Hello,\nwe would like to partner with LifeKit.');
  await new Promise((r) => setImmediate(r));
  assert.equal(alerts[0].type, 'admin_support');
});

test('service and city requests: values normalised, no admin alerts', async () => {
  reset();
  const svc = await post('/website/requests', { kind: 'service', email: 's@example.com', category: 'yoga', city: 'Batumi', message: 'yoga teacher', consent: true });
  assert.equal(svc.status, 201);
  assert.equal(db.website_requests[0].category, 'other');
  const city = await post('/website/requests', {
    kind: 'city', email: 'y@example.com', country: 'Armenia', city: 'Yerevan', consent: true,
    interests: ['accommodation', 'skills', 'bogus'],
  });
  assert.equal(city.status, 201);
  assert.deepEqual(db.website_requests[1].details, { interests: ['accommodation', 'skills'] });
  const noPlace = await post('/website/requests', { kind: 'city', email: 'y@example.com', country: 'Armenia', consent: true });
  assert.equal(noPlace.body.code, 'missing_place');
  await new Promise((r) => setImmediate(r));
  assert.equal(alerts.length, 0);
});

test('website requests: honeypot and unknown kinds', async () => {
  reset();
  const bot = await post('/website/requests', { kind: 'contact', email: 'bot@example.com', name: 'x', message: 'buy cheap things now', company: 'Spam Inc' });
  assert.equal(bot.status, 201);
  assert.equal(db.website_requests.length, 0);
  const odd = await post('/website/requests', { kind: 'admin', email: 'z@example.com' });
  assert.equal(odd.status, 400);
  assert.equal(odd.body.code, 'unknown_kind');
});
