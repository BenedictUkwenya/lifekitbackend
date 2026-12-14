process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const g = require('../src/services/googlePlaces');
const { categoryOf, toPlace, score } = g._test;

test('maps Google types to app categories', () => {
  assert.equal(categoryOf(['coffee_shop', 'store']), 'Café');
  assert.equal(categoryOf(['georgian_restaurant', 'restaurant']), 'Restaurant');
  assert.equal(categoryOf(['wine_bar', 'bar']), 'Bar & Pub');
  assert.equal(categoryOf(['museum']), 'Attraction');
  assert.equal(categoryOf(['spa']), 'Wellness');
  assert.equal(categoryOf(['unknown_thing']), 'Place');
});

test('toPlace keeps the key off the client and proxies photos', () => {
  process.env.GOOGLE_PLACES_API_KEY = 'SECRET_KEY';
  const p = toPlace({
    id: 'abc123def456', displayName: { text: 'Cafe X' }, types: ['cafe'],
    location: { latitude: 41.7, longitude: 44.8 }, rating: 4.7, userRatingCount: 321,
    priceLevel: 'PRICE_LEVEL_MODERATE', currentOpeningHours: { openNow: true },
    photos: [{ name: 'places/abc123def456/photos/xyz' }],
  }, 'https://api.test', { lat: 41.7, lng: 44.8 });
  assert.equal(p.category, 'Café');
  assert.equal(p.price_level, 2);
  assert.equal(p.open_now, true);
  assert.equal(p.distance_km, 0);
  assert.match(p.image_urls[0], /^https:\/\/api\.test\/places\/photo\?name=places%2Fabc123def456%2Fphotos%2Fxyz&w=800$/);
  assert.ok(!JSON.stringify(p).includes('SECRET_KEY'));
});

test('score favours many good ratings over a few perfect ones', () => {
  assert.ok(score({ rating: 4.7, review_count: 3000 }) > score({ rating: 5, review_count: 4 }));
});

test('rejects malformed ids and photo names before calling Google', async () => {
  await assert.rejects(g.details({ id: '../../etc', base: 'x' }), /bad id/);
  await assert.rejects(g.photo({ name: 'http://evil/photo' }), /bad photo/);
});

test('snaps coordinates to a shared grid', () => {
  assert.equal(g.snap(41.7151), 41.7);
  assert.equal(g.snap(44.8271), 44.85);
});

test('reads city and country from address parts', () => {
  const p = toPlace({
    id: 'lagos12345678', displayName: { text: 'Cafe Lagos' }, types: ['cafe'],
    location: { latitude: 6.43, longitude: 3.42 },
    addressComponents: [
      { longText: 'Lagos', shortText: 'Lagos', types: ['locality', 'political'] },
      { longText: 'Nigeria', shortText: 'NG', types: ['country', 'political'] },
    ],
  }, 'https://api.test', null);
  assert.equal(p.city, 'Lagos');
  assert.equal(p.country_code, 'NG');
  assert.deepEqual(g.areaOfAll([p, p, { city: 'Ikeja', country: 'Nigeria', country_code: 'NG' }]),
    { city: 'Lagos', country: 'Nigeria', country_code: 'NG' });
});
