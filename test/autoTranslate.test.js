const test = require('node:test');
const assert = require('node:assert/strict');
const { toMkhedruli } = require('../src/utils/autoTranslate');

test('toMkhedruli lowers Mtavruli initials from machine translation', () => {
  assert.equal(toMkhedruli('Აქსესუარების მონტაჟი'), 'აქსესუარების მონტაჟი');
  assert.equal(toMkhedruli('Ბინის ძიება'), 'ბინის ძიება');
});

test('toMkhedruli leaves other text untouched', () => {
  assert.equal(toMkhedruli('აქტივობის პარტნიორები'), 'აქტივობის პარტნიორები');
  assert.equal(toMkhedruli('Поиск квартиры / Apartment 3D'), 'Поиск квартиры / Apartment 3D');
});
