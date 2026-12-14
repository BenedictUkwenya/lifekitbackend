// src/services/googlePlaces.js
//
// Places from Google (Places API New): real photos, ratings, reviews, opening
// hours. Used by routes/placeRoutes.js when GOOGLE_PLACES_API_KEY is set and the
// `google_places_enabled` setting is on; otherwise Places stays on OpenStreetMap.
//
// Cost control (Google bills per request):
//   - coordinates are snapped to a ~5 km grid, so nearby users share results
//   - results are kept in memory for 12 h and the routes let Vercel's edge
//     cache them too, so most requests never reach Google
//   - photos go through /places/photo, which the edge caches for a day
// The key never leaves the server.
const axios = require('axios');
const { spend } = require('./apiBudget');

const API = 'https://places.googleapis.com/v1';
const GRID = 0.05; // degrees (~5 km)
const RADIUS_M = 5000;
const TTL_MS = 12 * 3600 * 1000;
const MAX_ENTRIES = 600;

const key = () => (process.env.GOOGLE_PLACES_API_KEY || '').trim();
const isConfigured = () => !!key();

// Our categories → Google place types (Table A).
const GROUPS = {
  food: ['restaurant'],
  cafe: ['cafe', 'coffee_shop', 'bakery'],
  sights: ['tourist_attraction', 'museum', 'historical_landmark', 'park'],
  nightlife: ['bar', 'night_club', 'wine_bar'],
  wellness: ['gym', 'spa', 'beauty_salon'],
  shopping: ['shopping_mall', 'supermarket', 'market'],
  stays: ['hotel'],
  essentials: ['pharmacy', 'hospital', 'bank'],
};
const ALL_TYPES = [
  'restaurant', 'cafe', 'coffee_shop', 'tourist_attraction', 'museum', 'park',
  'bar', 'wine_bar', 'spa', 'gym', 'shopping_mall', 'hotel', 'bakery',
];

// Google type → the category labels the app already styles.
function categoryOf(types = []) {
  const t = new Set(types);
  const has = (...xs) => xs.some((x) => t.has(x));
  if (has('cafe', 'coffee_shop', 'bakery', 'cafeteria')) return 'Café';
  if (has('bar', 'night_club', 'wine_bar', 'pub')) return 'Bar & Pub';
  if (has('restaurant', 'meal_takeaway', 'meal_delivery') || [...t].some((x) => x.endsWith('_restaurant'))) return 'Restaurant';
  if (has('hotel', 'lodging', 'hostel', 'guest_house', 'bed_and_breakfast')) return 'Hotel';
  if (has('park', 'national_park', 'garden', 'hiking_area')) return 'Park';
  if (has('museum', 'tourist_attraction', 'historical_landmark', 'art_gallery', 'church', 'monument', 'cultural_center', 'performing_arts_theater')) return 'Attraction';
  if (has('spa', 'gym', 'beauty_salon', 'fitness_center', 'yoga_studio', 'hair_care', 'massage')) return 'Wellness';
  if (has('shopping_mall', 'supermarket', 'market', 'store', 'clothing_store', 'grocery_store')) return 'Shopping';
  if (has('pharmacy', 'hospital', 'doctor', 'dentist', 'drugstore', 'medical_lab')) return 'Health';
  if (has('bank', 'atm')) return 'Finance';
  if (has('place_of_worship')) return 'Worship';
  return 'Place';
}

const snap = (v) => Number((Math.round(v / GRID) * GRID).toFixed(3));
function langOf(raw) {
  const l = String(raw || '').slice(0, 2).toLowerCase();
  return ['en', 'ka', 'ru'].includes(l) ? l : 'en';
}

