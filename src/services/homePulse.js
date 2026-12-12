// src/services/homePulse.js
//
// GET /home/pulse: what makes Home feel alive, from live data only.
//   hero:     photo slides (upcoming events with an image, then services
//             with a real photo)
//   stories:  round photos of Helpers (their service photos as frames) and
//             upcoming events
//   activity: recent anonymous happenings (bookings, new Helpers, new events,
//             new community posts). Customers are never named.
// The builders are pure so they can be tested without a database.
const { supabaseAdmin } = require('../config/supabase');

const PLACEHOLDER = /placeholder\.com|placehold\.|dummyimage\.com|fakeimg\.pl/i;
const realPhoto = (u) => typeof u === 'string' && /^https?:\/\//.test(u) && !PLACEHOLDER.test(u);

/** First real photo URLs of a service (handles the nested [["url"]] shape). */
function photosOf(service) {
  const raw = Array.isArray(service?.image_urls) ? service.image_urls : [];
  return raw.flat().filter(realPhoto);
}

/** "Vake, Tbilisi" -> "Vake"; empty when unknown. */
function areaOf(locationText) {
  const first = String(locationText || '').split(',')[0].trim();
  return first.length > 0 && first.length <= 40 ? first : '';
}

const catName = (s, lang) => {
  const c = s?.service_categories;
  if (!c) return '';
  return (lang !== 'en' && c.name_translations?.[lang]) || c.name || '';
};

function buildHero({ events = [], services = [], lang = 'en', limit = 6 }) {
  const slides = [];
  for (const e of events) {
    if (!realPhoto(e.image_url)) continue;
    slides.push({
      type: 'event',
      id: e.id,
      title: e.title,
      subtitle: [e.event_date, e.location].filter(Boolean).join(' · '),
      date: e.event_date || null,
      image: e.image_url,
      event: e, // the app opens the event screen with the full row
    });
  }
  for (const s of services) {
    const photo = photosOf(s)[0];
    if (!photo) continue;
    slides.push({
      type: 'service',
      id: s.id,
      provider_id: s.provider_id,
      provider_name: s.profiles?.full_name || '',
      provider_pic: s.profiles?.profile_picture_url || null,
      title: s.title,
      subtitle: catName(s, lang),
      price: Number(s.price) || 0,
      image: photo,
    });
  }
  return slides.slice(0, limit);
}

function buildStories({ services = [], events = [], limit = 12 }) {
  const byProvider = new Map();
  for (const s of services) {
    const p = s.profiles;
    if (!p?.id) continue;
    const entry = byProvider.get(p.id) || {
      type: 'provider',
      id: p.id,
      name: p.full_name || '',
      avatar: realPhoto(p.profile_picture_url) ? p.profile_picture_url : null,
      frames: [],
    };
    for (const url of photosOf(s)) {
      if (entry.frames.length < 6) entry.frames.push({ image: url, caption: s.title, service_id: s.id });
    }
    byProvider.set(p.id, entry);
  }
  const people = [...byProvider.values()]
    .filter((e) => e.name && (e.avatar || e.frames.length))
    .map((e) => ({
      ...e,
      avatar: e.avatar || e.frames[0]?.image || null,
      // A Helper with a photo but no service photos still gets one frame.
      frames: e.frames.length ? e.frames : [{ image: e.avatar, caption: e.name }],
    }))
    // Most to show first.
    .sort((a, b) => b.frames.length - a.frames.length);

  const evs = events
    .filter((e) => realPhoto(e.image_url))
    .map((e) => ({
      type: 'event',
      id: e.id,
      name: e.title,
      avatar: e.image_url,
      frames: [{ image: e.image_url, caption: [e.event_date, e.location].filter(Boolean).join(' · ') }],
      event: e,
    }));

  // People first, then events, interleaved so the row isn't all one kind.
  const out = [];
  for (let i = 0; out.length < limit && (i < people.length || i < evs.length); i++) {
    if (people[i]) out.push(people[i]);
    if (evs[i] && out.length < limit) out.push(evs[i]);
  }
  return out.slice(0, limit);
}

function buildActivity({ bookings = [], helpers = [], events = [], posts = [], lang = 'en', limit = 8 }) {
  const items = [
    ...bookings.map((b) => ({
      kind: 'booking',
      category: catName(b.services, lang) || b.services?.title || '',
      area: areaOf(b.services?.location_text),
      at: b.created_at,
    })),
    ...helpers.map((h) => ({ kind: 'helper', category: '', area: '', at: h.provider_reviewed_at || h.created_at })),
    ...events.map((e) => ({ kind: 'event', category: e.title || '', area: areaOf(e.location), at: e.created_at })),
    ...posts.map((p) => ({ kind: 'post', category: p.tag || '', area: '', at: p.created_at })),
  ].filter((i) => i.at);
  items.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return items.slice(0, limit);
}

async function loadPulse(lang = 'en', now = new Date()) {
  const today = now.toISOString().slice(0, 10);
  const since = new Date(now.getTime() - 30 * 86400000).toISOString();
  const svcSelect =
    'id, title, price, image_urls, provider_id, location_text, profiles(id, full_name, profile_picture_url), service_categories(name, name_translations)';
  const [svc, ev, bk, hp, ps] = await Promise.all([
    supabaseAdmin.from('services').select(svcSelect).eq('status', 'active').order('created_at', { ascending: false }).limit(60),
    supabaseAdmin.from('events').select('*')
      .eq('is_active', true).gte('event_date', today).order('event_date', { ascending: true }).limit(20),
    supabaseAdmin.from('bookings').select('created_at, status, services(title, location_text, service_categories(name, name_translations))')
      .gte('created_at', since).not('status', 'in', '(cancelled,rejected)').order('created_at', { ascending: false }).limit(20),
    supabaseAdmin.from('profiles').select('created_at, provider_reviewed_at')
      .eq('is_service_provider', true).gte('created_at', since).order('created_at', { ascending: false }).limit(10),
    supabaseAdmin.from('posts').select('created_at, tag').gte('created_at', since).order('created_at', { ascending: false }).limit(10),
  ]);
  // Each part degrades on its own: a failing query just leaves its list empty.
  const rows = (r) => (r?.error ? [] : r?.data || []);
  const services = rows(svc);
  const events = rows(ev);
  return {
    hero: buildHero({ events, services, lang }),
    stories: buildStories({ services, events }),
    activity: buildActivity({
      bookings: rows(bk),
      helpers: rows(hp),
      events: events.filter((e) => e.created_at >= since),
      posts: rows(ps),
      lang,
    }),
  };
}

module.exports = { buildHero, buildStories, buildActivity, loadPulse, areaOf, photosOf };
