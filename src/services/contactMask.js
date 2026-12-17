// src/services/contactMask.js — keeps conversations on LifeKit before a
// booking is confirmed: phone numbers, emails, links and @handles in a message
// are replaced with "•••". After confirmation people may swap details to meet.

const HIDDEN = '•••';

const EMAIL = /[A-Za-z0-9._%+-]+\s*(?:@|\(at\)|\[at\])\s*[A-Za-z0-9.-]+\s*(?:\.|\(dot\)|\[dot\])\s*[A-Za-z]{2,}/gi;
// Links, bare domains and messenger short links (wa.me/…, t.me/…).
const LINK = /\b(?:https?:\/\/|www\.)\S+|\b(?:wa\.me|t\.me|telegram\.me|instagram\.com|facebook\.com|fb\.com|m\.me|viber\.click)\/?\S*|\b[A-Za-z0-9-]+\.(?:com|ge|ru|net|org|io|me|app|link|info)\b(?:\/\S*)?/gi;
// A run of digits with spaces, dots, dashes or brackets between them.
const DIGIT_RUN = /\+?\d[\d\s().-]{5,}\d/g;
const HANDLE = /(^|[\s(])@[A-Za-z0-9_.]{3,}/g;

// LifeKit's own links stay readable.
const OWN = /^(?:https?:\/\/)?(?:www\.)?(?:[a-z0-9-]+\.)?lifekithub\.com\b/i;

/**
 * Returns { text, masked } — masked is true when anything was hidden.
 * A digit run counts as a phone number from 9 digits (Georgian numbers are
 * 9, with +995 in front), or from 7 when it starts with "+"; prices, dates
 * and times stay as they are.
 */
function maskContacts(input) {
  let text = String(input ?? '');
  let masked = false;
  const hide = (re, keep) => {
    text = text.replace(re, (m, ...rest) => {
      if (keep && keep(m, ...rest)) return m;
      masked = true;
      return typeof rest[0] === 'string' && re === HANDLE ? `${rest[0]}${HIDDEN}` : HIDDEN;
    });
  };
  hide(EMAIL);
  hide(LINK, (m) => OWN.test(m));
  hide(DIGIT_RUN, (m) => {
    const digits = m.replace(/\D/g, '').length;
    return m.startsWith('+') ? digits < 7 : digits < 9;
  });
  hide(HANDLE);
  return { text, masked };
}

module.exports = { maskContacts, HIDDEN };
