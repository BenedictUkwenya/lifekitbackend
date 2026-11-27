// src/routes/placeRoutes.js
//
// Nearby places from OpenStreetMap (Overpass), cached in the `places` table.
//
// Only real data is returned. Earlier versions invented ratings, review counts,
// review texts, feature lists and — when Overpass was busy — whole places, and
// used stock photos. None of that is shown any more: a field we don't have is
// left empty and the app shows a neutral placeholder instead.
const express = require('express');
const router = express.Router();
const axios = require('axios');
const { supabaseAdmin } = require('../config/supabase');

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];
const CACHE_BOX = 0.15; // ~15 km box around the user
const FRESH_DAYS = 30;

/** Haversine distance in km between two lat/lng points */
function haversineDistance(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Map OSM tags → readable category */
function resolveCategory(tags) {
  const a = tags.amenity || '';
  const t = tags.tourism || '';
  const l = tags.leisure || '';
  if (a === 'restaurant') return 'Restaurant';
  if (a === 'fast_food') return 'Fast Food';
  if (a === 'cafe') return 'Café';
  if (a === 'bar' || a === 'pub') return 'Bar & Pub';
  if (t === 'hotel' || t === 'guest_house' || t === 'hostel') return 'Hotel';
  if (t === 'attraction' || t === 'museum' || t === 'viewpoint' || tags.historic) return 'Attraction';
  if (a === 'hospital' || a === 'clinic' || a === 'pharmacy') return 'Health';
  if (a === 'bank') return 'Finance';
  if (a === 'place_of_worship') return 'Worship';
  if (l === 'park' || l === 'garden') return 'Park';
  return 'Place';
}

/** Description only from real tags; null when OSM has nothing to say. */
function buildDescription(tags) {
  const parts = [];
  if (tags.description) parts.push(tags.description);
  if (tags.cuisine) parts.push(`Cuisine: ${tags.cuisine.replace(/[_;]/g, ' ')}.`);
  return parts.length ? parts.join(' ') : null;
}

/** Features only from real tags — no invented defaults. */
function buildFeatures(tags) {
  const f = [];
  if (tags.wheelchair === 'yes') f.push('Wheelchair Accessible');
  if (tags.internet_access === 'wlan' || tags.internet_access === 'yes' || tags.wifi === 'yes') f.push('Wi-Fi');
  if (tags.outdoor_seating === 'yes') f.push('Outdoor Seating');
  if (tags.delivery === 'yes') f.push('Delivery');
  if (tags.takeaway === 'yes') f.push('Takeaway');
  if (tags.diet_vegan === 'yes' || tags.diet_vegetarian === 'yes') f.push('Vegetarian Options');
  if (tags.stars) f.push(`${tags.stars}-Star Hotel`);
  return f;
}

/** How much real information a place has (used to rank Highlights). */
function infoScore(p) {
  return (p.category === 'Attraction' ? 4 : 0) + (p.category === 'Park' ? 2 : 0) +
    (p.website ? 1 : 0) + (p.opening_hours ? 1 : 0) + (p.phone ? 1 : 0) + (p.address ? 1 : 0);
}

/** Strip anything that isn't real data (also cleans rows cached by older versions). */
function clean(p, userLat, userLng) {
  const fakeImage = (u) => /images\.unsplash\.com/.test(u || '');
  const images = (p.image_urls || []).filter((u) => u && !fakeImage(u));
  const isFiller = (v) => !v || v === 'Nearby';
  return {
    id: p.id,
    osm_id: p.osm_id,
    name: p.name,
    category: p.category,
    cuisine: p.cuisine || null,
    description: p.description && !/^A well-known /.test(p.description) ? p.description : null,
    address: isFiller(p.address) ? null : p.address,
    city: isFiller(p.city) ? null : p.city,
    latitude: p.latitude,
    longitude: p.longitude,
    phone: p.phone || null,
    website: p.website || null,
    opening_hours: p.opening_hours || null,
    features: (p.features || []).filter((x) => !['Popular Spot', 'Locally Recommended', 'Local Favourite', 'Must Visit', 'Family Friendly', 'Great Atmosphere', 'Wi-Fi Available', '24/7 Front Desk', 'Room Service', 'Quick Service', 'Value Meals', 'Professional Staff', 'Walk-ins Welcome', 'Dine-in'].includes(x)),
    image_urls: images,
    // No rating source yet (OSM has none). Kept null so the app shows nothing
    // rather than invented stars; a real provider can fill these later.
    rating: null,
    review_count: null,
    reviews: [],
    source: 'openstreetmap',
    distance_km: userLat == null ? undefined
      : Number(haversineDistance(userLat, userLng, p.latitude, p.longitude).toFixed(2)),
  };
}

/** Same place cached twice (old "123" vs new "node/123" ids): keep the newest. */
function dedupe(rows) {
  const byKey = new Map();
  for (const p of rows) {
    const key = `${(p.name || '').toLowerCase()}|${Number(p.latitude).toFixed(4)}|${Number(p.longitude).toFixed(4)}`;
    const prev = byKey.get(key);
    if (!prev || new Date(p.cached_at || 0) > new Date(prev.cached_at || 0)) byKey.set(key, p);
  }
  return [...byKey.values()];
}

async function cachedNear(lat, lng, { freshOnly }) {
  let q = supabaseAdmin
    .from('places')
    .select('*')
    .gte('latitude', lat - CACHE_BOX).lte('latitude', lat + CACHE_BOX)
    .gte('longitude', lng - CACHE_BOX).lte('longitude', lng + CACHE_BOX)
    .not('osm_id', 'like', 'fallback%')
    .limit(80);
  if (freshOnly) q = q.gte('cached_at', new Date(Date.now() - FRESH_DAYS * 864e5).toISOString());
  const { data } = await q;
  return dedupe(data || []);
}

async function fetchOsm(lat, lng, radius) {
  // nwr + "out center": parks and landmarks are usually areas (ways), not points.
  const query = `
    [out:json][timeout:15];
    (
      nwr(around:${radius},${lat},${lng})[amenity~"^(restaurant|cafe|fast_food|bar|pub|hospital|clinic|pharmacy|bank|place_of_worship)$"][name];
      nwr(around:${radius},${lat},${lng})[tourism~"^(hotel|guest_house|hostel|attraction|museum|viewpoint)$"][name];
      nwr(around:${radius},${lat},${lng})[leisure~"^(park|garden)$"][name];
    );
    out center 60;
  `;
  // Public Overpass servers are often overloaded: ask all of them at once and
  // take the first good answer instead of waiting for each in turn.
  try {
    return await Promise.any(OVERPASS_ENDPOINTS.map(async (endpoint) => {
      const res = await axios.post(endpoint, `data=${encodeURIComponent(query)}`, {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'LifeKit/1.0 (lifekithub.com)' },
        timeout: 15000,
      });
      if (!Array.isArray(res.data?.elements)) throw new Error('bad response');
      return res.data.elements;
    }));
  } catch (err) {
    console.warn('Overpass: every endpoint failed:', (err.errors || [err]).map((e) => e.response?.status || e.code || e.message).join(', '));
    return null;
  }
}

