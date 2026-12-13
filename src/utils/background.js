// src/utils/background.js
//
// Run work after the response has been sent (translations, notifications).
// On Vercel a function can be frozen right after it answers, so plain
// fire-and-forget promises may never finish; waitUntil keeps the function
// alive until the promise settles. Locally it just lets the promise run.
let waitUntil = null;
try {
  ({ waitUntil } = require('@vercel/functions'));
} catch (_) {
  waitUntil = null;
}

function afterResponse(promise, label = 'background') {
  const p = Promise.resolve(promise).catch((err) => console.warn(`[${label}]`, err?.message || err));
  if (typeof waitUntil === 'function') {
    try {
      waitUntil(p);
    } catch (_) {
      // Not inside a Vercel request (tests, local): the promise still runs.
    }
  }
  return p;
}

module.exports = { afterResponse };
