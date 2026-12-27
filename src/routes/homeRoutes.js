// src/routes/homeRoutes.js
const express = require('express');
const { edgeCache } = require('../middleware/edgeCache');
const router = express.Router();
const { supabase, supabaseAdmin } = require('../config/supabase');
const authenticateToken = require('../middleware/authMiddleware'); 
const { helperTier } = require('../config/plans');
const { isActiveCategory } = require('../services/serviceOptions');

// ── i18n helpers ──────────────────────────────────────────────────────────────
function getLang(req) {
  const raw = req.headers['accept-language'] || 'en';
  const code = raw.split(',')[0].split('-')[0].toLowerCase().trim();
  return ['en', 'ka', 'ru'].includes(code) ? code : 'en';
}

function localiseCategory(cat, lang) {
  if (!cat || lang === 'en') return cat;
  // name_en: the app picks the category's icon and colour from it.
  return { ...cat, name: cat.name_translations?.[lang] || cat.name, name_en: cat.name };
}

// Category ids that have at least one active service, counting a service in a
// sub-category toward every ancestor. Client browse screens pass
// ?with_services=1 so empty categories stay hidden; the provider "create
// service" pickers call without it and still see every category.
async function categoryIdsWithServices() {
  const [{ data: svc, error: e1 }, { data: cats, error: e2 }] = await Promise.all([
    supabaseAdmin.from('services').select('category_id').eq('status', 'active'),
    supabaseAdmin.from('service_categories').select('id, parent_category_id'),
  ]);
  if (e1) throw e1;
  if (e2) throw e2;
  const parent = new Map((cats || []).map((c) => [c.id, c.parent_category_id]));
  const ids = new Set();
  for (const { category_id } of svc || []) {
    let id = category_id;
    for (let hops = 0; id && !ids.has(id) && hops < 10; hops++) {
      ids.add(id);
      id = parent.get(id);
    }
  }
  return ids;
}

const wantsNonEmpty = (req) => req.query.with_services === '1' || req.query.with_services === 'true';

function localiseService(svc, lang) {
  if (!svc || lang === 'en') return svc;
  const cat = svc.service_categories;
  return {
    ...svc,
    title:       svc.title_translations?.[lang]       || svc.title,
    description: svc.description_translations?.[lang] || svc.description,
    service_categories: cat ? localiseCategory(cat, lang) : cat,
  };
}

function localiseOffer(offer, lang) {
  if (!offer || lang === 'en') return offer;
  return {
    ...offer,
    title:       offer.title_translations?.[lang]       || offer.title,
    description: offer.description_translations?.[lang] || offer.description,
  };
}

const normalizeTier = (tier) =>
  (typeof tier === 'string' ? tier.toLowerCase() : 'free');

const getTierWeight = (tier) => {
  const normalized = normalizeTier(tier);
  if (normalized === 'business') return 4;
  if (normalized === 'pro') return 3;
  if (normalized === 'plus') return 2;
  return 1;
};

// 1. Get Active Offers/Banners (Public)
// GET /home/pulse — photo slides, stories and recent activity for Home.
// Public and cached briefly per language: it changes slowly and is the same
// for everyone (activity is anonymous).
const pulseCache = new Map();
router.get('/pulse', edgeCache(60, { byLanguage: true }), async (req, res) => {
  const lang = getLang(req);
  try {
    const hit = pulseCache.get(lang);
    if (hit && Date.now() - hit.at < 60_000) return res.json(hit.data);
    const data = await require('../services/homePulse').loadPulse(lang);
    pulseCache.set(lang, { at: Date.now(), data });
    res.json(data);
  } catch (error) {
    console.error('Home pulse error:', error.message);
    res.json({ hero: [], stories: [], activity: [] });
  }
});

