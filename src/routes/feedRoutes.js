const express = require('express');
const router = express.Router();
const { supabase, supabaseAdmin } = require('../config/supabase');
const authenticateAdmin = require('../middleware/adminMiddleware');
const authenticateToken = require('../middleware/authMiddleware');
const { isBlockedBetween, BLOCKED } = require('../services/blocks'); // Ensure this is imported

const { getSettings } = require('../config/settings');
const { groupCreateLimit, newcomerTier, PLAN_HIDDEN, withNewcomerPlan } = require('../config/plans');
const { enforceGroups } = require('../services/planEnforcement');
const { notifyUser } = require('../services/notificationService');

/**
 * Private groups are members-only: a non-member sees the name and picture,
 * nothing inside. Returns { group, member } or sends 403/404 and returns null.
 */
async function requireGroupAccess(res, groupId, userId) {
  const { data: group } = await supabaseAdmin.from('groups')
    .select('id, is_private, anyone_can_post, creator_id').eq('id', groupId).maybeSingle();
  if (!group) {
    res.status(404).json({ error: 'Group not found.', code: 'not_found' });
    return null;
  }
  const { data: member } = await supabaseAdmin.from('group_members')
    .select('is_admin').eq('group_id', groupId).eq('user_id', userId).maybeSingle();
  if (group.is_private && !member) {
    res.status(403).json({ error: 'This group is private. Ask to join and an admin will approve you.', code: 'private_group' });
    return null;
  }
  return { group, member };
}

/** The group a group post belongs to, for the access check. */
async function groupIdOfPost(postId) {
  const { data } = await supabaseAdmin.from('group_posts').select('group_id').eq('id', postId).maybeSingle();
  return data?.group_id || null;
}

/** Admins of a group (who approve join requests). */
async function groupAdminIds(groupId) {
  const { data } = await supabaseAdmin.from('group_members')
    .select('user_id').eq('group_id', groupId).eq('is_admin', true);
  return (data || []).map(r => r.user_id);
}

/**
 * Group creation limit (plans brief): joining is unlimited on every plan;
 * LifeKit Free may create settings.free_groups_created groups, Plus unlimited.
 */
const getCommunityLimitContext = async (userId) => {
  const { data: profile, error: profileError } = await supabaseAdmin
    .from('profiles')
    .select('subscription_tier, subscription_expiry, trial_end_date')
    .eq('id', userId)
    .maybeSingle();

  if (profileError) throw profileError;

  const communityLimit = groupCreateLimit(await withNewcomerPlan(supabaseAdmin, profile, userId), await getSettings());

  const { count: currentCommunityCount, error: countError } = await supabaseAdmin
    .from('groups')
    .select('id', { count: 'exact', head: true })
    .eq('creator_id', userId);

  if (countError) throw countError;

  return {
    communityLimit,
    currentCommunityCount: currentCommunityCount || 0,
    subscriptionTier: newcomerTier(profile),
  };
};

// 1. GET /feeds/posts (Auth - includes like meta for current user)
// Optional paging: ?limit=20&offset=40. Ranking (trending first) is applied
// to a window of the most recent posts, then the requested page is sliced
// from that ranked list. Without ?limit the whole ranked window is returned.
const FEED_WINDOW = 500;
const POST_TAGS = ['general', 'skill_offer', 'service', 'looking_for', 'tip', 'swap'];

