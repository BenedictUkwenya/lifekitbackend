process.env.NODE_ENV = 'production';
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_ANON_KEY = 'test';
process.env.SUPABASE_SERVICE_KEY = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { supabaseAdmin } = require('../src/config/supabase');
const { toStoredPhoto, cleanDisputePhotos, signPhotos } = require('../src/services/disputePhotos');

const U = '11111111-2222-3333-4444-555555555555';
const OTHER = '99999999-2222-3333-4444-555555555555';

test('signed upload link is stored as its private path', () => {
  const signed = `https://x.supabase.co/storage/v1/object/sign/provider_docs/disputes/${U}/1700_a.webp?token=abc`;
  assert.equal(toStoredPhoto(signed, U), `disputes/${U}/1700_a.webp`);
  assert.equal(toStoredPhoto(`disputes/${U}/1700_a.webp`, U), `disputes/${U}/1700_a.webp`);
});

test('another user\'s photo, traversal and junk are dropped', () => {
  assert.equal(toStoredPhoto(`disputes/${OTHER}/1.webp`, U), null);
  assert.equal(toStoredPhoto(`disputes/${U}/../x.webp`, U), null);
  assert.equal(toStoredPhoto(`https://x/storage/v1/object/sign/provider_docs/disputes/${OTHER}/1.webp?t=1`, U), null);
  assert.equal(toStoredPhoto(42, U), null);
  assert.equal(toStoredPhoto('https://evil.example/x.png', U), null);
});

test('old public URLs still pass, list is capped at 6', () => {
  const legacy = `https://x.supabase.co/storage/v1/object/public/lifekit_images/disputes/${U}/1.webp`;
  assert.equal(toStoredPhoto(legacy, U), legacy);
  assert.equal(cleanDisputePhotos(Array(9).fill(legacy), U).length, 6);
  assert.deepEqual(cleanDisputePhotos('nope', U), []);
});

test('reading signs private paths and keeps public links', async () => {
  let asked = null;
  supabaseAdmin.storage.from = (bucket) => ({
    createSignedUrls: async (paths) => {
      asked = { bucket, paths };
      return { data: paths.map((p) => ({ path: p, signedUrl: `https://signed/${p}` })) };
    },
  });
  const legacy = 'https://x/public/lifekit_images/disputes/u/1.webp';
  const out = await signPhotos([legacy, `disputes/${U}/2.webp`]);
  assert.equal(asked.bucket, 'provider_docs');
  assert.deepEqual(out, [legacy, `https://signed/disputes/${U}/2.webp`]);
  assert.deepEqual(await signPhotos(null), []);
});
