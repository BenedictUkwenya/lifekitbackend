// src/routes/serviceRoutes.js
const { getAccountChecks } = require('../services/accountChecks');
const { notifyAdmins } = require('../services/notificationService');
const { getSettings } = require('../config/settings');
const { listingLimit, PLAN_HIDDEN } = require('../config/plans');
const { enforceListings } = require('../services/planEnforcement');
const express = require('express');
const router = express.Router();
const { supabase, supabaseAdmin } = require('../config/supabase');
const authenticateToken = require('../middleware/authMiddleware');
const { edgeCache } = require('../middleware/edgeCache');
const { translateFields } = require('../utils/autoTranslate');
const { afterResponse } = require('../utils/background');
const { normalizeServiceOptions, fromPrice, isActiveCategory, MAX_PRICE } = require('../services/serviceOptions');

// What a customer sees: changing any of these on a live listing needs approval.
const LISTING_CONTENT_FIELDS = [
    'title', 'description', 'price', 'currency', 'image_urls', 'location_text',
    'latitude', 'longitude', 'category_id', 'service_type', 'pricing_type', 'service_options',
];
const PRICE_FIELDS = ['price', 'pricing_type', 'service_options'];
const sameValue = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
    || (a != null && b != null && typeof a !== 'object' && String(a) === String(b));

// ── i18n helpers ─────────────────────────────────────────────────────────────

/**
 * Extract the preferred language from the Accept-Language header.
 * Supports full tags like "ka-GE,ka;q=0.9" → "ka".
 * Falls back to 'en' for any unsupported or missing value.
 */
function getLang(req) {
  const raw = req.headers['accept-language'] || 'en';
  const code = raw.split(',')[0].split('-')[0].toLowerCase().trim();
  return ['en', 'ka', 'ru'].includes(code) ? code : 'en';
}

/**
 * Swap title/description with the best available translation for the
 * requested language. Falls back to the stored English value if no
 * translation exists yet (e.g. right after creation, before async job runs).
 */
function localiseService(svc, lang) {
  if (!svc || lang === 'en') return svc;
  const cat = svc.service_categories;
  return {
    ...svc,
    title:       svc.title_translations?.[lang]       || svc.title,
    description: svc.description_translations?.[lang] || svc.description,
    service_categories: cat ? {
      ...cat,
      name: cat.name_translations?.[lang] || cat.name,
      name_en: cat.name,
    } : cat,
  };
}

/**
 * The listing rules that apply to a Helper right now (see config/plans.js):
 * Free = free_plan_services, Plus = helper_plus_listings, Pro = unlimited;
 * the launch trial counts as Plus.
 */
function resolveServicePlan(profile, settings) {
    return listingLimit(profile, settings);
}

const normalizeTier = (tier) => {
    if (!tier || typeof tier !== 'string') return 'free';
    return tier.toLowerCase();
};

const getTierWeight = (tier) => {
    const normalized = normalizeTier(tier);
    if (normalized === 'business') return 4;
    if (normalized === 'pro') return 3;
    if (normalized === 'plus') return 2;
    return 1;
};

// --- Service Listing & Management Endpoints ---

// NOTE ON ORDERING: The general parameterized routes (like /:id) must come AFTER 
// the static routes (like /my-services) to prevent Express route conflicts.

/**
 * 1. GET /services/my-services - Get all services by an authenticated provider (Authenticated)
 * Screen: "Service Lists"
 */
