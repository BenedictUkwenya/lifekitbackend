// src/services/serviceOptions.js — the priced services inside one listing
// (Service categories & pricing brief, Dec 2026).
//
// A listing belongs to one main category and holds a short list of services,
// each with its own price: picked from the category's suggestions or typed by
// the provider ("French nail art · 15 GEL"), with an optional short note
// ("Size 5 · removal included") and a pricing unit.

const OPTION_UNITS = ['service', 'hour', 'session'];
const MAX_OPTIONS = 20;
const MAX_NAME = 80;
const MAX_NOTE = 160;
const MAX_PRICE = 100000;

const clean = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * Validates and tidies service_options from a provider.
 *   requirePrices: every service needs a price above 0 (when publishing).
 * Returns { options } or { error, code }.
 */
function normalizeServiceOptions(input, { requirePrices = false } = {}) {
  if (input == null) return { options: [] };
  if (!Array.isArray(input)) return { error: 'Services must be a list.', code: 'invalid_service_options' };
  if (input.length > MAX_OPTIONS) {
    return { error: `A listing can have up to ${MAX_OPTIONS} services.`, code: 'too_many_service_options' };
  }
  const seen = new Set();
  const options = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') return { error: 'Invalid service.', code: 'invalid_service_options' };
    const name = clean(raw.name, MAX_NAME);
    if (!name) return { error: 'Every service needs a name.', code: 'service_option_name_required' };
    const key = name.toLowerCase();
    if (seen.has(key)) return { error: `"${name}" is listed twice.`, code: 'duplicate_service_option' };
    seen.add(key);

    const price = Math.round(Number(raw.price) * 100) / 100;
    if (!Number.isFinite(price) || price < 0 || price > MAX_PRICE) {
      return { error: `Enter a valid price for "${name}".`, code: 'invalid_service_option_price' };
    }
    if (requirePrices && price <= 0) {
      return { error: `Add a price for "${name}".`, code: 'service_option_price_required' };
    }

    const option = { name, price, unit: OPTION_UNITS.includes(raw.unit) ? raw.unit : 'service' };
    const note = clean(raw.note, MAX_NOTE);
    if (note) option.note = note;
    // Suggestions keep the catalogue id, so the name can be shown translated.
    if (typeof raw.id === 'string' && raw.id.length <= 64) option.id = raw.id;
    options.push(option);
  }
  return { options };
}

/** The "from" price shown on cards: the cheapest service, or 0. */
function fromPrice(options) {
  const prices = (options || []).map((o) => Number(o.price)).filter((p) => p > 0);
  return prices.length ? Math.min(...prices) : 0;
}

/**
 * Every total (in cents) a customer can reach by picking one or more of the
 * listing's services, each once. Subset sums, built a price at a time so
 * a listing's full list counts (not only its first few services).
 */
function optionSubsetTotals(options) {
  let sums = new Set([0]);
  for (const o of options || []) {
    const p = Math.round((Number(o?.price) || 0) * 100);
    if (p <= 0) continue;
    const next = new Set(sums);
    for (const s of sums) next.add(s + p);
    sums = next;
    if (sums.size > 200000) break; // bound the work on absurd lists
  }
  sums.delete(0);
  return sums;
}

/** Category rows that are live (hidden ones have is_active = false). */
const isActiveCategory = (c) => Boolean(c) && c.is_active !== false;

module.exports = {
  OPTION_UNITS,
  MAX_OPTIONS,
  MAX_PRICE,
  normalizeServiceOptions,
  fromPrice,
  optionSubsetTotals,
  isActiveCategory,
};
