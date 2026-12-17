import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openStore } from '../chronozarr/decoder.js';
import { HistoryIndexUnavailable, HistorySnapshotMismatch, openHistoryIndex } from '../chronozarr/history-index.js';

import { arrays, encodeJson, fixture, hash, minusZero, quote, signalNaN, x, y } from '../support/history-fixture.js';

function server(files, log, inject = () => {}) {
  return async (request) => {
    const url = new URL(request.url);
    assert.equal(url.search, '?signed=example');
    const path = url.pathname;
    const range = request.headers.get('Range');
    const ifMatch = request.headers.get('If-Match');
    log.push({ path, range, ifMatch, method: request.method });
    request.signal.throwIfAborted();
    const file = files.get(path);
    if (!file) return new Response(null, { status: 404 });
    const etag = quote(hash(file));
    if (request.method === 'HEAD') return new Response(null, {
      headers: { ETag: etag, 'Content-Length': String(file.length) },
    });
    const [start, end] = range?.startsWith('bytes=-')
      ? [file.length - Number(range.slice(7)), file.length - 1]
      : range ? range.slice(6).split('-').map(Number) : [0, file.length - 1];
    const headers = new Headers({ ETag: etag, 'Content-Length': String(end - start + 1) });
    if (range) headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + file.length);
    const bytes = file.slice(start, end + 1);
    return inject({ request, path, range, file, bytes, headers }) ??
      new Response(bytes, { status: range ? 206 : 200, headers });
  };
}

const open = (f, log = [], inject) => openHistoryIndex({ ...f.args, fetcher: server(f.files, log, inject) });

test('a cross-origin browser range still requires the pinned response ETag', async (t) => {
  const location = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL('https://viewer.example/') });
  t.after(() => {
    if (location) Object.defineProperty(globalThis, 'location', location);
    else delete globalThis.location;
  });

  const f = await fixture('uint16', false);
  const path = f.storePath + '/0/data/c/0/0/0/1';
  const log = [];
  const index = await open(f, log, ({ path: key, range, bytes, headers }) => {
    if (key === path && range) {
      headers.set('ETag', '"stale"');
      return new Response(bytes, { status: 206, headers });
    }
  });
  const { values } = await index.read(x, y, [0], [0]);
  assert.deepEqual([...values], [f.value(0, 0)]);
  assert.deepEqual(log.filter((read) => read.path === path).map(({ range, ifMatch }) => [Boolean(range), ifMatch]),
    [[true, null], [false, null]], 'a stale simple range falls back to the pinned whole object');
});

test('a history manifest is checked against the root that the viewer opened', async () => {
  const f = await fixture();
  const rootBytes = f.files.get(f.storePath + '/zarr.json');
  const oldRoot = JSON.parse(new TextDecoder().decode(rootBytes));
  oldRoot.attributes.chronozarr.times[0] = '2000-01-01';
  const fetcher = server(f.files, []);
  await assert.rejects(openHistoryIndex({ ...f.args, fetcher, rootBytes: encodeJson(oldRoot) }), HistorySnapshotMismatch);
  f.files.delete(f.storePath + '/zarr.json');
  const index = await openHistoryIndex({ ...f.args, fetcher, rootBytes });
  const { values } = await index.read(x, y, [0], [0]);
  assert.deepEqual([...values], [f.value(0, 0)]);
});

test('verified chart dates settle before a native read reports a failure', async () => {
  const f = await fixture();
  const ordinaryFetch = server(f.files, []);
  const index = await openHistoryIndex({
    ...f.args,
    fetcher: async (request) => {
      const key = new URL(request.url).pathname;
      if (key.endsWith('/data/c/0/0/0/1')) return new Response(null, { status: 404 });
      if (key.endsWith('/data/c/1/0/0/1')) await delay(20);
      return ordinaryFetch(request);
    },
  });
  const verified = [];
  await assert.rejects(index.read(x, y, [0], [0, 1], {
    onDate: (t, value) => verified.push([t, value[0]]),
  }), /Pinned history object unavailable/);
  assert.deepEqual(verified, [[1, f.value(1, 0)]]);
});

