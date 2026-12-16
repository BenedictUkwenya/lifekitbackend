process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');

const { cleanAttribution, cleanPhId, missingColumn } = require('../src/utils/attribution');
const { toRows, isConfigured } = require('../src/services/posthog');
const growth = require('../src/routes/adminGrowthRoutes');

test('attribution keeps only known short fields', () => {
  const a = cleanAttribution({ utm_source: ' instagram ', utm_campaign: 'x'.repeat(300), evil: 'drop me', landing: '/providers' });
  assert.deepEqual(Object.keys(a).sort(), ['landing', 'utm_campaign', 'utm_source']);
  assert.equal(a.utm_source, 'instagram');
  assert.equal(a.utm_campaign.length, 120);
  assert.deepEqual(cleanAttribution('nope'), {});
  assert.deepEqual(cleanAttribution(['a']), {});
  assert.deepEqual(cleanAttribution(null), {});
});

test('PostHog ids are validated', () => {
  assert.equal(cleanPhId('0193a8c2-7f1e-7b44-9c1a-2f8e3d4c5b6a'), '0193a8c2-7f1e-7b44-9c1a-2f8e3d4c5b6a');
  assert.equal(cleanPhId("x' OR 1=1 --"), null);
  assert.equal(cleanPhId(''), null);
  assert.equal(cleanPhId(undefined), null);
});

test('missing-column errors are recognised', () => {
  assert.equal(missingColumn({ code: 'PGRST204' }), true);
  assert.equal(missingColumn({ code: '42703' }), true);
  assert.equal(missingColumn({ code: '23505' }), false);
  assert.equal(missingColumn(null), false);
});

test('HogQL results become row objects', () => {
  assert.deepEqual(toRows({ columns: ['a', 'b'], results: [[1, 2], [3, 4]] }), [{ a: 1, b: 2 }, { a: 3, b: 4 }]);
  assert.deepEqual(toRows({}), []);
});

test('PostHog is off without the personal key', () => {
  const k = process.env.POSTHOG_PERSONAL_KEY;
  delete process.env.POSTHOG_PERSONAL_KEY;
  assert.equal(isConfigured(), false);
  if (k) process.env.POSTHOG_PERSONAL_KEY = k;
});

test('sources are grouped into channels', () => {
  const { channelOf } = growth;
  assert.equal(channelOf('instagram'), 'Social');
  assert.equal(channelOf('l.instagram.com'), 'Social');
  assert.equal(channelOf('t.me'), 'Social');
  assert.equal(channelOf('www.google.com'), 'Search');
  assert.equal(channelOf('$direct'), 'Direct');
  assert.equal(channelOf(''), 'Direct');
  assert.equal(channelOf('facebook', 'cpc'), 'Paid');
  assert.equal(channelOf('newsletter'), 'Email');
  assert.equal(channelOf('some-blog.ge'), 'Referral');
});

test('day list covers the range, oldest first', () => {
  const days = growth.dayList(3, new Date('2026-12-16T10:00:00Z'));
  assert.deepEqual(days, ['2026-12-14', '2026-12-15', '2026-12-16']);
});

test('timeline merges activity newest first', () => {
  const t = growth.buildTimeline({
    profile: { created_at: '2026-01-01T00:00:00Z', signup_platform: 'ios', last_active_at: '2026-03-01T00:00:00Z' },
    services: [{ id: 's1', created_at: '2026-01-05T00:00:00Z', title: 'Tours', status: 'approved', price: 50, currency: 'GEL' }],
    asClient: [{ id: 'b1', created_at: '2026-02-01T00:00:00Z', status: 'completed', total_amount: 52.5, completed_at: '2026-02-02T00:00:00Z', services: { title: 'Yoga' } }],
    asProvider: [],
    waitlist: [{ created_at: '2025-12-20T00:00:00Z', source: 'instagram', attribution: { utm_campaign: 'launch' } }],
  });
  assert.deepEqual(t.map((x) => x.title), [
    'Last active in the app', 'Booking completed', 'Booked "Yoga"', 'Created listing "Tours"', 'Created an account', 'Joined the waitlist',
  ]);
  assert.equal(t.at(-1).detail, 'instagram · launch');
  assert.equal(t[3].detail, 'approved · 50 GEL');
});