router.get('/my-services', authenticateToken, async (req, res) => {
    const providerId = req.user.id;
    const lang = getLang(req);

    try {
        // After a downgrade, park listings over the plan (no-op while paid plans are off).
        await enforceListings(providerId).catch((e) => console.error('[plans] my-services', e.message));

        const { data: services, error } = await supabaseAdmin
            .from('services')
            .select('*, service_categories(name, name_translations)')
            .eq('provider_id', providerId)
            .order('created_at', { ascending: false });

        if (error) {
            console.error('Supabase fetch my services error:', error.message);
            return res.status(500).json({ error: 'Failed to fetch your services.' });
        }

        const { data: planProfile } = await supabaseAdmin
            .from('profiles')
            .select('subscription_tier, subscription_expiry, trial_end_date')
            .eq('id', providerId)
            .maybeSingle();
        const plan = resolveServicePlan(planProfile, await getSettings());
        const hiddenByPlan = (services || []).filter((s) => s.status === 'hidden' && s.hidden_reason === PLAN_HIDDEN).length;

        res.status(200).json({
            message: 'Your services fetched successfully!',
            services: (services || []).map(s => localiseService(s, lang)),
            limits: {
                tier: plan.tier,
                is_trial: plan.isTrial,
                limit: plan.limit === Infinity ? null : plan.limit, // null = unlimited
                used: (services || []).length,
                live: (services || []).filter((s) => s.status === 'active').length,
                hidden_by_plan: hiddenByPlan, // > 0: let the Helper choose which stay live
            },
        });

    } catch (error) {
        console.error('Unexpected error fetching my services:', error.message);
        res.status(500).json({ error: 'Internal server error fetching your services.' });
    }
});


/**
 * 2. POST /services - Create new service(s)
 * LOGIC UPDATE: If Standalone (e.g. Plumbing), create ONE service with options.
 * If Standard (e.g. Cleaning), create MULTIPLE services.
 */