test('a later cancellation preserves a known canonical history failure', async () => {
  const f = await fixture();
  const controller = new AbortController();
  const { promise: unavailable, resolve: foundUnavailable } = Promise.withResolvers();
  const ordinaryFetch = server(f.files, []);
  const index = await openHistoryIndex({
    ...f.args,
    fetcher: async (request) => {
      const key = new URL(request.url).pathname;
      if (key.endsWith('/data/c/0/0/0/1')) {
        if (!request.headers.has('Range')) foundUnavailable();
        return new Response(null, { status: 404 });
      }
      if (key.endsWith('/data/c/1/0/0/1')) await delay(60, undefined, { signal: request.signal });
      return ordinaryFetch(request);
    },
  });
  const checked = assert.rejects(index.read(x, y, [0], [1, 0], { signal: controller.signal }),
    /Pinned history object unavailable \(HTTP 404\)/);
  await unavailable;
  await delay(1);
  controller.abort();
  await checked;
});

test('an indexed native map cell reads one whole standard shard, and a point reads ranges', async () => {
  const f = await fixture();
  const log = [];
  const store = await openStore(f.args.storeUrl, { fetch: server(f.files, log) });
  try {
    const { chunkWidth } = store.level(0);
    assert.equal(chunkWidth, 64);
    const cell = await store.getRaw(0, 0, 1, 0);
    assert.equal(cell[y * chunkWidth + x % chunkWidth], f.value(0, 0));
    assert.equal(cell[0], 0, 'absent packets are filled within an edge cell');
    const mask = await store.getMask(0, 0, 1, 0);
    assert.equal(mask[y * chunkWidth + x % chunkWidth], f.valid(0));
    assert.deepEqual(log.filter(({ path }) => path.includes('/c/')).map(({ range }) => range), [null, null]);
    log.length = 0;
    const point = await store.readNativePoint(x, y, 2);
    assert.deepEqual([...point.data], [0, 1, 2].map((band) => f.value(2, band)));
    assert.equal(point.mask, f.valid(2));
    const ranges = log.filter(({ path, method }) => method === 'GET' && path.includes('/c/'));
    assert.ok(ranges.length > 0 && ranges.every(({ range }) => range));
  } finally {
    store.close();
  }
});

for (const dtype of Object.keys(arrays)) {
  test('exact history preserves ' + dtype + ' through edges, sparse dates and mask packets', async () => {
    const fixtureData = await fixture(dtype);
    const requests = [];
    const index = await open(fixtureData, requests);
    const dates = [18, 0, 17, 4, 1, 0];
    const bands = [2, 0, 2, 1];
    const { values, validity } = await index.read(x, y, bands, dates);
    assert.ok(values instanceof arrays[dtype]);
    assert.deepEqual([...validity], dates.map(fixtureData.valid));
    if (dtype === 'float32') {
      const exact = new Uint32Array(values.buffer);
      assert.deepEqual(Array.from(exact.slice(4, 8)), [minusZero, signalNaN, minusZero, minusZero]);
      assert.deepEqual(Array.from(exact.slice(-4)), [minusZero, signalNaN, minusZero, minusZero]);
    }
    for (const [i, date] of dates.entries()) {
      if (dtype === 'float32' && date === 0) continue;
      assert.deepEqual([...values.subarray(i * bands.length, (i + 1) * bands.length)], bands.map((band) => fixtureData.value(date, band)));
    }
    const shards = requests.filter(({ path }) => path.includes('/c/'));
    assert.ok(shards.every(({ range, ifMatch }) => range && ifMatch), 'only conditional native byte ranges');
    assert.equal(shards.filter(({ path }) => path.endsWith('/data/c/0/0/0/1')).length, 3, 'duplicate dates and bands are read once');
    assert.ok(shards.some(({ path }) => path.endsWith('/mask/c/4/0/1')), 'validity is independent of absent data');
    assert.ok(!shards.some(({ path }) => path.includes('/data/c/4/')), 'absent whole shard comes from the receipt');
    const pagePaths = new Set(fixtureData.pages.map(({ index: ref }) => fixtureData.indexPath + '/objects/' + ref[0]));
    assert.equal(requests.filter(({ path, range }) => pagePaths.has(path) && range).length, 2, 'one row range per requested date page');
  });
}

