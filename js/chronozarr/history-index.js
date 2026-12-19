// Optional, snapshot-pinned reads of the ordinary Zarr packets for one level-0 pixel.
import { codecLoaders } from './codec-loaders.js';
import { anySignal, isAbort } from './http.js';
import { decodeSpec, DTYPES, parseRoot, parseStorage } from './metadata.js';
import { MainThreadDecoder } from './pool.js';
import { indexByteLength, parseShardIndex } from './shard.js';

const PROFILE = 'exact-pixel-history-v1';
const OVERVIEW_PROFILE = 'overview-pixel-history-v1';
const OVERVIEW_TILE = 512;
const OVERVIEW_REQUEST_TIMEOUT_MS = 10_000;
const PAGE_DATES = 16;
const PACKET_EDGE = 32;
const PAIR_BYTES = 16;
const EMPTY = 0xffffffffffffffffn;
const SHA256 = /^[a-f0-9]{64}$/;
const STRONG_ETAG = /^"[\x21\x23-\x7e]+"$/;
const textDecoder = new TextDecoder();

export class HistoryIndexUnavailable extends Error {
  name = 'HistoryIndexUnavailable';
}

export class HistorySnapshotMismatch extends Error {
  name = 'HistorySnapshotMismatch';
}

function directoryUrl(input) {
  const base = new URL(input, globalThis.location?.href);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) {
    throw new TypeError('A history snapshot needs an HTTP(S) URL without embedded credentials');
  }
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  return (key) => {
    const url = new URL(key.split('/').map(encodeURIComponent).join('/'), base);
    url.search = base.search;
    return url;
  };
}

function propagateAbort(error, signal) {
  signal?.throwIfAborted();
  if (isAbort(error)) throw error;
}

function digest(value) {
  return typeof value === 'string' && SHA256.test(value);
}

async function matchesDigest(bytes, expected) {
  const hash = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('') === expected;
}

function parseJson(bytes) {
  try {
    return JSON.parse(textDecoder.decode(bytes));
  } catch {
    throw new Error('History metadata is not valid JSON');
  }
}

function objectRef(ref) {
  return Array.isArray(ref) && (ref.length === 2 || ref.length === 3) && digest(ref[0]) &&
    Number.isSafeInteger(ref[1]) && ref[1] > 0;
}

async function discard(response) {
  await response.body?.cancel().catch(() => {});
}

function identityCoding(response) {
  return (response.headers.get('Content-Encoding') ?? 'identity').toLowerCase() === 'identity';
}

function transport(fetcher) {
  const origin = globalThis.location?.origin;

  async function get(url, signal, headers) {
    signal?.throwIfAborted();
    try {
      return await fetcher(new Request(url, { signal, headers }));
    } catch (error) {
      propagateAbort(error, signal);
      throw new Error('Could not read a history snapshot object');
    }
  }

  async function verify(response, expected, length) {
    if (response.status !== 200) {
      await discard(response);
      throw new Error('Pinned history object unavailable (HTTP ' + response.status + ')');
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if ((length !== undefined && bytes.length !== length) || !await matchesDigest(bytes, expected)) {
      throw new HistorySnapshotMismatch('Whole object differs from its pinned history identity');
    }
    return bytes;
  }

  const whole = async (url, expected, length, signal) => verify(await get(url, signal), expected, length);
  function pinned(url, [expected, size, etag], signal) {
    // A single Range can cross origins without an OPTIONS request. The pinned
    // ETag and exact range still have to match the response before using it.
    const conditional = !origin || new URL(url).origin === origin;
    let body;
    let firstRead;
    let verifiedRange = false;
    const readWhole = () => body ??= whole(url, expected, size, signal);
    async function readRange(offset, length, end) {
      if (!body && typeof etag === 'string' && STRONG_ETAG.test(etag)) {
        let response;
        try {
          const headers = { Range: 'bytes=' + offset + '-' + end };
          if (conditional) headers['If-Match'] = etag;
          response = await get(url, signal, headers);
        } catch (error) {
          propagateAbort(error, signal);
          // A host may decline a range and still serve an ordinary GET.
        }
        if (response?.status === 200) {
          if (body) await discard(response);
          else body = verify(response, expected, size);
        } else if (response?.status === 206 && !response.redirected && identityCoding(response) &&
                   response.headers.get('ETag') === etag &&
                   response.headers.get('Content-Range')?.toLowerCase() === 'bytes ' + offset + '-' + end + '/' + size &&
                   (response.headers.get('Content-Length') ?? String(length)) === String(length)) {
          try {
            const partial = new Uint8Array(await response.arrayBuffer());
            if (partial.length === length) {
              verifiedRange = true;
              return partial;
            }
          } catch (error) {
            propagateAbort(error, signal);
          }
        } else if (response) {
          await discard(response);
        }
      }
      return (await readWhole()).subarray(offset, end + 1);
    }
    return {
      whole: readWhole,
      async range(offset, length) {
        const end = offset + length - 1;
        if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) ||
            !Number.isSafeInteger(end) || offset < 0 || length <= 0 || end >= size) {
          throw new Error('History byte range is outside its pinned object');
        }
        // A shard that declines its first range needs just one verified whole read.
        // Once a partial succeeds, its remaining bands can fetch their own exact ranges.
        if (firstRead) await firstRead;
        signal?.throwIfAborted();
        if (body || verifiedRange) return readRange(offset, length, end);
        firstRead = readRange(offset, length, end);
        try {
          return await firstRead;
        } finally {
          firstRead = null;
        }
      },
    };
  }
  return { whole, pinned };
}

