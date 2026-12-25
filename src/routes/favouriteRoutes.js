// Favourite providers (brief step 7). Each call only touches the signed-in
// user's own rows (user_id = req.user.id), so supabaseAdmin is safe here.
const express = require('express');
const router = express.Router();
const { supabaseAdmin } = require('../config/supabase');
const authenticateToken = require('../middleware/authMiddleware');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.use(authenticateToken);

// GET /favourites → { favourites: [{ provider_id, full_name, profile_picture_url, saved_at }] }
router.get('/', async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('favourite_providers')
    .select('provider_id, created_at, profiles:provider_id (full_name, profile_picture_url, status)')
    .eq('user_id', req.user.id)
    .order('created_at', { ascending: false })
    .limit(200);
  if (error) return res.status(500).json({ error: 'Could not load favourites', code: 'favourites_failed' });
  const favourites = (data || [])
    .filter((r) => r.profiles && r.profiles.status !== 'deleted')
    .map((r) => ({
      provider_id: r.provider_id,
      full_name: r.profiles.full_name || '',
      profile_picture_url: r.profiles.profile_picture_url || null,
      saved_at: r.created_at,
    }));
  return res.json({ favourites });
});

// PUT /favourites/:providerId → save (idempotent)
router.put('/:providerId', async (req, res) => {
  const { providerId } = req.params;
  if (!UUID.test(providerId)) return res.status(400).json({ error: 'Invalid provider', code: 'invalid_provider' });
  if (providerId === req.user.id) return res.status(400).json({ error: 'You cannot favourite yourself', code: 'self_favourite' });
  const { data: p } = await supabaseAdmin.from('profiles').select('id, status').eq('id', providerId).maybeSingle();
  if (!p || p.status === 'deleted') return res.status(404).json({ error: 'Provider not found', code: 'provider_not_found' });
  const { error } = await supabaseAdmin
    .from('favourite_providers')
    .upsert({ user_id: req.user.id, provider_id: providerId }, { onConflict: 'user_id,provider_id', ignoreDuplicates: true });
  if (error) return res.status(500).json({ error: 'Could not save favourite', code: 'favourite_failed' });
  return res.json({ favourite: true });
});

// DELETE /favourites/:providerId → remove (idempotent)
router.delete('/:providerId', async (req, res) => {
  const { providerId } = req.params;
  if (!UUID.test(providerId)) return res.status(400).json({ error: 'Invalid provider', code: 'invalid_provider' });
  const { error } = await supabaseAdmin
    .from('favourite_providers').delete().eq('user_id', req.user.id).eq('provider_id', providerId);
  if (error) return res.status(500).json({ error: 'Could not remove favourite', code: 'favourite_failed' });
  return res.json({ favourite: false });
});

module.exports = router;