test('an unbound host verifies full canonical objects and preserves unmasked values', async () => {
  const f = await fixture('uint16', false, { etags: false });
  const requests = [];
  const index = await open(f, requests);
  const result = await index.read(x, y, [0, 1, 0], [0, 18]);
  assert.equal(result.validity, null);
  assert.deepEqual([...result.values], [1, 2, 1, 199, 200, 199]);
  const shards = requests.filter(({ path }) => path.includes('/c/'));
  assert.equal(shards.length, 2, 'one pinned native object per date');
  assert.ok(shards.every(({ range }) => !range));
});

test('a custom data array is fetched using one encoded path segment', async () => {
  const variable = 'Surface temp 🌡 #1%';
  const f = await fixture('uint16', true, { variable });
  const requests = [];
  const index = await open(f, requests);
  const { values, validity } = await index.read(x, y, [1, 0], [0, 4]);
  assert.deepEqual([...values], [2, 1, 0, 0]);
  assert.deepEqual([...validity], [1, 1]);
  const encodedPath = '/0/' + encodeURIComponent(variable);
  assert.ok(requests.some((r) => r.path.endsWith(encodedPath + '/zarr.json')));
  assert.ok(requests.some((r) => r.path.endsWith(encodedPath + '/c/0/0/0/1') && r.range));
  assert.ok(!requests.some((r) => r.path.includes('/0/data/')));
});

test('a data array called mask does not imply a separate mask', async () => {
  const f = await fixture('uint16', false, { variable: 'mask' });
  const index = await open(f);
  const { values, validity } = await index.read(x, y, [1, 0], [0]);
  assert.deepEqual([...values], [2, 1]);
  assert.equal(validity, null);
});

test('unsafe names in verified root metadata are rejected before array access', async () => {
  const f = await fixture('uint16', false);
  const rootPath = f.storePath + '/zarr.json';
  const manifestPath = f.indexPath + '/manifest.json';
  const root = JSON.parse(new TextDecoder().decode(f.files.get(rootPath)));
  for (const name of ['.', '..', 'group/nested', 'dir\\array', 'data:stream', 'line\nbreak', '\u009f', '\ud800']) {
    root.attributes.chronozarr.variable = name;
    const bytes = encodeJson(root);
    f.files.set(rootPath, bytes);
    const manifest = encodeJson({ ...f.manifest, root: hash(bytes) });
    f.files.set(manifestPath, manifest);
    f.args.manifestSha256 = hash(manifest);
    const requests = [];
    await assert.rejects(open(f, requests), /chronozarr\.variable|safe single-segment name/);
    assert.deepEqual(requests.map((r) => r.path), [manifestPath, rootPath]);
  }
});

test('invalid range responses use one verified whole native object', async (t) => {
  const faults = {
    'stale validator': ({ headers, bytes }) => {
      headers.set('ETag', '"stale"');
      return new Response(bytes, { status: 206, headers });
    },
    'missing validator': ({ headers, bytes }) => {
      headers.delete('ETag');
      return new Response(bytes, { status: 206, headers });
    },
    'weak validator': ({ headers, bytes }) => {
      headers.set('ETag', 'W/' + headers.get('ETag'));
      return new Response(bytes, { status: 206, headers });
    },
    'wrong offsets or total': ({ headers, bytes }) => {
      headers.set('Content-Range', 'bytes 0-' + (bytes.length - 1) + '/9999');
      return new Response(bytes, { status: 206, headers });
    },
    'misstated length': ({ headers, bytes }) => {
      headers.set('Content-Length', String(bytes.length + 1));
      return new Response(bytes, { status: 206, headers });
    },
    'truncated body': ({ headers, bytes }) => new Response(bytes.subarray(1), { status: 206, headers }),
    'content-encoded partial': ({ headers, bytes }) => {
      headers.set('Content-Encoding', 'gzip');
      return new Response(bytes, { status: 206, headers });
    },
    'failed precondition': () => new Response(null, { status: 412 }),
    'host rejects conditional GET': () => { throw new TypeError('Failed to fetch'); },
    'range ignored': ({ file }) => new Response(file),
  };
  const f = await fixture('uint16', false);
  for (const [name, fault] of Object.entries(faults)) {
    await t.test(name, async () => {
      const requests = [];
      const index = await open(f, requests, (r) => r.range && r.path.includes('/data/c/') ? fault(r) : undefined);
      const result = await index.read(x, y, [2, 0], [0]);
      assert.deepEqual([...result.values], [3, 1]);
      const shards = requests.filter(({ path }) => path.includes('/data/c/'));
      assert.equal(shards.filter(({ range }) => range).length, 1);
      assert.equal(shards.filter(({ range }) => !range).length, name === 'range ignored' ? 0 : 1);
    });
  }
});

