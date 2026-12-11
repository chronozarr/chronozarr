import assert from 'node:assert/strict';
import test from 'node:test';
import { readPixelHistory } from '../chronozarr/history.js';
import { buildSyntheticStore } from '../support/synthetic-store.js';

const STORE = 'https://example.test/store';
const INDEX = 'https://example.test/index';
const OPTIONS = { indexUrl: INDEX, manifestSha256: 'a'.repeat(64) };

test('ordinary history fallback preserves float words, date order, and separate validity', async () => {
  const { files } = buildSyntheticStore({
    nTime: 2, nBand: 2, height: 2, width: 2, chunk: 2, dtype: 'float32', mask: true,
  });
  const key = '/0/data/zarr.json';
  const meta = JSON.parse(new TextDecoder().decode(files.get(key)));
  meta.chunk_grid.configuration.chunk_shape[1] = 1;
  files.set(key, new TextEncoder().encode(JSON.stringify(meta)));
  const words = [[0x7f800001, 0x80000000], [0x42280000, 0xbf800000]];
  for (const [t, bands] of words.entries()) {
    for (const [b, bits] of bands.entries()) {
      const packet = new ArrayBuffer(16);
      for (let i = 0; i < 4; i++) new DataView(packet).setUint32(i * 4, bits, true);
      files.set(`/0/data/c/${t}/${b}/0/0`, new Uint8Array(packet));
    }
  }
  const fetch = (request) => {
    const path = new URL(request.url).pathname;
    const bytes = path.startsWith('/store/') && files.get(path.slice('/store'.length));
    return new Response(bytes || null, { status: bytes ? 200 : 404 });
  };
  const { values, validity } = await readPixelHistory(STORE, 1, 1, {
    ...OPTIONS, fetch, bands: [1, 0, 1], dates: [1, 0, 1],
  });
  assert.deepEqual([...new Uint32Array(values.buffer)], [
    ...[words[1][1], words[1][0], words[1][1]],
    ...[words[0][1], words[0][0], words[0][1]],
    ...[words[1][1], words[1][0], words[1][1]],
  ]);
  assert.deepEqual([...validity], [1, 0, 1]);
  await assert.rejects(readPixelHistory(STORE, 1, 1, { fetch, bands: Array(1) }), RangeError);
});
