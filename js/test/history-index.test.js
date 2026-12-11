import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HistoryIndexUnavailable, HistorySnapshotMismatch, openHistoryIndex } from '../chronozarr/history-index.js';
import { buildSyntheticStore, crc32c } from '../support/synthetic-store.js';
import Zstd from '../vendor/numcodecs/zstd.js';

const codec = Zstd.fromConfig({ level: 1 });
const encodeJson = (value) => new TextEncoder().encode(JSON.stringify(value));
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const quote = (value) => '"' + value + '"';
const arrays = { uint8: Uint8Array, uint16: Uint16Array, int16: Int16Array, float32: Float32Array };
const empty = 0xffffffffffffffffn;
const x = 66, y = 33;
const cells = 4, selectedCell = 2, edge = 64;
const nTime = 19, nBand = 3;
const signalNaN = 0x7f800007;
const minusZero = 0x80000000;

function pack(shards) {
  const contents = shards.filter(Boolean);
  const size = contents.reduce((total, bytes) => total + bytes.length, 0);
  const bytes = new Uint8Array(size + shards.length * 16 + 4);
  const offsets = new DataView(bytes.buffer, size);
  let offset = 0;
  shards.forEach((chunk, i) => {
    offsets.setBigUint64(i * 16, chunk ? BigInt(offset) : empty, true);
    offsets.setBigUint64(i * 16 + 8, chunk ? BigInt(chunk.length) : empty, true);
    if (chunk) { bytes.set(chunk, offset); offset += chunk.length; }
  });
  offsets.setUint32(shards.length * 16, crc32c(bytes.subarray(size, -4)), true);
  return { bytes, offsets };
}

async function fixture(dtype = 'uint16', mask = true, { etags = true, version = 0, variable } = {}) {
  const fill = dtype === 'int16' ? -51 : 0;
  const value = (t, b) => t === 4 || (t === 17 && b === 1) ? fill :
    dtype === 'int16' ? -25 * t - b - 1 - version : 11 * t + b + 1 + version;
  const valid = (t) => t !== 17 && t % 2 === 0 ? 1 : 0;
  const source = buildSyntheticStore({ dtype, mask, nTime, nBand, width: 67, height: 35, chunk: edge, sharded: false, nodata: fill });
  const root = JSON.parse(new TextDecoder().decode(source.files.get('/zarr.json')));
  if (variable === undefined) delete root.attributes.chronozarr.variable;
  else root.attributes.chronozarr.variable = variable;
  const dataPath = '/0/' + encodeURIComponent(variable ?? 'data');
  const storePath = '/store/' + version;
  const indexPath = '/index/' + version;
  const files = new Map([[storePath + '/zarr.json', encodeJson(root)]]);
  const put = (path, bytes) => {
    const id = hash(bytes);
    files.set(path ?? indexPath + '/objects/' + id, bytes);
    return etags ? [id, bytes.length, quote(id)] : [id, bytes.length];
  };
  const configure = (kind) => {
    const path = '/0/' + kind + '/zarr.json';
    const meta = JSON.parse(new TextDecoder().decode(source.files.get(path)));
    meta.chunk_grid.configuration.chunk_shape = kind === 'data' ? [1, nBand, edge, edge] : [1, edge, edge];
    meta.codecs = [{ name: 'sharding_indexed', configuration: {
      chunk_shape: kind === 'data' ? [1, 1, 32, 32] : [1, 32, 32],
      codecs: [{ name: 'bytes', ...(kind === 'data' ? { configuration: { endian: 'little' } } : {}) }, { name: 'zstd', configuration: { level: 1 } }],
      index_codecs: [{ name: 'bytes', configuration: { endian: 'little' } }, { name: 'crc32c' }],
      index_location: 'end',
    } }];
    return put(storePath + (kind === 'data' ? dataPath : '/0/mask') + '/zarr.json', encodeJson(meta))[0];
  };
  const manifest = {
    profile: 'exact-pixel-history-v1',
    root: hash(files.get(storePath + '/zarr.json')),
    data: configure('data'),
    mask: mask ? configure('mask') : null,
    tiles: {},
  };
  const pages = [];
  const nChannels = nBand + Number(mask);
  for (let first = 0; first < nTime; first += 16) {
    const count = Math.min(16, nTime - first);
    const entries = new Uint8Array(cells * nChannels * count * 16).fill(255);
    const records = new DataView(entries.buffer);
    const refs = [];
    for (let local = 0; local < count; local++) {
      const t = first + local;
      const dataShards = Array(nBand * cells).fill(null);
      for (let b = 0; b < nBand; b++) {
        if (t === 4 || (t === 17 && b === 1)) continue;
        const packet = new arrays[dtype](32 ** 2).fill(value(t, b));
        if (dtype === 'float32') {
          const words = new Uint32Array(packet.buffer);
          if (t === 0) words[1 * 32 + 2] = b === 0 ? signalNaN : minusZero;
        }
        dataShards[b * cells + selectedCell] = await codec.encode(new Uint8Array(packet.buffer));
      }
      const validityShards = Array(cells).fill(null);
      if (mask && t !== 17) validityShards[selectedCell] = await codec.encode(new Uint8Array(32 ** 2).fill(valid(t)));
      const data = t === 4 ? null : pack(dataShards);
      const validity = !mask || t === 17 ? null : pack(validityShards);
      refs.push([
        data && put(storePath + dataPath + '/c/' + t + '/0/0/1', data.bytes),
        validity && put(storePath + '/0/mask/c/' + t + '/0/1', validity.bytes),
      ]);
      for (let cell = 0; cell < cells; cell++) {
        for (let channel = 0; channel < nChannels; channel++) {
          const isMask = channel === nBand;
          const native = isMask ? validity : data;
          if (!native) continue;
          const pair = ((isMask ? 0 : channel * cells) + cell) * 16;
          const record = ((cell * nChannels + channel) * count + local) * 16;
          records.setBigUint64(record, native.offsets.getBigUint64(pair, true), true);
          records.setBigUint64(record + 8, native.offsets.getBigUint64(pair + 8, true), true);
        }
      }
    }
    pages.push({ index: put(null, entries), shards: refs });
  }
  manifest.tiles['0/1'] = put(null, encodeJson({ tile: [0, 1], pages }));
  const manifestSha256 = put(indexPath + '/manifest.json', encodeJson(manifest))[0];
  return {
    files, value, valid, pages, manifest, storePath, indexPath,
    args: {
      storeUrl: 'https://example.test' + storePath + '?signed=example',
      indexUrl: 'https://example.test' + indexPath + '?signed=example',
      manifestSha256,
    },
  };
}

function server(files, log, inject = () => {}) {
  return async (request) => {
    const url = new URL(request.url);
    assert.equal(url.search, '?signed=example');
    const path = url.pathname;
    const range = request.headers.get('Range');
    const ifMatch = request.headers.get('If-Match');
    log.push({ path, range, ifMatch });
    request.signal.throwIfAborted();
    const file = files.get(path);
    if (!file) return new Response(null, { status: 404 });
    const etag = quote(hash(file));
    const [start, end] = range ? range.slice(6).split('-').map(Number) : [0, file.length - 1];
    const headers = new Headers({ ETag: etag, 'Content-Length': String(end - start + 1) });
    if (range) headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + file.length);
    const bytes = file.slice(start, end + 1);
    return inject({ request, path, range, file, bytes, headers }) ??
      new Response(bytes, { status: range ? 206 : 200, headers });
  };
}

const open = (f, log = [], inject) => openHistoryIndex({ ...f.args, fetcher: server(f.files, log, inject) });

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
