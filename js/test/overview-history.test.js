import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HistoryIndexUnavailable, readOverviewHistory } from '../chronozarr/history-index.js';
import { encodeJson, minusZero, overviewFixture, signalNaN } from '../support/history-fixture.js';

test('overview pages preserve edge pixels and aux planes and verify the canonical generation', async () => {
  const storeUrl = 'https://example.test/store/original/';
  const rootBytes = encodeJson({ zarr_format: 3 });
  const level = { lod: 2, width: 33, height: 34, nTime: 19, nBand: 2 };
  const dtype = 'float32';
  const value = (t, b, y, x) => (x === 32 && y === 33 && b === 0) ? signalNaN + t : minusZero;
  const mask = (t) => t % 2;
  const coverage = (t, y) => (t + y) % 5;
  const fixture = await overviewFixture({ storeUrl, rootBytes, level, dtype, value, mask, coverage });
  const requests = [];
  const fetcher = async (request) => {
    const key = new URL(request.url).pathname;
    requests.push(key);
    const bytes = fixture.files.get(key);
    return bytes ? new Response(bytes) : new Response(null, { status: 404 });
  };
  const dates = [18, 0, 16];
  const received = [];
  const args = { storeUrl, rootBytes, ...fixture.descriptor, fetcher, level, dtype, hasMask: true, hasCoverage: true,
    x: 32, y: 33, dates, onDate(t, values, valid, observed) {
      received.push(t);
      assert.deepEqual([...new Uint32Array(values.buffer)], [value(t, 0, 33, 32), minusZero]);
      assert.equal(valid, mask(t));
      assert.equal(observed, coverage(t, 33));
    } };
  await readOverviewHistory(args);
  assert.deepEqual(received, [18, 16, 0]);
  assert.equal(requests.length, 6, 'two packets and their directories, the receipt, and the manifest');

  requests.length = 0;
  received.length = 0;
  for (const correctedUrl of ['https://example.test/store/corrected/', storeUrl + '?versionId=corrected']) {
    await assert.rejects(readOverviewHistory({ ...args, storeUrl: correctedUrl }), HistoryIndexUnavailable);
    assert.deepEqual(requests.splice(0), [fixture.indexPath + 'manifest.json']);
    assert.deepEqual(received, []);
  }

  const controller = new AbortController();
  await assert.rejects(readOverviewHistory({ ...args, signal: controller.signal, onDate(t) {
    received.push(t);
    controller.abort();
  } }), { name: 'AbortError' });
  assert.deepEqual(received, [18]);
});