router.get('/offers', edgeCache(120, { byLanguage: true }), async (req, res) => {
  const lang = getLang(req);
  try {
    const { data: offers, error } = await supabaseAdmin
      .from('offers')
      .select('*')
      .eq('is_active', true)
      .filter('start_date', 'lte', new Date().toISOString())
      .filter('end_date', 'gte', new Date().toISOString())
      .order('created_at', { ascending: false });

    if (error) throw error;

    res.status(200).json({
      message: 'Active offers fetched successfully!',
      offers: (offers || []).map(o => localiseOffer(o, lang)),
    });
  } catch (error) {
    console.error('Offers Error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// 2. Get Popular Services (Public)
// 2. Get Popular Services (Public & Dynamic)
router.get('/popular-services', edgeCache(60, { byLanguage: true }), async (req, res) => {
  const lang = getLang(req);
  try {
    // 1. Fetch active services with provider subscription tier
    let { data: services, error } = await supabaseAdmin
      .from('services')
      .select(
        '*, profiles(id, full_name, profile_picture_url, subscription_tier, nationality), service_categories(name, name_translations)',
      )
      .eq('status', 'active')
      .limit(120);

    if (error) throw error;
    services = services || [];

    // 2. Listings with real photos first (Home looks empty with grey cards),
    // then premium spotlight: Business > Pro > Plus > Free, then rating desc.
    const { photosOf } = require('../services/homePulse');
    services.sort((a, b) => {
      const photoDiff = (photosOf(b).length > 0) - (photosOf(a).length > 0);
      if (photoDiff !== 0) return photoDiff;
      const tierA = a?.profiles?.subscription_tier;
      const tierB = b?.profiles?.subscription_tier;
      const weightDiff = getTierWeight(tierB) - getTierWeight(tierA);
      if (weightDiff != 0) return weightDiff;

      const ratingA = Number(a?.average_rating || 0);
      const ratingB = Number(b?.average_rating || 0);
      if (ratingB != ratingA) return ratingB - ratingA;

      return Number(b?.total_reviews || 0) - Number(a?.total_reviews || 0);
    });

    res.status(200).json({
      message: 'Popular services fetched successfully!',
      // 10, so Popular Providers (built from these) has enough people with photos.
      services: services.slice(0, 10).map(s => localiseService(s, lang)),
    });
  } catch (error) {
    console.error('Popular Services Error:', error.message);
    res.status(500).json({ error: error.message });
  }
});
router.get('/explore', edgeCache(60, { byLanguage: true }), async (req, res) => {
  const lang = getLang(req);
  try {
    const [
      featuredProvidersResult,
      categoriesResult,
      servicesResult,
    ] = await Promise.all([
      supabaseAdmin
        .from('profiles')
        .select('id, full_name, profile_picture_url, subscription_tier, subscription_expiry, nationality')
        .in('subscription_tier', ['business', 'pro']),
      supabaseAdmin
        .from('service_categories')
        .select('*')
        .is('parent_category_id', null)
        .order('name', { ascending: true }),
      supabaseAdmin
        .from('services')
        .select(
          '*, profiles(id, full_name, profile_picture_url, subscription_tier, nationality), service_categories(name, name_translations)',
        )
        .eq('status', 'active')
        .limit(200),
    ]);

    if (featuredProvidersResult.error) throw featuredProvidersResult.error;
    if (categoriesResult.error) throw categoriesResult.error;
    if (servicesResult.error) throw servicesResult.error;

    // Featured = Helper Pro whose plan hasn't lapsed and who has a live
    // listing (a featured profile with "No services yet" was a dead end).
    const proIds = (featuredProvidersResult.data || [])
      .filter((p) => helperTier(p) === 'pro')
      .map((p) => p.id);
    let liveIds = new Set();
    if (proIds.length) {
      const { data: live } = await supabaseAdmin
        .from('services').select('provider_id').eq('status', 'active').in('provider_id', proIds);
      liveIds = new Set((live || []).map((r) => r.provider_id));
    }
    const featuredProviders = (featuredProvidersResult.data || [])
      .filter((p) => liveIds.has(p.id))
      .map(({ subscription_expiry, ...p }) => p);
    // Explore is a client screen: only categories that have services.
    const nonEmpty = await categoryIdsWithServices();
    const categories = (categoriesResult.data || []).filter(c => isActiveCategory(c) && nonEmpty.has(c.id)).map(c => localiseCategory(c, lang));
    let services = servicesResult.data || [];

    services.sort((a, b) => {
      const tierA = a?.profiles?.subscription_tier;
      const tierB = b?.profiles?.subscription_tier;
      const weightDiff = getTierWeight(tierB) - getTierWeight(tierA);
      if (weightDiff !== 0) return weightDiff;
      const ratingA = Number(a?.average_rating || 0);
      const ratingB = Number(b?.average_rating || 0);
      return ratingB - ratingA;
    });

    res.status(200).json({
      message: 'Explore feed fetched successfully!',
      featured_providers: featuredProviders,
      categories: categories,
      all_services: services.map(s => localiseService(s, lang)),
    });
  } catch (error) {
    console.error('Explore Error:', error.message);
    res.status(500).json({ error: error.message });
  }
});
// 3. Get ROOT Service Categories (Main Page)
// This only returns categories that DO NOT have a parent.
router.get('/categories', edgeCache(300, { byLanguage: true }), async (req, res) => {
  const lang = getLang(req);
  try {
    const { data: categories, error } = await supabaseAdmin
      .from('service_categories')
      .select('*')
      .is('parent_category_id', null) // <--- CRITICAL: Only Parents
      .order('name', { ascending: true });

    if (error) throw error;
    const nonEmpty = wantsNonEmpty(req) ? await categoryIdsWithServices() : null;

    res.status(200).json({
      message: 'Root categories fetched successfully!',
      categories: (categories || []).filter(c => isActiveCategory(c) && (!nonEmpty || nonEmpty.has(c.id))).map(c => localiseCategory(c, lang)),
    });
  } catch (error) {
    console.error('Categories Error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// 4. Get SUB-Categories (When a Main Category is clicked)
router.get('/categories/children/:parentId', async (req, res) => {
  const lang = getLang(req);
  const { parentId } = req.params;
  try {
    const { data: categories, error } = await supabaseAdmin
      .from('service_categories')
      .select('*')
      .eq('parent_category_id', parentId) // <--- CRITICAL: Only Children
      .order('name', { ascending: true });

    if (error) throw error;
    const nonEmpty = wantsNonEmpty(req) ? await categoryIdsWithServices() : null;

    res.status(200).json({
      message: 'Sub-categories fetched successfully!',
      categories: (categories || []).filter(c => isActiveCategory(c) && (!nonEmpty || nonEmpty.has(c.id))).map(c => localiseCategory(c, lang)),
    });
  } catch (error) {
    console.error('Sub-Categories Error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// 5. Deep Global Search (For Clients)
// Searches: Service titles, Category names, and Standalone JSON options
router.get('/search', async (req, res) => {
    const lang = getLang(req);
    // Characters that mean something in a database filter are dropped.
    const query = String(req.query.query || '').replace(/[,()"\\%*]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!query) return res.status(400).json({ error: 'Query required.' });

    try {
        // 1. Find Category IDs that match the search (e.g., "Socket")
        const { data: matchedCats } = await supabaseAdmin
            .from('service_categories')
            .select('id')
            .ilike('name', `%${query}%`);
        
        const matchedCatIds = matchedCats ? matchedCats.map(c => c.id) : [];

        // 2. Search Services (Title/Desc Match)
        // We look for: Title/Desc matches
        const { data: services, error: svcError } = await supabaseAdmin
            .from('services')
            .select(`
                *,
                profiles!provider_id (id, full_name, profile_picture_url, nationality),
                service_categories (id, name, name_translations)
            `)
            .eq('status', 'active')
            .or(`title.ilike.%${query}%, description.ilike.%${query}%`);

        if(svcError) console.error("Svc Error", svcError);

        // 3. Search specifically inside Standalone Options (JSONB)
        // This finds "Socket Repair" inside the "service_options" array
        // Note: .contains works if the JSON array has an object exactly matching { name: query }
        // For partial matches inside JSONB arrays, Supabase/Postgres usually requires more complex queries or text search indexes.
        // However, we will try a basic containment check or just rely on text description if JSON searching is limited.
        
        // Attempting a text-cast search on the JSON column is often safer for simple partials in Supabase:
        // .textSearch('service_options', `'${query}'`) <-- This depends on DB config.
        // For now, we stick to the provided logic or fallback to text matching if title/desc covers it.
        
        // Alternative Logic for JSONB Array Partial Match (If supported by your Supabase version):
        // We will skip complex JSON filtering here to avoid 500 errors if indices aren't set, 
        // relying on the provider putting keywords in the description. 
        // BUT, if you want exact match on an option name:
        /*
        const { data: standaloneServices } = await supabaseAdmin
            .from('services')
            .select(...)
            .eq('status', 'active')
            .contains('service_options', JSON.stringify([{ name: query }])); 
        */

        // 4. Fetch by Category ID matches (Backup)
        let catMatchedServices = [];
        if (matchedCatIds.length > 0) {
            const { data } = await supabaseAdmin
                .from('services')
                .select(`
                    *,
                    profiles!provider_id (id, full_name, profile_picture_url, nationality),
                    service_categories (id, name, name_translations)
                `)
                .eq('status', 'active') // Ensure active
                .in('category_id', matchedCatIds);
            catMatchedServices = data || [];
        }

        // Combine all results
        const combined = [
            ...(services || []), 
            // ...(standaloneServices || []), // Add back if JSON search is enabled
            ...catMatchedServices
        ];
        
        // Dedup by ID
        const uniqueServices = Array.from(new Map(combined.map(item => [item['id'], item])).values());

        // 5. Search Providers (by name)
        const { data: providers } = await supabaseAdmin
            .from('profiles')
            .select('id, full_name, profile_picture_url, nationality')
            .ilike('full_name', `%${query}%`)
            .eq('is_service_provider', true)
            .is('provider_suspended_at', null)
            .or('status.is.null,status.neq.deleted');

        res.status(200).json({
            message: `Deep search results for "${query}"`,
            services: uniqueServices.map(s => localiseService(s, lang)),
            providers: providers || [],
        });
    } catch (error) {
        console.error("Deep Search Error", error);
        res.status(500).json({ error: error.message });
    }
});

// 6. Recent Searches
router.get('/recent-searches', authenticateToken, async (req, res) => {
    const { data, error } = await supabaseAdmin
        .from('user_recent_searches')
        .select('id, search_term, created_at')
        .eq('user_id', req.user.id)
        .order('created_at', { ascending: false })
        .limit(10);
    if (error) return res.status(500).json({ error: error.message });
    res.status(200).json({ recent_searches: data || [] });
});

// 7. NEW: Category Search (For Providers Creating Services - Dropdown)
// Allows searching "Socket" and finding "Electrical > Socket Repair"
router.get('/categories/search/dropdown', async (req, res) => {
    const lang = getLang(req);
    const { query } = req.query;
    if (!query) return res.status(400).json({ error: "Query required" });

    try {
        // Fetch categories matching query
        const { data, error } = await supabaseAdmin
            .from('service_categories')
            .select('*')
            .ilike('name', `%${query}%`)
            .limit(20);

        if (error) throw error;

        // A matching suggestion ("Manicure") carries its main category, so
        // the provider lands in the right listing.
        const rows = (data || []).filter(isActiveCategory);
        const parentIds = [...new Set(rows.map(c => c.parent_category_id).filter(Boolean))];
        const { data: parents } = parentIds.length
            ? await supabaseAdmin.from('service_categories').select('*').in('id', parentIds)
            : { data: [] };
        const parentById = new Map((parents || []).filter(isActiveCategory).map(p => [p.id, localiseCategory(p, lang)]));
        const categories = rows
            .filter(c => !c.parent_category_id || parentById.has(c.parent_category_id))
            .slice(0, 10)
            .map(c => ({
                ...localiseCategory(c, lang),
                ...(c.parent_category_id ? { parent: { id: c.parent_category_id, name: parentById.get(c.parent_category_id).name } } : {}),
            }));
        res.json({ categories });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

module.exports = router;
