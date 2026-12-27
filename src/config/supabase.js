// src/config/supabase.js
const { createClient } = require('@supabase/supabase-js');

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseAnonKey = process.env.SUPABASE_ANON_KEY;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_KEY; // For admin tasks

if (!supabaseUrl || !supabaseAnonKey) {
  console.error('Error: Supabase URL or Anon Key is missing in .env file.');
  process.exit(1);
}

// These clients are shared by every request, so they must never keep or renew
// one user's session.
const serverAuth = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };

// Only for Supabase Auth calls (sign-in, tokens). The public key has no table
// access (migrations/20261227_lock_down_public_access.sql): use supabaseAdmin
// for data, always with an ownership check.
const supabase = createClient(supabaseUrl, supabaseAnonKey, serverAuth);
// Use the service key for admin actions that must bypass RLS (e.g., cron jobs, admin dashboard logic)
const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey, serverAuth); 

module.exports = { supabase, supabaseAdmin };