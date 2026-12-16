// src/utils/attribution.js
// Where a website visitor came from, sent with the waitlist and website forms.
// Only these short fields are kept; anything else in the body is ignored.
const KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'referrer_domain', 'landing'];
const PH_ID_RE = /^[A-Za-z0-9_\-.:$]{6,120}$/;

function cleanAttribution(v) {
  const out = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const k of KEYS) {
    const s = String(v[k] ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (s) out[k] = s;
  }
  return out;
}

const cleanPhId = (v) => (PH_ID_RE.test(String(v || '')) ? String(v) : null);

// The table doesn't have the new columns yet (migration not run).
const missingColumn = (e) => Boolean(e) && (e.code === 'PGRST204' || e.code === '42703');

module.exports = { cleanAttribution, cleanPhId, missingColumn };
