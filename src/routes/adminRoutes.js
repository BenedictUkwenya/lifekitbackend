const express = require('express');
const router = express.Router();
// CRITICAL: Import supabaseAdmin to bypass RLS for Admin views
const { supabaseAdmin } = require('../config/supabase'); 
const authenticateAdmin = require('../middleware/adminMiddleware');
const chatRoutes = require('./chatRoutes');
const { heldInApp } = require('../config/payments');
const { chargedAmount, roundTetri } = require('../services/pricing');
const { getSettings } = require('../config/settings');
const { PAYMENT_ACTION, RuleError, partialRefundSplit, workingDaysBetween } = require('../services/bookingRules');
const { settle, PaymentNotAvailableError } = require('../services/paymentGateway');
const { BOOKING_STATUS } = require('../config/bookingStatus');
// ADDED: subMonths and format are needed for the charts
const { startOfMonth, startOfWeek, startOfYear, subMonths, format } = require('date-fns');
const { translateText } = require('../utils/autoTranslate');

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

const COMMISSION_RATE = 0.08; // 8% commission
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
    
    // Logic: Your profit is 8% of total revenue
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
        const earned = paymentsRes.data.reduce((sum, t) => sum + Number(t.amount), 0) * COMMISSION_RATE;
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
      supabaseAdmin.from('profiles').select('*', { count: 'exact', head: true })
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
      supabaseAdmin.from('profiles').select('*', head),
      supabaseAdmin.from('services').select('*', head).eq('status', 'pending'),
      supabaseAdmin.from('bookings').select('*', head).eq('status', 'disputed'),
      supabaseAdmin.from('support_tickets').select('*', head).eq('status', 'open'),
      supabaseAdmin.from('user_reports').select('*', head).eq('status', 'pending'),
      supabaseAdmin.from('requested_categories').select('*', head).eq('status', 'pending'),
      supabaseAdmin.from('bookings').select('status, scheduled_time').eq('status', BOOKING_STATUS.BOOKED),
    ]);

    const now = new Date();
    res.json({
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
        services(title, service_categories(name), profiles:provider_id(full_name))
      `)
      .order('created_at', { ascending: false })
      .limit(Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200));

    if (error) throw error;
    const now = new Date();
    const bookings = (data || []).map((booking) => ({
      ...booking,
      is_overdue: isOverdueBooking(booking, now)
    }));

    const overdueJobs = bookings.filter((booking) => booking.is_overdue).length;
    res.json({
      bookings,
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
    if (error) throw error;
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
      .update({ status: newStatus, updated_at: new Date().toISOString() })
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
module.exports = router;
