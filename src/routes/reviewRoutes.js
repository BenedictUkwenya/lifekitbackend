const express = require('express');
const router = express.Router();
const { supabase, supabaseAdmin } = require('../config/supabase');
const authenticateToken = require('../middleware/authMiddleware');

/**
 * 1. POST /reviews - Submit a Review (bidirectional: client rates provider, provider rates client)
 */
router.post('/', authenticateToken, async (req, res) => {
  const { booking_id, service_id, reviewee_id, reviewer_role, rating, comment } = req.body;
  const reviewer_id = req.user.id;

  if (!booking_id || !reviewee_id || !reviewer_role || !rating) {
    return res.status(400).json({ error: 'booking_id, reviewee_id, reviewer_role, and rating are required.' });
  }

  const numericRating = Number(rating);
  if (!Number.isInteger(numericRating) || numericRating < 1 || numericRating > 5) {
    return res.status(400).json({ error: 'Rating must be a whole number from 1 to 5.' });
  }
  if (!['client', 'provider'].includes(reviewer_role)) {
    return res.status(400).json({ error: 'Invalid reviewer_role.' });
  }

  try {
    // Only participants of a completed booking may review, and only the
    // other party — otherwise anyone could inflate/deflate any rating.
    const { data: booking } = await supabaseAdmin
      .from('bookings')
      .select('client_id, provider_id, service_id, status, client_confirmed, provider_confirmed')
      .eq('id', booking_id)
      .maybeSingle();
    if (!booking) return res.status(404).json({ error: 'Booking not found.' });
    const expectedReviewer = reviewer_role === 'client' ? booking.client_id : booking.provider_id;
    const expectedReviewee = reviewer_role === 'client' ? booking.provider_id : booking.client_id;
    if (expectedReviewer !== reviewer_id || expectedReviewee !== reviewee_id) {
      return res.status(403).json({ error: 'You can only review the other party of your own booking.' });
    }
    const iConfirmed = reviewer_role === 'client' ? booking.client_confirmed : booking.provider_confirmed;
    if (booking.status !== 'completed' && !iConfirmed) {
      return res.status(400).json({ error: 'You can review once the booking is completed.' });
    }
    const { data: existing } = await supabaseAdmin
      .from('reviews')
      .select('id')
      .eq('booking_id', booking_id)
      .eq('reviewer_id', reviewer_id)
      .maybeSingle();
    if (existing) return res.status(409).json({ error: 'You already reviewed this booking.' });
    if (service_id && booking.service_id && service_id !== booking.service_id) {
      return res.status(400).json({ error: 'Service does not match the booking.' });
    }

    // A. Insert the Review
    const { data: review, error } = await supabaseAdmin
      .from('reviews')
      .insert({
        booking_id,
        // Reviews must reference a service; provider reviews don't send one.
        service_id: service_id || booking.service_id,
        // Keep provider_id populated for client reviews (backwards compat)
        provider_id: reviewer_role === 'client' ? reviewee_id : null,
        reviewee_id,
        reviewer_role,
        reviewer_id,
        rating: numericRating,
        comment
      })
      .select()
      .single();

    if (error) throw error;

    // B. Only update service average rating when a client rates the provider
    if (reviewer_role === 'client' && service_id) {
      const { data: allReviews } = await supabaseAdmin
        .from('reviews')
        .select('rating')
        .eq('service_id', service_id)
        .eq('reviewer_role', 'client');

      const totalReviews = allReviews.length;
      const sumRatings = allReviews.reduce((sum, r) => sum + r.rating, 0);
      const newAverage = (sumRatings / totalReviews).toFixed(1);

      await supabaseAdmin
        .from('services')
        .update({ 
          average_rating: newAverage,
          total_reviews: totalReviews 
        })
        .eq('id', service_id);
    }

    res.status(201).json({ message: 'Review submitted!', review });

  } catch (error) {
    console.error('Review Error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

/**
 * GET /reviews/provider/:providerId - Every client review of a provider,
 * across all their listings, with the real average and star breakdown.
 * (Must stay above /:serviceId.)
 */
router.get('/provider/:providerId', async (req, res) => {
  const { providerId } = req.params;
  try {
    const { data: reviews, error } = await supabaseAdmin
      .from('reviews')
      .select('*, profiles:reviewer_id(full_name, profile_picture_url), services:service_id(id, title)')
      .or(`provider_id.eq.${providerId},and(reviewee_id.eq.${providerId},reviewer_role.eq.client)`)
      .order('created_at', { ascending: false })
      .limit(200);
    if (error) throw error;

    const breakdown = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
    let sum = 0;
    const list = (reviews || []).map((r) => {
      const v = Number(r.rating);
      if (breakdown[v] !== undefined) breakdown[v] += 1;
      sum += Number.isFinite(v) ? v : 0;
      return { ...r, verified: Boolean(r.booking_id) };
    });

    res.status(200).json({
      reviews: list,
      ratings_breakdown: breakdown,
      total_reviews: list.length,
      // null, not 0, when nobody has reviewed yet: the app shows "New".
      average_rating: list.length ? Math.round((sum / list.length) * 10) / 10 : null,
    });
  } catch (error) {
    console.error('Provider reviews error:', error.message);
    res.status(500).json({ error: 'Failed to load reviews.' });
  }
});

/**
 * 2. GET /reviews/:serviceId - Get Reviews for a Service
 */
router.get('/:serviceId', async (req, res) => {
  const { serviceId } = req.params;

  try {
    const { data: reviews, error } = await supabaseAdmin
      .from('reviews')
      .select('*, profiles:reviewer_id(full_name, profile_picture_url), bookings:booking_id(status)')
      .eq('service_id', serviceId)
      .order('created_at', { ascending: false });

    if (error) throw error;

    const ratingsBreakdown = {
      5: 0,
      4: 0,
      3: 0,
      2: 0,
      1: 0
    };

    const mappedReviews = (reviews || []).map((review) => {
      const ratingValue = Number(review.rating);
      if (ratingsBreakdown[ratingValue] !== undefined) {
        ratingsBreakdown[ratingValue] += 1;
      }

      return {
        ...review,
        // Every review comes from a finished booking (POST / checks it), so a
        // review tied to a booking is a verified one, also after payout.
        verified: Boolean(review.booking_id),
        bookings: undefined
      };
    });

    res.status(200).json({
      reviews: mappedReviews,
      ratings_breakdown: ratingsBreakdown
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
