// src/services/disputePhotos.js
//
// Dispute photos can show homes, faces and documents, so they live in the
// private bucket (same one as provider documents) and are only handed out as
// short-lived signed links. The row stores the bare storage path; photos sent
// before this change are public lifekit_images URLs and are passed through.
const { supabaseAdmin } = require('../config/supabase');

const PRIVATE_BUCKET = 'provider_docs';
const VIEW_TTL_SECONDS = 60 * 60;

// User ids are UUIDs; anything else is refused before it reaches a RegExp.
const SAFE_ID = /^[A-Za-z0-9-]+$/;

/** What to store for a photo the user sent, or null if it isn't theirs. */
function toStoredPhoto(value, userId) {
  if (typeof value !== 'string' || !SAFE_ID.test(String(userId || ''))) return null;
  const own = `disputes/${userId}/`;
  const pathRe = new RegExp(`(?:^|/)(${own}[A-Za-z0-9_-][A-Za-z0-9._-]*)(?:[?#]|$)`);
  // Private upload: bare path, or the signed link the upload returned.
  if (value.startsWith(own) || value.includes(`/object/sign/${PRIVATE_BUCKET}/`)) {
    const m = value.match(pathRe);
    return m ? m[1] : null;
  }
  // Older app builds uploaded to the public bucket: keep that URL as it is.
  if (/^https:\/\//.test(value) && value.includes(`/${own}`)) return value;
  return null;
}

function cleanDisputePhotos(photos, userId) {
  if (!Array.isArray(photos)) return [];
  return photos.map((p) => toStoredPhoto(p, userId)).filter(Boolean).slice(0, 6);
}

/** Stored photos → links the viewer can open (private ones signed). */
async function signPhotos(photos, ttl = VIEW_TTL_SECONDS) {
  const list = Array.isArray(photos) ? photos : [];
  const paths = list.filter((p) => typeof p === 'string' && !/^https?:\/\//.test(p));
  if (!paths.length) return list;
  const { data } = await supabaseAdmin.storage.from(PRIVATE_BUCKET).createSignedUrls(paths, ttl);
  const signed = new Map((data || []).map((d) => [d.path, d.signedUrl]));
  return list.map((p) => (paths.includes(p) ? signed.get(p) || null : p)).filter(Boolean);
}

/** Copy of a dispute row with both sides' photos signed. */
async function withSignedPhotos(dispute) {
  if (!dispute) return dispute;
  const [photos, providerPhotos] = await Promise.all([
    signPhotos(dispute.photos),
    signPhotos(dispute.provider_photos),
  ]);
  return { ...dispute, photos, provider_photos: providerPhotos };
}

module.exports = { PRIVATE_BUCKET, VIEW_TTL_SECONDS, toStoredPhoto, cleanDisputePhotos, signPhotos, withSignedPhotos };