function fromOsm(el) {
  const tags = el.tags || {};
  const lat = el.lat ?? el.center?.lat;
  const lon = el.lon ?? el.center?.lon;
  if (!tags.name || lat == null || lon == null) return null;
  const street = [tags['addr:street'], tags['addr:housenumber']].filter(Boolean).join(' ');
  return {
    osm_id: `${el.type || 'node'}/${el.id}`,
    name: tags['name:en'] && tags.name !== tags['name:en'] ? `${tags.name} (${tags['name:en']})` : tags.name,
    category: resolveCategory(tags),
    cuisine: tags.cuisine ? tags.cuisine.replace(/[_;]/g, ' ') : null,
    description: buildDescription(tags),
    address: street || tags['addr:full'] || null,
    city: tags['addr:city'] || tags['addr:town'] || null,
    country: tags['addr:country'] || null,
    latitude: lat,
    longitude: lon,
    phone: tags.phone || tags['contact:phone'] || null,
    website: tags.website || tags['contact:website'] || null,
    opening_hours: tags.opening_hours || null,
    rating: null,
    review_count: null,
    reviews: [],
    features: buildFeatures(tags),
    image_urls: [],
    cached_at: new Date().toISOString(),
  };
}

// GET /places/nearby?lat=..&lng=..&radius=..
router.get('/nearby', async (req, res) => {
  const lat = parseFloat(req.query.lat);
  const lng = parseFloat(req.query.lng);
  const radius = Math.min(Math.max(parseInt(req.query.radius, 10) || 3000, 500), 10000);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return res.status(400).json({ error: 'lat and lng required' });
  }
  const respond = (rows, source) => res.json({
    places: dedupe(rows).map((p) => clean(p, lat, lng)).sort((a, b) => a.distance_km - b.distance_km).slice(0, 40),
    source,
  });

  try {
    const fresh = await cachedNear(lat, lng, { freshOnly: true });
    if (fresh.length >= 8) return respond(fresh, 'cache');

    const elements = await fetchOsm(lat, lng, radius);
    if (elements === null) {
      // OSM busy: older real places beat nothing (never invented ones).
      const stale = fresh.length ? fresh : await cachedNear(lat, lng, { freshOnly: false });
      return respond(stale, stale.length ? 'stale_cache' : 'unavailable');
    }

    const seen = new Set();
    const places = elements.map(fromOsm).filter((p) => p && !seen.has(p.osm_id) && seen.add(p.osm_id));
    if (places.length) {
      const { error } = await supabaseAdmin.from('places').upsert(places, { onConflict: 'osm_id' });
      if (error) console.error('Places cache upsert error:', error.message);
    }
    const { data: stored } = places.length
      ? await supabaseAdmin.from('places').select('*').in('osm_id', places.map((p) => p.osm_id))
      : { data: [] };
    respond(stored?.length ? stored : places, 'openstreetmap');
  } catch (err) {
    console.error('Places error:', err.message);
    res.json({ places: [], source: 'error' });
  }
});

// GET /places/popular?lat=..&lng=..  — "Highlights": landmarks and the places
// with the most real information, nearest first among equals. (There are no
// real ratings to rank by yet.)
router.get('/popular', async (req, res) => {
  const lat = parseFloat(req.query.lat);
  const lng = parseFloat(req.query.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return res.status(400).json({ error: 'lat and lng required' });
  }
  try {
    const rows = await cachedNear(lat, lng, { freshOnly: false });
    // Highlights are places worth going to, not banks or pharmacies.
    const notHighlight = new Set(['Finance', 'Health', 'Place']);
    const places = rows
      .map((p) => clean(p, lat, lng))
      .filter((p) => !notHighlight.has(p.category))
      .sort((a, b) => infoScore(b) - infoScore(a) || a.distance_km - b.distance_km)
      .slice(0, 15);
    res.json({ places });
  } catch (err) {
    console.error('Highlights error:', err.message);
    res.json({ places: [] });
  }
});

// GET /places/:id — one place
router.get('/:id', async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin.from('places').select('*').eq('id', req.params.id).single();
    if (error || !data) return res.status(404).json({ error: 'Place not found' });
    res.json({ place: clean(data) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
module.exports._test = { clean, fromOsm, resolveCategory };
