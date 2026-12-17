const express = require('express');
const router = express.Router();
// CRITICAL: Import supabaseAdmin to bypass RLS for Admin views
const { supabaseAdmin } = require('../config/supabase'); 
const { withSignedPhotos } = require('../services/disputePhotos');
const { recomputePlan } = require('../services/planGrants');
const authenticateAdmin = require('../middleware/adminMiddleware');
const chatRoutes = require('./chatRoutes');
const { heldInApp } = require('../config/payments');
const { chargedAmount, roundTetri } = require('../services/pricing');
const { getSettings } = require('../config/settings');
const { commissionPercentFor } = require('../config/plans');
const { moneyBreakdown, sumBreakdowns } = require('../services/bookingMoney');
const { PAYMENT_ACTION, RuleError, partialRefundSplit, workingDaysBetween } = require('../services/bookingRules');
const { settle, PaymentNotAvailableError } = require('../services/paymentGateway');
const { BOOKING_STATUS } = require('../config/bookingStatus');
// ADDED: subMonths and format are needed for the charts
const { startOfMonth, startOfWeek, startOfYear, subMonths, format } = require('date-fns');
const { translateText, translateFields } = require('../utils/autoTranslate');
const { getAccountChecks } = require('../services/accountChecks');
const { namesMatch, formatIban, certificateState, bulkTransferCsv } = require('../services/compliance');
const {
  buildDailyPayouts, markBatchSent, releaseHeldPayouts, restoreCertificateListings, submitBatchToBank, checkBankPayouts, retryPayout,
} = require('../services/payouts');
const tbc = require('../services/tbcBis');

// ── i18n helpers ──────────────────────────────────────────────────────────────
function getLang(req) {
  const raw = req.headers['accept-language'] || 'en';
  const code = raw.split(',')[0].split('-')[0].toLowerCase().trim();
  return ['en', 'ka', 'ru'].includes(code) ? code : 'en';
}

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
    } : cat,
  };
}

// Apply Admin Security to all routes
router.use(authenticateAdmin);

// Commission rate for the legacy wallet reports comes from settings (was a
// hard-coded 8% that disagreed with platform_settings).
const commissionRate = async () => (Number((await getSettings()).provider_commission_percent) || 0) / 100;
const isOverdueBooking = (booking, now = new Date()) => {
  const normalizedStatus = String(booking?.status || '').toLowerCase();
  if (normalizedStatus !== BOOKING_STATUS.BOOKED || !booking?.scheduled_time) return false;
  const scheduledAt = new Date(booking.scheduled_time);
  if (Number.isNaN(scheduledAt.getTime())) return false;
  return scheduledAt.getTime() < now.getTime();
};

/**
 * =========================================================================
 * 1. NEW: GET /admin/analytics (THE HEAVY LIFTER)
 * Fetches all complex data for the Analytics Dashboard in one request.
 * =========================================================================
 */