test('an invalid directory page falls back to the verified native shard index and mask', async () => {
  const f = await fixture();
  const requests = [];
  const path = f.indexPath + '/objects/' + f.pages[0].index[0];
  const index = await open(f, requests, (r) => r.path === path ? new Response(new Uint8Array(r.file.length)) : undefined);
  const result = await index.read(x, y, [1, 2], [0, 4]);
  assert.deepEqual([...result.values], [2, 3, 0, 0]);
  assert.deepEqual([...result.validity], [1, 1]);
  const shards = requests.filter((r) => r.path.includes('/c/'));
  assert.equal(shards.length, 3);
  assert.ok(shards.every(({ range }) => !range));
});

test('parallel bands share a verified whole shard when a later range is declined', async () => {
  const f = await fixture('uint16', false);
  const log = [];
  let ranges = 0;
  const index = await open(f, log, ({ path, range }) => {
    if (range && path.includes('/data/c/') && ++ranges > 1) {
      return new Response(null, { status: 412 });
    }
  });
  const { values } = await index.read(x, y, [0, 1, 2], [0]);
  assert.deepEqual([...values], [1, 2, 3]);
  assert.equal(ranges, 3);
  assert.equal(log.filter(({ path, range }) => path.includes('/data/c/') && !range).length, 1);
});

test('a changed canonical object cannot be returned as fallback', async () => {
  const f = await fixture('uint16', false);
  const requests = [];
  const index = await open(f, requests, (r) => {
    if (!r.path.includes('/data/c/')) return;
    if (r.range) return new Response(null, { status: 412 });
    return new Response(new Uint8Array(r.file.length));
  });
  await assert.rejects(index.read(x, y, [0], [0]), HistorySnapshotMismatch);
  assert.equal(requests.filter(({ path }) => path.includes('/data/c/')).length, 2);

  f.files.set(f.storePath + '/zarr.json', encodeJson({ wrong: 'generation' }));
  await assert.rejects(open(f), HistorySnapshotMismatch);
});

test('an unavailable receipt is distinct from a canonical identity failure', async () => {
  const f = await fixture('uint16', false);
  const index = await open(f);
  const receipt = f.indexPath + '/objects/' + f.manifest.tiles['0/1'][0];
  const manifest = f.indexPath + '/manifest.json';
  f.files.set(receipt, encodeJson({ different: 'receipt' }));
  await assert.rejects(index.read(x, y, [0], [0]), HistorySnapshotMismatch);
  f.files.delete(receipt);
  await assert.rejects(index.read(x, y, [0], [0]), HistoryIndexUnavailable);
  f.files.set(manifest, encodeJson({ different: 'generation' }));
  await assert.rejects(open(f), HistorySnapshotMismatch);
  f.files.delete(manifest);
  await assert.rejects(open(f), HistoryIndexUnavailable);
});

test('old and corrected generations retain their own exact values', async () => {
  const old = await fixture('uint16', false);
  const oldIndex = await open(old);
  const correction = await fixture('uint16', false, { version: 7 });
  for (const [path, body] of correction.files) old.files.set(path, body);
  const correctedIndex = await open(correction);
  assert.deepEqual([...(await correctedIndex.read(x, y, [0, 1], [0])).values], [8, 9]);
  assert.deepEqual([...(await oldIndex.read(x, y, [0, 1], [0])).values], [1, 2]);
});

test('an aborted partial read does not start a recovery GET', async () => {
  const f = await fixture('uint16', false);
  const controller = new AbortController();
  const requests = [];
  const index = await open(f, requests, (r) => {
    if (!r.path.includes('/data/c/')) return;
    controller.abort();
    r.request.signal.throwIfAborted();
  });
  await assert.rejects(index.read(x, y, [0], [0], { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(requests.filter(({ path }) => path.includes('/data/c/')).length, 1);
});
