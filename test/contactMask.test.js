const test = require('node:test');
const assert = require('node:assert/strict');
const { maskContacts } = require('../src/services/contactMask');

test('contact details are hidden', () => {
  for (const text of [
    'Call me 555 12 34 56',
    'my number +995 555123456',
    'email me: anna.k@gmail.com',
    'anna(at)gmail(dot)com',
    'see https://instagram.com/anna',
    'www.anna.ge',
    'wa.me/995555123456',
    'telegram @anna_braids',
  ]) {
    const out = maskContacts(text);
    assert.equal(out.masked, true, text);
    assert.match(out.text, /•••/, text);
  }
  assert.equal(maskContacts('telegram @anna_braids please').text, 'telegram ••• please');
});

test('prices, sizes, dates and LifeKit links stay readable', () => {
  for (const text of [
    'Size 5 is 10 lari, size 10 is 17',
    'price is 150 GEL for 2 hours',
    'on 12.12.2026 at 14:00',
    'order #1234567',
    'help: lifekithub.com/help',
  ]) {
    assert.deepEqual(maskContacts(text), { text, masked: false }, text);
  }
});