router.get('/analytics', async (req, res) => {
  try {
    const today = new Date();
    const sixMonthsAgo = subMonths(today, 6).toISOString();

    // 1. FETCH RAW DATA (Parallel requests for speed)
    const [transactionsRes, bookingsRes, profilesRes, servicesRes, withdrawalsRes] = await Promise.all([
      // A. All successful payments (Income)
      supabaseAdmin.from('transactions').select('amount, created_at').eq('type', 'payment').eq('status', 'success'),
      
      // B. All bookings (for counts & chart)
      supabaseAdmin.from('bookings').select('created_at').gte('created_at', sixMonthsAgo),
      
      // C. All profiles (for Demographics/Devices)
      supabaseAdmin.from('profiles').select('country, signup_platform'), 
      
      // D. Services (for Category breakdown)
      supabaseAdmin.from('services').select('price, service_categories(name)'),

      // E. Admin Withdrawals (To calculate available balance)
      supabaseAdmin.from('transactions').select('amount').eq('type', 'admin_withdrawal')
    ]);

    if (transactionsRes.error) throw transactionsRes.error;

    // 2. CALCULATE TOP CARDS
    const totalRevenue = transactionsRes.data.reduce((sum, t) => sum + Number(t.amount), 0);
    const totalWithdrawals = withdrawalsRes.data.reduce((sum, t) => sum + Math.abs(Number(t.amount)), 0);
    
    // Profit = commission on total revenue (rate from settings)
    const COMMISSION_RATE = await commissionRate();
    const grossProfit = totalRevenue * COMMISSION_RATE;
    // Available to withdraw = Profit - What you already took out
    const availableBalance = grossProfit - totalWithdrawals;

    // 3. CALCULATE MAIN CHART DATA (Revenue vs Bookings per Month)
    const chartMap = {};
    
    // Initialize last 6 months in the map
    for (let i = 5; i >= 0; i--) {
        const d = subMonths(new Date(), i);
        const key = format(d, 'MMM');
        chartMap[key] = { name: key, revenue: 0, bookings: 0 };
    }

    // Fill Revenue
    transactionsRes.data.forEach(t => {
        const key = format(new Date(t.created_at), 'MMM');
        if (chartMap[key]) {
            chartMap[key].revenue += (Number(t.amount) * COMMISSION_RATE); 
        }
    });

    // Fill Bookings Count
    bookingsRes.data.forEach(b => {
        const key = format(new Date(b.created_at), 'MMM');
        if (chartMap[key]) chartMap[key].bookings += 1;
    });

    const chartData = Object.values(chartMap);

    // 4. CALCULATE DEMOGRAPHICS (Countries)
    const countryStats = {};
    profilesRes.data.forEach(p => {
        const c = p.country || 'Unknown'; 
        countryStats[c] = (countryStats[c] || 0) + 1;
    });
    
    const countryData = Object.keys(countryStats)
        .map(key => ({ country: key, users: countryStats[key] }))
        .sort((a,b) => b.users - a.users) // Sort highest first
        .slice(0, 5); // Top 5

    // 5. CALCULATE DEVICE STATS
    const deviceStats = { iOS: 0, Android: 0, Web: 0 };
    profilesRes.data.forEach(p => {
        const platform = p.signup_platform || 'Web';
        if (deviceStats[platform] !== undefined) deviceStats[platform]++;
        else deviceStats['Web']++; // Default bucket
    });
    const deviceData = [
        { name: 'iOS App', value: deviceStats.iOS, color: '#89273B' },
        { name: 'Android', value: deviceStats.Android, color: '#D4AF37' },
        { name: 'Web', value: deviceStats.Web, color: '#E5E7EB' },
    ];

    // 6. CALCULATE CATEGORY BREAKDOWN
    const categoryStats = {};
    servicesRes.data.forEach(s => {
        const catName = s.service_categories?.name || 'Other';
        categoryStats[catName] = (categoryStats[catName] || 0) + 1;
    });
    const categoryData = Object.keys(categoryStats).map((key, index) => ({
        name: key,
        value: categoryStats[key],
        color: ['#89273B', '#D4AF37', '#FF8042', '#0088FE', '#00C49F'][index % 5]
    }));

    // FINAL RESPONSE
    res.json({
        cards: {
            total_revenue: totalRevenue,
            net_profit: grossProfit,
            available_balance: availableBalance,
            total_bookings: bookingsRes.data.length,
            total_users: profilesRes.data.length
        },
        chart: chartData,
        demographics: countryData,
        categories: categoryData,
        device_stats: deviceData
    });

  } catch (error) {
    console.error("Analytics Error:", error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * =========================================================================
 * 2. NEW: POST /admin/withdraw
 * Records a withdrawal of company profits.
 * =========================================================================
 */
router.post('/withdraw', async (req, res) => {
    const { amount, destination } = req.body; 

    try {
        const numericAmount = Number(amount);
        if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
            return res.status(400).json({ error: "Invalid amount" });
        }

        // Never allow withdrawing more than the commission actually earned
        const [paymentsRes, withdrawalsRes] = await Promise.all([
            supabaseAdmin.from('transactions').select('amount').eq('type', 'payment').eq('status', 'success'),
            supabaseAdmin.from('transactions').select('amount').eq('type', 'admin_withdrawal'),
        ]);
        if (paymentsRes.error) throw paymentsRes.error;
        if (withdrawalsRes.error) throw withdrawalsRes.error;
        const earned = paymentsRes.data.reduce((sum, t) => sum + Number(t.amount), 0) * (await commissionRate());
        const withdrawn = withdrawalsRes.data.reduce((sum, t) => sum + Math.abs(Number(t.amount)), 0);
        if (numericAmount > earned - withdrawn + 0.0001) {
            return res.status(400).json({ error: "Amount exceeds available balance" });
        }

        // Insert Withdrawal Record
        const { data, error } = await supabaseAdmin
            .from('transactions')
            .insert({
                wallet_id: null, // Null because it's the System/Admin wallet
                type: 'admin_withdrawal',
                amount: -numericAmount, // Negative because money is leaving
                status: 'success',
                description: `Admin Payout to ${destination || 'Bank'}`
            })
            .select()
            .single();

        if (error) throw error;
        res.json({ message: "Withdrawal recorded successfully", transaction: data });

    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});


/**
 * =========================================================================
 * 3. EXISTING UTILITY ROUTES (Maintained for other screens)
 * =========================================================================
 */

// GET /admin/stats (Simplified version used by Dashboard)
router.get('/stats', async (req, res) => {
  try {
    const [revenue, bookings, pendingServices, users] = await Promise.all([
      supabaseAdmin.from('transactions').select('amount').eq('type', 'payment').eq('status', 'success'),
      supabaseAdmin.from('bookings').select('*', { count: 'exact', head: true }),
      supabaseAdmin.from('services').select('*', { count: 'exact', head: true }).eq('status', 'pending'),
      supabaseAdmin.from('profiles').select('*', { count: 'exact', head: true }).eq('is_test', false)
    ]);

    const totalMoney = revenue.data?.reduce((acc, curr) => acc + Math.abs(Number(curr.amount)), 0) || 0;

    res.json({
      total_revenue: totalMoney,
      total_bookings: bookings.count || 0,
      pending_reviews: pendingServices.count || 0,
      total_users: users.count || 0
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /admin/overview — compact counts for the mobile admin home (one round-trip)
router.get('/overview', async (req, res) => {
  try {
    const head = { count: 'exact', head: true };
    const [revenue, bookings, users, pendingServices, disputes, tickets, reports, requests, confirmed] = await Promise.all([
      supabaseAdmin.from('transactions').select('amount').eq('type', 'payment').eq('status', 'success'),
      supabaseAdmin.from('bookings').select('*', head),
      supabaseAdmin.from('profiles').select('*', head).eq('is_test', false), // real people only
      // New listings and edits to live listings both wait for review.
      supabaseAdmin.from('services').select('*', head).or('status.eq.pending,pending_changes.not.is.null'),
      supabaseAdmin.from('bookings').select('*', head).eq('status', 'disputed'),
      supabaseAdmin.from('support_tickets').select('*', head).eq('status', 'open'),
      supabaseAdmin.from('user_reports').select('*', head).eq('status', 'pending'),
      supabaseAdmin.from('requested_categories').select('*', head).eq('status', 'pending'),
      supabaseAdmin.from('bookings').select('status, scheduled_time').eq('status', BOOKING_STATUS.BOOKED),
    ]);

    const now = new Date();
    // Compliance queues (each degrades to 0 if a table is missing).
    const { preauth_alert_day: alertDay = 27 } = await getSettings();
    const holdCutoff = new Date(now.getTime() - (alertDay - 1) * 24 * 3600 * 1000).toISOString();
    const soon = new Date(now.getTime() + 30 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    const [verif, payoutAcc, docs, idv, holds, certs] = await Promise.all([
      supabaseAdmin.from('profiles').select('id').eq('provider_review_status', 'pending'),
      supabaseAdmin.from('payout_accounts').select('user_id').eq('status', 'pending'),
      supabaseAdmin.from('provider_documents').select('user_id').eq('status', 'pending'),
      supabaseAdmin.from('identity_verifications').select('user_id').eq('status', 'review'),
      supabaseAdmin.from('bookings').select('*', head).eq('payment_method', 'card')
        .in('status', [BOOKING_STATUS.REQUESTED, BOOKING_STATUS.BOOKED, BOOKING_STATUS.AWAITING_CONFIRMATION, BOOKING_STATUS.DISPUTED])
        .lte('created_at', holdCutoff),
      supabaseAdmin.from('provider_documents').select('*', head).eq('kind', 'criminal_record')
        .in('status', ['pending', 'approved']).lte('expires_on', soon),
    ]);
    const ids = (r) => (r?.data || []).map((x) => x.id || x.user_id);
    const verifyPeople = new Set([...ids(verif), ...ids(payoutAcc), ...ids(docs), ...ids(idv)]);

    res.json({
      pending_verifications: verifyPeople.size,
      payment_alerts: holds?.count || 0,
      expiring_certificates: certs?.count || 0,
      total_revenue: (revenue.data || []).reduce((acc, t) => acc + Math.abs(Number(t.amount)), 0),
      total_bookings: bookings.count || 0,
      total_users: users.count || 0,
      pending_reviews: pendingServices.count || 0,
      open_disputes: disputes.count || 0,
      open_tickets: tickets.count || 0,
      pending_reports: reports.count || 0,
      pending_category_requests: requests.count || 0,
      overdue_jobs: (confirmed.data || []).filter((b) => isOverdueBooking(b, now)).length,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /admin/services-queue
router.get('/services-queue', async (req, res) => {
  const lang = getLang(req);
  try {
    const { data, error } = await supabaseAdmin
      .from('services')
      .select('*, profiles:provider_id(full_name, email, profile_picture_url), service_categories(name, name_translations)')
      .order('created_at', { ascending: false });

    if (error) throw error;
    res.json((data || []).map(s => localiseService(s, lang)));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// PUT /admin/review-service/:id
router.put('/review-service/:id', async (req, res) => {
  const { id } = req.params;
  const { status, reason } = req.body;

  try {
    const { data: service, error } = await supabaseAdmin
      .from('services')
      .update({ status: status })
      .eq('id', id)
      .select().single();

    if (error) throw error;

    const providerId = service.provider_id; 
    let title = status === 'active' ? 'Service Approved! 🎉' : 'Service Rejected ⚠️';
    let message = status === 'active' 
        ? `Your service "${service.title}" is now live.` 
        : `Your service "${service.title}" was rejected. Reason: ${reason}`;

    if (title && providerId) {
      await supabaseAdmin.from('notifications').insert({
        user_id: providerId, title, message, type: 'service_review', reference_id: service.id
      });
    }

    res.json({ message: `Service marked as ${status}`, service });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /activities/chart (For Activities Page)
router.get('/activities/chart', async (req, res) => {
  const { period } = req.query; // 'monthly', 'weekly', 'yearly'
  try {
    let startDate;
    const now = new Date();
    if (period === 'weekly') startDate = startOfWeek(now);
    else if (period === 'yearly') startDate = startOfYear(now);
    else startDate = startOfMonth(now); 

    const { data: services, error } = await supabaseAdmin
      .from('services')
      .select('category_id, service_categories(name)')
      .gte('created_at', startDate.toISOString());

    if (error) throw error;

    const stats = {};
    services.forEach(item => {
      const catName = item.service_categories?.name || 'Uncategorized';
      stats[catName] = (stats[catName] || 0) + 1;
    });

    const chartData = Object.keys(stats).map(key => ({ name: key, value: stats[key] }));
    res.json(chartData);

  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /admin/bookings/all
router.get('/bookings/all', async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('bookings')
      .select(`
        *,
        profiles!client_id(full_name, id),
        provider:profiles!provider_id(full_name, created_at, provider_submitted_at, provider_reviewed_at),
        services(title, service_categories(name), profiles:provider_id(full_name))
      `)
      .order('created_at', { ascending: false })
      .limit(Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200));

    if (error) throw error;
    const now = new Date();
    const settings = await getSettings();
    // Where every booking's money goes (payments brief step 4).
    const bookings = (data || []).map((booking) => ({
      ...booking,
      is_overdue: isOverdueBooking(booking, now),
      money: moneyBreakdown(booking, settings, commissionPercentFor(booking.provider, booking.created_at, settings)),
    }));

    const overdueJobs = bookings.filter((booking) => booking.is_overdue).length;
    res.json({
      bookings,
      totals: sumBreakdowns(bookings.map((b) => b.money)),
      stats: {
        overdue_jobs: overdueJobs
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// POST /admin/bookings/:id/nudge
router.post('/bookings/:id/nudge', async (req, res) => {
  const { id } = req.params;

  try {
    const { data: booking, error: bookingError } = await supabaseAdmin
      .from('bookings')
      .select('id, status, scheduled_time, client_id, provider_id, services(title)')
      .eq('id', id)
      .single();

    if (bookingError || !booking) {
      return res.status(404).json({ error: 'Booking not found.' });
    }

    if (!isOverdueBooking(booking)) {
      return res.status(400).json({ error: 'Nudge is only available for overdue confirmed bookings.' });
    }

    const serviceTitle = booking?.services?.title || 'Service';
    const notifications = [
      {
        user_id: booking.provider_id,
        title: '🚨 Admin Urgent Nudge',
        message: `Admin Alert: "${serviceTitle}" is overdue. Please provide an immediate status update and confirm completion if done.`,
        type: 'admin_overdue_nudge',
        reference_id: booking.id,
        is_read: false
      },
      {
        user_id: booking.client_id,
        title: '🚨 Admin Urgent Nudge',
        message: `Admin Alert: "${serviceTitle}" is overdue. Please confirm completion or report an issue so funds remain protected.`,
        type: 'admin_overdue_nudge',
        reference_id: booking.id,
        is_read: false
      }
    ];

    const { error: notifyError } = await supabaseAdmin
      .from('notifications')
      .insert(notifications);

    if (notifyError) throw notifyError;

    res.status(200).json({ message: 'High-priority nudge sent to both client and provider.' });
  } catch (error) {
    console.error('Admin nudge error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// GET /admin/categories
router.get('/categories', async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('service_categories')
      .select('*')
      .order('created_at', { ascending: false });
    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// POST /admin/categories
router.post('/categories', async (req, res) => {
  const { name, description, image_url, parent_id } = req.body; 
  try {
    if (!name) return res.status(400).json({ error: "Category Name is required" });

    // Auto-translate the category name into ka and ru
    const nameTranslations = {};
    await Promise.all(['ka', 'ru'].map(async (lang) => {
      const translated = await translateText(name, lang);
      if (translated && translated !== name) nameTranslations[lang] = translated;
    }));

    const payload = { 
      name,
      name_translations: nameTranslations,
      description: description || '',
      image_url: image_url || null,
      parent_category_id: parent_id || null,
    };
    const { data, error } = await supabaseAdmin.from('service_categories').insert(payload).select().single();
    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// DELETE /admin/categories/:id
router.delete('/categories/:id', async (req, res) => {
  try {
    const { error } = await supabaseAdmin.from('service_categories').delete().eq('id', req.params.id);
    if (error) {
      // Still used by listings (or sub-categories): hide it instead, so old
      // listings and bookings keep their link (needs is_active, 20261221).
      if (error.code === '23503') {
        const { error: hideError } = await supabaseAdmin.from('service_categories')
          .update({ is_active: false }).or(`id.eq.${req.params.id},parent_category_id.eq.${req.params.id}`);
        if (hideError) throw hideError;
        return res.json({ message: 'Hidden (still used by listings)', hidden: true });
      }
      throw error;
    }
    res.json({ message: 'Deleted' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /admin/users/admins
router.get('/users/admins', async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin.from('profiles').select('*').eq('role', 'admin');
    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// POST /admin/users/invite-admin
router.post('/users/invite-admin', async (req, res) => {
  const { email, password, full_name } = req.body;
  try {
    if (!email || !password || password.length < 6) {
      return res.status(400).json({ error: 'Email and a password of at least 6 characters are required' });
    }
    const { data: authData, error: authError } = await supabaseAdmin.auth.admin.createUser({
      email, password, email_confirm: true
    });
    if (authError) throw authError;

    // Upsert: the auth trigger may not have created the profile row yet
    const { error: profileError } = await supabaseAdmin
      .from('profiles')
      .upsert({ id: authData.user.id, email, role: 'admin', full_name }, { onConflict: 'id' });
    if (profileError) throw profileError;

    res.json({ message: 'Admin created successfully' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// DELETE /admin/users/admins/:id
router.delete('/users/admins/:id', async (req, res) => {
  try {
    if (req.params.id === req.user.id) {
      return res.status(400).json({ error: 'You cannot remove your own admin account.' });
    }
    const { error } = await supabaseAdmin.auth.admin.deleteUser(req.params.id);
    if (error) throw error;
    res.json({ message: 'Admin removed' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /admin/users/all
router.get('/users/all', async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('profiles')
      .select('*')
      .order('created_at', { ascending: false });
    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// PUT /admin/users/:id/plan — give (or take back) a plan by hand.
// Body: { side: 'helper'|'newcomer', tier: 'free'|'plus'|'pro', expires_at: ISO date or null (no end) }
// Stored as a grant, apart from store purchases: the user gets whichever is higher.
const GRANT_TIERS = { helper: ['free', 'plus', 'pro'], newcomer: ['free', 'plus'] };
router.put('/users/:id/plan', async (req, res) => {
  const { id } = req.params;
  const side = String(req.body?.side || '');
  const tier = String(req.body?.tier || '').toLowerCase();
  const rawExpiry = req.body?.expires_at;
  if (!GRANT_TIERS[side] || !GRANT_TIERS[side].includes(tier)) {
    return res.status(400).json({ error: 'Choose a valid plan.', code: 'invalid_plan' });
  }
  let expiresAt = null;
  if (tier !== 'free' && rawExpiry) {
    const d = new Date(rawExpiry);
    if (Number.isNaN(d.getTime()) || d <= new Date()) {
      return res.status(400).json({ error: 'The end date must be in the future.', code: 'invalid_expiry' });
    }
    expiresAt = d.toISOString();
  }
  const grant = side === 'helper'
    ? { granted_tier: tier === 'free' ? null : tier, granted_expiry: expiresAt }
    : { granted_newcomer_tier: tier === 'free' ? null : tier, granted_newcomer_expiry: expiresAt };
  try {
    const { data: updated, error } = await supabaseAdmin.from('profiles')
      .update(grant).eq('id', id).select('id').maybeSingle();
    if (error) throw error;
    if (!updated) return res.status(404).json({ error: 'User not found.' });
    const result = await recomputePlan(id);
    res.json({ message: 'Plan updated', grant, plan: result });
  } catch (error) {
    console.error('Plan grant error:', error.message);
    res.status(500).json({ error: 'Could not update the plan.' });
  }
});

// PUT /admin/users/:id/status
router.put('/users/:id/status', async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;
  const allowedStatuses = ['active', 'suspended', 'blocked'];

  try {
    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    if (id === req.user.id) {
      return res.status(400).json({ error: 'You cannot change your own account status.' });
    }

    const { data, error } = await supabaseAdmin
      .from('profiles')
      .update({ status })
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;
    res.json({ message: 'User status updated', profile: data });
  } catch (error) {
    console.error('User status update error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// POST /admin/notifications/send
router.post('/notifications/send', async (req, res) => {
  const { user_id, title, message } = req.body;

  try {
    if (!user_id || !message) {
      return res.status(400).json({ error: 'user_id and message are required' });
    }

    const { data, error } = await supabaseAdmin
      .from('notifications')
      .insert({
        user_id,
        title: title || 'Admin Alert',
        message,
        type: 'admin_alert',
        is_read: false,
        reference_id: null
      })
      .select()
      .single();

    if (error) throw error;
    res.status(200).json({ message: 'Notification sent', notification: data });
  } catch (error) {
    console.error('Admin notification error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// GET /admin/support
router.get('/support', async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('support_tickets')
      .select('*, profiles(full_name, email)')
      .order('created_at', { ascending: false });

    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// PUT /admin/support/:id/reply
router.put('/support/:id/reply', async (req, res) => {
  const { id } = req.params;
  const { reply } = req.body;

  try {
    if (!reply) {
      return res.status(400).json({ error: 'Reply is required' });
    }

    const { data, error } = await supabaseAdmin
      .from('support_tickets')
      .update({ admin_reply: reply, status: 'closed' })
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;
    res.json({ ticket: data });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /admin/reports
router.get('/reports', async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('user_reports')
      .select('*, reporter:reporter_id(full_name, email), reported:reported_user_id(full_name, email)')
      .order('created_at', { ascending: false });

    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /admin/swaps?status=&q=
// Every Skill Swap with both people, both sessions and its timeline size, so
// the team can see stuck offers, half-done swaps and no-shows at a glance.
router.get('/swaps', async (req, res) => {
  try {
    const status = String(req.query.status || '').trim();
    let query = supabaseAdmin.from('swap_requests')
      .select(`
        id, status, created_at, updated_at, expires_at, completed_at, round, cancel_reason, decline_reason,
        proposer_time, target_time, target_category_name,
        proposer:profiles!proposer_id ( id, full_name, email, profile_picture_url ),
        target_user:profiles!target_user_id ( id, full_name, email, profile_picture_url ),
        proposer_service:services!proposer_service_id ( id, title, price ),
        target_service:services!target_service_id ( id, title, price ),
        booking:bookings!booking_id ( id, status, scheduled_time ),
        reverse_booking:bookings!reverse_booking_id ( id, status, scheduled_time )
      `)
      .order('updated_at', { ascending: false })
      .limit(300);
    if (status) query = query.eq('status', status);
    const { data, error } = await query;
    if (error) throw error;

    const { data: all } = await supabaseAdmin.from('swap_requests').select('status').limit(5000);
    const counts = {};
    (all || []).forEach((r) => { counts[r.status] = (counts[r.status] || 0) + 1; });

    const q = String(req.query.q || '').trim().toLowerCase();
    const rows = (data || []).filter((s) => !q || [
      s.proposer?.full_name, s.target_user?.full_name, s.proposer?.email, s.target_user?.email,
      s.proposer_service?.title, s.target_service?.title, s.target_category_name,
    ].some((v) => String(v || '').toLowerCase().includes(q)));
    res.json({ swaps: rows, counts });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /admin/disputes
// Source of truth is the bookings table (status = 'disputed'), so no disputed
// booking is ever invisible. Each row carries both sides' accounts and photos,
// and how many working days it has been open against the decision target.
router.get('/disputes', async (req, res) => {
  try {
    const { data: disputedBookings, error: bookingsError } = await supabaseAdmin
      .from('bookings')
      .select(`
        *,
        services(title),
        client:profiles!client_id(full_name, email, profile_picture_url),
        provider:profiles!provider_id(full_name, email, profile_picture_url)
      `)
      .eq('status', 'disputed')
      .order('updated_at', { ascending: true });

    if (bookingsError) throw bookingsError;
    if (!disputedBookings || disputedBookings.length === 0) return res.json([]);

    const bookingIds = disputedBookings.map(b => b.id);
    const { data: disputeRecords } = await supabaseAdmin
      .from('disputes')
      .select('*, initiator:initiator_id(full_name, email)')
      .in('booking_id', bookingIds)
      .order('created_at', { ascending: true });

    // Latest record per booking wins.
    const disputeByBookingId = {};
    (disputeRecords || []).forEach(d => { disputeByBookingId[d.booking_id] = d; });

    // Private photos are signed per request (links last an hour).
    await Promise.all(Object.keys(disputeByBookingId).map(async (k) => {
      disputeByBookingId[k] = await withSignedPhotos(disputeByBookingId[k]);
    }));

    const settings = await getSettings();
    const now = new Date();
    const result = disputedBookings.map(booking => {
      const dispute = disputeByBookingId[booking.id] || null;
      const openedAt = dispute?.created_at || booking.updated_at;
      const daysOpen = workingDaysBetween(openedAt, now);
      return {
        booking_id:       booking.id,
        dispute_id:       dispute?.id || null,
        reason:           dispute?.reason || null,
        reason_code:      dispute?.reason_code || null,
        description:      dispute?.description || dispute?.reason || null,
        photos:           dispute?.photos || [],
        provider_response: dispute?.provider_response || null,
        provider_photos:  dispute?.provider_photos || [],
        provider_responded_at: dispute?.provider_responded_at || null,
        dispute_status:   dispute?.status || 'open',
        initiator:        dispute?.initiator || null,
        opened_by:        dispute && dispute.initiator_id === booking.provider_id ? 'provider' : 'client',
        is_swap:          Number(booking.total_price || 0) === 0,
        created_at:       openedAt,
        working_days_open: daysOpen,
        decision_target_days: settings.dispute_decision_working_days,
        overdue:          daysOpen >= settings.dispute_decision_working_days,
        charged_amount:   chargedAmount(booking),
        bookings:         booking,
      };
    });

    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// POST /admin/disputes/:bookingId/resolve
// Body: { verdict: 'refund_client' | 'pay_provider' | 'partial_refund',
//         refund_amount?: number (partial: what the customer gets back),
//         note?: string }
//   refund_client  -> 'refunded',  hold released in full (fee included)
//   pay_provider   -> 'completed', full capture
//   partial_refund -> 'completed', capture the part that goes ahead; the fee is
//                     recalculated on it (brief task 12)
router.post('/disputes/:bookingId/resolve', async (req, res) => {
  const { bookingId } = req.params;
  const { verdict } = req.body;
  const note = typeof req.body.note === 'string' ? req.body.note.trim().slice(0, 1000) : null;

  if (!['refund_client', 'pay_provider', 'partial_refund'].includes(verdict)) {
    return res.status(400).json({ error: 'Invalid verdict.' });
  }

  try {
    const { data: booking, error: bookingError } = await supabaseAdmin
      .from('bookings').select('*').eq('id', bookingId).single();
    if (bookingError || !booking) return res.status(404).json({ error: 'Booking not found.' });

    let split = null;
    if (verdict === 'partial_refund') {
      const settings = await getSettings();
      try {
        split = partialRefundSplit(booking, req.body.refund_amount, settings.service_fee_percent);
      } catch (err) {
        if (err instanceof RuleError) return res.status(err.status).json({ error: err.message, code: err.code });
        throw err;
      }
    }

    const { data: dispute } = await supabaseAdmin
      .from('disputes').select('id, status').eq('booking_id', bookingId)
      .order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (dispute && dispute.status === 'resolved') {
      return res.status(400).json({ error: 'Dispute already resolved.' });
    }

    // Claim the booking first: only a still-disputed booking can be settled.
    const newStatus = verdict === 'refund_client' ? BOOKING_STATUS.REFUNDED : BOOKING_STATUS.COMPLETED;
    const { data: claimed } = await supabaseAdmin
      .from('bookings')
      .update({
        status: newStatus,
        updated_at: new Date().toISOString(),
        ...(newStatus === BOOKING_STATUS.COMPLETED && { completed_at: new Date().toISOString() }),
      })
      .eq('id', bookingId).eq('status', BOOKING_STATUS.DISPUTED)
      .select('id').maybeSingle();
    if (!claimed) {
      return res.status(409).json({ error: `This booking is ${booking.status}, not disputed.` });
    }

    const action = { refund_client: PAYMENT_ACTION.RELEASE, pay_provider: PAYMENT_ACTION.CAPTURE, partial_refund: PAYMENT_ACTION.PARTIAL }[verdict];
    let money;
    try {
      money = await settle(booking, action, { partial: split, note: `Dispute refund for Booking #${bookingId}` });
    } catch (err) {
      await supabaseAdmin.from('bookings').update({ status: BOOKING_STATUS.DISPUTED }).eq('id', bookingId);
      if (err instanceof PaymentNotAvailableError) return res.status(503).json({ error: err.message, code: err.code });
      throw err;
    }

    // Legacy wallet bookings: the provider's share goes to their wallet.
    if (heldInApp(booking) && verdict !== 'refund_client') {
      const { data: providerWallet } = await supabaseAdmin
        .from('wallets').select('*').eq('user_id', booking.provider_id).maybeSingle();
      if (providerWallet) {
        const settings = await getSettings();
        const base = split ? split.captured_service_price : Number(booking.total_price);
        const earnings = roundTetri(base * (1 - settings.provider_commission_percent / 100));
        await supabaseAdmin.from('wallets')
          .update({ balance: roundTetri(parseFloat(providerWallet.balance) + earnings) }).eq('id', providerWallet.id);
        await supabaseAdmin.from('transactions').insert({
          wallet_id: providerWallet.id, type: 'earning', amount: earnings,
          status: 'success', description: `Dispute payout for Booking #${bookingId}`,
        });
      }
    }

    await chatRoutes.insertSystemStatusMessage(bookingId, newStatus);

    if (dispute) {
      const resolution = {
        status: 'resolved',
        admin_verdict: verdict,
        resolution: verdict,
        refund_amount: money.refunded_amount,
        admin_note: note,
        resolved_at: new Date().toISOString(),
        resolved_by: req.user?.id || null,
      };
      const { error } = await supabaseAdmin.from('disputes').update(resolution).eq('id', dispute.id);
      // Schema before 20261205: keep the essentials.
      if (error) {
        await supabaseAdmin.from('disputes').update({ status: 'resolved', admin_verdict: verdict }).eq('id', dispute.id);
      }
    }

    const gel = (n) => `${Number(n || 0).toFixed(2)} GEL`;
    const clientMsg = {
      refund_client: 'We decided in your favour. You get the full amount back, service fee included.',
      pay_provider: 'We reviewed both sides and decided the booking goes ahead. The provider is paid.',
      partial_refund: `We decided on a partial refund: ${gel(money.refunded_amount)} comes back to you.`,
    }[verdict];
    const providerMsg = {
      refund_client: 'We reviewed both sides and refunded the customer in full. There is no payout for this booking.',
      pay_provider: 'We decided in your favour. You are paid as normal.',
      partial_refund: `We decided on a partial refund. Your payout is based on ${gel(split?.captured_service_price)}.`,
    }[verdict];
    await supabaseAdmin.from('notifications').insert([
      { user_id: booking.client_id, title: 'Dispute decided', message: clientMsg, type: 'dispute_resolved', reference_id: bookingId, is_read: false },
      { user_id: booking.provider_id, title: 'Dispute decided', message: providerMsg, type: 'dispute_resolved', reference_id: bookingId, is_read: false },
    ]);

    res.json({ message: `Dispute resolved: ${verdict}`, booking_id: bookingId, status: newStatus, ...money, split });
  } catch (error) {
    console.error('Dispute resolve error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// PUT /admin/reports/:id/resolve
router.put('/reports/:id/resolve', async (req, res) => {
  const { id } = req.params;

  try {
    const { data, error } = await supabaseAdmin
      .from('user_reports')
      .update({ status: 'resolved' })
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;
    res.json({ report: data });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /admin/category-requests - View all pending requests
router.get('/category-requests', async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('requested_categories')
      .select('*, profiles(full_name, email)')
      .eq('status', 'pending') // Only show pending
      .order('created_at', { ascending: false });

    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// POST /admin/category-requests/:id/approve - Approve & Create
router.post('/category-requests/:id/approve', async (req, res) => {
  const { id } = req.params;
  const { name, parent_id } = req.body; // Admin can rename it or assign a parent

  try {
    // 1. Create the actual category
    const { data: newCat, error: createError } = await supabaseAdmin
      .from('service_categories')
      .insert({
        name: name,
        is_standalone: false, // Default to standard, admin can edit later
        parent_category_id: parent_id || null
      })
      .select()
      .single();

    if (createError) throw createError;

    // 2. Mark request as approved
    await supabaseAdmin
      .from('requested_categories')
      .update({ status: 'approved' })
      .eq('id', id);

    res.json({ message: "Category created and request approved", category: newCat });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// DELETE /admin/category-requests/:id/reject - Reject
router.delete('/category-requests/:id/reject', async (req, res) => {
  try {
    // Just mark as rejected (or delete row if you prefer)
    await supabaseAdmin
      .from('requested_categories')
      .update({ status: 'rejected' })
      .eq('id', req.params.id);
      
    res.json({ message: "Request rejected" });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// THIS MUST BE THE LAST LINE
// ── Provider verification queue (brief tasks 6 and 10) ───────────────────
// GET /admin/verifications?status=pending|review|approved|rejected|all
// One row per provider: checklist, identity result (name, document, scores).
// "review" = Didit asked for a human look at the identity check.
router.get('/verifications', async (req, res) => {
  const filter = String(req.query.status || 'pending');
  try {
    let userIds;
    if (filter === 'payout') {
      // Bank account added or changed (name mismatches first in the list).
      const { data } = await supabaseAdmin.from('payout_accounts').select('user_id').eq('status', 'pending');
      userIds = [...new Set((data || []).map((r) => r.user_id))];
    } else if (filter === 'documents') {
      // New skills proof or a renewed certificate from an approved provider.
      const { data } = await supabaseAdmin.from('provider_documents').select('user_id')
        .eq('status', 'pending').in('kind', ['skill_proof', 'criminal_record']);
      userIds = [...new Set((data || []).map((r) => r.user_id))];
    } else if (filter === 'review') {
      const { data } = await supabaseAdmin.from('identity_verifications').select('user_id').eq('status', 'review');
      userIds = [...new Set((data || []).map((r) => r.user_id))];
    } else {
      let q = supabaseAdmin.from('profiles').select('id');
      if (filter !== 'all') q = q.eq('provider_review_status', filter);
      else q = q.neq('provider_review_status', 'none');
      const { data } = await q.order('provider_submitted_at', { ascending: true }).limit(200);
      userIds = (data || []).map((r) => r.id);
    }
    if (userIds.length === 0) return res.json([]);

    const [{ data: profiles }, { data: idvs }] = await Promise.all([
      supabaseAdmin
        .from('profiles')
        .select('id, full_name, email, profile_picture_url, verified_phone, phone_verified_at, age_confirmed_at, provider_review_status, provider_review_reason, provider_submitted_at, provider_reviewed_at, created_at')
        .in('id', userIds),
      supabaseAdmin
        .from('identity_verifications')
        .select('id, user_id, status, didit_status, full_name, date_of_birth, document_type, document_number, nationality, issuing_state, document_expires_on, liveness_score, face_match_score, warnings, session_id, decided_at, created_at')
        .in('user_id', userIds)
        .order('created_at', { ascending: false }),
    ]);
    const latestIdv = {};
    (idvs || []).forEach((r) => { if (!latestIdv[r.user_id]) latestIdv[r.user_id] = r; });
    const compliance = await complianceFor(userIds);

    const now = new Date();
    const rows = await Promise.all((profiles || []).map(async (p) => {
      const checks = await getAccountChecks(p.id);
      const idv = latestIdv[p.id] || null;
      return {
        ...p,
        ...compliance[p.id],
        checks,
        email_confirmed: checks.steps.email,
        identity: idv,
        // Profile name vs name on the ID: Grace should look twice when they differ.
        name_matches_id: idv?.full_name ? namesMatch(idv.full_name, p.full_name) : null,
        working_days_waiting: p.provider_submitted_at ? workingDaysBetween(p.provider_submitted_at, now) : null,
      };
    }));
    rows.sort((a, b) => String(a.provider_submitted_at || a.created_at).localeCompare(String(b.provider_submitted_at || b.created_at)));
    res.json(rows);
  } catch (error) {
    console.error('Admin verifications error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// POST /admin/verifications/:userId/decision  { decision: approve|reject, reason }
router.post('/verifications/:userId/decision', async (req, res) => {
  const { userId } = req.params;
  const decision = req.body?.decision;
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 1000) : '';
  if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'Invalid decision.' });
  if (decision === 'reject' && reason.length < 5) {
    return res.status(400).json({ error: 'Give the provider a reason so they can fix it.' });
  }
  try {
    if (decision === 'approve') {
      const checks = await getAccountChecks(userId);
      if (!checks.steps.identity) {
        return res.status(409).json({ error: 'Approve or wait for the identity check first.', code: 'identity_not_approved' });
      }
      const missing = checks.missing_provider.filter((k) => k !== 'review');
      if (missing.length) {
        return res.status(409).json({ error: `Steps not finished: ${missing.join(', ')}.`, code: 'steps_missing', missing });
      }
      const now = new Date().toISOString();
      await supabaseAdmin.from('provider_documents')
        .update({ status: 'approved', reviewed_at: now, reviewed_by: req.user?.id || null })
        .eq('user_id', userId).eq('status', 'pending');
      await supabaseAdmin.from('payout_accounts')
        .update({ status: 'approved', reason: null, reviewed_at: now, reviewed_by: req.user?.id || null })
        .eq('user_id', userId).eq('status', 'pending');
      await releaseHeldPayouts(userId);
      await restoreCertificateListings(userId);
    }
    const { data: updated, error } = await supabaseAdmin
      .from('profiles')
      .update({
        provider_review_status: decision === 'approve' ? 'approved' : 'rejected',
        provider_review_reason: decision === 'reject' ? reason : null,
        provider_reviewed_at: new Date().toISOString(),
        provider_reviewed_by: req.user?.id || null,
      })
      .eq('id', userId)
      .select('id').maybeSingle();
    if (error) throw error;
    if (!updated) return res.status(404).json({ error: 'Provider not found.' });

    await supabaseAdmin.from('notifications').insert({
      user_id: userId,
      title: decision === 'approve' ? 'You are verified 🎉' : 'Verification needs changes',
      message: decision === 'approve'
        ? 'Your provider account is approved. You can now publish your services.'
        : `Your verification was not approved: ${reason}`,
      type: 'provider_verification',
      is_read: false,
    });
    res.json({ ok: true, status: decision === 'approve' ? 'approved' : 'rejected' });
  } catch (error) {
    console.error('Verification decision error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// POST /admin/identity/:id/decision  { decision: approve|reject }
// For identity checks Didit sent to manual review.
router.post('/identity/:id/decision', async (req, res) => {
  const decision = req.body?.decision;
  if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'Invalid decision.' });
  try {
    const { data, error } = await supabaseAdmin
      .from('identity_verifications')
      .update({ status: decision === 'approve' ? 'approved' : 'rejected', decided_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('id', req.params.id)
      .in('status', ['review', 'pending'])
      .select('id, status').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(409).json({ error: 'This identity check is already decided.' });
    res.json({ ok: true, ...data });
  } catch (error) {
    console.error('Identity decision error:', error.message);
    res.status(500).json({ error: error.message });
  }
});


// ══ Brief task 10: Grace's remaining queues ══════════════════════════════

const DOCS_BUCKET = 'provider_docs';
async function docUrl(path, seconds = 600) {
  if (!path) return null;
  const { data } = await supabaseAdmin.storage.from(DOCS_BUCKET).createSignedUrl(path, seconds);
  return data?.signedUrl || null;
}

async function notify(userId, title, message, type, referenceId = null) {
  try {
    await supabaseAdmin.from('notifications').insert({
      user_id: userId, title, message, type, reference_id: referenceId, is_read: false,
    });
  } catch (e) {
    console.warn('Admin notify failed:', e.message);
  }
}

/** Documents, payout account and agreement for the providers in a queue. */
async function complianceFor(userIds) {
  const [{ data: docs }, { data: accounts }, { data: agreements }] = await Promise.all([
    supabaseAdmin.from('provider_documents').select('*').in('user_id', userIds)
      .neq('status', 'superseded').order('created_at', { ascending: false }),
    supabaseAdmin.from('payout_accounts').select('*').in('user_id', userIds),
    supabaseAdmin.from('provider_agreements').select('id, user_id, version, full_name, id_number, signed_at')
      .in('user_id', userIds).order('version', { ascending: false }),
  ]);
  const out = {};
  for (const id of userIds) out[id] = { documents: [], payout_account: null, agreement: null };
  await Promise.all((docs || []).map(async (d) => {
    out[d.user_id]?.documents.push({ ...d, url: await docUrl(d.storage_path), storage_path: undefined });
  }));
  for (const a of accounts || []) if (out[a.user_id]) out[a.user_id].payout_account = { ...a, iban: formatIban(a.iban) };
  for (const a of agreements || []) if (out[a.user_id] && !out[a.user_id].agreement) out[a.user_id].agreement = a;
  return out;
}

// ── Documents and payout accounts (tasks 6 and 7) ────────────────────────
// POST /admin/documents/:id/decision  { decision: approve|reject, reason }
router.post('/documents/:id/decision', async (req, res) => {
  const decision = req.body?.decision;
  const reason = String(req.body?.reason || '').trim().slice(0, 500);
  if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'Invalid decision.' });
  if (decision === 'reject' && reason.length < 5) return res.status(400).json({ error: 'Give the provider a reason.' });
  try {
    const { data: doc, error } = await supabaseAdmin.from('provider_documents')
      .update({
        status: decision === 'approve' ? 'approved' : 'rejected',
        reason: decision === 'reject' ? reason : null,
        reviewed_at: new Date().toISOString(),
        reviewed_by: req.user?.id || null,
      })
      .eq('id', req.params.id).in('status', ['pending', 'approved', 'rejected'])
      .select('id, user_id, kind').maybeSingle();
    if (error) throw error;
    if (!doc) return res.status(404).json({ error: 'Document not found.' });
    let restored = 0;
    if (decision === 'approve' && doc.kind === 'criminal_record') restored = await restoreCertificateListings(doc.user_id);
    if (decision === 'reject') {
      await notify(doc.user_id, 'Document not accepted', `Please upload it again: ${reason}`, 'provider_document', doc.id);
    }
    res.json({ ok: true, restored_listings: restored });
  } catch (error) {
    console.error('Document decision error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// GET /admin/documents/:id/url — fresh link to any provider document
router.get('/documents/:id/url', async (req, res) => {
  const { data } = await supabaseAdmin.from('provider_documents').select('storage_path').eq('id', req.params.id).maybeSingle();
  if (!data) return res.status(404).json({ error: 'Document not found.' });
  res.json({ url: await docUrl(data.storage_path) });
});

// POST /admin/payout-accounts/:userId/decision  { decision, reason }
router.post('/payout-accounts/:userId/decision', async (req, res) => {
  const decision = req.body?.decision;
  const reason = String(req.body?.reason || '').trim().slice(0, 500);
  if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'Invalid decision.' });
  if (decision === 'reject' && reason.length < 5) return res.status(400).json({ error: 'Give the provider a reason.' });
  try {
    const { data: account, error } = await supabaseAdmin.from('payout_accounts')
      .update({
        status: decision === 'approve' ? 'approved' : 'rejected',
        reason: decision === 'reject' ? reason : null,
        reviewed_at: new Date().toISOString(),
        reviewed_by: req.user?.id || null,
      })
      .eq('user_id', req.params.userId)
      .select('user_id, proof_document_id').maybeSingle();
    if (error) throw error;
    if (!account) return res.status(404).json({ error: 'No payout account.' });
    if (account.proof_document_id) {
      await supabaseAdmin.from('provider_documents')
        .update({ status: decision === 'approve' ? 'approved' : 'rejected', reviewed_at: new Date().toISOString() })
        .eq('id', account.proof_document_id);
    }
    const released = decision === 'approve' ? await releaseHeldPayouts(account.user_id) : 0;
    await notify(account.user_id,
      decision === 'approve' ? 'Bank account approved' : 'Bank account not approved',
      decision === 'approve' ? 'Your payouts will be sent to this account.' : `Please check your bank details: ${reason}`,
      'payout_account');
    res.json({ ok: true, released_payouts: released });
  } catch (error) {
    console.error('Payout account decision error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// ── Listings to approve (task 9) ─────────────────────────────────────────
// GET /admin/listings?status=pending|rejected|hidden
router.get('/listings', async (req, res) => {
  const filter = ['pending', 'rejected', 'hidden'].includes(req.query.status) ? req.query.status : 'pending';
  try {
    let q = supabaseAdmin.from('services')
      .select('*, profiles:provider_id(full_name, email, profile_picture_url, provider_review_status), service_categories(name)');
    q = filter === 'pending' ? q.or('status.eq.pending,pending_changes.not.is.null') : q.eq('status', filter);
    const { data, error } = await q.order('submitted_at', { ascending: true, nullsFirst: false }).limit(200);
    if (error) throw error;
    const categoryIds = [...new Set((data || []).flatMap((s) => [s.pending_changes?.category_id].filter(Boolean)))];
    const { data: cats } = categoryIds.length
      ? await supabaseAdmin.from('service_categories').select('id, name').in('id', categoryIds)
      : { data: [] };
    const catName = new Map((cats || []).map((c) => [c.id, c.name]));
    const now = new Date();
    res.json((data || []).map((s) => ({
      ...s,
      kind: s.pending_changes ? 'edit' : s.status === 'pending' ? 'new' : s.status,
      proposed: s.pending_changes
        ? { ...s.pending_changes, ...(s.pending_changes.category_id && { category_name: catName.get(s.pending_changes.category_id) || null }) }
        : null,
      working_days_waiting: s.submitted_at ? workingDaysBetween(s.submitted_at, now) : null,
    })));
  } catch (error) {
    console.error('Admin listings error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// POST /admin/listings/:id/decision  { decision: approve|reject, reason }
router.post('/listings/:id/decision', async (req, res) => {
  const decision = req.body?.decision;
  const reason = String(req.body?.reason || '').trim().slice(0, 500);
  if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'Invalid decision.' });
  if (decision === 'reject' && reason.length < 5) return res.status(400).json({ error: 'Give the provider a reason.' });
  try {
    const { data: s } = await supabaseAdmin.from('services').select('*').eq('id', req.params.id).maybeSingle();
    if (!s) return res.status(404).json({ error: 'Listing not found.' });
    if (s.status !== 'pending' && !s.pending_changes) {
      return res.status(409).json({ error: 'Nothing is waiting for approval on this listing.' });
    }
    const update = { review_reason: decision === 'reject' ? reason : null, pending_changes: null };
    if (decision === 'approve') {
      Object.assign(update, s.pending_changes || {});
      if (s.status === 'pending') update.status = 'active';
      if (s.pending_changes && (s.pending_changes.title !== undefined || s.pending_changes.description !== undefined)) {
        try {
          Object.assign(update, await translateFields({
            title: update.title ?? s.title,
            description: update.description ?? s.description,
          }));
        } catch (e) {
          console.warn('[autoTranslate] listing approval:', e.message);
        }
      }
    } else if (s.status === 'pending') {
      update.status = 'rejected';
    }
    const { error } = await supabaseAdmin.from('services').update(update).eq('id', s.id);
    if (error) throw error;
    const wasEdit = Boolean(s.pending_changes);
    await notify(s.provider_id,
      decision === 'approve' ? (wasEdit ? 'Changes approved' : 'Listing approved 🎉') : (wasEdit ? 'Changes not approved' : 'Listing not approved'),
      decision === 'approve'
        ? `"${update.title || s.title}" is now live${wasEdit ? ' with your changes' : ''}.`
        : `"${s.title}": ${reason}${wasEdit ? ' The previous version stays live.' : ''}`,
      'service_review', s.id);
    res.json({ ok: true });
  } catch (error) {
    console.error('Listing decision error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// ── Reports and flags (task 9) ───────────────────────────────────────────
// GET /admin/moderation?status=pending|resolved
// Reports (with the listing when one was reported) plus providers flagged by
// rating or report count.
router.get('/moderation', async (req, res) => {
  const status = req.query.status === 'resolved' ? 'resolved' : 'pending';
  try {
    const settings = await getSettings();
    const [{ data: reports, error }, { data: allPending }, { data: rated }] = await Promise.all([
      supabaseAdmin.from('user_reports')
        .select('*, reporter:reporter_id(full_name, email), reported:reported_user_id(full_name, email, profile_picture_url, provider_suspended_at), service:service_id(id, title, status, image_urls)')
        .eq('status', status).order('created_at', { ascending: status === 'pending' }).limit(300),
      supabaseAdmin.from('user_reports').select('reported_user_id').eq('status', 'pending'),
      supabaseAdmin.from('services').select('provider_id, average_rating, total_reviews').gt('total_reviews', 0),
    ]);
    if (error) throw error;

    const reportCount = {};
    (allPending || []).forEach((r) => { reportCount[r.reported_user_id] = (reportCount[r.reported_user_id] || 0) + 1; });
    const ratingAgg = {};
    (rated || []).forEach((s) => {
      const a = ratingAgg[s.provider_id] || { sum: 0, n: 0 };
      a.sum += Number(s.average_rating || 0) * Number(s.total_reviews || 0);
      a.n += Number(s.total_reviews || 0);
      ratingAgg[s.provider_id] = a;
    });
    const flagged = new Map();
    for (const [id, a] of Object.entries(ratingAgg)) {
      const avg = a.n ? a.sum / a.n : null;
      if (avg != null && avg < settings.provider_flag_max_rating) flagged.set(id, { rating: Math.round(avg * 10) / 10, reviews: a.n });
    }
    for (const [id, n] of Object.entries(reportCount)) {
      if (n >= settings.provider_flag_report_count) flagged.set(id, { ...(flagged.get(id) || {}), reports: n });
    }
    let flags = [];
    if (flagged.size) {
      const { data: profiles } = await supabaseAdmin.from('profiles')
        .select('id, full_name, email, profile_picture_url, provider_suspended_at, provider_flagged_at')
        .in('id', [...flagged.keys()]);
      flags = (profiles || []).map((p) => ({
        ...p,
        rating: flagged.get(p.id).rating ?? null,
        reviews: flagged.get(p.id).reviews ?? ratingAgg[p.id]?.n ?? 0,
        reports: reportCount[p.id] || 0,
        low_rating: flagged.get(p.id).rating != null,
        many_reports: (reportCount[p.id] || 0) >= settings.provider_flag_report_count,
      }));
    }
    res.json({
      reports: reports || [],
      flags,
      thresholds: { rating: settings.provider_flag_max_rating, reports: settings.provider_flag_report_count },
    });
  } catch (error) {
    console.error('Moderation queue error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

const REPORT_OUTCOME = { warn: 'warned', suspend: 'suspended', unsuspend: 'dismissed', remove: 'removed', dismiss: 'dismissed' };

async function setSuspended(userId, suspend) {
  await supabaseAdmin.from('profiles')
    .update({ provider_suspended_at: suspend ? new Date().toISOString() : null })
    .eq('id', userId);
  if (suspend) {
    await supabaseAdmin.from('services').update({ status: 'hidden', hidden_reason: 'suspended' })
      .eq('provider_id', userId).in('status', ['active', 'pending']);
  } else {
    await supabaseAdmin.from('services').update({ status: 'active', hidden_reason: null })
      .eq('provider_id', userId).eq('status', 'hidden').eq('hidden_reason', 'suspended');
  }
}

// POST /admin/moderation/action
// { action: warn|suspend|unsuspend|remove|dismiss, user_id?, report_id?, service_id?, note }
router.post('/moderation/action', async (req, res) => {
  const { action, report_id: reportId } = req.body || {};
  let { user_id: userId, service_id: serviceId } = req.body || {};
  const note = String(req.body?.note || '').trim().slice(0, 1000);
  if (!['warn', 'suspend', 'unsuspend', 'remove', 'dismiss'].includes(action)) {
    return res.status(400).json({ error: 'Invalid action.' });
  }
  if (['warn', 'suspend'].includes(action) && note.length < 5) {
    return res.status(400).json({ error: 'Write the message the provider will see.' });
  }
  try {
    if (reportId) {
      const { data: report } = await supabaseAdmin.from('user_reports').select('*').eq('id', reportId).maybeSingle();
      if (!report) return res.status(404).json({ error: 'Report not found.' });
      userId = userId || report.reported_user_id;
      serviceId = serviceId || report.service_id;
    }
    if (!userId && !serviceId) return res.status(400).json({ error: 'Nothing to act on.' });

    if (action === 'warn') {
      await notify(userId, 'Warning from LifeKit', note, 'moderation_warning');
    } else if (action === 'suspend') {
      await setSuspended(userId, true);
      await notify(userId, 'Account suspended', note, 'moderation_suspended');
    } else if (action === 'unsuspend') {
      await setSuspended(userId, false);
      await notify(userId, 'Account restored', 'Your provider account is active again.', 'moderation_restored');
    } else if (action === 'remove') {
      if (!serviceId) return res.status(400).json({ error: 'This report is not about a listing.' });
      const { data: s } = await supabaseAdmin.from('services')
        .update({ status: 'hidden', hidden_reason: 'removed' }).eq('id', serviceId)
        .select('provider_id, title').maybeSingle();
      if (s) await notify(s.provider_id, 'Listing removed', `"${s.title}" was removed. ${note}`.trim(), 'moderation_removed', serviceId);
    }

    if (reportId) {
      await supabaseAdmin.from('user_reports')
        .update({ status: 'resolved', action: REPORT_OUTCOME[action], resolved_at: new Date().toISOString() })
        .eq('id', reportId);
    }
    if (userId && ['warn', 'suspend', 'dismiss'].includes(action) && !reportId) {
      await supabaseAdmin.from('profiles').update({ provider_flagged_at: new Date().toISOString() }).eq('id', userId);
    }
    res.json({ ok: true });
  } catch (error) {
    console.error('Moderation action error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// ── Payment alerts (task 10) ─────────────────────────────────────────────
// Card holds expire after preauth_validity_days; anything still open on
// preauth_alert_day needs Grace before the money is lost.
router.get('/payment-alerts', async (req, res) => {
  try {
    const { preauth_alert_day: alertDay, preauth_validity_days: validity } = await getSettings();
    const cutoff = new Date(Date.now() - (alertDay - 1) * 24 * 3600 * 1000).toISOString();
    const { data, error } = await supabaseAdmin.from('bookings')
      .select('id, status, created_at, scheduled_time, total_amount, payment_method, services(title), client:profiles!client_id(full_name, email), provider:profiles!provider_id(full_name, email)')
      .eq('payment_method', 'card')
      .in('status', [BOOKING_STATUS.REQUESTED, BOOKING_STATUS.BOOKED, BOOKING_STATUS.AWAITING_CONFIRMATION, BOOKING_STATUS.DISPUTED])
      .lte('created_at', cutoff)
      .order('created_at', { ascending: true });
    if (error) throw error;
    const now = Date.now();
    res.json({
      alert_day: alertDay,
      validity_days: validity,
      bookings: (data || []).map((b) => {
        const day = Math.floor((now - new Date(b.created_at).getTime()) / (24 * 3600 * 1000)) + 1;
        return { ...b, hold_day: day, days_left: Math.max(0, validity - day + 1) };
      }),
    });
  } catch (error) {
    console.error('Payment alerts error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// ── Payouts (task 11) ────────────────────────────────────────────────────
router.get('/payouts', async (req, res) => {
  try {
    const { data: batches, error } = await supabaseAdmin.from('payout_batches')
      .select('*').order('payout_date', { ascending: false }).limit(30);
    if (error) throw error;
    const ids = (batches || []).map((b) => b.id);
    const { data: payouts } = ids.length
      ? await supabaseAdmin.from('payouts')
        .select('*, provider:profiles!provider_id(full_name, email)')
        .in('batch_id', ids).order('amount', { ascending: false })
      : { data: [] };
    const { data: held } = await supabaseAdmin.from('payouts')
      .select('id, amount, hold_reason, created_at, provider:profiles!provider_id(full_name, email)')
      .eq('status', 'held').order('created_at', { ascending: true });
    const { data: failed } = await supabaseAdmin.from('payouts')
      .select('id, batch_id, amount, holder_name, iban, bank_error, bank_status, failed_at, retry_count, provider:profiles!provider_id(full_name, email)')
      .eq('status', 'failed').order('failed_at', { ascending: false });
    const debit = tbc.debitIban();
    res.json({
      batches: (batches || []).map((b) => ({
        ...b,
        payouts: (payouts || []).filter((p) => p.batch_id === b.id).map((p) => ({ ...p, iban: p.iban ? formatIban(p.iban) : null })),
      })),
      held: held || [],
      failed: (failed || []).map((p) => ({ ...p, iban: p.iban ? formatIban(p.iban) : null })),
      // Which TBC connection payouts use (no secrets).
      bank: {
        connected: tbc.isConfigured(),
        test: tbc.isTest(),
        debit_account: debit ? `${debit.slice(0, 6)}…${debit.slice(-4)}` : null,
      },
    });
  } catch (error) {
    console.error('Admin payouts error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// POST /admin/payouts/build — run today's calculation now (also runs by cron)
router.post('/payouts/build', async (req, res) => {
  try {
    res.json(await buildDailyPayouts(new Date(), { force: true }));
  } catch (error) {
    console.error('Build payouts error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// GET /admin/payouts/:batchId/file — plan B bulk transfer file (CSV)
router.get('/payouts/:batchId/file', async (req, res) => {
  try {
    const { data: batch } = await supabaseAdmin.from('payout_batches').select('*').eq('id', req.params.batchId).maybeSingle();
    if (!batch) return res.status(404).json({ error: 'Batch not found.' });
    const { data: payouts } = await supabaseAdmin.from('payouts').select('*')
      .eq('batch_id', batch.id).eq('status', 'ready').order('amount', { ascending: false });
    const csv = bulkTransferCsv(payouts || [], () => `LifeKit payout ${batch.payout_date}`);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="lifekit-payouts-${batch.payout_date}.csv"`);
    res.send(csv);
  } catch (error) {
    console.error('Payout file error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// POST /admin/payouts/:batchId/submit — send the batch to TBC now (plan A)
router.post('/payouts/:batchId/submit', async (req, res) => {
  try {
    res.json({ ok: true, ...(await submitBatchToBank(req.params.batchId)) });
  } catch (error) {
    console.error('Submit payouts error:', error.message);
    res.status(error.status && error.status < 500 ? error.status : 502).json({ error: error.message });
  }
});

// POST /admin/payouts/check — ask TBC for the latest transfer results now
router.post('/payouts/check', async (req, res) => {
  try {
    res.json({ ok: true, ...(await checkBankPayouts()) });
  } catch (error) {
    console.error('Check payouts error:', error.message);
    res.status(502).json({ error: error.message });
  }
});

// POST /admin/payouts/payout/:payoutId/retry — send one failed payout again
router.post('/payouts/payout/:payoutId/retry', async (req, res) => {
  try {
    res.json(await retryPayout(req.params.payoutId));
  } catch (error) {
    console.error('Retry payout error:', error.message);
    res.status(error.status && error.status < 500 ? error.status : 502).json({ error: error.message });
  }
});

// POST /admin/payouts/:batchId/sent — Grace approved the upload in TBC
router.post('/payouts/:batchId/sent', async (req, res) => {
  try {
    res.json({ ok: true, ...(await markBatchSent(req.params.batchId, req.user?.id || null)) });
  } catch (error) {
    console.error('Mark payouts sent error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// ── Certificates (task 6) ────────────────────────────────────────────────
router.get('/certificates', async (req, res) => {
  try {
    const settings = await getSettings();
    const { data, error } = await supabaseAdmin.from('provider_documents')
      .select('id, user_id, status, issued_on, expires_on, reminder_sent_at, created_at, storage_path, profiles:user_id(full_name, email)')
      .eq('kind', 'criminal_record').in('status', ['pending', 'approved'])
      .order('expires_on', { ascending: true });
    if (error) throw error;
    const now = new Date();
    const rows = await Promise.all((data || []).map(async (d) => ({
      ...d,
      storage_path: undefined,
      url: await docUrl(d.storage_path),
      state: certificateState(d.expires_on, now, settings),
    })));
    res.json(rows);
  } catch (error) {
    console.error('Admin certificates error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// ── Signed agreements (task 8) ───────────────────────────────────────────
router.get('/agreements', async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin.from('provider_agreements')
      .select('id, user_id, version, full_name, id_number, signed_at, profiles:user_id(email)')
      .order('signed_at', { ascending: false }).limit(1000);
    if (error) throw error;
    res.json(data || []);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/agreements/:id/pdf', async (req, res) => {
  const { data } = await supabaseAdmin.from('provider_agreements').select('pdf_path').eq('id', req.params.id).maybeSingle();
  if (!data?.pdf_path) return res.status(404).json({ error: 'Agreement not found.' });
  res.json({ url: await docUrl(data.pdf_path) });
});

// POST /admin/agreements/export — every signed PDF in one ZIP (for Flitt).
// The ZIP is stored in the private bucket and returned as a signed link, so
// its size isn't limited by the serverless response cap.
router.post('/agreements/export', async (req, res) => {
  try {
    const JSZip = require('jszip');
    const { data: rows, error } = await supabaseAdmin.from('provider_agreements')
      .select('full_name, version, signed_at, pdf_path').not('pdf_path', 'is', null).order('signed_at', { ascending: true });
    if (error) throw error;
    if (!rows?.length) return res.status(404).json({ error: 'No signed agreements yet.' });
    const zip = new JSZip();
    const used = new Set();
    for (const r of rows) {
      const { data: blob, error: dErr } = await supabaseAdmin.storage.from(DOCS_BUCKET).download(r.pdf_path);
      if (dErr || !blob) continue;
      let name = `${String(r.full_name).replace(/[^\p{L}\p{N} _-]/gu, '').trim().replace(/\s+/g, '_')}_v${r.version}_${String(r.signed_at).slice(0, 10)}`;
      while (used.has(name)) name += '_';
      used.add(name);
      zip.file(`${name}.pdf`, Buffer.from(await blob.arrayBuffer()));
    }
    const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const path = `exports/agreements_${new Date().toISOString().replace(/[:.]/g, '-')}.zip`;
    const { error: upErr } = await supabaseAdmin.storage.from(DOCS_BUCKET)
      .upload(path, buffer, { contentType: 'application/zip', upsert: false });
    if (upErr) throw upErr;
    res.json({ url: await docUrl(path, 900), count: used.size });
  } catch (error) {
    console.error('Agreements export error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
