require('dotenv').config();
const express = require('express');
const cors = require('cors'); // Make sure this is installed
const helmet = require('helmet');
const { globalLimiter, authLimiter, formLimiter, aiLimiter } = require('./src/middleware/rateLimits');

// Import route modules
const authRoutes = require('./src/routes/authRoutes');
const userRoutes = require('./src/routes/userRoutes');
const serviceRoutes = require('./src/routes/serviceRoutes');
const homeRoutes = require('./src/routes/homeRoutes');
const placeRoutes = require('./src/routes/placeRoutes'); 
const storageRoutes = require('./src/routes/storageRoutes');
const bookingRoutes = require('./src/routes/bookingRoutes'); 
const walletRoutes = require('./src/routes/walletRoutes');
const adminRoutes = require('./src/routes/adminRoutes'); // Don't forget this!
const supportRoutes = require('./src/routes/supportRoutes');
const { supabase } = require('./src/config/supabase'); 
const eventRoutes = require('./src/routes/eventRoutes');
const feedRoutes = require('./src/routes/feedRoutes');
const chatRoutes = require('./src/routes/chatRoutes'); 
const upgradeRoutes = require('./src/routes/upgradeRoutes');

const reviewRoutes = require('./src/routes/reviewRoutes');
const favouriteRoutes = require('./src/routes/favouriteRoutes');
const aiRoutes = require('./src/routes/aiRoutes');
const kycRoutes = require('./src/routes/kycRoutes');
const accountRoutes = require('./src/routes/accountRoutes');
const providerComplianceRoutes = require('./src/routes/providerComplianceRoutes');
const swapRoutes = require('./src/routes/swapRoutes');
const cronRoutes = require('./src/routes/cronRoutes');
const pushRoutes = require('./src/routes/pushRoutes');
const waitlistRoutes = require('./src/routes/waitlistRoutes');
const publicRoutes = require('./src/routes/publicRoutes');
const paymentDetailsRoutes = require('./src/routes/paymentDetailsRoutes');
const settingsRoutes = require('./src/routes/settingsRoutes');
const planRoutes = require('./src/routes/planRoutes');
// ...


const paymentRoutes = require('./src/routes/paymentRoutes');

const app = express();
// Behind Vercel's proxy: use X-Forwarded-For for the client IP (rate limits).
app.set('trust proxy', 1);
app.use(helmet());

// --- IMPORTANT: CORS CONFIGURATION ---
const allowedOrigins = [
  'https://lifekithub.com',
  'https://www.lifekithub.com',
  'https://admin.lifekithub.com',
  'http://localhost:5173',
  'http://localhost:5174'
];

// Flitt sends the customer's browser back here with a cross-site form POST, whose
// Origin (pay.flitt.com, a bank's 3-D Secure page or "null") can't be listed below.
// It is a static page that reads no account data, so it goes before the CORS check.
app.all('/payments/flitt/return', express.urlencoded({ extended: false }), paymentRoutes.returnPage);

app.use(cors({
  origin: function (origin, callback) {
    // Allow requests with no origin (like Mobile apps and cURL)
    if (!origin) return callback(null, true);
    if (allowedOrigins.indexOf(origin) === -1) {
      var msg = 'The CORS policy for this site does not allow access from the specified Origin.';
      return callback(new Error(msg), false);
    }
    return callback(null, true);
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Accept-Language']
}));

// Stripe webhook needs the raw body for signature checks — before express.json().
app.post('/wallet/stripe-webhook', express.raw({ type: 'application/json' }), walletRoutes.stripeWebhook);

// Middleware for JSON
app.use(express.json());
app.use(globalLimiter);

// --- Simple Test & Health Check Routes ---
// Tiny, no-database check: the keep-warm job pings it so the function
// doesn't fall asleep (cold starts cost 2-4 s on the free plan).
app.get('/health', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, region: process.env.VERCEL_REGION || null });
});

app.get('/', (req, res) => {
  res.status(200).send('Lifekit Backend server is running!');
});

// --- Use Route Modules ---
app.use('/auth', authLimiter, authRoutes);
app.use('/users', userRoutes);
app.use('/services', serviceRoutes);
app.use('/home', homeRoutes);
app.use('/places', placeRoutes); 
app.use('/bookings', bookingRoutes);
app.use('/kyc', kycRoutes);
app.use('/account', accountRoutes);
app.use('/provider', providerComplianceRoutes); // documents, agreement, payout account, statement
app.use('/storage', storageRoutes);
app.use('/wallet', walletRoutes);
app.use('/admin/growth', require('./src/routes/adminGrowthRoutes')); // recruiting + monitoring (PostHog + leads), before /admin
app.use('/admin', adminRoutes); // <--- Ensure Admin routes are registered
app.use('/support', supportRoutes);
app.use('/events', eventRoutes);
app.use('/feeds', feedRoutes);
// Plans bought through Apple / Google.
app.use('/store', require('./src/routes/storeRoutes'));
app.use('/chats', chatRoutes); 
app.use('/enquiries', require('./src/routes/enquiryRoutes')); // "Ask a question" before booking (contact details hidden)
app.use('/reviews', reviewRoutes);
app.use('/favourites', favouriteRoutes); // saved providers (brief step 7)
app.use('/upgrades', upgradeRoutes);
app.use('/ai', aiLimiter, aiRoutes);
app.use('/swap-requests', swapRoutes);
app.use('/cron', cronRoutes);
app.use('/push', pushRoutes);
app.use('/waitlist', formLimiter, waitlistRoutes); // website waitlist + its optional questionnaire
app.use('/website', formLimiter, require('./src/routes/websiteRoutes')); // website forms: provider interest, contact, service/city requests
app.use('/public', publicRoutes); // crawlable services directory (proxied by the website)
app.use('/payment-details', paymentDetailsRoutes); // how providers accept direct payment
app.use('/payments', paymentRoutes); // Flitt card payments: callback, return page, checkout status
app.use('/settings', settingsRoutes); // business numbers, changeable without a release
app.use('/plans', planRoutes); // public plan catalog (app + website)


// --- SERVER STARTUP (Modified for Vercel) ---

// Only run in development. Vercel handles startup automatically via the exported 'app'.
// Use http.createServer directly so the server reference is kept in scope and the
// event loop stays alive (Express 5 app.listen() returns a Promise and can exit early).
if (process.env.NODE_ENV !== 'production') {
  const http = require('http');
  const PORT = parseInt(process.env.PORT, 10) || 3000;
  const server = http.createServer(app);
  server.listen(PORT, () => {
    console.log(`Server running locally on port ${PORT}`);
    console.log(`Supabase URL: ${process.env.SUPABASE_URL}`);
  });
  server.on('error', (err) => {
    console.error('Server error:', err.message);
  });
}

// Export the app for Vercel (Serverless function entry point)
module.exports = app;