router.get('/posts', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  const limit = req.query.limit ? Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20)) : null;
  const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
  // Topic chips in the app (Skill offer, Tips, Swap, ...) filter by post tag.
  const tag = POST_TAGS.includes(req.query.tag) ? req.query.tag : null;
  try {
    let query = supabaseAdmin
      .from('posts')
      .select(`
        *,
        profiles(full_name, username, profile_picture_url),
        post_likes (user_id)
      `)
      .order('created_at', { ascending: false })
      .limit(FEED_WINDOW);
    if (tag) query = query.eq('tag', tag);
    const { data, error } = await query;

    if (error) throw error;

    // Hide posts between users where either side blocked the other.
    // Fail open: if user_blocks isn't migrated yet the feed still loads.
    const hidden = new Set();
    try {
      const { data: blocks, error: blocksError } = await supabaseAdmin
        .from('user_blocks')
        .select('blocker_id, blocked_id')
        .or(`blocker_id.eq.${userId},blocked_id.eq.${userId}`);
      if (!blocksError) {
        (blocks || []).forEach((b) => hidden.add(b.blocker_id === userId ? b.blocked_id : b.blocker_id));
      }
    } catch (_) {}

    const now = Date.now();
    const oneDayMs = 24 * 60 * 60 * 1000;

    const enriched = (data || []).filter((p) => !hidden.has(p.user_id)).map((p) => {
      const createdAtMs = p.created_at ? new Date(p.created_at).getTime() : 0;
      const ageMs = Math.max(0, now - createdAtMs);
      const isRecent = ageMs <= oneDayMs;
      const likes = Number(p.likes_count || 0);
      const comments = Number(p.comments_count || 0);
      const ageHours = Math.max(0, ageMs / (60 * 60 * 1000));
      const freshnessBoost = Math.max(0, 24 - ageHours) * 0.1;
      const trendingScore = isRecent
        ? (comments * 3) + (likes * 2) + freshnessBoost
        : -1;

      return {
        ...p,
        _is_recent_trending: isRecent,
        _trending_score: trendingScore
      };
    });

    enriched.sort((a, b) => {
      if (a._is_recent_trending && b._is_recent_trending) {
        if (b._trending_score !== a._trending_score) {
          return b._trending_score - a._trending_score;
        }
        return new Date(b.created_at) - new Date(a.created_at);
      }

      if (a._is_recent_trending && !b._is_recent_trending) return -1;
      if (!a._is_recent_trending && b._is_recent_trending) return 1;

      return new Date(b.created_at) - new Date(a.created_at);
    });

    // Which of these posts the viewer has bookmarked (one query).
    const savedIds = new Set();
    try {
      const { data: saved } = await supabaseAdmin
        .from('saved_posts').select('post_id').eq('user_id', userId);
      (saved || []).forEach((r) => savedIds.add(r.post_id));
    } catch (_) {}

    const formatted = enriched.map((p) => ({
      ...p,
      is_liked_by_me: Array.isArray(p.post_likes)
        ? p.post_likes.some((l) => l.user_id === userId)
        : false,
      is_saved_by_me: savedIds.has(p.id),
      _is_recent_trending: undefined,
      _trending_score: undefined
    }));

    res.json(limit ? formatted.slice(offset, offset + limit) : formatted);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/posts/share-service/:serviceId', authenticateToken, async (req, res) => {
  const { serviceId } = req.params;
  const userId = req.user.id;

  try {
    const { data: service, error: serviceError } = await supabaseAdmin
      .from('services')
      .select('id, title, description, image_urls, price, currency, provider_id')
      .eq('id', serviceId)
      .eq('provider_id', userId)
      .single();

    if (serviceError || !service) {
      return res.status(404).json({ error: 'Service not found for this provider.' });
    }

    const firstImage = Array.isArray(service.image_urls) && service.image_urls.length > 0
      ? service.image_urls[0]
      : null;

    const currencySymbol = service.currency === 'NGN' ? '₦' : '$';
    const description = (service.description || '').toString().trim();
    // Use description directly — the feed card will render Book/Swap CTAs
    const content = description || 'Check out this service on LifeKit.';

    const { data: post, error: postError } = await supabaseAdmin
      .from('posts')
      .insert({
        title: `${service.title} • ${currencySymbol}${service.price ?? 0}`,
        content,
        image_url: firstImage,
        image_urls: Array.isArray(service.image_urls) ? service.image_urls.slice(0, 3) : [],
        user_id: userId,
        service_id: service.id,
        tag: 'service',
        likes_count: 0,
        comments_count: 0
      })
      .select(`*, profiles(full_name, username, profile_picture_url)`)
      .single();

    if (postError) throw postError;
    res.status(201).json({ ...post, is_liked_by_me: false });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 2. GET /feeds/events (Public - For Mobile App)
router.get('/events', async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('events')
      .select('*')
      .eq('is_active', true)
      // Past events are hidden; today's events stay until the day ends (UTC).
      .gte('event_date', new Date(new Date().setUTCHours(0, 0, 0, 0)).toISOString())
      .order('event_date', { ascending: true });

    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 2b. GET /feeds/events/:id/meta  (likes + comments summary for one event)
router.get('/events/:id/meta', authenticateToken, async (req, res) => {
  const eventId = req.params.id;
  const userId = req.user.id;
  try {
    // Likes and the full discussion in parallel, in one response: the app
    // used to wait for this call and then make a second one for comments.
    // Admin client: these tables have row security with no public policies.
    const [likesRes, commentsRes] = await Promise.all([
      supabaseAdmin.from('event_likes').select('user_id').eq('event_id', eventId),
      supabaseAdmin
        .from('event_comments')
        .select('*, profiles(full_name, profile_picture_url)')
        .eq('event_id', eventId)
        .order('created_at', { ascending: true }),
    ]);
    const { data: likesData, error: likesError } = likesRes;
    if (likesError) throw likesError;

    const likesCount = Array.isArray(likesData) ? likesData.length : 0;
    const isLikedByMe = Array.isArray(likesData)
      ? likesData.some(l => l.user_id === userId)
      : false;

    const { data: commentsData, error: commentsError } = commentsRes;
    if (commentsError) throw commentsError;

    const commentsCount = Array.isArray(commentsData) ? commentsData.length : 0;

    res.json({
      likes_count: likesCount,
      comments_count: commentsCount,
      is_liked_by_me: isLikedByMe,
      comments: commentsData || [],
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// --- ADMIN ACTIONS ---

// 3. POST /feeds/posts — any authenticated user can create a post
router.post('/posts', authenticateToken, async (req, res) => {
  const { title, content, image_url, image_urls, tag } = req.body;
  const userId = req.user.id;

  if (!content || !content.trim()) {
    return res.status(400).json({ error: 'content is required' });
  }

  const validTags = ['general', 'skill_offer', 'service', 'looking_for', 'tip', 'swap'];
  const safeTag = validTags.includes(tag) ? tag : 'general';

  // Normalise image arrays — accept up to 3 URLs
  const rawUrls = Array.isArray(image_urls) ? image_urls : (image_url ? [image_url] : []);
  const safeUrls = rawUrls.filter(u => typeof u === 'string' && u.startsWith('http')).slice(0, 3);

  try {
    const { data, error } = await supabaseAdmin
      .from('posts')
      .insert({
        title: title?.trim() || null,
        content: content.trim(),
        image_url: safeUrls[0] || null,
        image_urls: safeUrls.length > 0 ? safeUrls : [],
        user_id: userId,
        tag: safeTag,
        likes_count: 0,
        comments_count: 0
      })
      .select(`*, profiles(full_name, username, profile_picture_url)`)
      .single();

    if (error) throw error;
    res.status(201).json({ ...data, is_liked_by_me: false });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 4. DELETE /feeds/posts/:id — post owner OR admin
router.delete('/posts/:id', authenticateToken, async (req, res) => {
  const { id } = req.params;
  const callerId = req.user.id;

  try {
    const { data: post, error: fetchErr } = await supabaseAdmin
      .from('posts').select('user_id').eq('id', id).maybeSingle();
    if (fetchErr || !post) return res.status(404).json({ error: 'Post not found.' });

    if (post.user_id !== callerId) {
      // Platform admins may moderate any post
      const { data: caller } = await supabaseAdmin
        .from('profiles').select('role').eq('id', callerId).maybeSingle();
      if (caller?.role !== 'admin') {
        return res.status(403).json({ error: 'You can only delete your own posts.' });
      }
    }

    const { error } = await supabaseAdmin.from('posts').delete().eq('id', id);
    if (error) throw error;
    res.json({ message: 'Post deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 4b. DELETE /feeds/posts/:id/comments/:commentId — commenter can delete own comment
router.delete('/posts/:id/comments/:commentId', authenticateToken, async (req, res) => {
  const { commentId } = req.params;
  const userId = req.user.id;
  try {
    const { data: comment, error: fetchErr } = await supabaseAdmin
      .from('post_comments').select('user_id, post_id').eq('id', commentId).maybeSingle();
    if (fetchErr || !comment) return res.status(404).json({ error: 'Comment not found.' });
    if (comment.user_id !== userId) return res.status(403).json({ error: 'You can only delete your own comments.' });

    const { error } = await supabaseAdmin.from('post_comments').delete().eq('id', commentId);
    if (error) throw error;

    // Replies are deleted with their parent (FK cascade), so recount.
    const { count } = await supabaseAdmin
      .from('post_comments').select('id', { count: 'exact', head: true }).eq('post_id', comment.post_id);
    await supabaseAdmin.from('posts').update({ comments_count: count || 0 }).eq('id', comment.post_id);
    res.json({ message: 'Comment deleted.' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 5. POST /feeds/posts/:id/like - Toggle Like (Auth Required)
router.post('/posts/:id/like', authenticateToken, async (req, res) => {
  const { id } = req.params; // Post ID
  const userId = req.user.id;

  try {
    const { data: existingLike } = await supabaseAdmin 
      .from('post_likes')
      .select('id')
      .eq('post_id', id)
      .eq('user_id', userId)
      .maybeSingle();

    const want = typeof req.body?.liked === 'boolean' ? req.body.liked : !existingLike;
    if (want && !existingLike) {
      const { error: insErr } = await supabaseAdmin.from('post_likes').insert({ post_id: id, user_id: userId });
      // A duplicate from a parallel tap is fine: the post is liked either way.
      if (insErr && insErr.code !== '23505') throw insErr;
    } else if (!want && existingLike) {
      await supabaseAdmin.from('post_likes').delete().eq('id', existingLike.id);
    }
    const isLiked = want;

    const { data: likesData, error: likesError } = await supabaseAdmin
      .from('post_likes')
      .select('id')
      .eq('post_id', id);

    if (likesError) throw likesError;

    const likesCount = Array.isArray(likesData) ? likesData.length : 0;

    await supabaseAdmin
      .from('posts')
      .update({ likes_count: likesCount })
      .eq('id', id);

    res.json({
      message: 'Post like toggled',
      is_liked_by_me: isLiked,
      likes_count: likesCount,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 5b. POST /feeds/events/:id/like - Toggle Event Like (Auth Required)
router.post('/events/:id/like', authenticateToken, async (req, res) => {
  const { id } = req.params; // Event ID
  const userId = req.user.id;

  try {
    const { data: existingLike } = await supabaseAdmin
      .from('event_likes')
      .select('*')
      .eq('event_id', id)
      .eq('user_id', userId)
      .maybeSingle();

    let isLiked;

    if (existingLike) {
      await supabaseAdmin.from('event_likes').delete().eq('id', existingLike.id);
      isLiked = false;
    } else {
      await supabaseAdmin.from('event_likes').insert({ event_id: id, user_id: userId });
      isLiked = true;
    }

    const { data: likesData } = await supabaseAdmin
      .from('event_likes')
      .select('id')
      .eq('event_id', id);

    const likesCount = Array.isArray(likesData) ? likesData.length : 0;

    res.json({ message: 'Event like toggled', is_liked_by_me: isLiked, likes_count: likesCount });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 6. GET /feeds/posts/:id/comments - Get Comments
router.get('/posts/:id/comments', async (req, res) => {
  const { id } = req.params;
  try {
    const { data, error } = await supabaseAdmin 
      .from('post_comments')
      .select('*, profiles(full_name, profile_picture_url)')
      .eq('post_id', id)
      .order('created_at', { ascending: true }); // includes parent_id for replies

    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 7. POST /feeds/posts/:id/comments - Add Comment (Auth Required)
router.post('/posts/:id/comments', authenticateToken, async (req, res) => {
  const { id } = req.params;
  const content = String(req.body?.content || '').trim().slice(0, 2000);
  const userId = req.user.id;
  if (!content) return res.status(400).json({ error: 'Comment is empty.' });

  try {
    // Replies attach to a top-level comment of the same post (one level deep).
    let parentId = null;
    let parentAuthor = null;
    if (req.body?.parent_id) {
      const { data: parent } = await supabaseAdmin
        .from('post_comments').select('id, post_id, parent_id, user_id')
        .eq('id', req.body.parent_id).maybeSingle();
      if (!parent || parent.post_id !== id) {
        return res.status(400).json({ error: 'That comment no longer exists.' });
      }
      parentId = parent.parent_id || parent.id;
      parentAuthor = parent.user_id;
    }
    const { data: target } = await supabaseAdmin.from('posts').select('user_id').eq('id', id).maybeSingle();
    if (await isBlockedBetween(userId, target?.user_id) || await isBlockedBetween(userId, parentAuthor)) {
      return res.status(403).json(BLOCKED);
    }

    const { data, error } = await supabaseAdmin
      .from('post_comments')
      .insert({ post_id: id, user_id: userId, content, parent_id: parentId })
      .select('*, profiles(full_name, profile_picture_url)')
      .single();

    if (error) throw error;

    const { data: post } = await supabaseAdmin
      .from('posts')
      .select('*')
      .eq('id', id)
      .single();

    if (post) {
      const commentsCount = (post.comments_count || 0) + 1;
      await supabaseAdmin
        .from('posts')
        .update({ comments_count: commentsCount })
        .eq('id', id);

      const ownerId = post.user_id;
      const commenterName = data.profiles?.full_name || 'Someone';

      const preview = content.length > 80 ? content.substring(0, 77) + '...' : content;
      if (parentAuthor && parentAuthor !== userId && parentAuthor !== ownerId) {
        await supabaseAdmin.from('notifications').insert({
          user_id: parentAuthor,
          title: 'New Reply 💬',
          message: `${commenterName} replied: "${preview}"`,
          type: 'post_comment',
          reference_id: id,
          is_read: false
        });
      }

      if (ownerId && ownerId !== userId) {
        await supabaseAdmin.from('notifications').insert({
          user_id: ownerId,
          title: 'New Comment on Your Post 💬',
          message: `${commenterName} commented: "${preview}"`,
          type: 'post_comment',
          reference_id: id,
          is_read: false
        });
      }
    }

    res.status(201).json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 8. POST /feeds/toggle-bookmark - Toggle Saved Post (Auth Required)
router.post('/toggle-bookmark', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  const { postId } = req.body;

  if (!postId) {
    return res.status(400).json({ error: 'postId is required' });
  }

  try {
    const { data: existing } = await supabaseAdmin 
      .from('saved_posts')
      .select('id')
      .eq('post_id', postId)
      .eq('user_id', userId)
      .maybeSingle();

    const want = typeof req.body?.saved === 'boolean' ? req.body.saved : !existing;
    if (want && !existing) {
      const { error: insErr } = await supabaseAdmin.from('saved_posts').insert({ post_id: postId, user_id: userId });
      if (insErr && insErr.code !== '23505') throw insErr;
    } else if (!want && existing) {
      await supabaseAdmin.from('saved_posts').delete().eq('id', existing.id);
    }
    const isSaved = want;

    res.json({ is_saved: isSaved });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 9. GET /feeds/saved-posts - Get Saved Posts for Current User (Auth Required)
router.get('/saved-posts', authenticateToken, async (req, res) => {
  const userId = req.user.id;

  try {
    const { data, error } = await supabaseAdmin
      .from('saved_posts')
      .select(`
        id,
        created_at,
        posts (
          *,
          profiles (full_name, username, profile_picture_url),
          post_likes (user_id)
        )
      `)
      .eq('user_id', userId)
      .order('created_at', { ascending: false });

    if (error) throw error;

    const posts = Array.isArray(data)
      ? data.map((row) => row.posts).filter((p) => !!p).map((p) => ({
          ...p,
          is_liked_by_me: (p.post_likes || []).some((l) => l.user_id === userId),
          is_saved_by_me: true,
          post_likes: undefined,
        }))
      : [];

    res.json(posts);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 7b. GET /feeds/events/:id/comments - Get Event Comments
router.get('/events/:id/comments', authenticateToken, async (req, res) => {
  const { id } = req.params;
  try {
    const { data, error } = await supabaseAdmin
      .from('event_comments')
      .select('*, profiles(full_name, profile_picture_url)')
      .eq('event_id', id)
      .order('created_at', { ascending: true });

    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 7c. POST /feeds/events/:id/comments - Add Event Comment (Auth Required)
router.post('/events/:id/comments', authenticateToken, async (req, res) => {
  const { id } = req.params;
  const { content } = req.body;
  const userId = req.user.id;

  try {
    const { data, error } = await supabaseAdmin
      .from('event_comments')
      .insert({ event_id: id, user_id: userId, content })
      .select('*, profiles(full_name, profile_picture_url)')
      .single();

    if (error) throw error;

    const { data: event } = await supabaseAdmin
      .from('events')
      .select('*')
      .eq('id', id)
      .single();

    if (event) {
      const ownerId = event.user_id || event.creator_id;
      const commenterName = data.profiles?.full_name || 'Someone';

      if (ownerId && ownerId !== userId) {
        const preview = content.length > 80 ? content.substring(0, 77) + '...' : content;
        await supabaseAdmin.from('notifications').insert({
          user_id: ownerId,
          title: 'New Comment on Your Event 💬',
          message: `${commenterName} commented on "${event.title}": "${preview}"`,
          type: 'event_comment',
          reference_id: id,
          is_read: false
        });
      }
    }

    res.status(201).json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


// ==========================================
// --- GROUPS SECTION (Using supabaseAdmin) ---
// ==========================================

// Helper to filter content
const isContentSafe = (text) => {
  const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
  const phoneRegex = /(\+?\d{1,4}[\s-]?)?(\d{10,13})/g;
  const blacklist = ['whatsapp', 'call me', 'contact me', 'phone number', 'telegram', 'send money', 'zelle', 'cashapp'];

  const hasEmail = emailRegex.test(text);
  const hasPhone = phoneRegex.test(text.replace(/\s/g, ''));
  const hasBlacklisted = blacklist.some(word => text.toLowerCase().includes(word));

  return !hasEmail && !hasPhone && !hasBlacklisted;
};

// 1. GET ALL GROUPS (With member counts)
router.get('/groups', async (req, res) => {
  try {
    // supabaseAdmin bypasses RLS so the profiles join works for all callers,
    // including unauthenticated requests from the app's group discovery screen.
    const { data, error } = await supabaseAdmin
      .from('groups')
      .select(`
        *,
        members_count: group_members(count),
        creator: profiles!creator_id(subscription_tier, full_name)
      `);

    if (error) throw error;

    // Groups parked by a plan downgrade stay saved but leave discovery.
    const formattedGroups = data.filter(g => !g.hidden_reason).map(g => ({
      ...g,
      // Anyone can load this list: private groups show only name and picture.
      ...(g.is_private ? { description: null } : {}),
      members_count: g.members_count[0]?.count || 0,
      creator_tier: (g.creator?.subscription_tier || 'free').toLowerCase(),
    }));

    res.json(formattedGroups);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * PUT /groups/plan-live  { keep: [groupId, ...] }
 * After a downgrade the creator chooses which of their groups stay live
 * (up to the plan's limit); the rest stay saved but hidden.
 */
router.put('/groups/plan-live', authenticateToken, async (req, res) => {
  const userId = req.user.id;
  const keep = Array.isArray(req.body?.keep) ? req.body.keep.map(String) : null;
  if (!keep) return res.status(400).json({ error: 'keep must be a list of group ids.', code: 'invalid_keep' });
  try {
    const settings = await getSettings();
    if (!settings.paid_plans_enabled) {
      return res.status(409).json({ error: 'Plans are not active yet.', code: 'paid_plans_off' });
    }
    const { communityLimit } = await getCommunityLimitContext(userId);
    if (communityLimit !== Infinity && keep.length > communityLimit) {
      return res.status(403).json({ error: 'Plan limit reached', code: 'PLAN_LIMIT_REACHED', limit: communityLimit });
    }
    res.json(await enforceGroups(userId, { settings, keepIds: keep }));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * GET /groups/:id/invite — public preview for an invite link
 * (www.lifekithub.com/g/:id). Only what a stranger may see: name, picture,
 * member count; private groups hide their description.
 */
router.get('/groups/:id/invite', async (req, res) => {
  const id = String(req.params.id || '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(404).json({ error: 'Group not found.', code: 'not_found' });
  try {
    const { data: g, error } = await supabaseAdmin.from('groups')
      .select('id, name, description, image_url, is_private, hidden_reason').eq('id', id).maybeSingle();
    if (error) throw error;
    if (!g || g.hidden_reason) return res.status(404).json({ error: 'Group not found.', code: 'not_found' });
    const { count } = await supabaseAdmin.from('group_members')
      .select('id', { count: 'exact', head: true }).eq('group_id', id);
    res.set('Cache-Control', 'public, max-age=300');
    res.json({
      id: g.id,
      name: g.name,
      description: g.is_private ? null : g.description,
      image_url: g.image_url,
      is_private: !!g.is_private,
      member_count: count || 0,
    });
  } catch (error) {
    res.status(500).json({ error: 'Could not load the group.' });
  }
});

// GET /groups/:id (Include membership status)
router.get('/groups/:id', authenticateToken, async (req, res) => {
  const groupId = req.params.id;
  const userId = req.user.id;

  try {
    const { data: group, error } = await supabaseAdmin.from('groups').select('*').eq('id', groupId).single();
    if (error) throw error;

    const [{ data: member }, { count: memberCount }] = await Promise.all([
      supabaseAdmin.from('group_members')
        .select('*').eq('group_id', groupId).eq('user_id', userId).maybeSingle(),
      // groups has no member_count column (the app always showed 0): count.
      supabaseAdmin.from('group_members')
        .select('id', { count: 'exact', head: true }).eq('group_id', groupId),
    ]);

    // A private group shows strangers its name and picture only.
    const hideInside = group.is_private && !member;
    let requestPending = false;
    let pendingRequests = 0;
    if (!member) {
      const { data: reqRow } = await supabaseAdmin.from('group_join_requests')
        .select('status').eq('group_id', groupId).eq('user_id', userId).maybeSingle();
      requestPending = reqRow?.status === 'pending';
    } else if (member.is_admin && group.is_private) {
      const { count } = await supabaseAdmin.from('group_join_requests')
        .select('id', { count: 'exact', head: true }).eq('group_id', groupId).eq('status', 'pending');
      pendingRequests = count || 0;
    }

    res.json({
      group: {
        ...group,
        ...(hideInside ? { description: null } : {}),
        member_count: memberCount || 0,
        members_count: memberCount || 0,
      },
      isMember: !!member,
      isAdmin: member?.is_admin || false,
      requestPending,
      pendingRequests,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 2. POST /groups (Create a Group)
router.post('/groups', authenticateToken, async (req, res) => {
  const { name, description, image_url, anyone_can_post } = req.body;
  const userId = req.user.id;

  try {
    const {
      communityLimit,
      currentCommunityCount,
      subscriptionTier,
    } = await getCommunityLimitContext(userId);

    if (communityLimit !== Infinity && currentCommunityCount >= communityLimit) {
      return res.status(403).json({
        error: 'Plan limit reached',
        code: 'PLAN_LIMIT_REACHED',
        current_tier: subscriptionTier,
        limit: communityLimit,
      });
    }

    const { data: group, error } = await supabaseAdmin
      .from('groups')
      .insert({ 
        name, 
        description, 
        image_url, 
        creator_id: userId,
        anyone_can_post: anyone_can_post ?? true 
      })
      .select()
      .single();

    if (error) throw error;

    // Automatically make the creator an admin member
    await supabaseAdmin.from('group_members').insert({ 
      group_id: group.id, 
      user_id: userId, 
      is_admin: true 
    });

    res.status(201).json(group);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 3. POST /groups/:id/join (Join a Group)
router.post('/groups/:id/join', authenticateToken, async (req, res) => {
  const groupId = req.params.id;
  const userId = req.user.id;

  try {
    const { data: existingMembership } = await supabaseAdmin
      .from('group_members')
      .select('id')
      .eq('group_id', groupId)
      .eq('user_id', userId)
      .maybeSingle();

    if (existingMembership) {
      return res.status(400).json({ error: "Already a member" });
    }

    // Joining is unlimited on every plan, but a group parked by its
    // creator's downgrade takes no new members until it is live again.
    const { data: target } = await supabaseAdmin.from('groups').select('*').eq('id', groupId).maybeSingle();
    if (target?.hidden_reason === PLAN_HIDDEN) {
      return res.status(403).json({ error: 'This group is paused right now.', code: 'group_paused' });
    }
    if (!target) return res.status(404).json({ error: 'Group not found.', code: 'not_found' });

    // Private: ask the group's admins instead of joining straight away.
    if (target.is_private) {
      const { error: reqErr } = await supabaseAdmin.from('group_join_requests')
        .upsert({ group_id: groupId, user_id: userId, status: 'pending', created_at: new Date().toISOString() },
          { onConflict: 'group_id,user_id' });
      if (reqErr) {
        console.error('join request:', reqErr.message);
        return res.status(503).json({ error: 'Join requests are not available yet. Please try again later.', code: 'join_requests_unavailable' });
      }
      const { data: me } = await supabaseAdmin.from('profiles').select('full_name').eq('id', userId).maybeSingle();
      const admins = await groupAdminIds(groupId);
      await Promise.all(admins.map(adminId => notifyUser({
        userId: adminId,
        title: 'New request to join your group',
        message: `${me?.full_name || 'Someone'} asked to join "${target.name}".`,
        type: 'group_join_request',
        referenceId: groupId,
        skipEmail: true,
      }).catch(() => {})));
      return res.status(202).json({ message: 'Request sent. An admin will review it.', requested: true, code: 'join_requested' });
    }

    const { error } = await supabaseAdmin
      .from('group_members')
      .insert({ group_id: groupId, user_id: userId });

    if (error) {
        if (error.code === '23505') return res.status(400).json({ error: "Already a member" });
        throw error;
    }

    res.json({ message: "Joined successfully" });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /groups/:id/posts - Get all posts for a specific group
// GET /groups/:id/posts - Get all posts for a specific group
router.get('/groups/:id/posts', authenticateToken, async (req, res) => {
  const groupId = req.params.id;
  const userId = req.user.id;

  try {
    if (!(await requireGroupAccess(res, groupId, userId))) return;
    const { data: posts, error } = await supabaseAdmin
      .from('group_posts')
      .select(`
        *,
        profiles (full_name, profile_picture_url, username, subscription_tier),
        group_post_likes (user_id),
        parent: parent_id (
          id,
          content,
          user_id,
          profiles: user_id (full_name)
        ),
        services (
          id,
          title, 
          price, 
          image_urls, 
          provider_id,
          profiles: provider_id (full_name, profile_picture_url)
        )
      `)
      .eq('group_id', groupId)
      .order('created_at', { ascending: false });

    if (error) throw error;

    const formattedPosts = posts.map(p => ({
      ...p,
      is_liked_by_me: p.group_post_likes ? p.group_post_likes.some(l => l.user_id === userId) : false
    }));

    res.json(formattedPosts);
  } catch (error) { 
    console.error("Group posts error:", error.message);
    res.status(500).json({ error: error.message }); 
  }
});
// POST /groups/:id/posts
router.post('/groups/:id/posts', authenticateToken, async (req, res) => {
  const { content, image_url, service_id, parent_id } = req.body;
  const groupId = req.params.id;
  const userId = req.user.id;

  if (!isContentSafe(content)) {
    return res.status(400).json({ error: "Post contains restricted contact information (Email/Phone). Please keep transactions on LifeKit." });
  }

  try {
    const access = await requireGroupAccess(res, groupId, userId);
    if (!access) return;
    const { group } = access;
    if (!group.anyone_can_post) {
      const { data: member } = await supabaseAdmin.from('group_members')
        .select('is_admin').eq('group_id', groupId).eq('user_id', userId).single();
      if (!member || !member.is_admin) return res.status(403).json({ error: "Only admins can post in this group." });
    }

    const { data, error } = await supabaseAdmin.from('group_posts').insert({
      group_id: groupId, 
      user_id: userId, 
      content, 
      image_url,
      service_id: service_id || null,
      parent_id: parent_id || null
    }).select().single();

    if (error) throw error;
    res.status(201).json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /groups/:id/members - Get list of members
router.get('/groups/:id/members', authenticateToken, async (req, res) => {
  try {
    if (!(await requireGroupAccess(res, req.params.id, req.user.id))) return;
    const { data, error } = await supabaseAdmin
      .from('group_members')
      .select('*, profiles(id, full_name, profile_picture_url, username)')
      .eq('group_id', req.params.id);

    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// PUT /groups/:id - Update group profile (admin only)
router.put('/groups/:id', authenticateToken, async (req, res) => {
  const groupId = req.params.id;
  const userId = req.user.id;
  const { name, description, image_url, anyone_can_post, is_private } = req.body;

  try {
    const { data: member } = await supabaseAdmin.from('group_members')
      .select('is_admin').eq('group_id', groupId).eq('user_id', userId).maybeSingle();

    if (!member || !member.is_admin) {
      return res.status(403).json({ error: 'Only admins can update group settings.' });
    }

    const updates = {};
    if (name !== undefined) updates.name = name.trim();
    if (description !== undefined) updates.description = description.trim();
    if (image_url !== undefined) updates.image_url = image_url;
    if (anyone_can_post !== undefined) updates.anyone_can_post = anyone_can_post;
    if (is_private !== undefined) updates.is_private = is_private;

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: 'No fields to update.' });
    }

    const { data, error } = await supabaseAdmin.from('groups')
      .update(updates)
      .eq('id', groupId)
      .select()
      .single();

    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// PUT /groups/:id/settings - Update group permissions
router.put('/groups/:id/settings', authenticateToken, async (req, res) => {
  const { anyone_can_post } = req.body;
  const userId = req.user.id;

  try {
    const { data: member } = await supabaseAdmin.from('group_members')
      .select('is_admin').eq('group_id', req.params.id).eq('user_id', userId).single();

    if (!member || !member.is_admin) return res.status(403).json({ error: "Only admins can change settings" });

    const { error } = await supabaseAdmin.from('groups')
      .update({ anyone_can_post }).eq('id', req.params.id);

    if (error) throw error;
    res.json({ message: "Settings updated" });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// DELETE /groups/:id/members/:targetUserId - Kick a member
router.delete('/groups/:id/members/:targetUserId', authenticateToken, async (req, res) => {
  const { id, targetUserId } = req.params;
  const adminId = req.user.id;

  try {
    const { data: adminMember } = await supabaseAdmin.from('group_members')
      .select('is_admin').eq('group_id', id).eq('user_id', adminId).single();

    if (!adminMember || !adminMember.is_admin) return res.status(403).json({ error: "Unauthorized" });

    await supabaseAdmin.from('group_members').delete().eq('group_id', id).eq('user_id', targetUserId);
    res.json({ message: "Member removed" });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// --- GROUP POST LIKES ---
router.post('/groups/posts/:postId/like', authenticateToken, async (req, res) => {
  const { postId } = req.params;
  const userId = req.user.id;

  try {
    if (!(await requireGroupAccess(res, await groupIdOfPost(postId), userId))) return;
    const { data: existing } = await supabaseAdmin
      .from('group_post_likes').select('*').eq('post_id', postId).eq('user_id', userId).maybeSingle();

    let isLiked;
    if (existing) {
      await supabaseAdmin.from('group_post_likes').delete().eq('id', existing.id);
      isLiked = false;
    } else {
      await supabaseAdmin.from('group_post_likes').insert({ post_id: postId, user_id: userId });
      isLiked = true;
    }

    // Recount and persist likes_count on group_posts
    const { data: likesData } = await supabaseAdmin
      .from('group_post_likes').select('id').eq('post_id', postId);
    const likesCount = Array.isArray(likesData) ? likesData.length : 0;
    await supabaseAdmin.from('group_posts').update({ likes_count: likesCount }).eq('id', postId);

    res.json({ message: isLiked ? 'Liked' : 'Unliked', isLiked, likes_count: likesCount });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// DELETE /groups/posts/:postId/comments/:commentId — commenter can delete own
router.delete('/groups/posts/:postId/comments/:commentId', authenticateToken, async (req, res) => {
  const { postId, commentId } = req.params;
  const userId = req.user.id;
  try {
    const { data: comment, error: fetchErr } = await supabaseAdmin
      .from('group_comments').select('user_id').eq('id', commentId).eq('post_id', postId).maybeSingle();
    if (fetchErr || !comment) return res.status(404).json({ error: 'Comment not found.' });
    if (comment.user_id !== userId) return res.status(403).json({ error: 'You can only delete your own comments.' });

    const { error } = await supabaseAdmin.from('group_comments').delete().eq('id', commentId);
    if (error) throw error;

    // Decrement comments_count
    const { data: post } = await supabaseAdmin.from('group_posts').select('comments_count').eq('id', postId).single();
    if (post) {
      await supabaseAdmin.from('group_posts').update({ comments_count: Math.max(0, (post.comments_count || 1) - 1) }).eq('id', postId);
    }
    res.json({ message: 'Comment deleted.' });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// --- GROUP POST COMMENTS ---
router.get('/groups/posts/:postId/comments', authenticateToken, async (req, res) => {
  try {
    if (!(await requireGroupAccess(res, await groupIdOfPost(req.params.postId), req.user.id))) return;
    const { data, error } = await supabaseAdmin
      .from('group_comments')
      .select('*, profiles(full_name, profile_picture_url)')
      .eq('post_id', req.params.postId)
      .order('created_at', { ascending: true });
    if (error) throw error;
    res.json(data);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

router.post('/groups/posts/:postId/comments', authenticateToken, async (req, res) => {
  const { content } = req.body;
  if (!isContentSafe(content)) return res.status(400).json({ error: "Restricted content." });

  try {
    const userId = req.user.id;
    const postId = req.params.postId;
    if (!(await requireGroupAccess(res, await groupIdOfPost(postId), userId))) return;

    const { data, error } = await supabaseAdmin
      .from('group_comments')
      .insert({
        post_id: postId,
        user_id: userId,
        content
      })
      .select('*, profiles(full_name, profile_picture_url)')
      .single();

    if (error) throw error;

    const { data: post } = await supabaseAdmin
      .from('group_posts')
      .select('user_id, comments_count, content')
      .eq('id', postId)
      .single();

    if (post) {
      const commentsCount = (post.comments_count || 0) + 1;
      await supabaseAdmin
        .from('group_posts')
        .update({ comments_count: commentsCount })
        .eq('id', postId);

      const ownerId = post.user_id;
      const commenterName = data.profiles?.full_name || 'Someone';

      if (ownerId && ownerId !== userId) {
        const preview = content.length > 80 ? content.substring(0, 77) + '...' : content;
        await supabaseAdmin.from('notifications').insert({
          user_id: ownerId,
          title: 'New Comment in Your Group Post 💬',
          message: `${commenterName} commented: "${preview}"`,
          type: 'group_comment',
          reference_id: postId,
          is_read: false
        });
      }
    }

    res.status(201).json(data);
  } catch (error) { res.status(500).json({ error: error.message }); }
});

// ── Join requests (private groups) ─────────────────────────────────────────
async function requireGroupAdmin(res, groupId, userId) {
  const { data: m } = await supabaseAdmin.from('group_members')
    .select('is_admin').eq('group_id', groupId).eq('user_id', userId).maybeSingle();
  if (!m?.is_admin) {
    res.status(403).json({ error: 'Only group admins can do this.', code: 'not_group_admin' });
    return false;
  }
  return true;
}

// GET /groups/:id/requests - pending join requests (admins)
router.get('/groups/:id/requests', authenticateToken, async (req, res) => {
  try {
    if (!(await requireGroupAdmin(res, req.params.id, req.user.id))) return;
    const { data, error } = await supabaseAdmin.from('group_join_requests')
      .select('user_id, created_at, profiles:user_id(id, full_name, profile_picture_url, username)')
      .eq('group_id', req.params.id).eq('status', 'pending')
      .order('created_at', { ascending: true });
    if (error) throw error;
    res.json(data || []);
  } catch (error) {
    res.status(500).json({ error: 'Could not load requests.' });
  }
});

// POST /groups/:id/requests/:userId/approve | decline (admins)
router.post('/groups/:id/requests/:userId/:action', authenticateToken, async (req, res) => {
  const { id: groupId, userId: targetId, action } = req.params;
  if (!['approve', 'decline'].includes(action)) return res.status(404).json({ error: 'Not found.' });
  try {
    if (!(await requireGroupAdmin(res, groupId, req.user.id))) return;
    const { data: request } = await supabaseAdmin.from('group_join_requests')
      .select('id, status').eq('group_id', groupId).eq('user_id', targetId).maybeSingle();
    if (!request || request.status !== 'pending') {
      return res.status(404).json({ error: 'This request is no longer pending.', code: 'request_not_found' });
    }
    const { data: group } = await supabaseAdmin.from('groups').select('name').eq('id', groupId).maybeSingle();

    if (action === 'approve') {
      const { error: insErr } = await supabaseAdmin.from('group_members').insert({ group_id: groupId, user_id: targetId });
      if (insErr && insErr.code !== '23505') throw insErr;
      await supabaseAdmin.from('group_join_requests').delete().eq('id', request.id);
    } else {
      await supabaseAdmin.from('group_join_requests').update({ status: 'declined' }).eq('id', request.id);
    }

    await notifyUser({
      userId: targetId,
      title: action === 'approve' ? 'You are in!' : 'Join request declined',
      message: action === 'approve'
        ? `Your request to join "${group?.name || 'the group'}" was approved.`
        : `Your request to join "${group?.name || 'the group'}" was not approved.`,
      type: action === 'approve' ? 'group_join_approved' : 'group_join_declined',
      referenceId: groupId,
      skipEmail: true,
    }).catch(() => {});

    res.json({ message: action === 'approve' ? 'Approved.' : 'Declined.', status: action === 'approve' ? 'approved' : 'declined' });
  } catch (error) {
    res.status(500).json({ error: 'Could not update the request.' });
  }
});

// DELETE /groups/:id/request - cancel my own pending request
router.delete('/groups/:id/request', authenticateToken, async (req, res) => {
  try {
    await supabaseAdmin.from('group_join_requests').delete()
      .eq('group_id', req.params.id).eq('user_id', req.user.id).eq('status', 'pending');
    res.json({ message: 'Request cancelled.' });
  } catch (error) {
    res.status(500).json({ error: 'Could not cancel the request.' });
  }
});

// DELETE /groups/:id/leave - Leave a group
router.delete('/groups/:id/leave', authenticateToken, async (req, res) => {
  const groupId = req.params.id;
  const userId = req.user.id;

  try {
    const { data: group } = await supabaseAdmin.from('groups').select('creator_id').eq('id', groupId).single();
    if (group.creator_id === userId) {
      return res.status(400).json({ error: "Creators cannot leave their own group. Delete the group instead." });
    }

    const { error } = await supabaseAdmin
      .from('group_members')
      .delete()
      .eq('group_id', groupId)
      .eq('user_id', userId);

    if (error) throw error;
    res.json({ message: "Left group successfully" });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// PUT /feeds/groups/:id/members/:targetUserId/admin - Promote/Demote member
router.put('/groups/:id/members/:targetUserId/admin', authenticateToken, async (req, res) => {
  const { id, targetUserId } = req.params;
  const { is_admin } = req.body;
  const requesterId = req.user.id;

  try {
    const { data: requester } = await supabaseAdmin.from('group_members')
      .select('is_admin').eq('group_id', id).eq('user_id', requesterId).single();

    if (!requester || !requester.is_admin) {
      return res.status(403).json({ error: "Only admins can change roles." });
    }

    const { error } = await supabaseAdmin.from('group_members')
      .update({ is_admin })
      .eq('group_id', id)
      .eq('user_id', targetUserId);

    if (error) throw error;
    res.json({ message: "Role updated successfully" });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// DELETE /feeds/groups/:id - Delete a group (Creator only)
router.delete('/groups/:id', authenticateToken, async (req, res) => {
  const groupId = req.params.id;
  const userId = req.user.id;

  try {
    const { data: group } = await supabaseAdmin.from('groups')
      .select('creator_id').eq('id', groupId).single();

    if (!group || group.creator_id !== userId) {
      return res.status(403).json({ error: "Only the group creator can delete this group." });
    }

    const { error } = await supabaseAdmin.from('groups').delete().eq('id', groupId);
    if (error) throw error;

    res.json({ message: "Group and all associated content deleted." });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/groups/posts/:postId', authenticateToken, async (req, res) => {
  const { postId } = req.params;
  const userId = req.user.id;

  try {
    const { data: post, error: postError } = await supabaseAdmin
      .from('group_posts')
      .select('user_id, group_id, content')
      .eq('id', postId)
      .single();

    if (postError || !post) return res.status(404).json({ error: "Post not found" });

    const { data: member } = await supabaseAdmin
      .from('group_members')
      .select('is_admin')
      .eq('group_id', post.group_id)
      .eq('user_id', userId)
      .single();

    const isOwner = post.user_id === userId;
    const isAdmin = member?.is_admin || false;

    if (!isOwner && !isAdmin) {
      return res.status(403).json({ error: "Unauthorized to delete this post" });
    }

    const { error: deleteError } = await supabaseAdmin.from('group_posts').delete().eq('id', postId);
    if (deleteError) throw deleteError;

    if (isAdmin && !isOwner) {
      await supabaseAdmin.from('notifications').insert({
        user_id: post.user_id,
        title: "Post Removed ⚠️",
        message: `An admin removed your post: "${post.content.substring(0, 30)}..." for violating community rules.`,
        type: 'post_deleted'
      });
    }

    res.json({ message: "Post deleted successfully" });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// DELETE /feeds/groups/admin/:id — Platform admin force-deletes any group
router.delete('/groups/admin/:id', authenticateAdmin, async (req, res) => {
  const groupId = req.params.id;
  try {
    const { error } = await supabaseAdmin.from('groups').delete().eq('id', groupId);
    if (error) throw error;
    res.json({ message: 'Group deleted by admin.' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
