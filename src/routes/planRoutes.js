// src/routes/planRoutes.js
//
// GET /plans — the public plan catalog (prices in GEL, limits, feature keys)
// for the app's "Choose your plan" screen and the website's Plans page.
// Everything comes from settings, so prices change without a release.
const express = require('express');
const router = express.Router();
const { getSettings } = require('../config/settings');
const { planCatalog } = require('../config/plans');

router.get('/', async (req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=60');
    res.json(planCatalog(await getSettings()));
  } catch (e) {
    console.error('Plans read error:', e.message);
    res.status(500).json({ error: 'Could not load plans.' });
  }
});

module.exports = router;
