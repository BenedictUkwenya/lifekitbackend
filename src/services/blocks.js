const { supabaseAdmin } = require('../config/supabase');

/** 403 body when a block stands between two people (either direction). */
const BLOCKED = { error: 'You can’t contact this person.', code: 'blocked' };

/** Whether either person has blocked the other. */
async function isBlockedBetween(a, b) {
  if (!a || !b || a === b) return false;
  try {
    const { data } = await supabaseAdmin
      .from('user_blocks')
      .select('blocker_id')
      .or(`and(blocker_id.eq.${a},blocked_id.eq.${b}),and(blocker_id.eq.${b},blocked_id.eq.${a})`)
      .limit(1);
    return (data || []).length > 0;
  } catch {
    return false; // fail open if the table isn't there
  }
}

module.exports = { isBlockedBetween, BLOCKED };
