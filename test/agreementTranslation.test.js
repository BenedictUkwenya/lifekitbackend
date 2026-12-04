const test = require('node:test');
const assert = require('node:assert/strict');
const { getAgreement, VERSIONS, TRANSLATIONS } = require('../src/legal/providerAgreement');

test('every translation has one text per English block', () => {
  for (const [v, langs] of Object.entries(TRANSLATIONS)) {
    for (const [lang, tr] of Object.entries(langs)) {
      assert.equal(tr.blocks.length, VERSIONS[v].blocks.length, `v${v} ${lang}`);
      assert.ok(tr.blocks.every((t) => typeof t === 'string' && t.trim().length > 0));
    }
  }
});

test('Georgian keeps block types, adds the binding-language notice', () => {
  const en = getAgreement(3);
  const ka = getAgreement(3, 'ka');
  assert.equal(en.language, 'en');
  assert.equal(ka.language, 'ka');
  assert.equal(ka.binding_language, 'en');
  assert.equal(ka.blocks[0].type, 'note');
  assert.deepEqual(ka.blocks.slice(1).map((b) => b.type), en.blocks.map((b) => b.type));
  assert.match(ka.blocks[1].text, /[ა-ჿ]/);
});

test('unknown language or version falls back to English text', () => {
  assert.equal(getAgreement(3, 'ru').language, 'en');
  assert.equal(getAgreement(99).version, 99);
});
