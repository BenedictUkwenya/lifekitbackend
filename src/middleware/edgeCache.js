// src/middleware/edgeCache.js
//
// Lets Vercel's CDN answer public, same-for-everyone GETs from the edge
// location nearest the user (no function start, no database trip).
//   s-maxage: how long the edge serves its copy as fresh
//   stale-while-revalidate: after that, serve the old copy instantly while
//   fetching a new one in the background
// Responses that are translated vary by Accept-Language, so each language
// gets its own cached copy. Only use on routes with no per-user data.
function edgeCache(seconds = 60, { staleSeconds = 300, byLanguage = false } = {}) {
  const value = `public, max-age=0, s-maxage=${seconds}, stale-while-revalidate=${staleSeconds}`;
  return (req, res, next) => {
    if (req.method !== 'GET') return next();
    res.set('Cache-Control', value);
    if (byLanguage) res.vary('Accept-Language');
    next();
  };
}

module.exports = { edgeCache };
