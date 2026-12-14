// src/services/apiBudget.js
//
// Daily spending guard for paid outside APIs (Google Places). Each real call
// is counted in `api_usage` (shared by every server instance) before it is
// made; once today's count passes the limit from settings, spend() refuses and
// the caller falls back to free data. Cached answers never reach here, so they
// cost nothing and never count.
//
// If the counter table is missing or the database is unreachable, a
// per-instance counter is used instead, so a limit still applies.
const { supabaseAdmin } = require('../config/supabase');
const settings = require('../config/settings');

const LIMIT_SETTING = {
  google_places: 'google_places_daily_limit',
  google_photos: 'google_photos_daily_limit',
};
const DEFAULT_LIMIT = { google_places: 300, google_photos: 1000 };

const today = () => new Date().toISOString().slice(0, 10);
const local = new Map(); // `${day}|${api}` -> calls (fallback counter)
const alerted = new Set(); // `${day}|${api}` already announced

class BudgetExceeded extends Error {
  constructor(api, limit) {
    super(`${api} daily limit reached (${limit})`);
    this.code = 'budget_exceeded';
    this.status = 429;
  }
}

async function limitFor(api) {
  try {
    const v = Number((await settings.getSettings())[LIMIT_SETTING[api]]);
    return Number.isFinite(v) && v >= 0 ? v : DEFAULT_LIMIT[api];
  } catch {
    return DEFAULT_LIMIT[api];
  }
}

async function count(api) {
  try {
    const { data, error } = await supabaseAdmin.rpc('bump_api_usage', { p_api: api, p_n: 1 });
    if (!error && Number.isFinite(Number(data))) return Number(data);
  } catch { /* fall through to the local counter */ }
  const k = `${today()}|${api}`;
  local.set(k, (local.get(k) || 0) + 1);
  return local.get(k);
}

/** Tell admins once per day per API that the limit was hit. */
function announce(api, limit) {
  const k = `${today()}|${api}`;
  if (alerted.has(k)) return;
  alerted.add(k);
  try {
    const { notifyAdmins } = require('./notificationService');
    notifyAdmins({
      type: 'admin_alert',
      title: 'Google Places daily limit reached',
      message: `${api === 'google_photos' ? 'Place photos' : 'Place searches'} hit today's limit of ${limit}. ` +
        'Places now uses free map data until midnight UTC. Raise the limit in Business settings if needed.',
    }).catch(() => {});
  } catch { /* alerts are best-effort */ }
}

/**
 * Count one call to `api`; throws BudgetExceeded when today's limit is used up.
 * The counter keeps rising after the limit (refused attempts are counted too),
 * which is harmless: the comparison only asks "over the limit or not".
 */
async function spend(api) {
  const limit = await limitFor(api);
  if (limit <= 0) throw new BudgetExceeded(api, limit);
  const used = await count(api);
  if (used > limit) {
    announce(api, limit);
    throw new BudgetExceeded(api, limit);
  }
  return { used, limit };
}

/** Today's usage for the admin view: { google_places: {used, limit}, ... }. */
async function usageToday() {
  const out = {};
  let rows = [];
  try {
    const { data } = await supabaseAdmin.from('api_usage').select('api, calls').eq('day', today());
    rows = data || [];
  } catch { /* table missing */ }
  for (const api of Object.keys(LIMIT_SETTING)) {
    const row = rows.find((r) => r.api === api);
    out[api] = { used: row ? row.calls : (local.get(`${today()}|${api}`) || 0), limit: await limitFor(api) };
  }
  return out;
}

module.exports = { spend, usageToday, BudgetExceeded, _test: { local, alerted } };