router.post('/', authenticateToken, async (req, res) => {
    const { category_ids, is_skill_swap_available = true } = req.body;
    const currency = 'GEL'; // brief: lari only
    const providerId = req.user.id; 

    if (!Array.isArray(category_ids) || category_ids.length === 0) {
        return res.status(400).json({ error: 'At least one category_id is required.' });
    }

    try {
        // 1. Fetch details of selected categories
        const { data: foundCats, error: catError } = await supabaseAdmin
            .from('service_categories')
            .select('*')
            .in('id', category_ids);

        if (catError) return res.status(400).json({ error: 'Invalid categories.' });

        // Hidden categories (is_active = false) take no new listings.
        const selectedCats = (foundCats || []).filter(isActiveCategory);
        if (selectedCats.length === 0) {
             return res.status(400).json({ error: 'This category is not available.', code: 'category_unavailable' });
        }

        const firstCat = selectedCats[0];

        // Brief (Dec 2026): one listing per main category, holding the
        // provider's priced services. Picking the main category itself, or a
        // suggestion under a one-listing category, starts that listing.
        let parentCat = null;
        if (!firstCat.parent_category_id) {
            parentCat = { ...firstCat, is_standalone: true };
        } else {
            const { data: parent } = await supabaseAdmin
                .from('service_categories')
                .select('*')
                .eq('id', firstCat.parent_category_id)
                .single();
            parentCat = isActiveCategory(parent) ? parent : null;
        }

        const { data: profile, error: profileError } = await supabaseAdmin
            .from('profiles')
            .select('subscription_tier, trial_end_date')
            .eq('id', providerId)
            .maybeSingle();

        if (profileError) throw profileError;

        const servicesToCreateCount = (parentCat && parentCat.is_standalone) ? 1 : selectedCats.length;

        const { count: existingServicesCount, error: existingServicesError } = await supabaseAdmin
            .from('services')
            .select('id', { count: 'exact', head: true })
            .eq('provider_id', providerId);

        if (existingServicesError) throw existingServicesError;

        const currentServicesCount = existingServicesCount || 0;
        const { limit: serviceLimit } = resolveServicePlan(profile, await getSettings());
        if (serviceLimit !== Infinity && (currentServicesCount + servicesToCreateCount) > serviceLimit) {
            return res.status(403).json({ error: 'Plan limit reached', limit: serviceLimit, used: currentServicesCount });
        }

        if (parentCat && parentCat.is_standalone) {
            
            const options = selectedCats
                .filter(c => c.parent_category_id === parentCat.id)
                .map(c => ({ id: c.id, name: c.name, price: 0, unit: 'service' }));

            // "Cleaning Services" + " Services" read "Cleaning Services Services".
            const insertTitle = /services?$/i.test(parentCat.name.trim())
                ? parentCat.name.trim()
                : `${parentCat.name.trim()} Services`;
            const insertDesc  = options.length
                ? `Professional ${parentCat.name} services including ${options.map(o => o.name).join(', ')}.`
                : `Professional ${parentCat.name} services.`;

            const { data, error } = await supabaseAdmin
                .from('services')
                .insert({
                    provider_id: providerId,
                    category_id: parentCat.id,
                    title: insertTitle,
                    description: insertDesc,
                    price: 0,
                    currency: currency,
                    image_urls: [],
                    service_type: 'Home Service (HS)',
                    status: 'draft', // hidden from clients until details and a price are saved
                    service_options: options,
                    is_skill_swap_available: is_skill_swap_available
                })
                .select();

            if (error) throw error;

            // Fire-and-forget: translate in the background without blocking the response
            const inserted = data[0];
            if (inserted) {
                afterResponse(
                    translateFields({ title: insertTitle, description: insertDesc })
                        .then(t => supabaseAdmin.from('services').update(t).eq('id', inserted.id)),
                    'autoTranslate POST standalone',
                );
            }

            return res.status(201).json({ message: 'Standalone Service created!', services: data });
        }

        const servicesToInsert = selectedCats.map(cat => ({
            provider_id: providerId,
            category_id: cat.id, 
            title: cat.name,
            description: `Professional ${cat.name} services.`,
            price: 0.00, 
            currency: currency,
            image_urls: [], 
            service_type: 'Default',
            status: 'draft', // hidden from clients until details and a price are saved
            is_skill_swap_available: is_skill_swap_available
        }));

        const { data, error } = await supabaseAdmin.from('services').insert(servicesToInsert).select(); 
        if (error) throw error;

        // Fire-and-forget: translate all inserted services in the background
        (data || []).forEach(svc => {
            afterResponse(
                translateFields({ title: svc.title, description: svc.description })
                    .then(t => supabaseAdmin.from('services').update(t).eq('id', svc.id)),
                'autoTranslate POST multi',
            );
        });

        res.status(201).json({ message: 'Services created successfully!', services: data });

    } catch (error) {
        console.error('Create service error:', error.message);
        res.status(500).json({ error: 'Internal server error during service creation.' });
    }
});


/**
 * 3. PUT /services/:id - Update a Service & Availability
 */
/**
 * PUT /services/plan-live  { keep: [serviceId, ...] }
 * After a downgrade the Helper chooses which listings stay live (up to their
 * plan's limit); the rest stay saved but hidden.
 */
router.put('/plan-live', authenticateToken, async (req, res) => {
    const providerId = req.user.id;
    const keep = Array.isArray(req.body?.keep) ? req.body.keep.map(String) : null;
    if (!keep) return res.status(400).json({ error: 'keep must be a list of listing ids.', code: 'invalid_keep' });
    try {
        const settings = await getSettings();
        if (!settings.paid_plans_enabled) {
            return res.status(409).json({ error: 'Plans are not active yet.', code: 'paid_plans_off' });
        }
        const { data: profile } = await supabaseAdmin.from('profiles')
            .select('id, subscription_tier, subscription_expiry, trial_end_date').eq('id', providerId).maybeSingle();
        const { limit } = resolveServicePlan(profile, settings);
        if (limit !== Infinity && keep.length > limit) {
            return res.status(403).json({ error: 'Plan limit reached', code: 'plan_limit', limit });
        }
        const result = await enforceListings(providerId, { settings, profile, keepIds: keep });
        res.json(result);
    } catch (error) {
        console.error('plan-live error:', error.message);
        res.status(500).json({ error: 'Could not update your live listings.' });
    }
});