const sameShape = (a, b) => a?.length === b.length && b.every((value, i) => a[i] === value);

function packetLayout(meta, path, shape, outer, inner, baseUrl) {
  // Reuse the ordinary reader's Zarr header and codec checks, then narrow them to the history profile.
  const storage = parseStorage(meta, { path, rank: shape.length, baseUrl });
  const [bytes, zstd] = storage.innerCodecs;
  const encoding = meta.chunk_key_encoding;
  if (!Object.hasOwn(DTYPES, storage.dtype) || !sameShape(storage.shape, shape) ||
      !shape.every((n) => Number.isSafeInteger(n) && n > 0) ||
      !storage.sharded || !sameShape(storage.shardShape, outer) || !sameShape(storage.innerShape, inner) ||
      storage.indexAtStart || !storage.indexHasCrc || storage.innerCodecs.length !== 2 ||
      bytes?.name !== 'bytes' || (bytes.configuration?.endian ?? 'little') !== 'little' || zstd?.name !== 'zstd' ||
      encoding?.name !== 'default' || (encoding.configuration?.separator ?? '/') !== '/') {
    throw new HistoryIndexUnavailable('The canonical array does not use the exact pixel history layout');
  }
  return storage;
}

function validateMirror(raw, consolidated) {
  if (consolidated === undefined) return;
  // Consolidation may normalize JSON attributes unrelated to a point read. Compare the fields that
  // determine the meaning of the stored values and the byte layout.
  const fields = ['data_type', 'shape', 'dimension_names', 'fill_value', 'chunk_grid', 'chunk_key_encoding', 'codecs'];
  const stable = (value) => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]))
    : item);
  if (fields.some((key) => stable(raw[key]) !== stable(consolidated?.[key])) ||
      !Object.is(raw.fill_value, consolidated?.fill_value)) {
    throw new HistorySnapshotMismatch('Consolidated and standalone history array metadata disagree');
  }
}

