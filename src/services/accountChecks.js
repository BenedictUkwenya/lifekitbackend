// src/services/accountChecks.js
//
// Brief task 5 (customer sign-up checks) and task 6 (provider verification):
// which steps a user has done, in one place, so booking and publishing ask the
// same question.
//
//   Customer may book when:   email confirmed + phone confirmed + 18+ ticked
//   Provider may publish when: the above + identity approved + Grace approved
//
// Skills proof and the criminal record certificate apply only to some
// categories (settings), so the provider's step list is built per provider.
const { supabaseAdmin } = require('../config/supabase');
const { getSettings } = require('../config/settings');
const { documentRequirements, certificateState } = require('./compliance');

const CUSTOMER_STEPS = ['email', 'phone', 'adult'];
const PROVIDER_STEPS = ['email', 'phone', 'adult', 'identity', 'skills', 'certificate', 'agreement', 'payout', 'review'];
const OPEN_DOC = new Set(['pending', 'approved']);

/** payout account -> none | mismatch | pending | approved | rejected */
function payoutStatus(account) {
  if (!account) return 'none';
  if (account.status === 'approved' || account.status === 'rejected') return account.status;
  return account.name_matches_id === false ? 'mismatch' : 'pending';
}

/** Pure: turn raw facts into step booleans. Exported for tests. */
function evaluate({
  emailConfirmedAt, profile, identityStatus,
  requirements = { skill_proof: false, criminal_record: false },
  documents = [], agreementVersion = null, currentAgreementVersion = null,
  payoutAccount = null, now = new Date(), settings = {},
}) {
  const latest = (kind) => documents.find((d) => d.kind === kind && OPEN_DOC.has(d.status));
  const cert = latest('criminal_record');
  const certState = cert ? certificateState(cert.expires_on, now, settings) : null;
  const payout = payoutStatus(payoutAccount);
  const steps = {
    email: Boolean(emailConfirmedAt),
    phone: Boolean(profile?.phone_verified_at),
    adult: Boolean(profile?.age_confirmed_at),
    identity: identityStatus === 'approved',
    skills: Boolean(latest('skill_proof')),
    certificate: Boolean(cert) && certState !== 'expired',
    // Signing an older version doesn't count once Grace raises the version.
    agreement: currentAgreementVersion == null
      ? agreementVersion != null
      : agreementVersion != null && Number(agreementVersion) >= Number(currentAgreementVersion),
    // A name mismatch still lets the provider submit: Grace checks the proof.
    payout: ['pending', 'mismatch', 'approved'].includes(payout) && Boolean(payoutAccount?.proof_document_id),
    review: profile?.provider_review_status === 'approved',
  };
  // Phone is only checked while an admin requires it (settings); the SMS
  // provider (Didit) must be live for codes to arrive.
  const phoneRequired = settings.phone_verification_required === true;
  const needed = (k) => k !== 'phone' || phoneRequired;
  const providerSteps = PROVIDER_STEPS.filter((k) => needed(k) &&
    (k !== 'skills' || requirements.skill_proof) && (k !== 'certificate' || requirements.criminal_record));
  const customerReady = CUSTOMER_STEPS.filter(needed).every((k) => steps[k]);
  const beforeReview = providerSteps.filter((k) => k !== 'review');
  return {
    steps,
    identity_status: identityStatus || 'none',
    review_status: profile?.provider_review_status || 'none',
    review_reason: profile?.provider_review_reason || null,
    customer_ready: customerReady,
    provider_can_submit: beforeReview.every((k) => steps[k]) && !['pending', 'approved'].includes(profile?.provider_review_status),
    provider_ready: providerSteps.every((k) => steps[k]) && !profile?.provider_suspended_at,
    provider_steps: providerSteps,
    requirements: { ...requirements, phone: phoneRequired },
    certificate_state: certState,
    certificate_expires_on: cert?.expires_on || null,
    agreement_version: agreementVersion,
    current_agreement_version: currentAgreementVersion,
    payout_status: payout,
    teaches_minors: Boolean(profile?.teaches_minors),
    suspended: Boolean(profile?.provider_suspended_at),
    missing_customer: CUSTOMER_STEPS.filter((k) => needed(k) && !steps[k]),
    missing_provider: providerSteps.filter((k) => !steps[k]),
  };
}

/** Names of the provider's listing categories and their parents. */
async function providerCategoryNames(userId) {
  const { data: services } = await supabaseAdmin
    .from('services')
    .select('category_id')
    .eq('provider_id', userId)
    .neq('status', 'cancelled');
  const ids = [...new Set((services || []).map((s) => s.category_id).filter(Boolean))];
  if (!ids.length) return [];
  const { data: cats } = await supabaseAdmin
    .from('service_categories')
    .select('id, name, parent_category_id, parent_id')
    .in('id', ids);
  const parentIds = [...new Set((cats || []).map((c) => c.parent_category_id || c.parent_id).filter(Boolean))];
  const { data: parents } = parentIds.length
    ? await supabaseAdmin.from('service_categories').select('id, name').in('id', parentIds)
    : { data: [] };
  return [...(cats || []), ...(parents || [])].map((c) => c.name).filter(Boolean);
}

async function getAccountChecks(userId) {
  const [
    { data: authData }, { data: profile }, { data: idv },
    settings, categoryNames, { data: documents }, { data: agreement }, { data: payoutAccount },
  ] = await Promise.all([
    supabaseAdmin.auth.admin.getUserById(userId),
    supabaseAdmin
      .from('profiles')
      .select('id, phone_number, phone_verified_at, verified_phone, age_confirmed_at, provider_review_status, provider_review_reason, teaches_minors, provider_suspended_at')
      .eq('id', userId)
      .maybeSingle(),
    supabaseAdmin
      .from('identity_verifications')
      .select('status')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
    getSettings(),
    providerCategoryNames(userId),
    supabaseAdmin
      .from('provider_documents')
      .select('id, kind, status, issued_on, expires_on, created_at')
      .eq('user_id', userId)
      .order('created_at', { ascending: false }),
    supabaseAdmin
      .from('provider_agreements')
      .select('version')
      .eq('user_id', userId)
      .order('version', { ascending: false })
      .limit(1)
      .maybeSingle(),
    supabaseAdmin
      .from('payout_accounts')
      .select('status, name_matches_id, proof_document_id')
      .eq('user_id', userId)
      .maybeSingle(),
  ]);
  return {
    ...evaluate({
      emailConfirmedAt: authData?.user?.email_confirmed_at,
      profile,
      identityStatus: idv?.status,
      requirements: documentRequirements({ categoryNames, teachesMinors: profile?.teaches_minors, settings }),
      documents: documents || [],
      agreementVersion: agreement?.version ?? null,
      currentAgreementVersion: settings.provider_agreement_version,
      payoutAccount,
      settings,
    }),
    verified_phone: profile?.verified_phone || null,
  };
}

/** E.164 for Georgian numbers typed locally (5xx xx xx xx) or with +. */
function normalizePhone(raw) {
  let s = String(raw || '').replace(/[\s\-().]/g, '');
  if (s.startsWith('00')) s = '+' + s.slice(2);
  if (/^5\d{8}$/.test(s)) s = '+995' + s; // Georgian mobile without country code
  if (/^995\d{9}$/.test(s)) s = '+' + s;
  return /^\+[1-9]\d{7,14}$/.test(s) ? s : null;
}

module.exports = { CUSTOMER_STEPS, PROVIDER_STEPS, evaluate, payoutStatus, getAccountChecks, normalizePhone };