router.put('/:id', authenticateToken, async (req, res) => {
    const { id } = req.params;
    const providerId = req.user.id;
    const lang = getLang(req);
    
    // 1. Deconstruct fields
    const { 
        title, description, price, currency, 
        image_urls, location_text, latitude, longitude, 
        category_id, status, service_type, pricing_type,
        service_options, // <--- Added for Standalone
        availability,
        is_skill_swap_available
    } = req.body;

    const updateData = {};
    if (title !== undefined) updateData.title = title;
    if (description !== undefined) updateData.description = description;
    if (price !== undefined) {
        const amount = Math.round(Number(price) * 100) / 100;
        if (!Number.isFinite(amount) || amount < 0 || amount > MAX_PRICE) {
            return res.status(400).json({ error: 'Enter a valid price.', code: 'invalid_price' });
        }
        updateData.price = amount;
    }
    if (currency !== undefined) updateData.currency = 'GEL'; // brief: lari only
    if (image_urls !== undefined) updateData.image_urls = image_urls;
    if (location_text !== undefined) updateData.location_text = location_text;
    if (latitude !== undefined) updateData.latitude = latitude;
    if (longitude !== undefined) updateData.longitude = longitude;
    if (category_id !== undefined) updateData.category_id = category_id;
    if (status !== undefined) updateData.status = status;
    if (service_type !== undefined) updateData.service_type = service_type;
    if (pricing_type !== undefined) updateData.pricing_type = pricing_type;
    
    // The listing's priced services: checked and tidied here, and the card's
    // "from" price follows the cheapest one.
    if (service_options !== undefined) {
        const checked = normalizeServiceOptions(service_options, { requirePrices: status === 'active' });
        if (checked.error) return res.status(400).json({ error: checked.error, code: checked.code });
        updateData.service_options = checked.options;
        if (checked.options.length) updateData.price = fromPrice(checked.options);
    }
    if (is_skill_swap_available !== undefined) updateData.is_skill_swap_available = is_skill_swap_available;

    // Providers can set their service active/inactive directly (no admin approval needed)

    try {
        const { data: existingService, error: existingServiceError } = await supabaseAdmin
            .from('services')
            .select('*')
            .eq('id', id)
            .eq('provider_id', providerId)
            .maybeSingle();

        if (existingServiceError) throw existingServiceError;
        if (!existingService) {
            return res.status(404).json({ error: 'Service not found or not owned by user.' });
        }

        // Brief task 6: nothing goes live until the provider is verified and approved.
        if (updateData.status === 'active' && existingService.status !== 'active') {
            const { provider_verification_required: required } = await getSettings();
            if (required) {
                const checks = await getAccountChecks(providerId);
                if (!checks.provider_ready) {
                    // Save everything else; the listing waits as a draft/inactive.
                    delete updateData.status;
                    if (Object.keys(updateData).length === 0 && !(availability && Array.isArray(availability))) {
                        return res.status(403).json({
                            error: 'Finish your provider verification before publishing.',
                            code: 'provider_not_verified',
                            missing: checks.missing_provider,
                        });
                    }
                    res.locals.publishBlocked = checks.missing_provider;
                }
            }
        }

        const hasServiceFieldUpdates = Object.keys(updateData).length > 0;
        const statusOnlyUpdate = hasServiceFieldUpdates && Object.keys(updateData).every((key) => key === 'status');
        // Filling in a new service for the first time isn't an "edit".
        const isInitialSetup = existingService.status === 'draft' || !(Number(existingService.price) > 0);
        // Changing the price (or option prices) never uses up an edit: Helpers
        // must be able to keep prices current, and edits wait for review anyway.
        const PRICE_KEYS = ['price', 'service_options', 'pricing_type', 'status'];
        const priceOnlyUpdate = hasServiceFieldUpdates && Object.keys(updateData).every((key) => PRICE_KEYS.includes(key));
        const shouldCountEdit = hasServiceFieldUpdates && !statusOnlyUpdate && !priceOnlyUpdate && !isInitialSetup;
        // Edits allowed on a live listing; 0 means no limit (settings).
        const editLimit = Number((await getSettings()).service_edit_limit) || 0;

        if (shouldCountEdit && editLimit > 0 && (existingService.edit_count || 0) >= editLimit) {
            return res.status(403).json({
                error: `You have reached the maximum edit limit (${editLimit}) for this service. Please contact support for further changes.`,
                code: 'edit_limit_reached',
            });
        }

        if (shouldCountEdit) {
            updateData.edit_count = (existingService.edit_count || 0) + 1;
        }

        // Brief task 9: a new listing, or an edit to a live one, waits for
        // Grace. Edits to a live listing are parked in pending_changes, so the
        // old version stays visible until she approves the new one.
        let pendingReview = false;
        if (updateData.status === 'active' && existingService.status === 'hidden' && existingService.hidden_reason === 'suspended') {
            return res.status(403).json({ error: 'Your account is suspended. Contact support.', code: 'provider_suspended' });
        }
        // Plans: going live must fit the plan (only once paid plans are on).
        if (updateData.status === 'active' && existingService.status !== 'active') {
            const settings = await getSettings();
            if (settings.paid_plans_enabled) {
                const { data: profile } = await supabaseAdmin.from('profiles')
                    .select('subscription_tier, subscription_expiry, trial_end_date').eq('id', providerId).maybeSingle();
                const { limit } = resolveServicePlan(profile, settings);
                const { count: live } = await supabaseAdmin.from('services')
                    .select('id', { count: 'exact', head: true }).eq('provider_id', providerId).eq('status', 'active');
                if (limit !== Infinity && (live || 0) >= limit) {
                    return res.status(403).json({ error: 'Plan limit reached', code: 'plan_limit', limit, used: live || 0 });
                }
            }
            if (existingService.hidden_reason === PLAN_HIDDEN) updateData.hidden_reason = null;
        }
        const {
            listing_approval_required: needsApproval,
            price_changes_need_review: reviewPrices,
            photo_changes_need_review: reviewPhotos,
        } = await getSettings();
        if (needsApproval) {
            if (updateData.status === 'active' && existingService.status !== 'active') {
                updateData.status = 'pending';
                updateData.submitted_at = new Date().toISOString();
                updateData.review_reason = null;
                pendingReview = true;
            } else if (existingService.status === 'active' && (updateData.status === undefined || updateData.status === 'active')) {
                const changes = {};
                for (const key of LISTING_CONTENT_FIELDS) {
                    if (updateData[key] === undefined) continue;
                    // Prices go live at once unless an admin wants them reviewed.
                    if (!reviewPrices && PRICE_FIELDS.includes(key)) continue;
                    // Photos too; admins can still edit or remove them later.
                    if (!reviewPhotos && key === 'image_urls') continue;
                    if (sameValue(updateData[key], existingService[key])) { delete updateData[key]; continue; }
                    changes[key] = updateData[key];
                    delete updateData[key];
                }
                if (Object.keys(changes).length) {
                    updateData.pending_changes = { ...(existingService.pending_changes || {}), ...changes };
                    updateData.submitted_at = new Date().toISOString();
                    updateData.review_reason = null;
                    pendingReview = true;
                }
                if (updateData.status === 'active') delete updateData.status;
            }
        }

        // Auto-translate title / description after the save, so the provider
        // doesn't wait for the translation service (up to 8 s per field).
        const needsTranslation = updateData.title !== undefined || updateData.description !== undefined;
        const translateSource = needsTranslation ? {
            title:       updateData.title       ?? existingService.title,
            description: updateData.description ?? existingService.description,
        } : null;

        if (translateSource) {
            afterResponse(
                translateFields(translateSource)
                    .then(t => supabaseAdmin.from('services').update(t).eq('id', id).eq('provider_id', providerId)),
                'autoTranslate PUT',
            );
        }

        const shouldUpdateServiceTable = Object.keys(updateData).length > 0;
        // 2. Update the Service Table
        let data = existingService;
        if (shouldUpdateServiceTable) {
            const { data: updatedData, error } = await supabaseAdmin
                .from('services')
                .update(updateData)
                .eq('id', id)
                .eq('provider_id', providerId)
                .select()
                .single();

            if (error) throw error;
            data = updatedData;
        }

        // 3. Update Availability (Provider Schedules)
        // One row per weekday for this provider. Written with the service key:
        // the anon client has no user session, so RLS (auth.uid() = provider_id)
        // silently rejected every write and schedules were never saved.
        // providerId is the signed-in user, so this stays owner-only.
        if (availability && Array.isArray(availability)) {
            const rows = availability
                .filter((d) => d && typeof d.day === 'string')
                .map((d) => ({
                    provider_id: providerId,
                    day_of_week: d.day,
                    is_active: d.active === true,
                    start_time: d.start || '09:00',
                    end_time: d.end || '17:00',
                }));
            for (const row of rows) {
                const { data: existingDay, error: readErr } = await supabaseAdmin
                    .from('provider_schedules')
                    .select('id')
                    .eq('provider_id', providerId)
                    .eq('day_of_week', row.day_of_week)
                    .maybeSingle();
                if (readErr) throw readErr;
                const { error: writeErr } = existingDay
                    ? await supabaseAdmin.from('provider_schedules').update(row).eq('id', existingDay.id)
                    : await supabaseAdmin.from('provider_schedules').insert(row);
                if (writeErr) throw writeErr;
            }
        }

        if (pendingReview) {
            afterResponse(notifyAdmins({
                type: 'admin_listing',
                title: existingService.status === 'active' ? 'Listing edit to approve' : 'New listing to approve',
                message: `"${String(updateData.title || existingService.title || '').slice(0, 60)}" is waiting for your review.`,
                referenceId: id,
            }), 'admin alert');
        }
        res.status(200).json({
            message: res.locals.publishBlocked
                ? 'Saved. It will go live once your provider verification is complete.'
                : pendingReview
                    ? 'Saved. Your listing will go live once LifeKit approves it.'
                    : 'Service and schedule updated successfully!',
            ...(pendingReview && { pending_review: true }),
            service: localiseService(data, lang),
            ...(res.locals.publishBlocked && { publish_blocked: true, code: 'provider_not_verified', missing: res.locals.publishBlocked }),
        });

    } catch (error) {
        console.error('Update error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

/**
 * 4. DELETE /services/:id - Delete a Service (Authenticated Provider)
 * Screen: "Edit Service" or "Service Lists" menu
 */
router.delete('/:id', authenticateToken, async (req, res) => {
    const { id } = req.params;
    const providerId = req.user.id;

    try {
        const { data: deletedService, error } = await supabaseAdmin
            .from('services')
            .delete()
            .eq('id', id)
            .eq('provider_id', providerId)
            .select('id')
            .maybeSingle();

        if (error) {
            console.error('Supabase delete service error:', error.message);
            return res.status(400).json({ error: error.message });
        }
        if (!deletedService) {
            return res.status(404).json({ error: 'Service not found or not owned by user.' });
        }

        res.status(200).json({
            message: 'Service deleted successfully!',
        });

    } catch (error) {
        console.error('Unexpected error deleting service:', error.message);
        res.status(500).json({ error: 'Internal server error deleting service.' });
    }
});


/**
 * 5. GET /services/category/:categoryId 
 * SMART UPDATE: Looks Upwards (Parent) and Downwards (Children) to find matches.
 * Fixes "No providers found" when searching for a specific sub-skill (e.g. Leak Repair)
 * that is contained inside a main service (e.g. Plumbing).
 */
router.get('/category/:categoryId', async (req, res) => {
    const { categoryId } = req.params;
    const lang = getLang(req);

    try {
        // 1. Get details of the requested category (Check if it has a parent)
        const { data: currentCat, error: catError } = await supabaseAdmin
            .from('service_categories')
            .select('id, parent_category_id')
            .eq('id', categoryId)
            .single();

        if (catError) throw catError;

        // 2. Get all Sub-Category IDs (Downwards)
        const { data: subCategories } = await supabaseAdmin
            .from('service_categories')
            .select('id')
            .eq('parent_category_id', categoryId);

        // 3. Build the Master List of IDs to search
        const allCategoryIds = [categoryId]; // Start with requested ID

        // Add Children (if any)
        if (subCategories && subCategories.length > 0) {
            subCategories.forEach(sub => allCategoryIds.push(sub.id));
        }

        // Add Parent (if any) - This is the Critical Fix!
        // If I search "Leak Repair", I also want to find "Plumbing" services.
        if (currentCat.parent_category_id) {
            allCategoryIds.push(currentCat.parent_category_id);
        }

        // 4. Fetch Services
        const { data: services, error } = await supabaseAdmin
            .from('services')
            .select(`
                *, 
                profiles!provider_id (
                    id,
                    full_name, 
                    profile_picture_url,
                    nationality,
                    subscription_tier
                ), 
                service_categories (name)
            `)
            .in('category_id', allCategoryIds) // Checks Child, Self, AND Parent
            .eq('status', 'active')
            .not('profiles', 'is', null)
            .limit(200);

        if (error) throw error;

        const sortedServices = (services || []).sort((a, b) => {
            const tierA = a?.profiles?.subscription_tier;
            const tierB = b?.profiles?.subscription_tier;
            const weightDiff = getTierWeight(tierB) - getTierWeight(tierA);
            if (weightDiff !== 0) return weightDiff;

            const ratingA = Number(a?.average_rating || 0);
            const ratingB = Number(b?.average_rating || 0);
            if (ratingB !== ratingA) return ratingB - ratingA;

            return Number(b?.total_reviews || 0) - Number(a?.total_reviews || 0);
        });

        res.status(200).json({
            message: 'Services fetched successfully!',
            services: sortedServices.map(s => localiseService(s, lang)),
        });

    } catch (error) {
        console.error('Service Fetch Error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

/**
 * GET /services/store - The app's Store: every live listing in one call.
 *
 * Each service carries root_category_id (its top-level category, however deep
 * it sits) so the app can shelve, filter and sort without more requests.
 * categories lists the top-level categories that have at least one listing.
 */
router.get('/store', edgeCache(60, { byLanguage: true }), async (req, res) => {
    const lang = getLang(req);
    try {
        const [{ data: services, error }, { data: cats, error: catError }] = await Promise.all([
            supabaseAdmin
                .from('services')
                .select(`
                    *,
                    profiles!provider_id (id, full_name, profile_picture_url, nationality, subscription_tier),
                    service_categories (id, name, name_translations)
                `)
                .eq('status', 'active')
                .not('profiles', 'is', null)
                .order('created_at', { ascending: false })
                .limit(500),
            supabaseAdmin.from('service_categories').select('*'),
        ]);
        if (error) throw error;
        if (catError) throw catError;

        const byId = new Map((cats || []).map((c) => [c.id, c]));
        const rootOf = (id) => {
            let c = byId.get(id);
            for (let i = 0; c && c.parent_category_id && i < 10; i++) c = byId.get(c.parent_category_id) || c;
            return c ? c.id : id;
        };

        const counts = new Map();
        const list = (services || []).map((s) => {
            const root = rootOf(s.category_id);
            counts.set(root, (counts.get(root) || 0) + 1);
            return { ...localiseService(s, lang), root_category_id: root };
        });

        const categories = [...counts.keys()]
            .map((id) => byId.get(id))
            .filter((c) => c && isActiveCategory(c))
            .map((c) => ({
                id: c.id,
                name: (lang !== 'en' && c.name_translations?.[lang]) || c.name,
                name_en: c.name,
                count: counts.get(c.id),
            }))
            .sort((a, b) => b.count - a.count);

        res.status(200).json({ categories, services: list });
    } catch (error) {
        console.error('Store fetch error:', error.message);
        res.status(500).json({ error: 'Failed to load the store.' });
    }
});

/**
 * 6. GET /services/provider/:providerId - List all services by a single provider (Public)
 * Screen: Provider's services list screen
 */
router.get('/provider/:providerId', async (req, res) => {
    const { providerId } = req.params;
    const lang = getLang(req);

    try {
        const { data: services, error } = await supabaseAdmin
            .from('services')
            .select('*, service_categories(name, name_translations)')
            .eq('provider_id', providerId)
            .eq('status', 'active')
            .order('title', { ascending: true });

        if (error) {
            console.error('Supabase fetch by provider error:', error.message);
            return res.status(500).json({ error: 'Failed to fetch services for this provider.' });
        }
        
        // Fetch provider profile separately
        const { data: profile } = await supabaseAdmin
            .from('profiles')
            .select('full_name, profile_picture_url, nationality, bio, created_at')
            .eq('id', providerId)
            .single();


        res.status(200).json({
            message: 'Services fetched by provider successfully!',
            provider_profile: profile || null,
            services: (services || []).map(s => localiseService(s, lang)),
        });

    } catch (error) {
        console.error('Unexpected error fetching services by provider:', error.message);
        res.status(500).json({ error: 'Internal server error fetching services by provider.' });
    }
});


/**
 * 7. GET /services/:id - Get a Single Service by ID (Public)
 * Screen: Service Detail / Booking page
 */
router.get('/:id', async (req, res) => {
    const { id } = req.params;
    const lang = getLang(req);

    try {
        const { data: service, error } = await supabaseAdmin
            .from('services')
            .select('*, profiles(full_name, profile_picture_url, nationality), service_categories(name, name_translations)') 
            .eq('id', id)
            .eq('status', 'active') 
            .single();

        if (error) {
            if (error.code === 'PGRST116') { 
                return res.status(404).json({ error: 'Service not found or not active.' });
            }
            console.error('Supabase fetch single service error:', error.message);
            return res.status(500).json({ error: 'Failed to fetch service.' });
        }

        res.status(200).json({
            message: 'Service fetched successfully!',
            service: localiseService(service, lang),
        });

    } catch (error) {
        console.error('Unexpected error fetching single service:', error.message);
        res.status(500).json({ error: 'Internal server error fetching service.' });
    }
});

// POST /services/request-category - Let providers request a new category
router.post('/request-category', authenticateToken, async (req, res) => {
    const { category_name, description } = req.body;
    const userId = req.user.id;

    if (!category_name) {
        return res.status(400).json({ error: "Category name is required." });
    }

    try {
        const { error } = await supabaseAdmin.from('requested_categories').insert({
            user_id: userId,
            category_name,
            description
        });

        if (error) throw error;

        afterResponse(notifyAdmins({
            type: 'admin_request',
            title: 'New service request',
            message: `Someone asked for "${String(category_name).slice(0, 60)}".`,
        }), 'admin alert');
        
        res.status(201).json({ message: "Category request submitted successfully!" });
    } catch (error) {
        console.error("Request Category Error:", error.message);
        res.status(500).json({ error: "Failed to submit request." });
    }
});


module.exports = router;
module.exports.resolveServicePlan = resolveServicePlan;
