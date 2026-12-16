// src/services/posthog.js
//
// Read-only access to the LifeKit PostHog project for the admin Growth pages.
// The personal API key (POSTHOG_PERSONAL_KEY) is a secret: it stays on the
// server and only ever runs HogQL SELECT queries built in this codebase.
// Values from requests are passed as HogQL placeholders, never pasted into SQL.
//
//   POSTHOG_PERSONAL_KEY  phx_... (required for the Growth pages)
//   POSTHOG_PROJECT_ID    default 822203
//   POSTHOG_HOST          default https://us.posthog.com

const host = () => (process.env.POSTHOG_HOST || 'https://us.posthog.com').replace(/\/$/, '');
const projectId = () => process.env.POSTHOG_PROJECT_ID || '822203';
const isConfigured = () => Boolean(process.env.POSTHOG_PERSONAL_KEY);

class PostHogError extends Error {}

/**
 * Runs one HogQL query. Returns rows as objects keyed by column name.
 * @param {string} query  HogQL with {placeholders}
 * @param {object} values placeholder values
 */
async function hogql(query, values = {}, { timeoutMs = 15000 } = {}) {
  if (!isConfigured()) throw new PostHogError('PostHog is not connected (POSTHOG_PERSONAL_KEY missing).');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${host()}/api/projects/${projectId()}/query/`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.POSTHOG_PERSONAL_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: { kind: 'HogQLQuery', query, values } }),
      signal: ctrl.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new PostHogError(data.detail || data.error || `PostHog query failed (${res.status})`);
    return toRows(data);
  } finally {
    clearTimeout(timer);
  }
}

/** { columns: [a, b], results: [[1, 2]] } → [{ a: 1, b: 2 }] */
function toRows(data) {
  const cols = data.columns || [];
  return (data.results || []).map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]])));
}

module.exports = { hogql, toRows, isConfigured, PostHogError };