// ── tiny TTL cache (per warm function instance) ──────────────────────────────
const cache = new Map();
function cached(k, fn) {
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const value = fn().catch((err) => { cache.delete(k); throw err; });
  cache.set(k, { at: Date.now(), value });
  if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
  return value;
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const PRICE = {
  PRICE_LEVEL_FREE: 0, PRICE_LEVEL_INEXPENSIVE: 1, PRICE_LEVEL_MODERATE: 2,
  PRICE_LEVEL_EXPENSIVE: 3, PRICE_LEVEL_VERY_EXPENSIVE: 4,
};

const LIST_FIELDS = [
  'id', 'displayName', 'formattedAddress', 'shortFormattedAddress', 'location', 'rating',
  'userRatingCount', 'priceLevel', 'primaryType', 'primaryTypeDisplayName', 'types', 'photos',
  'currentOpeningHours.openNow', 'googleMapsUri', 'businessStatus', 'addressComponents',
].map((f) => `places.${f}`).join(',');

const DETAIL_FIELDS = [
  'id', 'displayName', 'formattedAddress', 'shortFormattedAddress', 'location', 'rating',
  'userRatingCount', 'priceLevel', 'primaryType', 'primaryTypeDisplayName', 'types', 'photos',
  'currentOpeningHours', 'regularOpeningHours', 'googleMapsUri', 'websiteUri',
  'nationalPhoneNumber', 'internationalPhoneNumber', 'editorialSummary', 'reviews',
  'dineIn', 'takeout', 'delivery', 'outdoorSeating', 'reservable', 'servesVegetarianFood',
  'servesBreakfast', 'servesBrunch', 'servesCoffee', 'servesWine', 'goodForChildren',
  'goodForGroups', 'allowsDogs', 'liveMusic', 'accessibilityOptions', 'paymentOptions',
  'parkingOptions', 'businessStatus', 'addressComponents',
].join(',');

/** Photo URL served by our own /places/photo proxy (the key stays on the server). */
function photoUrl(base, name, w = 800) {
  return `${base}/places/photo?name=${encodeURIComponent(name)}&w=${w}`;
}

/** City and country from Google address parts. */
function areaOf(g) {
  const comps = g.addressComponents || [];
  const pick = (...types) => comps.find((c) => types.some((t) => (c.types || []).includes(t)));
  const city = pick('locality', 'postal_town', 'administrative_area_level_2', 'administrative_area_level_1');
  const country = pick('country');
  return { city: city?.longText || null, country: country?.longText || null, country_code: country?.shortText || null };
}

/** The city most of these places are in (for "Discover <city>"). */
function areaOfAll(places) {
  const counts = new Map();
  for (const p of places) {
    if (!p.city) continue;
    const k = `${p.city}|${p.country || ''}|${p.country_code || ''}`;
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  if (!best) return null;
  const [city, country, country_code] = best[0].split('|');
  return { city, country: country || null, country_code: country_code || null };
}

/** Google place → the shape the app already understands, plus richer fields. */
function toPlace(g, base, from) {
  const loc = g.location || {};
  const photos = (g.photos || []).slice(0, 10);
  const area = areaOf(g);
  return {
    id: g.id,
    place_id: g.id,
    source: 'google',
    name: g.displayName?.text || '',
    category: categoryOf(g.types),
    type_label: g.primaryTypeDisplayName?.text || null,
    address: g.shortFormattedAddress || g.formattedAddress || null,
    full_address: g.formattedAddress || null,
    city: area.city,
    country: area.country,
    country_code: area.country_code,
    latitude: loc.latitude,
    longitude: loc.longitude,
    rating: typeof g.rating === 'number' ? g.rating : null,
    review_count: typeof g.userRatingCount === 'number' ? g.userRatingCount : null,
    price_level: g.priceLevel in PRICE ? PRICE[g.priceLevel] : null,
    open_now: typeof g.currentOpeningHours?.openNow === 'boolean' ? g.currentOpeningHours.openNow : null,
    image_urls: photos.slice(0, 3).map((p) => photoUrl(base, p.name, 800)),
    google_maps_uri: g.googleMapsUri || null,
    distance_km: from && loc.latitude != null
      ? Number(haversineKm(from.lat, from.lng, loc.latitude, loc.longitude).toFixed(2)) : undefined,
  };
}

/** Best-known first: rating weighted by how many people rated it. */
function score(p) {
  const r = p.rating || 0;
  const n = p.review_count || 0;
  const prior = 4.2, weight = 60;
  return (r * n + prior * weight) / (n + weight);
}

async function searchNearby(lat, lng, types, lang) {
  await spend('google_places');
  const res = await axios.post(`${API}/places:searchNearby`, {
    includedTypes: types,
    maxResultCount: 20,
    rankPreference: 'POPULARITY',
    languageCode: lang,
    locationRestriction: { circle: { center: { latitude: lat, longitude: lng }, radius: RADIUS_M } },
  }, {
    headers: { 'X-Goog-Api-Key': key(), 'X-Goog-FieldMask': LIST_FIELDS },
    timeout: 12000,
  });
  return (res.data?.places || []).filter((g) => g.businessStatus !== 'CLOSED_PERMANENTLY');
}

/** Places near a point for one category ('all' = a popular mix). Cached. */
async function nearby({ lat, lng, category = 'all', lang = 'en', base }) {
  const sLat = snap(lat), sLng = snap(lng);
  const types = GROUPS[category] || ALL_TYPES;
  const raw = await cached(`n|${sLat}|${sLng}|${category}|${lang}`,
    () => searchNearby(sLat, sLng, types, lang));
  return raw.map((g) => toPlace(g, base, { lat, lng }));
}

/** Curated rows for the Places screen and Explore. */
async function discover({ lat, lng, lang = 'en', base }) {
  const keys = ['all', 'food', 'cafe', 'sights', 'nightlife', 'wellness'];
  const results = await Promise.allSettled(keys.map((category) => nearby({ lat, lng, category, lang, base })));
  const get = (k) => (results[keys.indexOf(k)].status === 'fulfilled' ? results[keys.indexOf(k)].value : []);
  const all = [];
  const seen = new Set();
  for (const k of keys) for (const p of get(k)) if (!seen.has(p.id) && seen.add(p.id)) all.push(p);

  const rated = (xs) => xs.filter((p) => p.rating && p.review_count >= 20).sort((a, b) => score(b) - score(a));
  const withPhoto = (xs) => xs.filter((p) => p.image_urls.length);
  const collections = [
    { key: 'top_rated', places: withPhoto(rated(all)).slice(0, 12) },
    { key: 'open_now', places: withPhoto(rated(all.filter((p) => p.open_now === true))).slice(0, 12) },
    { key: 'hidden_gems', places: withPhoto(all.filter((p) => p.rating >= 4.6 && p.review_count >= 15 && p.review_count < 400)).sort((a, b) => b.rating - a.rating).slice(0, 12) },
    { key: 'cafe', places: withPhoto(rated(get('cafe'))).slice(0, 12) },
    { key: 'food', places: withPhoto(rated(get('food'))).slice(0, 12) },
    { key: 'sights', places: withPhoto(rated(get('sights'))).slice(0, 12) },
    { key: 'nightlife', places: withPhoto(rated(get('nightlife'))).slice(0, 12) },
    { key: 'wellness', places: withPhoto(rated(get('wellness'))).slice(0, 12) },
  ].filter((c) => c.places.length >= 3);
  return { collections, places: all, area: areaOfAll(all) };
}

const AMENITIES = [
  ['dineIn', 'dine_in'], ['takeout', 'takeout'], ['delivery', 'delivery'],
  ['outdoorSeating', 'outdoor_seating'], ['reservable', 'reservations'],
  ['servesVegetarianFood', 'vegetarian'], ['servesBreakfast', 'breakfast'],
  ['servesBrunch', 'brunch'], ['servesCoffee', 'coffee'], ['servesWine', 'wine'],
  ['goodForChildren', 'kids'], ['goodForGroups', 'groups'], ['allowsDogs', 'dogs'],
  ['liveMusic', 'live_music'],
];

/** Full details for one place (reviews, hours, phone, photos). Cached. */
async function details({ id, lang = 'en', base }) {
  if (!/^[A-Za-z0-9_-]{10,300}$/.test(id)) throw Object.assign(new Error('bad id'), { status: 400 });
  const g = await cached(`d|${id}|${lang}`, async () => {
    await spend('google_places');
    const res = await axios.get(`${API}/places/${id}`, {
      params: { languageCode: lang },
      headers: { 'X-Goog-Api-Key': key(), 'X-Goog-FieldMask': DETAIL_FIELDS },
      timeout: 12000,
    });
    return res.data;
  });
  const place = toPlace(g, base, null);
  const card = g.paymentOptions || {};
  const amenities = AMENITIES.filter(([f]) => g[f] === true).map(([, k]) => k);
  if (g.accessibilityOptions?.wheelchairAccessibleEntrance) amenities.push('wheelchair');
  if (card.acceptsCreditCards || card.acceptsDebitCards || card.acceptsNfc) amenities.push('cards');
  if (g.parkingOptions && Object.values(g.parkingOptions).some(Boolean)) amenities.push('parking');
  return {
    ...place,
    image_urls: (g.photos || []).slice(0, 10).map((p) => photoUrl(base, p.name, 1200)),
    photo_credits: [...new Set((g.photos || []).slice(0, 10)
      .flatMap((p) => (p.authorAttributions || []).map((a) => a.displayName)).filter(Boolean))],
    phone: g.internationalPhoneNumber || g.nationalPhoneNumber || null,
    website: g.websiteUri || null,
    summary: g.editorialSummary?.text || null,
    description: g.editorialSummary?.text || null,
    weekday_hours: g.regularOpeningHours?.weekdayDescriptions || [],
    opening_hours: null,
    amenities,
    reviews: (g.reviews || []).slice(0, 5).map((r) => ({
      author: r.authorAttribution?.displayName || null,
      author_photo: r.authorAttribution?.photoUri || null,
      rating: r.rating ?? null,
      text: r.text?.text || r.originalText?.text || '',
      when: r.relativePublishTimeDescription || null,
      published_at: r.publishTime || null,
    })).filter((r) => r.text),
  };
}

/** Resolve a photo name to a short-lived image URL on Google's CDN. */
async function photo({ name, w = 800 }) {
  if (!/^places\/[A-Za-z0-9_-]+\/photos\/[A-Za-z0-9_-]+$/.test(name)) {
    throw Object.assign(new Error('bad photo'), { status: 400 });
  }
  const width = Math.min(Math.max(parseInt(w, 10) || 800, 200), 1600);
  return cached(`p|${name}|${width}`, async () => {
    await spend('google_photos');
    const res = await axios.get(`${API}/${name}/media`, {
      params: { maxWidthPx: width, skipHttpRedirect: true, key: key() },
      timeout: 12000,
    });
    if (!res.data?.photoUri) throw new Error('no photo');
    return res.data.photoUri;
  });
}

module.exports = {
  isConfigured, nearby, discover, details, photo, langOf, snap, areaOfAll,
  _test: { categoryOf, toPlace, score, GROUPS, areaOf },
};