function view(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

async function finishReads(reads) {
  const results = await Promise.allSettled(reads);
  const failures = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
  if (failures.length) {
    throw failures.find((error) => error instanceof HistorySnapshotMismatch) ??
      failures.find((error) => !isAbort(error)) ?? failures[0];
  }
}

function readPair(pairs, at, payloadBytes) {
  const offset = pairs.getBigUint64(at, true);
  const length = pairs.getBigUint64(at + 8, true);
  if (offset === EMPTY && length === EMPTY) return null;
  if (length === 0n || offset + length > BigInt(payloadBytes)) throw new Error('Invalid history packet range');
  return [Number(offset), Number(length)];
}

// A damaged/unavailable directory page may use the same native shard and its standard Zarr index.
// Identity failures here must reach the caller so it cannot read a different revision as fallback.
function nativeSampler(object, payloadBytes, nPackets, decode, signal) {
  let entries;
  return async (packet, indexedPair) => {
    if (indexedPair) {
      try {
        const pair = indexedPair();
        return pair === null ? null : await decode(await object.range(...pair));
      } catch (error) {
        if (error instanceof HistorySnapshotMismatch) throw error;
        propagateAbort(error, signal);
      }
    }
    const body = await object.whole();
    entries ??= parseShardIndex(body.subarray(payloadBytes), nPackets, true, 'history shard', payloadBytes);
    const offset = entries[packet * 2];
    if (offset === -1) return null;
    const length = entries[packet * 2 + 1];
    if (length <= 0) throw new Error('Invalid native history packet length');
    return decode(body.subarray(offset, offset + length));
  };
}

async function openLayout(store, manifest, whole, signal, rootBytes) {
  if (rootBytes && !await matchesDigest(rootBytes, manifest.root)) {
    throw new HistorySnapshotMismatch('The open Zarr root differs from the pinned history snapshot');
  }
  const root = parseJson(rootBytes ?? await whole(store('zarr.json'), manifest.root, undefined, signal));
  const baseUrl = store('');
  const { cz } = parseRoot(root, baseUrl);
  const variable = cz.variable ?? 'data';
  if (variable === '.' || variable === '..' || /[\/\\:\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(variable)) {
    throw new HistorySnapshotMismatch('The history data array needs a safe single-segment name');
  }
  const dataPath = '0/' + variable;
  const [data, mask] = await Promise.all([
    whole(store(dataPath + '/zarr.json'), manifest.data, undefined, signal).then(parseJson),
    manifest.mask === null ? null : whole(store('0/mask/zarr.json'), manifest.mask, undefined, signal).then(parseJson),
  ]);
  const [nTime, nBand, height, width] = data?.shape ?? [];
  const edge = data?.chunk_grid?.configuration?.chunk_shape?.[2];
  if ((cz.mask_variable === 'mask') !== (mask !== null) || cz.times.length !== nTime || cz.bands?.length !== nBand ||
      !Number.isInteger(edge) || edge < PACKET_EDGE || edge > 512 || edge % PACKET_EDGE !== 0) {
    throw new HistoryIndexUnavailable('The canonical root does not describe an exact pixel history store');
  }
  validateMirror(data, root.consolidated_metadata?.metadata?.[dataPath]);
  if (mask) validateMirror(mask, root.consolidated_metadata?.metadata?.['0/mask']);
  const dataStorage = packetLayout(data, dataPath, [nTime, nBand, height, width], [1, nBand, edge, edge], [1, 1, PACKET_EDGE, PACKET_EDGE], baseUrl);
  const maskStorage = mask === null ? null :
    packetLayout(mask, '0/mask', [nTime, height, width], [1, edge, edge], [1, PACKET_EDGE, PACKET_EDGE], baseUrl);
  if (maskStorage && (maskStorage.dtype !== 'uint8' || maskStorage.fillValue !== 0)) {
    throw new HistoryIndexUnavailable('The canonical history mask must store uint8 with fill value zero');
  }
  return { nTime, nBand, height, width, edge, dataPath, dataStorage, maskStorage };
}

/**
 * Open a manifest hash obtained from trusted publication metadata, against the immutable Zarr generation
 * it describes. A custom fetcher takes a Request, just as it does in openStore.
 */
export async function openHistoryIndex({ storeUrl, indexUrl, manifestSha256, fetcher = fetch, signal, rootBytes }) {
  if (!digest(manifestSha256)) throw new TypeError('A trusted SHA-256 history manifest digest is required');
  const store = directoryUrl(storeUrl);
  const index = directoryUrl(indexUrl);
  const { whole, pinned } = transport(fetcher);
  const pathOf = (ref) => index('objects/' + ref[0]);
  let manifest;
  try {
    manifest = parseJson(await whole(index('manifest.json'), manifestSha256, undefined, signal));
  } catch (error) {
    if (error instanceof HistorySnapshotMismatch) throw error;
    propagateAbort(error, signal);
    throw new HistoryIndexUnavailable('The pinned history manifest is unavailable');
  }
  if (manifest?.profile !== PROFILE || !digest(manifest.root) || !digest(manifest.data) ||
      !(manifest.mask === null || digest(manifest.mask)) || !manifest.tiles || Array.isArray(manifest.tiles) ||
      typeof manifest.tiles !== 'object') {
    throw new HistoryIndexUnavailable('The pinned history manifest has an unsupported format');
  }

  const { nTime, nBand, height, width, edge, dataPath, dataStorage, maskStorage } = await openLayout(store, manifest, whole, signal, rootBytes);
  const dtype = dataStorage.dtype;
  const hasMask = maskStorage !== null;
  const cellsPerEdge = edge / PACKET_EDGE;
  const nCells = cellsPerEdge ** 2;
  const nChannels = nBand + Number(hasMask);
  const dataSpec = decodeSpec(dataStorage);
  const maskSpec = hasMask ? decodeSpec(maskStorage) : null;
  const decoder = new MainThreadDecoder({ codecLoaders });

  async function read(x, y, bands, dates, { signal: owner = signal, onDate } = {}) {
    owner?.throwIfAborted();
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= width || y < 0 || y >= height ||
        !Array.isArray(bands) || !Array.from(bands).every((b) => Number.isInteger(b) && b >= 0 && b < nBand) ||
        !Array.isArray(dates) || !Array.from(dates).every((t) => Number.isInteger(t) && t >= 0 && t < nTime)) {
      throw new RangeError('Invalid pixel, bands or dates for an exact history');
    }
    const values = new DTYPES[dtype].Array(dates.length * bands.length).fill(dataStorage.fillValue);
    const validity = hasMask ? new Uint8Array(dates.length) : null;
    if (!dates.length || (!bands.length && !hasMask)) return { values, validity };
    const row = Math.floor(y / edge);
    const col = Math.floor(x / edge);
    const tileRef = manifest.tiles[row + '/' + col];
    let tile;
    try {
      if (!objectRef(tileRef)) throw new Error('Missing history tile receipt');
      tile = parseJson(await whole(pathOf(tileRef), tileRef[0], tileRef[1], owner));
      if (!sameShape(tile?.tile, [row, col]) || !Array.isArray(tile.pages) ||
          tile.pages.length !== Math.ceil(nTime / PAGE_DATES)) throw new Error('Invalid history tile receipt');
    } catch (error) {
      if (error instanceof HistorySnapshotMismatch) throw error;
      propagateAbort(error, owner);
      throw new HistoryIndexUnavailable('The pinned history tile receipt is unavailable');
    }

    const cell = Math.floor(y % edge / PACKET_EDGE) * cellsPerEdge + Math.floor(x % edge / PACKET_EDGE);
    const pixel = y % PACKET_EDGE * PACKET_EDGE + x % PACKET_EDGE;
    const channels = [...new Set(bands)].sort((a, b) => a - b);
    if (hasMask) channels.push(nBand);
    const firstChannel = channels[0];
    const lastChannel = channels.at(-1);
    const slotsByDate = new Map();
    const datesByPage = new Map();
    dates.forEach((t, slot) => {
      if (!slotsByDate.has(t)) {
        slotsByDate.set(t, []);
        const page = Math.floor(t / PAGE_DATES);
        if (!datesByPage.has(page)) datesByPage.set(page, []);
        datesByPage.get(page).push(t);
      }
      slotsByDate.get(t).push(slot);
    });
    const slotsByBand = new Map();
    bands.forEach((b, slot) => {
      if (!slotsByBand.has(b)) slotsByBand.set(b, []);
      slotsByBand.get(b).push(slot);
    });

    for (const [page, selectedDates] of datesByPage) {
      const first = page * PAGE_DATES;
      const count = Math.min(PAGE_DATES, nTime - first);
      const section = tile.pages[page];
      if (!Array.isArray(section?.shards) || section.shards.length !== count ||
          !section.shards.every((refs) => Array.isArray(refs) && refs.length === 2 &&
            refs.every((ref) => ref === null || objectRef(ref)) && (hasMask || refs[1] === null))) {
        throw new HistoryIndexUnavailable('The pinned history tile has an invalid date directory');
      }
      const rowBytes = count * PAIR_BYTES;
      const pageRef = section.index;
      let records;
      if (objectRef(pageRef) && pageRef[1] === nCells * nChannels * rowBytes) {
        try {
          const base = (cell * nChannels + firstChannel) * rowBytes;
          const length = (lastChannel - firstChannel + 1) * rowBytes;
          records = view(await pinned(pathOf(pageRef), pageRef, owner).range(base, length));
        } catch (error) {
          propagateAbort(error, owner);
          // The authenticated tile receipt remains sufficient to verify native shards.
        }
      }

      async function readDate(t) {
        const local = t - first;
        const refs = section.shards[local];
        const paths = [dataPath + '/c/' + t + '/0/' + row + '/' + col, '0/mask/c/' + t + '/' + row + '/' + col];
        const natives = refs.map((ref, i) => {
          if (!ref) return null;
          const nPackets = (i === 0 ? nBand : 1) * nCells;
          const payloadBytes = ref[1] - indexByteLength(nPackets, true);
          if (payloadBytes < 0) throw new HistorySnapshotMismatch('Pinned history shard is shorter than its standard index');
          const object = pinned(store(paths[i]), ref, owner);
          const spec = i === 0 ? dataSpec : maskSpec;
          const decode = (bytes) => decoder.decode(bytes, 0, owner, spec);
          return { payloadBytes, sample: nativeSampler(object, payloadBytes, nPackets, decode, owner) };
        });
        const readChannel = async (channel) => {
          const mask = channel === nBand;
          const native = natives[Number(mask)];
          if (!native) return;
          const { payloadBytes, sample } = native;
          const indexedPair = records && (() => readPair(records, (channel - firstChannel) * rowBytes + local * PAIR_BYTES, payloadBytes));
          const packet = (mask ? 0 : channel * nCells) + cell;
          const chunk = await sample(packet, indexedPair);
          owner?.throwIfAborted();
          if (!chunk) return;
          for (const dateSlot of slotsByDate.get(t)) {
            if (mask) validity[dateSlot] = chunk[pixel];
            else for (const bandSlot of slotsByBand.get(channel)) {
              // Copy within the same typed array type to preserve float32 bit patterns.
              values.set(chunk.subarray(pixel, pixel + 1), dateSlot * bands.length + bandSlot);
            }
          }
        };
        // A date has independent band packets. Bound the range fan-out even when the
        // caller requests many bands, without making each band wait for the previous one.
        for (let offset = 0; offset < channels.length; offset += 4) {
          await finishReads(channels.slice(offset, offset + 4).map(readChannel));
        }
        owner?.throwIfAborted();
        if (onDate) for (const slot of slotsByDate.get(t)) {
          const start = slot * bands.length;
          onDate(t, values.subarray(start, start + bands.length), validity?.[slot] ?? null);
        }
      }
      for (let offset = 0; offset < selectedDates.length; offset += 6) {
        await finishReads(selectedDates.slice(offset, offset + 6).map(readDate));
      }
    }
    owner?.throwIfAborted();
    return { values, validity };
  }

  return { width, height, nTime, nBand, dtype, hasMask, read };
}

function generationPath(input) {
  const url = new URL(input);
  if (url.search || url.hash) throw new Error('The overview history needs a path-versioned store URL');
  return directoryUrl(url)('').href;
}

/** Read exact single-pixel histories at the displayed overview level. */
export async function readOverviewHistory({
  storeUrl, indexUrl, manifestSha256, rootBytes, fetcher = fetch, signal,
  level: { lod, width, height, nBand, nTime }, dtype, hasMask, hasCoverage, x, y, dates, onDate,
}) {
  if (lod < 1 || !Object.hasOwn(DTYPES, dtype) || !digest(manifestSha256) || !rootBytes ||
      !Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= width || y < 0 || y >= height ||
      dates.some((t) => !Number.isInteger(t) || t < 0 || t >= nTime)) {
    throw new HistoryIndexUnavailable('Invalid overview history request');
  }
  if (!dates.length) return;
  try {
    const index = directoryUrl(indexUrl);
    const { whole } = transport(fetcher);
    const read = async (path, expected, length) => {
      const timeout = AbortSignal.timeout(OVERVIEW_REQUEST_TIMEOUT_MS);
      const requestSignal = signal ? anySignal([signal, timeout]) : timeout;
      try {
        return await whole(index(path), expected, length, requestSignal);
      } catch (error) {
        // A response body can report AbortError even when the request timed out.
        requestSignal.throwIfAborted();
        throw error;
      }
    };
    const readObject = (ref) => {
      if (!objectRef(ref)) throw new Error('Invalid overview history object');
      return read('objects/' + ref[0], ref[0], ref[1]);
    };
    const manifest = parseJson(await read('manifest.json', manifestSha256));
    const layout = manifest?.levels?.[lod];
    if (manifest?.profile !== OVERVIEW_PROFILE || !digest(manifest.root) ||
        generationPath(manifest.storeUrl) !== generationPath(storeUrl) ||
        !await matchesDigest(rootBytes, manifest.root) ||
        !sameShape(layout?.shape, [nTime, nBand, height, width]) || layout.dtype !== dtype ||
        layout.mask !== hasMask || layout.coverage !== hasCoverage) {
      throw new Error('The overview index does not describe the open store and level');
    }

    const row = Math.floor(y / OVERVIEW_TILE);
    const col = Math.floor(x / OVERVIEW_TILE);
    const tile = parseJson(await readObject(layout.tiles[row + '/' + col]));
    if (!sameShape(tile?.tile, [lod, row, col]) || !Array.isArray(tile.pages) ||
        tile.pages.length !== Math.ceil(nTime / PAGE_DATES)) {
      throw new Error('Invalid overview history tile');
    }
    const tileWidth = Math.min(OVERVIEW_TILE, width - col * OVERVIEW_TILE);
    const tileHeight = Math.min(OVERVIEW_TILE, height - row * OVERVIEW_TILE);
    const blockCols = Math.ceil(tileWidth / PACKET_EDGE);
    const blockRows = Math.ceil(tileHeight / PACKET_EDGE);
    const blockCol = Math.floor(x % OVERVIEW_TILE / PACKET_EDGE);
    const blockRow = Math.floor(y % OVERVIEW_TILE / PACKET_EDGE);
    const blockWidth = Math.min(PACKET_EDGE, tileWidth - blockCol * PACKET_EDGE);
    const blockHeight = Math.min(PACKET_EDGE, tileHeight - blockRow * PACKET_EDGE);
    const cells = blockWidth * blockHeight;
    const pixel = y % PACKET_EDGE * blockWidth + x % PACKET_EDGE;
    const { Array: Values, bytes: elementBytes } = DTYPES[dtype];
    const decoder = new MainThreadDecoder({ codecLoaders });

    const pages = new Map();
    for (const t of dates) {
      const page = Math.floor(t / PAGE_DATES);
      if (!pages.has(page)) pages.set(page, []);
      pages.get(page).push(t);
    }

    async function readPage([page, selected]) {
      const directory = parseJson(await readObject(tile.pages[page]));
      if (!Array.isArray(directory?.blocks) || directory.blocks.length !== blockRows * blockCols) {
        throw new Error('Invalid overview history page directory');
      }
      const first = page * PAGE_DATES;
      const count = Math.min(PAGE_DATES, nTime - first);
      const dataElements = count * nBand * cells;
      const dataBytes = dataElements * elementBytes;
      const planeBytes = count * cells;
      const bytes = dataBytes + (Number(hasMask) + Number(hasCoverage)) * planeBytes;
      const spec = { key: 'overview-' + bytes, dtype: 'uint8', shape: [bytes], codecs: [{ name: 'bytes' }, { name: 'zstd' }] };
      const packed = await decoder.decode(await readObject(directory.blocks[blockRow * blockCols + blockCol]), 0, signal, spec);
      signal?.throwIfAborted();
      const data = new Values(packed.buffer, packed.byteOffset, dataElements);
      for (const t of selected) {
        signal?.throwIfAborted();
        const local = t - first;
        const values = new Values(nBand);
        for (let b = 0; b < nBand; b++) {
          const at = (local * nBand + b) * cells + pixel;
          values.set(data.subarray(at, at + 1), b);
        }
        const at = local * cells + pixel;
        const validity = hasMask ? packed[dataBytes + at] : null;
        const coverage = hasCoverage ? packed[dataBytes + Number(hasMask) * planeBytes + at] : null;
        onDate(t, values, validity, coverage);
      }
    }

    // Give the page nearest the current map date the link first.
    const pending = [...pages];
    await readPage(pending[0]);
    for (let i = 1; i < pending.length; i += 4) {
      await finishReads(pending.slice(i, i + 4).map(readPage));
    }
  } catch (error) {
    propagateAbort(error, signal);
    const message = error?.name === 'TimeoutError'
      ? 'An overview history request timed out'
      : 'The overview history could not be verified';
    throw new HistoryIndexUnavailable(message, { cause: error });
  }
}
