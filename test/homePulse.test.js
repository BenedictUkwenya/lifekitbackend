process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildHero, buildStories, buildActivity, areaOf, photosOf } = require('../src/services/homePulse');

const img = (n) => `https://cdn.example.com/${n}.jpg`;

test('placeholder images never count as photos', () => {
  assert.deepEqual(photosOf({ image_urls: ['https://via.placeholder.com/400', img(1)] }), [img(1)]);
  assert.deepEqual(photosOf({ image_urls: [[img(2)]] }), [img(2)]);
  assert.deepEqual(photosOf({ image_urls: null }), []);
});

test('hero: events with images first, then services with real photos', () => {
  const slides = buildHero({
    events: [{ id: 'e1', title: 'Wine night', image_url: img('e1'), event_date: '2026-12-20' }, { id: 'e2', title: 'No pic' }],
    services: [
      { id: 's1', title: 'Cleaning', image_urls: [img('s1')], provider_id: 'p1', profiles: { full_name: 'Nino' }, price: '60' },
      { id: 's2', title: 'No photo', image_urls: ['https://via.placeholder.com/400'] },
    ],
  });
  assert.deepEqual(slides.map((s) => s.id), ['e1', 's1']);
  assert.equal(slides[1].price, 60);
});

test('stories: one per Helper with their photos as frames, events mixed in', () => {
  const stories = buildStories({
    services: [
      { id: 's1', title: 'A', image_urls: [img(1)], profiles: { id: 'p1', full_name: 'Nino' } },
      { id: 's2', title: 'B', image_urls: [img(2)], profiles: { id: 'p1', full_name: 'Nino' } },
      { id: 's3', title: 'C', image_urls: [], profiles: { id: 'p2', full_name: 'No Photos' } },
    ],
    events: [{ id: 'e1', title: 'Wine night', image_url: img('e1') }],
  });
  assert.deepEqual(stories.map((s) => s.id), ['p1', 'e1']);
  assert.equal(stories[0].frames.length, 2);
  assert.equal(stories[0].avatar, img(1)); // no profile photo: first service photo
});

test('activity: anonymous, newest first, area from the location', () => {
  const items = buildActivity({
    bookings: [{ created_at: '2026-12-10T10:00:00Z', services: { title: 'Deep clean', location_text: 'Vake, Tbilisi', service_categories: { name: 'Cleaning' } }, client_id: 'secret' }],
    helpers: [{ created_at: '2026-12-11T10:00:00Z' }],
    posts: [{ created_at: '2026-12-09T10:00:00Z', tag: 'tip' }],
  });
  assert.deepEqual(items.map((i) => i.kind), ['helper', 'booking', 'post']);
  assert.equal(items[1].category, 'Cleaning');
  assert.equal(items[1].area, 'Vake');
  assert.ok(!JSON.stringify(items).includes('secret'));
  assert.equal(areaOf(''), '');
});
