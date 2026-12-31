process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';
process.env.DIDIT_WEBHOOK_SECRET = 'whsec_test';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { supabaseAdmin } = require('../src/config/supabase');
const emailService = require('../src/services/emailService');
const didit = require('../src/services/didit');

let row; let lang; let prefs; let notices; let emails;
emailService.sendNotificationEmail = async (e) => { emails.push(e); };
supabaseAdmin.from = (table) => {
  const filters = {}; let patch = null;
  const result = () => {
    if (table === 'profiles') return { email: 'a@example.com', full_name: 'Ana', language: lang, notification_prefs: prefs };
    if (table !== 'identity_verifications') return null;
    if (patch && filters.status !== row.status) return null;
    if (patch) row = { ...row, ...patch };
    return { ...row };
  };
  const q = {
    select: () => q, order: () => q, limit: () => q,
    eq: (k, v) => { filters[k] = v; return q; },
    update: (p) => { patch = p; return q; },
    insert: async (p) => { if (table === 'notifications') notices.push(p); return { error: null }; },
    maybeSingle: async () => ({ data: result(), error: null }),
    single: async () => ({ data: result(), error: null }),
  };
  return q;
};

async function webhook(statuses, { language = 'en', p = {} } = {}) {
  row = { id: 'r1', user_id: 'u1', session_id: 's1', status: 'pending' };
  lang = language; prefs = p; notices = []; emails = [];
  const app = express();
  app.use(express.json());
  app.use('/kyc', require('../src/routes/kycRoutes'));
  const server = app.listen(0);
  try {
    for (const status of statuses) {
      const body = { session_id: 's1', status, timestamp: Math.floor(Date.now() / 1000), decision: { id_verifications: [{ document_type: 'Passport' }] } };
      const res = await fetch(`http://127.0.0.1:${server.address().port}/kyc/didit/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-signature-v2': didit.signPayload(body, 'whsec_test') },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200);
    }
  } finally {
    server.close();
  }
}

test('review, then approval: one in-app message and one email each', async () => {
  await webhook(['In Progress', 'In Review', 'In Review', 'Approved', 'Approved']);
  assert.deepEqual(notices.map((n) => n.title), ['We are reviewing your ID', 'ID check passed ✅']);
  assert.equal(emails.length, 2);
  assert.ok(notices.every((n) => n.type === 'identity_check' && n.user_id === 'u1'));
});

test('a declined check is explained in the user\'s language', async () => {
  await webhook(['Declined'], { language: 'ka' });
  assert.equal(notices[0].title, 'პირადობა ვერ დადასტურდა');
  assert.equal(emails[0].lang, 'ka');
});

test('no email when the user turned account emails off', async () => {
  await webhook(['Approved'], { p: { email: { account: false } } });
  assert.equal(notices.length, 1);
  assert.equal(emails.length, 0);
});
