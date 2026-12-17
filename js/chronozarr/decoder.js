// chronozarr reader (spec 0.3.x and 0.4.x). No DOM. Runs in browsers (decode workers) and Node.
//
// Coordinates: (lod, row, col, t). Logical cells use level 0's inner spatial shape at every level,
// typed by the store's dtype (uint8, uint16, int16 or float32). The native profile stores one timestep
// as one inner chunk (1, n_band, chunkH, chunkW); other declared layouts are assembled by array-reader.js.
//
// Reading is done here rather than through zarrita's Array so that fetching and decoding are separate
// steps: chunk bytes are fetched with one range request (shard index cached per shard, cancellable), then
// decoded in a worker pool. zarrita's codec registry (zstd, gzip, blosc) comes from js/vendor, never a CDN.
//
// Memory is tiered (cache.js): decoded arrays for chunks near the view, compressed bytes for chunks farther
// away, under one joint cap (1.5 GiB from 8 GB of device memory, 768 MiB below). Background prefetch draws from
// a speculative allowance (16 MB at open, then a share of the measured bandwidth) and never takes the last
// request slots from demand reads. It is modest while the viewer is idle (a horizon of timesteps around t and a
// byte cap per idle episode, sized by the measured bandwidth) and covers the whole axis only for playback.
//
// An open store is a snapshot of the root zarr.json it was opened with: `times` and the level shapes
// never change afterwards. When the store grows (`chronozarr append`), every
// chunk the reader knows keeps decoding, but the new timesteps stay invisible until the store is opened again: a
// reader does not extend its own `times`, so showing them is a reload (call openStore again). One thing does move
// under a running reader: the trailing time shard of each cell is replaced by a longer object, so the length
// `shard_bytes` lists for it goes stale, and an end-located index read with that length lands on the wrong bytes.
// The reader heals this itself (see #readShardIndex): it re-reads the root past the HTTP cache, adopts the new
// lengths and retries, and falls back to a suffix read when the lengths are still wrong. Old chunks keep their
// offsets, so indexes already cached stay valid and what a chunk decodes to never changes. `stats.recoveries` counts it.

import { BandwidthEstimator } from './bandwidth.js';
import { createArrayReader } from './array-reader.js';
import { ChunkCache, SpeculativeBudget } from './cache.js';
import { packAux, unpackAux } from './aux-cache.js';
import { packUint16, compactUint16At } from './compact.js';
import { FetchError, HttpStore, LimitedReadable, abortError, anySignal, isAbort, sleep } from './http.js';
import { redactText } from './redact.js';
import { RequestLimiter } from './limiter.js';
import { DTYPES, decodeSpec, isCellStorage, normalizeBands, parseSpatial, parseRoot, parseStorage, requireStore, sameCrs } from './metadata.js';
import { DecodePool, MainThreadDecoder, leaseDecodePool } from './pool.js';
import { ShardIndexError, parseShardIndex, shardIndexRange } from './shard.js';
import { registry } from '../vendor/zarrita/codecs.js';
import { codecLoaders } from './codec-loaders.js';

export { FetchError };

/** The part of zarrita the reader uses: the codec registry. Workers load the same module by URL. */
const ZARRITA_CODECS = { registry, codecLoaders };
const ZARRITA_CODECS_URL = new URL('../vendor/zarrita/codecs.js', import.meta.url).href;
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const DEFAULT_PREFETCH_CONCURRENCY = 6;
const WINDOW_BUDGET_FRACTION = 0.9;
const MAX_DEFAULT_WORKERS = 8;
const DEFAULT_MAX_REQUESTS = 12;
const PREFETCH_COOLDOWN_MS = 30000;
const SEEK_ABORT = Object.assign(new Error('Prefetch request cancelled by a seek'), { name: 'AbortError' });
/**
 * A shard whose index read disagreed with `shard_bytes` may have the root zarr.json re-read for it once per this interval,
 * and once a re-read has brought no new lengths (root unchanged, or unreadable) none is started for any shard for as long.
 */
const ROOT_REFETCH_INTERVAL_MS = 60000;
const DEFAULT_RETRY_DELAYS_MS = [200, 600, 1500];
const DEFAULT_SPECULATIVE_INITIAL_BYTES = 16 * MIB;
/**
 * Fraction of the measured bandwidth that speculative fetching earns once the initial allowance is spent:
 * a half while a demand read is pending or the estimate is young (under a second of transfer time), the whole
 * link when nothing is waiting and the estimate is established. Demand requests keep their own request slots
 * and go first, and prefetch starts nothing new while one is pending, so a busy link costs them little. A
 * smaller idle share caps cold-loop playback on a fast link at that fraction of the link: on the live Ucayali
 * store (a link of about 20 MB/s, 10 steps/s asked, median of 3 runs) an idle share of 0.5 achieved 8.2 steps/s,
 * 0.9 achieved 9.1 and 1.0 achieved 9.7.
 */
const SPECULATIVE_SHARE_PENDING = 0.5;
const SPECULATIVE_SHARE_IDLE = 1.0;
/**
 * Idle prefetch: timesteps either side of t it covers, bytes it may start per idle episode (at most idleBytes, and at most
 * what the measured link delivers in idleSeconds, so a slow link speculates less), and the quiet time after the last scrub or
 * playback that makes the viewer idle. On the Ucayali store (36 cells at level 0, 9 at level 1 of 1.4 MB) the 12-step horizon
 * was 150 to 250 MB in the 1.5 s after the first frame on a fast link, for a viewer that then shows one timestep.
 */
const DEFAULT_HORIZON_STEPS = 12;
const DEFAULT_IDLE_BYTES = 32 * MIB;
const DEFAULT_IDLE_SECONDS = 1;
const DEFAULT_IDLE_MS = 3000;
/**
 * Speculative requests in flight at once, over all jobs, carry about this many seconds of the measured link, so a frame's
 * request does not share it with a queue of requests nobody waits for: a request that shares a link with n others takes n + 1
 * times as long, and the frame a viewer is waiting for is one of them.
 */
const PREFETCH_FLIGHT_SECONDS = 1;
/** Mask and coverage: a tenth of the joint cap, at least 64 MiB, on top of it. Half holds decoded arrays;
 * half retains lossless compact arrays so decoded eviction does not cause another HTTP request. */
const AUX_SHARE = 0.1;
const AUX_MIN_BYTES = 64 * MIB;
/** Compressed size over decoded size assumed until chunks have been seen (Sentinel-2 reflectance: 0.65 to 0.72). */
const INITIAL_COMPRESSION_RATIO = 0.7;

/**
 * The one cap on decoded plus compressed chunk bytes: 1.5 GiB on machines reporting at least 8 GB of memory
 * (navigator.deviceMemory, which browsers cap at 8 and which Firefox and Safari do not provide), otherwise
 * 768 MiB. The compressed tier takes whatever the decoded tier does not use.
 */
export function defaultTotalBytes(deviceMemoryGb) {
  return deviceMemoryGb >= 8 ? 1.5 * GIB : 768 * MIB;
}

function auxBudget(totalBytes) {
  return Math.max(AUX_MIN_BYTES, Math.round(AUX_SHARE * totalBytes));
}

/**
 * The joint cap for the budgets a caller gave: `totalBytes` itself; the sum when both tiers were sized; else
 * `fallback`, raised to a single tier budget that is larger than it.
 */
function jointCap({ totalBytes, decodedBytes, compressedBytes }, fallback) {
  if (totalBytes !== undefined) return totalBytes;
  if (decodedBytes !== undefined && compressedBytes !== undefined) return decodedBytes + compressedBytes;
  return Math.max(fallback, decodedBytes ?? 0, compressedBytes ?? 0);
}

export function chunkKey(lod, row, col, t) {
  return `${lod}/${row}/${col}/${t}`;
}

/** Whether a failed index read looks like a stale `shard_bytes` length: unreadable or inconsistent bytes, or a 416 for the range. */
function isStaleHint(error) {
  return error instanceof ShardIndexError || error?.status === 416;
}

/**
 * How expensive it is to keep or fetch a timestep at signed distance `dt` from the one being viewed:
 * behind the scrub direction counts `behindFactor` times as much (double by default; movie playback never
 * goes back, so it uses a much larger factor). Prefetch order and eviction order both use it.
 */
export function scrubCost(dt, direction, behindFactor = 2, period = null) {
  if (period === null) return dt * direction >= 0 ? Math.abs(dt) : behindFactor * Math.abs(dt);
  // Circular time (a looping movie): a timestep is ahead by `ahead` steps or behind by the rest of the loop.
  const ahead = (((dt * direction) % period) + period) % period;
  return Math.min(ahead, behindFactor * (period - ahead));
}

/**
 * Timesteps 0..nTime-1 from cheapest to most expensive to keep around `t` (see scrubCost). With `loop`, time
 * is circular, so the first timesteps come right after the last ones: what a looping movie needs ahead of it.
 * With `stepStride`, keep only the current timestep and multiples of the stride.
 */
export function windowOrder(nTime, t, { direction = 1, behindFactor = 2, loop = false, stepStride = 1 } = {}) {
  const period = loop ? nTime : null;
  const cost = (step) => scrubCost(step - t, direction, behindFactor, period);
  const steps = Array.from({ length: nTime }, (_, i) => i);
  const candidates = stepStride === 1 ? steps : steps.filter((step) => step === t || step % stepStride === 0);
  return candidates.sort((a, b) => cost(a) - cost(b) || Math.abs(a - t) - Math.abs(b - t));
}

/** Stored values of one pixel per band, sampled directly from a raw or packed true-value chunk. */
export function samplePixelFrom(data, { nBand, chunkWidth, chunkHeight }, x, y) {
  const plane = chunkHeight * chunkWidth;
  const offset = y * chunkWidth + x;
  if (data.words) {
    const values = new Uint16Array(nBand);
    for (let b = 0; b < nBand; b++) values[b] = compactUint16At(data, b * plane + offset);
    return values;
  }
  const values = new data.constructor(nBand);
  for (let b = 0; b < nBand; b++) values[b] = data[b * plane + offset];
  return values;
}

function defaultWorkerCount() {
  if (typeof Worker === 'undefined') return 0;
  return Math.max(1, Math.min(MAX_DEFAULT_WORKERS, (globalThis.navigator?.hardwareConcurrency ?? 4) - 1));
}

let crossOriginBootstrapUrl = null;

/**
 * A module Worker running decode-worker.js. A page cannot start a worker from another origin (this package loaded
 * from a CDN): the constructor throws SecurityError, and the worker is started through a same-origin blob that
 * imports the real script instead. The `new Worker(new URL(...))` form stays literal so bundlers find the script.
 */
function spawnDecodeWorker() {
  if (crossOriginBootstrapUrl === null) {
    try {
      return new Worker(new URL('./decode-worker.js', import.meta.url), { type: 'module' });
    } catch (error) {
      if (error?.name !== 'SecurityError') throw error;
      const script = `import ${JSON.stringify(new URL('./decode-worker.js', import.meta.url).href)};`;
      crossOriginBootstrapUrl = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
    }
  }
  return new Worker(crossOriginBootstrapUrl, { type: 'module' });
}

/**
 * Open a chronozarr store.
 *
 * @param {string} baseUrl  URL of the store root (the directory holding zarr.json).
 * @param {object} [options]
 * @param {typeof fetch} [options.fetch]   fetch implementation (default: globalThis.fetch at call time).
 * @param {AbortSignal} [options.signal] cancels opening metadata reads; after opening, use per-read signals or close().
 * @param {object} [options.store]         a zarrita AsyncReadable to use instead of HTTP.
 * @param {boolean} [options.retainHistoryRoot] retain the root bytes for an external overview history index.
 * @param {number} [options.totalBytes]    cap on decoded plus compressed chunk bytes (default: see defaultTotalBytes). Naming both
 *   tier budgets below without this makes their sum the cap; naming one raises the default cap to it if it is larger.
 * @param {number} [options.decodedBytes]  ceiling on the decoded tier (default: none beyond the cap). `maxCacheBytes` is the same setting.
 * @param {number} [options.compressedBytes] ceiling on the compressed tier (default: none beyond the cap; 0 turns the tier off).
 * @param {number} [options.horizonSteps]  timesteps either side of t that idle prefetch covers (default 12).
 * @param {number} [options.idleBytes]     most bytes of speculative traffic idle prefetch may start per idle episode (default 32 MiB).
 * @param {number} [options.idleSeconds]   seconds of the measured bandwidth idle prefetch may spend per idle episode, when that is less than idleBytes (default 1).
 * @param {number} [options.idleMs]        quiet time after the last scrub or playback after which the viewer counts as idle (default 3000).
 * @param {number} [options.speculativeBytesInitial] bytes of prefetch allowed before bandwidth is measured (default 16 MB).
 * @param {number} [options.maxRequests]   cap on concurrent requests to the store (default 12).
 * @param {number[]} [options.retryDelaysMs] delays before each retry of a failed request (default [200, 600, 1500]).
 * @param {number} [options.workers]       decode workers (default: cores - 1, at most 8, none without Worker).
 * @param {() => object} [options.spawnWorker] creates a worker (tests); default: js/chronozarr/decode-worker.js. Workers that cannot
 *   be started (not even through the cross-origin bootstrap) are logged once and decoding happens on the main thread.
 * @param {boolean} [options.suffixRequests] send `Range: bytes=-N` for shard indexes when the shard's size is not
 *   known (one request, but a CORS preflight on cross-origin hosts) instead of HEAD + range (two simple requests).
 * @param {() => number} [options.clock]   millisecond clock for bandwidth and the speculative allowance (default performance.now).
 */
export async function openStore(baseUrl, options = {}) {
  const clock = options.clock ?? (() => performance.now());
  const network = { requests: 0, bytes: 0, deduped: 0 };
  const bandwidth = new BandwidthEstimator(clock);
  const maxRequests = options.maxRequests ?? DEFAULT_MAX_REQUESTS;
  const limiter = new RequestLimiter(maxRequests, { reserve: Math.floor(maxRequests / 4) });
  const io = { limiter, network, bandwidth };
  const readable = options.store
    ? new LimitedReadable(options.store, io)
    : new HttpStore(baseUrl, {
        ...io,
        fetch: options.fetch ?? ((request) => globalThis.fetch(request)),
        retryDelaysMs: options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS,
        suffixRequests: options.suffixRequests ?? false,
      });

  const rootBytes = await readable.get('/zarr.json', { signal: options.signal });
  requireStore(rootBytes, baseUrl, 'root zarr.json not found');
  const root = parseStoreJson(rootBytes, baseUrl, 'root zarr.json');
  const { cz, datasets, notes } = parseRoot(root, baseUrl);
  normalizeBands(cz, baseUrl);
  const variable = cz.variable ?? 'data';

  // One GET for everything when the root carries consolidated metadata, else one GET per array.
  const consolidated = root.consolidated_metadata?.metadata ?? {};
  const readMeta = async (path, { required }) => {
    if (consolidated[path]) return consolidated[path];
    const bytes = await readable.get(`/${path}/zarr.json`, { signal: options.signal });
    requireStore(bytes || !required, baseUrl, `${path}/zarr.json not found`);
    return bytes ? parseStoreJson(bytes, baseUrl, `${path}/zarr.json`) : null;
  };
  const names = { data: variable, mask: cz.mask_variable ?? null, coverage: cz.coverage_variable ?? null };
  const readArrays = (name) => Promise.all(datasets.map((ds) => readMeta(`${ds.path}/${name}`, { required: true })));
  const [dataMetas, maskMetas, coverageMetas] = await Promise.all([
    readArrays(names.data),
    names.mask ? readArrays(names.mask) : null,
    names.coverage ? readArrays(names.coverage) : null,
  ]);
  if (options.signal?.aborted) throw abortError();

  const storage = {
    data: dataMetas.map((meta, lod) => parseStorage(meta, { path: `${datasets[lod].path}/${names.data}`, rank: 4, baseUrl, notes })),
    mask: maskMetas?.map((meta, lod) => parseStorage(meta, { path: `${datasets[lod].path}/${names.mask}`, rank: 3, baseUrl, notes })) ?? null,
    coverage: coverageMetas?.map((meta, lod) => parseStorage(meta, { path: `${datasets[lod].path}/${names.coverage}`, rank: 3, baseUrl, notes })) ?? null,
  };
  const specs = {};
  for (const kind of ['data', 'mask', 'coverage']) {
    if (!storage[kind]) continue;
    specs[kind] = storage[kind].map(decodeSpec);
    requireStore(storage[kind].every((s) => s.dtype === storage[kind][0].dtype), baseUrl, `levels use different data types in ${names[kind]}`);
    for (const s of storage[kind]) for (const codec of s.innerCodecs) requireStore(registry.has(codec.name), baseUrl, `unsupported codec ${codec.name}`);
  }
  for (const kind of ['mask', 'coverage']) {
    requireStore(!storage[kind] || storage[kind][0].dtype === 'uint8', baseUrl, `${names[kind]} must be uint8, got ${storage[kind]?.[0].dtype}`);
  }

  const mem = globalThis.navigator?.deviceMemory;
  const decodedBytes = options.decodedBytes ?? options.maxCacheBytes;
  const budgets = {
    totalBytes: jointCap({ totalBytes: options.totalBytes, decodedBytes, compressedBytes: options.compressedBytes }, defaultTotalBytes(mem)),
    decodedBytes,
    compressedBytes: options.compressedBytes,
    speculativeBytesInitial: options.speculativeBytesInitial ?? DEFAULT_SPECULATIVE_INITIAL_BYTES,
  };
  const policy = {
    horizonSteps: options.horizonSteps ?? DEFAULT_HORIZON_STEPS,
    idleBytes: options.idleBytes ?? DEFAULT_IDLE_BYTES,
    idleSeconds: options.idleSeconds ?? DEFAULT_IDLE_SECONDS,
    idleMs: options.idleMs ?? DEFAULT_IDLE_MS,
  };

  const geometry = dataMetas.map((meta, lod) => parseSpatial(meta, cz, lod, baseUrl, notes));
  const transform = geometry[0].transform;
  for (let lod = 0; lod < geometry.length; lod++) {
    const expected = [transform[0] * 2 ** lod, 0, transform[2], 0, transform[4] * 2 ** lod, transform[5]];
    requireStore(JSON.stringify(geometry[lod].transform) === JSON.stringify(expected), baseUrl, `level ${lod} is not a factor-two north-up overview`);
    requireStore(await sameCrs(geometry[lod], geometry[0]), baseUrl, `level ${lod} CRS differs from level 0`);
    const shape = dataMetas[lod].shape;
    requireStore(shape[2] === Math.ceil(dataMetas[0].shape[2] / 2 ** lod) && shape[3] === Math.ceil(dataMetas[0].shape[3] / 2 ** lod), baseUrl, `level ${lod} shape does not match factor-two pyramid`);
    for (const metas of [maskMetas, coverageMetas]) if (metas) {
      const aux = parseSpatial(metas[lod], { ...cz, levels: undefined }, lod, baseUrl, notes);
      requireStore(JSON.stringify(aux.transform) === JSON.stringify(expected) && await sameCrs(aux, geometry[0]) && JSON.stringify(metas[lod].shape) === JSON.stringify([shape[0], shape[2], shape[3]]), baseUrl, `level ${lod} auxiliary geometry, CRS or shape disagrees with data`);
    }
  }

  const workers = options.workers ?? defaultWorkerCount();
  const chunkSpecs = [...new Map(Object.values(specs).flat().map((spec) => [spec.key, spec])).values()];
  let decoder;
  if (workers > 0) {
    const fallback = new MainThreadDecoder(ZARRITA_CODECS);
    const init = { type: 'init', zarritaUrl: ZARRITA_CODECS_URL, warm: chunkSpecs };
    try {
      decoder = options.spawnWorker
        ? new DecodePool({ size: workers, spawn: options.spawnWorker, init, fallback })
        : leaseDecodePool({ key: `${ZARRITA_CODECS_URL}|${workers}`, size: workers, spawn: spawnDecodeWorker, init, fallback });
    } catch (error) {
      console.warn(`chronozarr: cannot start decode workers (${error.name}: ${error.message}); decoding on the main thread`);
      decoder = fallback;
    }
  } else {
    decoder = new MainThreadDecoder(ZARRITA_CODECS);
  }
  // openStore holds the decoder (and its lease on the shared workers) until the store exists and owns it.
  try {
    for (const spec of chunkSpecs) decoder.warm?.(spec);

    return new ChronoStore({
      url: baseUrl,
      cz,
      notes,
      datasets,
      names,
      levelMirror: cz.levels ?? null,
      rootBytes,
      retainHistoryRoot: options.retainHistoryRoot,
      transform,
      crs: geometry[0],
      dataMetas,
      storage,
      specs,
      readable,
      decoder,
      network,
      bandwidth,
      limiter,
      clock,
      budgets,
      policy,
    });
  } catch (error) {
    decoder.close();
    throw error;
  }
}

function parseStoreJson(bytes, baseUrl, key) {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    // Parser errors can quote the response, including a URL or token echoed by the host.
    const message = `${key} does not contain valid JSON`;
    if (key === 'root zarr.json') throw new SyntaxError(redactText(`${baseUrl}: ${message}`, baseUrl));
    requireStore(false, baseUrl, message);
  }
}

export class ChronoStore {
  #readable;
  #decoder;
  #storage;
  #specs;
  #arrayReaders;
  #names;
  #cache;
  #compact = false;
  #compactRatio = 1;
  #auxCache;
  // Binary masks need at most one bit/pixel; observed nonbinary masks raise this estimate.
  #maskPackedRatio = 1 / 8;
  #clock;
  #now;
  #inflight = new Map();
  #closeController = new AbortController();
  #shardIndexes = new Map();
  #shardBytes;
  /** Bumped each time a re-read root replaces `#shardBytes`; an index read compares it with the value it started under. */
  #hintEpoch = 0;
  /** The root re-read in flight (never rejects), shared by every shard that fails while it runs. */
  #rootRefresh = null;
  /** Clock time of the last root re-read started for each shard (by its cache key). */
  #recoveredAt = new Map();
  /** Clock time of the last root re-read that brought no new `shard_bytes`, or null. */
  #noNewHintsAt = null;
  #recoveries = { rootRefetches: 0, retried: 0, suffixFallbacks: 0, suppressed: 0 };
  /** Requests a demand read waits for (see #count), and the holds of holdDemand(). */
  #demandInflight = 0;
  #demandIdleWaiters = [];
  #slotWaiters = [];
  /** The signals of the running movie jobs (playing, not ambient): the owners whose requests a demand read can join without holding prefetch back. */
  #movieJobs = new WeakSet();
  #limiter;
  #bandwidth;
  #speculative;
  /** Compressed over decoded bytes of the data chunks seen so far (all levels together), and of each level's own: coarser levels compress differently (0.33 at level 3 and 0.66 at level 1 of the Ucayali store). */
  #compressionRatio = INITIAL_COMPRESSION_RATIO;
  #levelRatios = [];
  #cellFailures = new Map();
  #network;
  #counters;
  #policy;
  #historyRootBytes = null;
  /** What the last prefetch call saw: its timestep and view, until when the viewer counts as scrubbing or playing, and the idle bytes started in this view since. */
  #activity = { t: null, viewKey: null, activeUntil: -Infinity, idleSpent: 0 };

  /**
   * Eviction order: called with {lod,row,col,t,used}; the highest score is evicted first, in both cache
   * tiers. The default is least recently used. A viewer sets this to "farthest from what is on screen".
   */
  evictionScore = (entry) => -entry.used;
  /** Called with {type:'chunk', key, background, requestedAt, fetchedAt, decodedAt, bytes} per loaded chunk. */
  probe = null;

  constructor({ url, cz, notes, datasets, names, levelMirror, rootBytes, retainHistoryRoot, transform, crs, dataMetas, storage, specs, readable, decoder, network, bandwidth, limiter, clock, budgets, policy }) {
    this.url = url;
    this.variable = names.data;
    this.notes = notes;
    this.times = cz.times;
    /** The authority code of the CRS (`proj:code`, "EPSG:32631"), or null when the store declares none. */
    this.crs = crs.crs;
    /** `proj:wkt2` and `proj:projjson` as the arrays declare them, or null. At least one of crs, wkt2 and projjson is set; wkt2 outranks projjson, and both outrank the code. */
    this.wkt2 = crs.wkt2;
    this.projjson = crs.projjson;
    /** Affine [a, b, c, d, e, f] from level-0 pixel (col, row) to projected x, y. */
    this.transform = transform;
    this.#readable = readable;
    this.#decoder = decoder;
    this.#limiter = limiter;
    this.#bandwidth = bandwidth;
    this.#clock = clock;
    this.#now = () => performance.now();
    this.#network = network;
    this.#storage = storage;
    this.#specs = specs;
    this.#names = names;
    this.#shardBytes = cz.shard_bytes ?? null;
    this.#policy = policy;
    this.#cache = new ChunkCache({ totalBytes: budgets.totalBytes, decodedBytes: budgets.decodedBytes, compressedBytes: budgets.compressedBytes, score: (entry) => this.evictionScore(entry) });
    this.#auxCache = new ChunkCache({ totalBytes: auxBudget(budgets.totalBytes), decodedBytes: auxBudget(budgets.totalBytes) / 2, compressedBytes: auxBudget(budgets.totalBytes) / 2, score: (entry) => this.evictionScore(entry) });
    this.#speculative = new SpeculativeBudget({ initial: budgets.speculativeBytesInitial, share: SPECULATIVE_SHARE_PENDING, clock });

    const { bands, bandNames } = normalizeBands(cz, url);
    this.bands = bandNames;
    const nTime = this.times.length;
    this.dtype = storage.data[0].dtype;
    const bytesPerElement = DTYPES[this.dtype].bytes;

    // The opt-in history profile splits each native shard for point reads. The map keeps using
    // the original spatial cell size across the pyramid.
    const native = storage.data[0];
    const indexed = dataMetas[0].attributes?.chronozarr_storage_profile === 'exact-pixel-history-v1';
    if (indexed || retainHistoryRoot) this.#historyRootBytes = rootBytes.slice();
    const cellShape = indexed && native.sharded ? native.shardShape : native.innerShape;
    this.levels = dataMetas.map((meta, lod) => {
      const [levelTime, nBand, height, width] = meta.shape;
      const [, chunkB, storedHeight, storedWidth] = storage.data[lod].innerShape;
      // Consumers keep one texture shape across the pyramid. The array adapter assembles every level
      // into the level-0 cell shape when its on-disk chunks differ.
      const [chunkHeight, chunkWidth] = cellShape.slice(-2);
      requireStore(levelTime === nTime, url, `level ${lod} has ${levelTime} timesteps, times attr has ${nTime}`);
      requireStore(nBand === bands.length, url, `level ${lod} has ${nBand} bands, bands attr has ${bands.length}`);
      if (storage.data[lod].innerShape[0] !== 1 || chunkB !== nBand || chunkHeight !== chunkWidth || chunkHeight % 2 !== 0) notes.push(`level ${lod} chunk layout differs from the one-cell profile; cells are assembled from the declared chunks`);
      if (storedHeight !== chunkHeight || storedWidth !== chunkWidth) notes.push(`level ${lod} stored chunks are ${storedHeight}x${storedWidth}; reader cells use ${chunkHeight}x${chunkWidth} at every level`);
      const declaredGrid = levelMirror?.[lod]?.grid;
      const [gridHeight, gridWidth] = indexed && lod === 0 ? [chunkHeight, chunkWidth] : [storedHeight, storedWidth];
      if (declaredGrid && JSON.stringify(declaredGrid) !== JSON.stringify([Math.ceil(height / gridHeight), Math.ceil(width / gridWidth)])) notes.push(`level ${lod} grid mirror disagrees with stored chunks; chunks define storage and reader cells define the logical grid`);
      const mirror = levelMirror?.[lod];
      return {
        lod,
        path: datasets[lod].path,
        nTime,
        nBand,
        height,
        width,
        chunkHeight,
        chunkWidth,
        gridRows: Math.ceil(height / chunkHeight),
        gridCols: Math.ceil(width / chunkWidth),
        chunkBytes: nBand * chunkHeight * chunkWidth * bytesPerElement,
        resolution: mirror?.resolution ?? Math.abs(transform[0]) * 2 ** lod,
        transform: mirror?.transform ?? [transform[0] * 2 ** lod, transform[1], transform[2], transform[3], transform[4] * 2 ** lod, transform[5]],
      };
    });

    this.#arrayReaders = Object.fromEntries(['data', 'mask', 'coverage'].map((kind) => [kind, storage[kind]?.map((s, lod) => {
      const level = this.levels[lod];
      const shape = kind === 'data' ? [1, level.nBand, level.chunkHeight, level.chunkWidth] : [1, level.chunkHeight, level.chunkWidth];
      return isCellStorage(s, shape) ? null : createArrayReader(
        s, `/${datasets[lod].path}/${names[kind]}`, readable, this.#closeController.signal,
        { wholeCells: indexed && lod === 0 && kind !== 'coverage' },
      );
    }) ?? null]));
    this.notes = Object.freeze([...new Set(notes)]);

    this.hasMask = storage.mask !== null;
    this.hasCoverage = storage.coverage !== null;
    this.nodata = typeof cz.nodata === 'number' ? cz.nodata : null;
    /** The chronozarr block of the root, normalized: band objects with scale and offset, names, levels, flags. */
    this.attrs = {
      ...cz,
      spec_version: String(cz.spec_version),
      bands,
      band_names: bandNames,
      nodata: this.nodata,
      dtype: this.dtype,
      levels: this.levels.map((l) => ({ path: l.path, resolution: l.resolution, transform: l.transform, shape: [l.nTime, l.nBand, l.height, l.width], grid: [l.gridRows, l.gridCols] })),
      hasMask: this.hasMask,
      hasCoverage: this.hasCoverage,
      provenance: cz.provenance ?? null,
    };

    this.#counters = {
      cache: { hits: 0, misses: 0, joins: 0, compressedHits: 0, speculativeBytes: 0 },
      loads: { count: 0, fetchMs: 0, decodeMs: 0 },
    };
    Object.defineProperty(network, 'inflight', { get: () => limiter.active, enumerable: true });
    const cacheStats = this.#counters.cache;
    Object.defineProperties(cacheStats, {
      decodedBytes: { get: () => this.#cache.decodedBytes, enumerable: true },
      speculativeShare: { get: () => this.#speculative.share, enumerable: true },
      compressedBytes: { get: () => this.#cache.compressedBytes, enumerable: true },
      usedBytes: { get: () => this.#cache.usedBytes, enumerable: true },
      budgetBytes: { get: () => this.#cache.maxTotal, enumerable: true },
      evictions: { get: () => this.#cache.evictions.decoded, enumerable: true },
      compressedEvictions: { get: () => this.#cache.evictions.compressed, enumerable: true },
    });
    const snapshot = () => ({ network: { ...network }, cache: { ...cacheStats }, loads: { ...this.#counters.loads }, recoveries: { ...this.#recoveries } });
    /**
     * `stats()` is a snapshot; `stats.network`, `stats.cache`, `stats.loads` and `stats.recoveries` are live objects.
     * `recoveries` counts what the reader did when a shard index read disagreed with `shard_bytes` (a store that was appended
     * to since it was opened): `rootRefetches` root zarr.json re-reads, `retried` index reads that then succeeded with the
     * refreshed length, `suffixFallbacks` index reads that fell back to a suffix read, `suppressed` recoveries that skipped the
     * re-read because of the once-a-minute cap.
     */
    this.stats = Object.assign(snapshot, { network, cache: cacheStats, loads: this.#counters.loads, recoveries: this.#recoveries });
  }

  /** Compressed over decoded bytes expected of a chunk of this level: what its own chunks showed, else what the chunks of all levels did. */
  #ratioOf(lod) {
    return this.#levelRatios[lod] ?? this.#compressionRatio;
  }

  #noteCompression(lod, observed) {
    this.#compressionRatio = 0.9 * this.#compressionRatio + 0.1 * observed;
    const own = this.#levelRatios[lod];
    this.#levelRatios[lod] = own === undefined ? observed : 0.9 * own + 0.1 * observed;
  }

  /**
   * Bytes a data chunk of this level takes on the wire (chunks are stored padded to the chunk size): what the chunks of the
   * level fetched so far averaged, or the average of all levels before it has any. An estimate for budgets and for the
   * viewer's link rule, not a promise.
   */
  chunkWireBytes(lod) {
    return this.level(lod).chunkBytes * this.#ratioOf(lod);
  }

  /** The most decoded bytes the cache can hold (what `loopFits` and the prefetch window are sized by). */
  get maxCacheBytes() {
    return this.#cache.decodedLimit;
  }

  /**
   * The cap on decoded plus compressed bytes, the most each tier can hold within it, the mask and coverage cache
   * (held on top of the cap: a tenth of it, at least 64 MiB) and the prefetch allowance. The compressed tier holds
   * what the decoded tier leaves of the cap, so the two tier limits overlap; see `stats.cache` for what each holds now.
   */
  budgets() {
    return {
      totalBytes: this.#cache.maxTotal,
      decodedBytes: this.#cache.decodedLimit,
      compressedBytes: this.#cache.compressedLimit,
      auxBytes: this.#auxCache.maxTotal,
      speculativeBytesInitial: this.#speculative.initial,
    };
  }

  /**
   * Change any of the budgets; the cache evicts down to smaller ones at once. Naming both tiers without
   * `totalBytes` makes their sum the cap, naming one raises the cap to it if it is larger (as openStore does).
   */
  setBudgets({ totalBytes, decodedBytes, compressedBytes, speculativeBytesInitial } = {}) {
    for (const [name, value] of Object.entries({ totalBytes, decodedBytes, compressedBytes, speculativeBytesInitial })) {
      if (value !== undefined && !(Number.isFinite(value) && value >= 0)) throw new RangeError(`${name} must be a number of bytes >= 0, got ${value}`);
    }
    this.#cache.setBudgets({ totalBytes: jointCap({ totalBytes, decodedBytes, compressedBytes }, this.#cache.maxTotal), decodedBytes, compressedBytes });
    const aux = auxBudget(this.#cache.maxTotal);
    this.#auxCache.setBudgets({ totalBytes: aux, decodedBytes: aux / 2, compressedBytes: aux / 2 });
    if (speculativeBytesInitial !== undefined) this.#speculative.setInitial(speculativeBytesInitial);
  }

  /** Bytes the reader holds for chunks: decoded arrays, compressed bytes and the mask and coverage cache. GPU memory is the viewer's to add. */
  estimatedBytes() {
    return this.#cache.usedBytes + this.#auxCache.usedBytes;
  }

  /** Download rate in bytes per second (smoothed over recent transfers), or null before anything was measured. */
  bandwidthEstimate() {
    return this.#bandwidth.estimate;
  }

  level(lod) {
    const level = this.levels[lod];
    if (!level) throw new RangeError(`lod ${lod} out of range 0..${this.levels.length - 1}`);
    return level;
  }

  /** Valid (unpadded) pixel extent of a cell. Edge cells are smaller than the chunk. */
  cellExtent(lod, row, col) {
    const level = this.level(lod);
    this.#checkCell(level, row, col);
    return {
      width: Math.min(level.chunkWidth, level.width - col * level.chunkWidth),
      height: Math.min(level.chunkHeight, level.height - row * level.chunkHeight),
    };
  }

  resetStats() {
    const { cache, loads } = this.#counters;
    for (const name of ['hits', 'misses', 'joins', 'compressedHits', 'speculativeBytes']) cache[name] = 0;
    Object.assign(loads, { count: 0, fetchMs: 0, decodeMs: 0 });
    Object.assign(this.#network, { requests: 0, bytes: 0, deduped: 0 });
    Object.assign(this.#recoveries, { rootRefetches: 0, retried: 0, suffixFallbacks: 0, suppressed: 0 });
    this.#cache.evictions.decoded = 0;
    this.#cache.evictions.compressed = 0;
  }

  clearCache() {
    this.#cache.clear();
    this.#auxCache.clear();
  }

  /** Abort every in-flight fetch and release the decode workers. The store cannot be used afterwards. */
  close() {
    if (this.#closeController.signal.aborted) return;
    this.#closeController.abort();
    for (const entry of this.#inflight.values()) this.#abortEntry(entry);
    this.#decoder.close();
    this.clearCache();
    this.#shardIndexes.clear();
    this.#cellFailures.clear();
    this.#recoveredAt.clear();
    this.evictionScore = (entry) => -entry.used;
    this.probe = null;
  }

  cacheInfo() {
    return this.#cache.info();
  }

  /** Enable lossless RAM packing for oversized uint16 movies before prefetching.
   * Existing entries are cleared once; all retained bytes remain in the imagery cap. */
  enableCompactCache() {
    if (this.#compact || this.#storage.data[0].dtype !== 'uint16') return this.#compact;
    this.#compact = true;
    this.#cache.clear();
    return true;
  }

  get compactCacheEnabled() { return this.#compact; }
  get compactCacheRatio() { return this.#compactRatio; }

  /** Readiness without materializing a packed array. */
  hasCachedRaw(lod, row, col, t) { return this.#cache.hasDecoded(chunkKey(lod, row, col, t)); }

  /** GPU-readable packed uint16 data, or null for a normal decoded entry. */
  peekCompact(lod, row, col, t) {
    const data = this.#cache.get(chunkKey(lod, row, col, t))?.data;
    return data?.words ? data : null;
  }

  /** Decoded true-value chunk or undefined. Never fetches. */
  peekRaw(lod, row, col, t) {
    return this.#cache.decoded(chunkKey(lod, row, col, t));
  }

  /**
   * Raw stored chunk for (lod,row,col,t) as a typed array of the store's dtype laid out [band][y][x] over the
   * full (padded) chunk. Cached; concurrent requests for one key share one fetch. Treat as read-only. A chunk
   * that is only in the compressed tier is decoded without touching the network.
   *
   * With a `signal`, aborting rejects this call with an AbortError, and the network request is
   * cancelled once no caller wants it any more (a caller without a signal keeps it alive).
   *
   * With `background: true` the read is not one a frame waits for (the chart of a pixel over time): it still completes, but its
   * request is queued and decoded at the priority of prefetch, prefetch does not wait for it, and it is not charged to the speculative
   * allowance, nor does it take one of the speculative requests that prefetch holds to the link. A seek does not cancel it. A demand
   * read that joins it moves it to demand priority and counts it while the frame waits.
   */
  async getRaw(lod, row, col, t, options = {}) {
    const data = await this.#readRaw(lod, row, col, t, options);
    return data?.unpack ? data.unpack() : data;
  }

  /** Load a true-value chunk into the cache without materializing a CPU array.
   * Uses the same priority, cancellation and shared fetches as getRaw(), `background` included. */
  async ensureRaw(lod, row, col, t, options = {}) {
    await this.#readRaw(lod, row, col, t, options);
  }

  async #readRaw(lod, row, col, t, { signal, background = false, trackProgress = false } = {}) {
    if (this.#closeController.signal.aborted) throw new Error('ChronoStore is closed');
    const level = this.level(lod);
    this.#checkCell(level, row, col);
    if (!Number.isInteger(t) || t < 0 || t >= level.nTime) {
      throw new RangeError(`timestep ${t} out of range 0..${level.nTime - 1}`);
    }
    const key = chunkKey(lod, row, col, t);
    const counters = this.#counters.cache;
    const decoded = this.#cache.resident(key);
    if (decoded) {
      counters.hits++;
      return decoded;
    }
    const meta = { kind: 'data', lod, row, col, t };
    let entry = this.#inflight.get(key);
    if (entry && !entry.controller.signal.aborted) {
      this.#join(entry, background);
    } else if (this.#cache.get(key)?.compressed) {
      counters.hits++;
      counters.compressedHits++;
      entry = this.#start(key, meta, { background, read: true, trackProgress });
    } else {
      counters.misses++;
      entry = this.#start(key, meta, { background, read: true, trackProgress });
    }
    const data = await this.#subscribe(entry, signal, background);
    // A prefetch that joined above kept only compressed bytes: decode them now.
    return data ?? this.#readRaw(lod, row, col, t, { signal, background, trackProgress });
  }

  /**
   * Decoded values for (lod,row,col,t) as `{ data, bands, chunkWidth, chunkHeight, width, height }`: `data` is a typed
   * array [band][y][x] over the padded chunk (the cached array itself), `width` and `height` the valid
   * (unpadded) extent of the cell. Fetches one data chunk.
   */
  async getCell(lod, row, col, t) {
    const level = this.level(lod);
    const data = await this.getRaw(lod, row, col, t);
    const { width, height } = this.cellExtent(lod, row, col);
    return {
      data,
      bands: level.nBand,
      chunkWidth: level.chunkWidth,
      chunkHeight: level.chunkHeight,
      width,
      height,
    };
  }

  /**
   * Decoded per-band values of one pixel from cached chunks only (no fetch, no whole-chunk pass).
   * Returns null when the data chunk is not cached. (x, y) are pixel offsets inside the cell.
   */
  samplePixel(lod, row, col, t, x, y) {
    const level = this.level(lod);
    const data = this.peekCompact(lod, row, col, t) ?? this.peekRaw(lod, row, col, t);
    return data ? samplePixelFrom(data, level, x, y) : null;
  }

  /**
   * Read per-band values of pixels ([x, y] offsets in one cell), with the priority and cancellation of getRaw().
   * Samples the delivered chunk even if the cache cannot retain it, without expanding packed backing.
   */
  async readPixels(lod, row, col, t, pixels, options = {}) {
    const data = await this.#readRaw(lod, row, col, t, options);
    if (options.signal?.aborted) throw abortError();
    const level = this.level(lod);
    return pixels.map(([x, y]) => samplePixelFrom(data, level, x, y));
  }

  /** One native pixel. For a general layout, read only the chunks intersecting the pixel. */
  async readNativePoint(x, y, t, { signal, includeValues = true } = {}) {
    const { nBand, nTime, width, height, chunkWidth, chunkHeight } = this.level(0);
    if (![[x, width], [y, height], [t, nTime]].every(([p, size]) => Number.isInteger(p) && p >= 0 && p < size)) {
      throw new RangeError('Invalid native pixel or timestep');
    }
    const owner = anySignal([signal, this.#closeController.signal].filter(Boolean));
    const row = Math.floor(y / chunkHeight), col = Math.floor(x / chunkWidth);
    const offset = (y % chunkHeight) * chunkWidth + x % chunkWidth;
    const point = { t, row: y, col: x, chunkWidth: 1, chunkHeight: 1, nBand };
    const values = async () => {
      const reader = this.#arrayReaders.data[0];
      if (reader) return (await reader(point, owner, { value: 0 })).data;
      const data = await this.getRaw(0, row, col, t, { signal: owner });
      const pixel = new data.constructor(nBand);
      for (let b = 0; b < nBand; b++) {
        const at = b * chunkWidth * chunkHeight + offset;
        pixel.set(data.subarray(at, at + 1), b);
      }
      return pixel;
    };
    const validity = async () => {
      const reader = this.#arrayReaders.mask[0];
      if (reader) return (await reader(point, owner, { value: 0 })).data[0];
      return (await this.getMask(0, row, col, t, { signal: owner }))[offset];
    };
    const [data, mask] = await Promise.all([
      includeValues ? values() : null,
      this.hasMask ? validity() : null,
    ]);
    return { data, mask };
  }

  /** The root used by this reader, for verifying an opted-in history manifest against the open store. */
  get historyRootBytes() {
    return this.#historyRootBytes?.slice();
  }

  /**
   * Keep any pending data and mask reads of a cell alive for a replacement view until its signal aborts.
   * A later getRaw(), ensureRaw() or getMask() shares that work. No missing chunk is started here.
   */
  retainCell(lod, row, col, t, signal) {
    if (signal.aborted) return;
    const keys = [chunkKey(lod, row, col, t)];
    if (this.hasMask) keys.push(this.#auxKey('mask', lod, row, col, t));
    for (const key of keys) {
      const entry = this.#liveEntry(key);
      if (!entry) continue;
      this.#promote(entry);
      // The frame's read handles any failure. The subscription here only owns the in-flight work.
      this.#subscribe(entry, signal).catch(() => {});
    }
  }

  /**
   * The visible cells of one level for timestep `t`, at demand priority: resolves when the data
   * chunk of every cell is decoded, with `peekRaw` returning them (they are held in the cache until then).
   * Rejects when `signal` aborts or a chunk cannot be loaded. Meant for a coarse-first cold open: ask for the
   * deepest level's few cells, paint, then refine.
   *
   * With `materialize: false` the cells carry no `data`: the chunks are in the cache when this resolves, and a packed one
   * (compact mode) is not expanded into an array that the caller then does not read.
   * With `trackProgress: true`, new HTTP reads record progress for coarseFrameProgressAt().
   *
   * @param {number} lod
   * @param {Array<[number, number]>} cells  [row, col] pairs, loaded in this order
   * @param {number} t
   * @param {{signal?: AbortSignal, materialize?: boolean, trackProgress?: boolean}} [options]
   * @returns {Promise<{lod:number, t:number, cells:Array<{row:number, col:number, data?:ArrayBufferView}>}>}
   */
  async getCoarseFrame(lod, cells, t, { signal, materialize = true, trackProgress = false } = {}) {
    const level = this.level(lod);
    for (const [row, col] of cells) this.#checkCell(level, row, col);
    const keys = cells.map(([row, col]) => chunkKey(lod, row, col, t));
    this.#cache.pin(keys);
    try {
      const loaded = await Promise.all(
        cells.map(async ([row, col]) => {
          if (!materialize) {
            await this.ensureRaw(lod, row, col, t, { signal, trackProgress });
            return { row, col };
          }
          const data = await this.getRaw(lod, row, col, t, { signal, trackProgress });
          return { row, col, data };
        }),
      );
      return { lod, t, cells: loaded };
    } finally {
      this.#cache.unpin(keys);
    }
  }

  /** The oldest progress timestamp among a preview's missing data and masks. An unobserved response gives -Infinity. */
  coarseFrameProgressAt(lod, cells, t) {
    let oldest = Infinity;
    for (const [row, col] of cells) {
      const key = chunkKey(lod, row, col, t);
      if (!this.#cache.hasDecoded(key)) oldest = Math.min(oldest, this.#liveEntry(key)?.progress?.at ?? -Infinity);
      if (this.hasMask) {
        const mask = this.#auxKey('mask', lod, row, col, t);
        if (!this.#auxCache.has(mask)) oldest = Math.min(oldest, this.#liveEntry(mask)?.progress?.at ?? -Infinity);
      }
    }
    return oldest;
  }

  /** The validity mask chunk of a cell (uint8 [y][x] over the padded chunk, 1 = valid), or null when the store has no mask. `background` is as for getRaw(). */
  getMask(lod, row, col, t, { signal, background = false, trackProgress = false } = {}) {
    return this.#getAux('mask', lod, row, col, t, signal, background, trackProgress);
  }

  /** The coverage chunk of a cell (uint8 [y][x], observations behind each pixel, 0 = gap-filled), or null when the store has none. */
  getCoverage(lod, row, col, t, { signal, background = false } = {}) {
    return this.#getAux('coverage', lod, row, col, t, signal, background);
  }

  /** Cached mask chunk, undefined when not loaded yet, null when the store has no mask. Never fetches. */
  peekMask(lod, row, col, t) {
    return this.hasMask ? this.#peekAux('mask', lod, row, col, t) : null;
  }

  /** Whether a validity mask is available in either memory tier. Unlike peekMask,
   * readiness scans neither materialize arrays nor change cache eviction order. */
  hasCachedMask(lod, row, col, t) {
    return this.#auxCache.has(this.#auxKey('mask', lod, row, col, t));
  }

  peekCoverage(lod, row, col, t) {
    return this.hasCoverage ? this.#peekAux('coverage', lod, row, col, t) : null;
  }

  /** Whether the data fits decoded memory and validity masks fit the compact backing window.
   * Binary masks use their upper bound; observed nonbinary masks raise that bound to their exact raw size. */
  loopFits(lod, cellCount, timesteps = this.level(lod).nTime) {
    const level = this.level(lod);
    const dataFits = cellCount * timesteps * level.chunkBytes * this.#compactRatio <= this.maxCacheBytes * WINDOW_BUDGET_FRACTION;
    return dataFits && (!this.hasMask || cellCount * timesteps * this.#maskPackedBytes(level) <= this.#auxCache.compressedLimit * WINDOW_BUDGET_FRACTION);
  }

  #maskPackedBytes(level) {
    return 1 + Math.ceil(level.chunkHeight * level.chunkWidth * this.#maskPackedRatio);
  }

  /**
   * Hold prefetch back as a demand read does, for a caller whose reads come back to back with short gaps between them (a scrub that
   * reads each frame as the last one lands): while any hold is active, speculative work waits as if a read were in flight, and a
   * movie's prefetch is not held, as for a read. Returns the function that releases the hold (calling it again does nothing); the
   * parked workers go on when the last hold is released.
   */
  holdDemand() {
    if (this.#closeController.signal.aborted) throw new Error('ChronoStore is closed');
    this.#demandBegin();
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.#demandEnd();
    };
  }

  /**
   * Background fetch of a time window around t for the given cells at one level, nearest first
   * (scrubCost order, so the scrub direction reaches further). Chunks near t are decoded; chunks the decoded tier cannot hold are kept as compressed
   * bytes when the cache has room. A new chunk only displaces cached ones that score worse (see `evictionScore`).
   *
   * How far the window reaches depends on what the viewer is doing. While it plays (`playing`, or `loop`, which
   * plans a looping movie) the window is as wide as the cache allows for these cells: the whole time axis when it
   * fits. Otherwise it stops at the horizon, `horizonSteps` timesteps either side of t (12 by default); when scrubbing it reaches further in the scrub direction within that. If nothing has
   * moved t for `idleMs` (3 s), the viewer is idle, and prefetch also stops once it has started `idleBytes` (64 MiB)
   * of speculative traffic for this view and timestep; a scrub, playback or new view starts a new allowance. A
   * `seek` (the view just jumped) does not widen anything: it only cancels the speculative requests it does not want itself (it
   * takes over the ones in its own plan), so that its own timestep has the link to itself. An ambient job fetches what a seek
   * cancelled under it after the rest of its plan.
   *
   * Speculative traffic is metered: 16 MB may start at once, after that half the measured bandwidth. Prefetch
   * waits while any demand fetch is in flight or a `holdDemand()` hold is active (a speculative request that a demand read joins
   * counts as one from then on, unless a movie's prefetch is fetching it; a movie's prefetch itself never waits for demand reads)
   * and never takes the last request slots. A cell whose chunk
   * failed is left alone for PREFETCH_COOLDOWN_MS. Aborting `signal` cancels this job's fetches that nobody else
   * waits for. With `seek`, the chunks of timestep `t` itself (its data) are fetched at demand
   * priority outside the allowance before the rest of the window. Resolves with counts and per-chunk errors
   * (nothing is thrown or hidden); `budgetReached` says the cache or the idle allowance stopped it early.
   *
   * With `masks`, the validity mask of every chunk of the window is fetched alongside it (same priority, same
   * allowances; a mask is cached under its own budget and `peekMask` returns it once it is in). `onChunk` fires when
   * the chunk and its mask are both loaded.
   * `maxSteps` plans at most that many timesteps, nearest first, whatever the horizon or the cache would allow: a caller that
   * knows how far ahead anything will be shown (a movie on a slow link, or a movie whose rolling buffer holds fewer frames than
   * the loop, where compressed-only lookahead would push the frames about to be shown out) asks for no more.
   * `stepStride` selects the current timestep and every Nth timestep on the axis, useful for sparse previews.
   * `ambient` marks a job that is not
   * what the viewer is doing (the coarse loop that stays behind a frame): it does not count as a scrub or as playback, so it
   * neither ends the idle episode of the horizon prefetch nor gives it a new allowance. Without `concurrency` a job runs up
   * to 6 workers, but the speculative requests in flight over all jobs are held to what the measured link carries in about a
   * second (at least 1): a movie's prefetch and the coarse loop together, not each, and with the estimate as it is now.
   *
   * A chunk that an earlier job has in flight and this one still wants is taken over, not fetched twice: the earlier
   * job's abort leaves the request running (which is what a viewer that plans again every 250 ms while playing needs, or
   * none of its speculative requests would ever finish), and `onChunk` of this job fires when it lands.
   *
   * @param {{lod:number, cells:Array<[number, number]>, t:number, direction?:1|-1, behindFactor?:number, loop?:boolean, playing?:boolean,
   *   seek?:boolean, masks?:boolean, maxSteps?:number, stepStride?:number, ambient?:boolean, concurrency?:number, signal?:AbortSignal, onChunk?:(lod,row,col,t)=>void}} job
   */
  async prefetch({ lod, cells, t, direction = 1, behindFactor = 2, loop = false, playing = false, seek = false, masks = false, maxSteps = Infinity, stepStride = 1, ambient = false, concurrency, signal, onChunk }) {
    if (this.#closeController.signal.aborted) throw new Error('ChronoStore is closed');
    if (maxSteps !== Infinity && (!Number.isInteger(maxSteps) || maxSteps < 1)) throw new RangeError('maxSteps must be an integer >= 1');
    if (!Number.isInteger(stepStride) || stepStride < 1) throw new RangeError('stepStride must be an integer >= 1');
    // Every job has a signal of its own, whether or not the caller passed one: #cancelSpeculative and #movieJobs identify a job by it.
    signal = anySignal(signal ? [signal, this.#closeController.signal] : [this.#closeController.signal]);
    const level = this.level(lod);
    const wholeAxis = playing || loop;
    const movie = wholeAxis && !ambient;
    const withMasks = masks && this.hasMask;
    const targets = new Set([t]);
    const horizon = wholeAxis ? null : this.#policy.horizonSteps;
    const queue = this.#windowPlan(level, cells, t, { direction, behindFactor, loop, stepStride }, horizon, withMasks, maxSteps).map(([row, col, ct], rank) => ({ row, col, t: ct, rank, free: seek && targets.has(ct) }));
    const result = { planned: queue.length, fetched: 0, skipped: 0, compressedOnly: 0, masks: 0, budgetReached: false, errors: [] };
    if (signal.aborted) return result;
    if (movie) this.#movieJobs.add(signal);
    if (!ambient) this.#noteActivity({ lod, cells, t, wholeAxis });
    const inherited = new Set();
    for (const { row, col, t: ct, free } of queue) {
      const running = this.#liveEntry(chunkKey(lod, row, col, ct));
      const mask = withMasks ? this.#liveEntry(this.#auxKey('mask', lod, row, col, ct)) : null;
      if (running || mask) inherited.add(chunkKey(lod, row, col, ct));
      // Claim both parts synchronously, before the caller aborts its previous plan.
      if (running) this.#own(running, signal);
      if (mask) this.#own(mask, signal);
      // A seek fetches the chunks of t at demand priority: one that is already running as speculation is promoted. Like a request the
      // seek starts for itself, it counts until it settles or is aborted, whether or not a reader waits for it.
      if (running && free) {
        running.seekTarget = true;
        this.#promote(running);
      }
    }
    if (seek) this.#cancelSpeculative(signal);
    let next = 0;
    // With no `concurrency` named, the link limits the speculative requests in flight (#speculativeSlots); a number is taken as it is.
    const limitInflight = concurrency === undefined;
    const worker = async () => {
      while (next < queue.length && !signal?.aborted && !result.budgetReached) {
        const item = queue[next++];
        const { row, col, t: tt, free } = item;
        const key = chunkKey(lod, row, col, tt);
        const failedAt = this.#cellFailures.get(`${lod}/${row}/${col}`);
        const failed = failedAt !== undefined && this.#now() - failedAt < PREFETCH_COOLDOWN_MS;
        // What this attempt has charged to the speculative allowance and to the idle allowance, and its request once it has started one.
        let spent = 0;
        let idleCharge = 0;
        let dataEntry = null;
        let skipped = false;
        const giveBack = () => {
          this.#speculative.spend(-spent);
          this.#refundIdle(idleCharge);
          spent = 0;
          idleCharge = 0;
        };
        const requeue = () => {
          const at = queue.findIndex((other, i) => i >= next && other.rank > item.rank);
          queue.splice(at < 0 ? queue.length : at, 0, item);
        };
        // A chunk already cached or in flight still needs its mask. Own any running requests, and wait for demand to finish
        // before starting a missing mask on its own.
        const joinExisting = async (running) => {
          if (running) this.#own(running, signal);
          const maskKey = withMasks ? this.#auxKey('mask', lod, row, col, tt) : null;
          let maskRunning = withMasks ? this.#liveEntry(maskKey) : null;
          if (withMasks && !maskRunning && !this.#auxCache.has(maskKey) && !movie) {
            while (this.#demandInflight > 0 && !signal.aborted) await this.#demandIdle(signal);
            if (signal.aborted) return;
            if (!running && !this.#cache.has(key)) {
              running = this.#liveEntry(key);
              // Demand evicted the data while the mask waited. Load the pair as a fresh chunk if nothing has replaced it.
              if (!running) {
                requeue();
                return;
              }
              this.#own(running, signal);
            }
            maskRunning = this.#liveEntry(maskKey);
          }
          result.skipped++;
          skipped = true;
          if (maskRunning) this.#own(maskRunning, signal);
          const maskStarted = withMasks && !maskRunning && this.#maskAllowed(wholeAxis) ? this.#prefetchMask(lod, row, col, tt, signal) : null;
          if (running || maskRunning || maskStarted || inherited.has(key)) {
            const data = await this.#settle(running, maskRunning ?? maskStarted, running ? undefined : this.#cache.decoded(key));
            if (maskStarted) {
              this.#chargeMask(maskStarted, wholeAxis);
              result.masks++;
            }
            if (data && !signal.aborted && (!withMasks || this.peekMask(lod, row, col, tt))) onChunk?.(lod, row, col, tt);
          }
        };
        try {
          let running = this.#liveEntry(key);
          const cached = this.#cache.has(key);
          if (failed || (cached && !running && !withMasks && !inherited.has(key))) {
            result.skipped++;
            continue;
          }
          if (cached || running) {
            await joinExisting(running);
            continue;
          }
          // A movie does not wait for demand reads at all: its buffer pump keeps one pending almost all the time, and holding the movie
          // back for each would stall it.
          if (!free && !movie) await this.#demandIdle(signal);
          if (signal?.aborted) return;
          // While this worker waited, a demand read (or another job) may have started or finished this chunk: fetching it
          // again would send the same request twice.
          running = this.#liveEntry(key);
          if (this.#cache.has(key) || running) {
            await joinExisting(running);
            continue;
          }
          const meta = { kind: 'data', lod, row, col, t: tt };
          if (!this.#canPlace(meta, level.chunkBytes)) {
            result.budgetReached = true;
            return;
          }
          if (!free) {
            const estimate = this.chunkWireBytes(lod);
            await this.#awaitSpeculative(estimate, signal);
            spent = estimate;
            if (signal?.aborted) {
              giveBack();
              return;
            }
            idleCharge = wholeAxis ? 0 : this.#chargeIdle(estimate);
            if (idleCharge === null) {
              idleCharge = 0;
              giveBack();
              result.budgetReached = true;
              return;
            }
            running = this.#liveEntry(key);
            if (this.#cache.has(key) || running) {
              giveBack();
              await joinExisting(running);
              continue;
            }
            if (limitInflight || !movie) {
              // The test and the start below are one synchronous step: a slot that frees up goes to whichever worker runs first. A demand
              // read that began while this worker waited for the allowance or a slot holds it back, as it would have before it waited,
              // unless this is a movie (see above).
              while ((limitInflight && this.#speculativeInflight() >= this.#speculativeSlots(level)) || (!movie && this.#demandInflight > 0)) {
                await this.#slotFreed(signal);
                if (signal?.aborted) {
                  giveBack();
                  return;
                }
              }
              running = this.#liveEntry(key);
              if (this.#cache.has(key) || running) {
                giveBack();
                await joinExisting(running);
                continue;
              }
            }
          }
          // The mask of the chunk is fetched alongside it, charged to the same allowances once its size is known.
          const maskRunning = withMasks ? this.#liveEntry(this.#auxKey('mask', lod, row, col, tt)) : null;
          if (maskRunning) this.#own(maskRunning, signal);
          const maskStarted = withMasks && !maskRunning ? this.#prefetchMask(lod, row, col, tt, signal) : null;
          const maskEntry = maskRunning ?? maskStarted;
          dataEntry = this.#start(key, meta, { background: !free, owner: signal, seekTarget: free });
          const data = await this.#settle(dataEntry, maskEntry);
          if (maskStarted) {
            this.#chargeMask(maskStarted, wholeAxis);
            result.masks++;
          }
          result.fetched++;
          if (data && !signal.aborted && (!withMasks || this.peekMask(lod, row, col, tt))) onChunk?.(lod, row, col, tt);
          if (!data) result.compressedOnly++;
        } catch (error) {
          this.#refundIdle(idleCharge);
          if (isAbort(error)) {
            // A seek cancelled this chunk under an ambient job, which plans once: it goes back to its place among the chunks that have
            // not started, and is counted when it is dealt with again.
            if (ambient && !signal.aborted && error === SEEK_ABORT) {
              if (skipped) result.skipped--;
              // A request cancelled before its body arrived is charged again when the chunk is started again.
              if (dataEntry?.fetchedBytes === undefined) this.#speculative.spend(-spent);
              requeue();
            }
            continue;
          }
          result.errors.push({ key, error });
          this.#cellFailures.set(`${lod}/${row}/${col}`, this.#now());
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency ?? DEFAULT_PREFETCH_CONCURRENCY }, worker));
    return result;
  }

  /** Speculative data requests in flight, over all jobs: a request that a demand read has joined is not speculative any more, and one that a background read started is not prefetch's. */
  #speculativeInflight() {
    let count = 0;
    for (const entry of this.#inflight.values()) {
      if (entry.background && !entry.read && entry.kind === 'data' && entry.priority.value !== 0 && !entry.controller.signal.aborted) count++;
    }
    return count;
  }

  /**
   * How many speculative requests may be in flight at once, over all jobs: what the measured link carries in
   * PREFETCH_FLIGHT_SECONDS of chunks of this level, from 1 to DEFAULT_PREFETCH_CONCURRENCY, all of them while the link is
   * unknown. Asked at every start, so it follows the estimate as it settles (a movie that plays for minutes started its job
   * long before the first estimate was any good) and counts the requests of every job together (a coarse loop and a movie each
   * sized for the whole link would take twice the link).
   */
  #speculativeSlots(level) {
    const rate = this.#bandwidth.estimate;
    if (rate === null) return DEFAULT_PREFETCH_CONCURRENCY;
    return Math.max(1, Math.min(DEFAULT_PREFETCH_CONCURRENCY, Math.floor((rate * PREFETCH_FLIGHT_SECONDS) / this.chunkWireBytes(level.lod))));
  }

  /** A speculative slot may be free, or demand may have ended: parked workers look again. */
  #wakeSlotWaiters() {
    for (const wake of this.#slotWaiters.splice(0)) wake();
  }

  /** Resolves when any request settles (a slot may be free), or when `signal` aborts. */
  #slotFreed(signal) {
    return new Promise((resolve) => {
      const done = () => {
        signal?.removeEventListener('abort', done);
        const at = this.#slotWaiters.indexOf(done);
        if (at >= 0) this.#slotWaiters.splice(at, 1);
        resolve();
      };
      this.#slotWaiters.push(done);
      signal?.addEventListener('abort', done, { once: true });
      if (signal?.aborted) done();
    });
  }

  /** Wait for both parts, preserving which request a seek cancelled. Return the data chunk or throw the first rejection. */
  async #settle(data, mask, cachedData) {
    const outcomes = await Promise.allSettled([data?.promise ?? cachedData, mask?.promise]);
    const failure = outcomes.find((outcome) => outcome.status === 'rejected');
    if (failure) {
      const entry = failure === outcomes[0] ? data : mask;
      if (entry?.releasedBySeek && entry.controller.signal.aborted && isAbort(failure.reason)) throw SEEK_ABORT;
      throw failure.reason;
    }
    return outcomes[0].value;
  }

  /** Start the mask of a chunk at speculative priority, unless it is cached, in flight, or would not be kept. Returns the in-flight entry or null. */
  #prefetchMask(lod, row, col, t, owner) {
    const key = this.#auxKey('mask', lod, row, col, t);
    const level = this.levels[lod];
    const meta = { kind: 'mask', lod, row, col, t };
    if (this.#auxCache.has(key) || this.#liveEntry(key)) return null;
    if (!this.#auxCache.canHoldDecoded(meta, level.chunkHeight * level.chunkWidth) && !this.#auxCache.canHoldCompressed(meta, this.#maskPackedBytes(level))) return null;
    return this.#start(key, meta, { background: true, owner: owner ?? true });
  }

  /** A mask on its own (its chunk is already cached) starts only while the speculative allowance and the idle allowance have room. */
  #maskAllowed(wholeAxis) {
    const idleLeft = wholeAxis || this.#clock() < this.#activity.activeUntil || this.#activity.idleSpent < this.#idleAllowance();
    return idleLeft && this.#speculative.waitMs(1, this.#bandwidth.estimate) === 0;
  }

  /** What a mask turned out to cost goes against the speculative allowance and, while idle, the idle allowance. */
  #chargeMask(entry, wholeAxis) {
    const bytes = entry.fetchedBytes ?? 0;
    this.#speculative.spend(bytes);
    if (!wholeAxis && this.#clock() >= this.#activity.activeUntil) this.#activity.idleSpent += bytes;
  }

  /**
   * What the viewer is doing, from the prefetch calls it makes: a timestep that differs from the last call's is a
   * scrub, playback is playback; both keep the store out of idle for `idleMs` and give the next idle episode a new
   * byte allowance, as does a different view (level or cells). The first call after open is not activity.
   */
  #noteActivity({ lod, cells, t, wholeAxis }) {
    const activity = this.#activity;
    const viewKey = `${lod}:${cells.map(([row, col]) => `${row}/${col}`).sort().join(',')}`;
    const moved = activity.t !== null && activity.t !== t;
    if (moved || wholeAxis) activity.activeUntil = this.#clock() + this.#policy.idleMs;
    if (moved || wholeAxis || viewKey !== activity.viewKey) activity.idleSpent = 0;
    activity.t = t;
    activity.viewKey = viewKey;
  }

  /**
   * Bytes idle prefetch may start per episode: `idleBytes`, or what the measured link delivers in `idleSeconds` when that is
   * less, so a viewer on a slow link does not spend it on timesteps nobody asked for. Before the link is measured, `idleBytes`.
   */
  #idleAllowance() {
    const rate = this.#bandwidth.estimate;
    return rate === null ? this.#policy.idleBytes : Math.min(this.#policy.idleBytes, rate * this.#policy.idleSeconds);
  }

  /** Idle prefetch may start #idleAllowance() bytes per episode. Returns the bytes charged (0 while scrubbing), or null when the allowance is used up. */
  #chargeIdle(bytes) {
    const activity = this.#activity;
    if (this.#clock() < activity.activeUntil) return 0;
    if (activity.idleSpent + bytes > this.#idleAllowance()) return null;
    activity.idleSpent += bytes;
    return bytes;
  }

  #refundIdle(bytes) {
    this.#activity.idleSpent = Math.max(0, this.#activity.idleSpent - bytes);
  }

  /**
   * Chunks [row, col, t] to prefetch, in fetch order; with a `horizon`, only timesteps within that many of t, and with `maxSteps`,
   * only that many timesteps. Capacity is counted in what the cache holds: packed chunks (see enableCompactCache) hold no
   * compressed copy, and with masks the plan stops where the packed mask tier would overflow.
   */
  #windowPlan(level, cells, t, order, horizon, withMasks, maxSteps = Infinity) {
    const decodedChunks = this.#cache.decodedLimit / (level.chunkBytes * this.#compactRatio);
    const wireBytes = this.chunkWireBytes(level.lod);
    const compressedChunks = this.#cache.compressedLimit / wireBytes;
    // Decoded chunks plus chunks held only compressed (copies of decoded chunks give way when the cache fills), at most
    // as many as the joint cap holds when every one of them is compressed.
    const capacity = this.#compact ? decodedChunks : this.#cache.compressedLimit > 0 ? Math.min(decodedChunks + compressedChunks, this.#cache.maxTotal / wireBytes) : decodedChunks;
    const retainedCapacity = withMasks ? Math.min(capacity, this.#auxCache.compressedLimit / this.#maskPackedBytes(level)) : capacity;
    const perCellLimit = Math.max(1, Math.floor((retainedCapacity * WINDOW_BUDGET_FRACTION) / Math.max(1, cells.length)));
    const timesteps = windowOrder(level.nTime, t, order).filter((tt) => horizon === null || Math.abs(tt - t) <= horizon);
    const chosen = timesteps.slice(0, Math.min(perCellLimit, maxSteps));
    return chosen.flatMap((ct) => cells.map(([row, col]) => [row, col, ct]));
  }

  /** Whether a background chunk of this cell would be kept by either cache tier. */
  #canPlace(meta, decodedSize) {
    const decodedFits = this.#cache.canHoldDecoded(meta, decodedSize * this.#compactRatio);
    return decodedFits || (!this.#compact && !this.#arrayReaders[meta.kind]?.[meta.lod] && this.#cache.canHoldCompressed(meta, decodedSize * this.#ratioOf(meta.lod)));
  }

  /** Wait until `bytes` of speculative traffic may start, then spend them. */
  async #awaitSpeculative(bytes, signal) {
    for (;;) {
      this.#updateSpeculativeShare();
      const waitMs = this.#speculative.waitMs(bytes, this.#bandwidth.estimate);
      if (waitMs === 0) break;
      // Unknown bandwidth: look again soon, since demand traffic or a new budget can change that.
      await sleep(Number.isFinite(waitMs) ? Math.min(Math.max(waitMs, 10), 250) : 50, signal);
    }
    this.#speculative.spend(bytes);
  }

  /** The allowance earns at the idle share only while no demand read is pending and the bandwidth estimate is established. */
  #updateSpeculativeShare() {
    const idle = this.#demandInflight === 0 && this.#bandwidth.mature;
    this.#speculative.setShare(idle ? SPECULATIVE_SHARE_IDLE : SPECULATIVE_SHARE_PENDING, this.#bandwidth.estimate);
  }

  #checkCell(level, row, col) {
    if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || col < 0 || row >= level.gridRows || col >= level.gridCols) {
      throw new RangeError(`cell (${row}, ${col}) outside ${level.gridRows}x${level.gridCols} grid at lod ${level.lod}`);
    }
  }

  // ---- mask and coverage ----

  #auxKey(kind, lod, row, col, t) {
    return `${kind}/${chunkKey(lod, row, col, t)}`;
  }

  #peekAux(kind, lod, row, col, t) {
    const key = this.#auxKey(kind, lod, row, col, t);
    const data = this.#auxCache.decoded(key);
    if (data) return data;
    const entry = this.#auxCache.get(key);
    if (!entry?.compressed) return undefined;
    const level = this.level(lod);
    const restored = unpackAux(entry.compressed, level.chunkHeight * level.chunkWidth);
    this.#auxCache.insert(key, { kind, lod, row, col, t }, { data: restored });
    return restored;
  }

  async #getAux(kind, lod, row, col, t, signal, background, trackProgress = false) {
    if (this.#closeController.signal.aborted) throw new Error('ChronoStore is closed');
    if (this.#storage[kind] === null) return null;
    const level = this.level(lod);
    this.#checkCell(level, row, col);
    if (!Number.isInteger(t) || t < 0 || t >= level.nTime) throw new RangeError(`timestep ${t} out of range 0..${level.nTime - 1}`);
    const key = this.#auxKey(kind, lod, row, col, t);
    const cached = this.#peekAux(kind, lod, row, col, t);
    if (cached) return cached;
    let entry = this.#inflight.get(key);
    if (entry && !entry.controller.signal.aborted) this.#join(entry, background);
    else entry = this.#start(key, { kind, lod, row, col, t }, { background, trackProgress });
    return this.#subscribe(entry, signal, background);
  }

  // ---- loading ----

  /** A caller joins a fetch that is already running. A demand caller counts it and moves it to demand priority; a background reader takes it as it is. */
  #join(entry, background) {
    this.#counters.cache.joins++;
    this.#network.deduped++;
    if (!background) this.#promote(entry);
  }

  /** Move a speculative request to demand priority and count it as demand. */
  #promote(entry) {
    if (entry.priority.value !== 0) {
      entry.priority.value = 0;
      const index = this.#shardIndexes.get(entry.indexKey);
      if (index) index.priority.value = 0;
      if (entry.priority.sharedPriorities) for (const priority of entry.priority.sharedPriorities) priority.value = 0;
      this.#limiter.reprioritize();
      this.#decoder.reprioritize?.();
      // The request is not a speculative one any more: a slot is free.
      this.#wakeSlotWaiters();
    }
    this.#count(entry);
  }

  /**
   * A request that a frame waits for counts as demand, once, and prefetch holds back as it does for a read of its own: from the read's
   * start or the join until the request settles, is aborted, or its last demand waiter leaves. A movie's prefetch is the exception when
   * a read joins one of its requests: its pump joins the chunks it plans all the time, and holding the movie back for each joined chunk
   * would stall its buffer.
   */
  #count(entry) {
    if (entry.counted || (!entry.seekTarget && [...entry.owners].some((owner) => this.#movieJobs.has(owner)))) return;
    entry.counted = true;
    this.#demandBegin();
  }

  /** An owner left: a request that a demand read waits for and that was not counted because a movie owned it counts now, unless another movie owns it. */
  #recount(entry) {
    if (!entry.counted && !entry.controller.signal.aborted && entry.demandReaders > 0) this.#count(entry);
  }

  #uncount(entry) {
    if (!entry.counted) return;
    entry.counted = false;
    this.#demandEnd();
  }

  #demandBegin() {
    this.#demandInflight++;
    this.#updateSpeculativeShare();
  }

  /** When the count drops to zero, parked workers look again, though no request may have settled. */
  #demandEnd() {
    if (--this.#demandInflight === 0) {
      this.#updateSpeculativeShare();
      for (const wake of this.#demandIdleWaiters.splice(0)) wake();
      this.#wakeSlotWaiters();
    }
  }

  /**
   * Begin loading a chunk (fetch then decode, or decode alone for a chunk held compressed) and register it as in
   * flight. `owner` is the prefetch signal (or true) that wants a background chunk; the fetch is cancelled when
   * its owner aborts and no caller is waiting on it. `read` says a read started it: a reader waits for the decoded chunk, so a background
   * one is decoded even where a prefetch would keep only its compressed bytes, and it is none of the speculative requests that prefetch
   * holds to the link (see #speculativeInflight).
   */
  #start(key, meta, { background, owner = null, read = false, seekTarget = false, trackProgress = false }) {
    const controller = new AbortController();
    const entry = { controller, kind: meta.kind, waiters: 0, demandReaders: 0, sticky: false, owners: new Set(), releases: [], background, read, seekTarget, counted: false, releasedBySeek: false, priority: { value: background ? 1 : 0 }, promise: null };
    if (trackProgress) entry.progress = { at: -Infinity };
    this.#own(entry, owner);
    if (!background) this.#count(entry);
    entry.promise = this.#load(key, meta, entry)
      .finally(() => {
        for (const release of entry.releases) release();
        if (this.#inflight.get(key) === entry) this.#inflight.delete(key);
        this.#wakeSlotWaiters();
        this.#uncount(entry);
      });
    this.#inflight.set(key, entry);
    // A new visible cell may join a physical read already queued by another cell at background priority.
    if (!background && entry.priority.sharedPriorities) this.#limiter.reprioritize();
    return entry;
  }

  /**
   * A job that wants a background fetch owns it: `owner` is the job's abort signal, or `true` for a fetch nobody can cancel
   * (no signal), or null for a demand fetch. A fetch is cancelled once no caller waits on it and no owner is left, so two jobs
   * that want the same chunk both own it and the first one's abort leaves it running.
   */
  #own(entry, owner) {
    if (owner === null || entry.owners.has(owner)) return;
    // An owner that has aborted already will never release the request: it would stay owned for good.
    if (owner !== true && owner.aborted) return;
    entry.owners.add(owner);
    if (owner === true) return;
    const release = () => {
      entry.owners.delete(owner);
      this.#recount(entry);
      this.#cancelIfUnwanted(entry);
    };
    owner.addEventListener('abort', release, { once: true });
    entry.releases.push(() => owner.removeEventListener('abort', release));
  }

  /** The fetch in flight for a chunk key, unless it has been aborted (it is only waiting to settle). */
  #liveEntry(key) {
    const entry = this.#inflight.get(key);
    return entry && !entry.controller.signal.aborted ? entry : null;
  }

  #cancelIfUnwanted(entry) {
    if (entry.controller.signal.aborted || entry.waiters > 0 || entry.sticky || entry.owners.size > 0) return;
    this.#abortEntry(entry);
  }

  /**
   * Abort a fetch that nobody wants any more. Its rejection (an AbortError) has no one left to handle it, so it is marked handled here.
   * It stops counting as demand now: it may not settle for a while (a shared shard index outlives one subscriber).
   */
  #abortEntry(entry) {
    entry.promise.catch(() => {});
    entry.controller.abort();
    this.#uncount(entry);
  }

  /** The view jumped: cancel every speculative fetch nobody is waiting for, except those the plan of `signal` has claimed. */
  #cancelSpeculative(signal) {
    for (const entry of this.#inflight.values()) {
      if (!entry.background) continue;
      for (const owner of entry.owners) {
        if (owner === signal) continue;
        entry.owners.delete(owner);
        // The old job may still be waiting on the promise. If the remaining readers leave, it must retry the request it lost.
        entry.releasedBySeek = true;
      }
      this.#recount(entry);
      this.#cancelIfUnwanted(entry);
    }
  }

  async #load(key, meta, entry) {
    const { kind, lod } = meta;
    const signal = entry.controller.signal;
    const spec = this.#specs[kind][lod];
    const requestedAt = performance.now();
    const held = kind === 'data' ? this.#cache.get(key)?.compressed : null;
    const assembled = this.#arrayReaders[kind]?.[lod] ? await this.#arrayReaders[kind][lod]({ ...meta, ...this.levels[lod] }, signal, entry.priority) : null;
    const bytes = assembled ? undefined : held ?? (await this.#fetchBytes(meta, signal, entry));
    const fetchedAt = performance.now();
    const level = this.levels[lod];
    const storage = this.#storage[kind][lod];
    const TypedArray = DTYPES[storage.dtype].Array;
    const size = kind === 'data' ? level.chunkBytes : level.chunkHeight * level.chunkWidth;
    let data = null;
    let retained = null;
    if (assembled) {
      data = assembled.data;
      entry.fetchedBytes = assembled.wireBytes;
      if (kind === 'data') this.#noteCompression(lod, assembled.estimatedWireBytes / size);
      if (entry.background) this.#counters.cache.speculativeBytes += assembled.wireBytes;
    } else if (bytes === undefined) {
      data = new TypedArray(size / DTYPES[storage.dtype].bytes).fill(storage.fillValue);
    } else {
      const keepCompressed = kind === 'data' && !this.#compact && this.#cache.maxCompressed > 0;
      if (!held) {
        entry.fetchedBytes = bytes.length;
        if (kind === 'data') this.#noteCompression(lod, bytes.length / size);
        if (entry.background) this.#counters.cache.speculativeBytes += bytes.length;
      }
      // The pool takes ownership of what it decodes, so a copy goes in when the bytes are also being kept.
      retained = held ?? (keepCompressed ? (bytes.byteOffset === 0 && bytes.buffer.byteLength === bytes.byteLength ? bytes : bytes.slice()) : null);
      // A reader may have joined a speculative request after it started. Return decoded data to it even if neither tier can keep the chunk.
      const hasReader = entry.read || entry.waiters > 0 || entry.sticky;
      const decodeNow = !entry.background || hasReader || kind !== 'data' || !keepCompressed || this.#cache.canHoldDecoded(meta, size);
      // An abort while the chunk decodes is dealt with below, with the bytes in hand.
      if (decodeNow) {
        data = await this.#decoder.decode(retained ? retained.slice() : bytes, entry.priority, signal, spec, { compact: kind === 'data' && this.#compact }).catch((error) => {
          if (signal.aborted && isAbort(error)) return null;
          // Bytes that were kept and do not decode (a damaged body) would fail every later read: forget them, so the next read fetches the chunk again.
          if (held && !isAbort(error)) this.#cache.dropCompressed(key);
          throw error;
        });
      }
    }
    const decodedAt = performance.now();
    if (signal.aborted) {
      // The body arrived whole before the chunk was let go (a seek, a new plan): keep it as a speculative copy, which displaces nothing better.
      if (retained && !held && !this.#compact && retained.byteLength <= this.#cache.compressedLimit && !this.#closeController.signal.aborted) {
        this.#cache.insert(key, { kind, lod, row: meta.row, col: meta.col, t: meta.t }, { compressed: retained }, { background: true });
      }
      throw abortError();
    }
    this.#counters.loads.count++;
    if (!held) this.#counters.loads.fetchMs += fetchedAt - requestedAt;
    this.#counters.loads.decodeMs += decodedAt - fetchedAt;
    this.probe?.({ type: 'chunk', key, t: meta.t, background: entry.background, requestedAt, fetchedAt, decodedAt, bytes: held ? 0 : (entry.fetchedBytes ?? 0), decoded: data !== null });
    if (kind === 'data') {
      const packed = data?.words ? data : this.#compact && bytes === undefined && data ? packUint16(data) : null;
      if (this.#compact && data) this.#compactRatio = 0.95 * this.#compactRatio + 0.05 * ((packed?.byteLength ?? data.byteLength) / size);
      this.#cache.insert(key, { kind, lod, row: meta.row, col: meta.col, t: meta.t }, { data: packed ?? data, compressed: this.#compact ? null : held ? null : retained }, { background: entry.background && entry.priority.value !== 0 });
    } else {
      const packed = packAux(data);
      if (kind === 'mask') this.#maskPackedRatio = Math.max(this.#maskPackedRatio, (packed.length - 1) / data.length);
      this.#auxCache.insert(key, { kind, lod, row: meta.row, col: meta.col, t: meta.t }, { data, compressed: packed }, { background: entry.background && entry.priority.value !== 0 });
    }
    return data ?? undefined;
  }

  /** Compressed bytes of one chunk, or undefined when the store has no such chunk (fill value). */
  async #fetchBytes({ kind, lod, row, col, t }, signal, entry) {
    const { priority, progress } = entry;
    const storage = this.#storage[kind][lod];
    const base = `/${this.levels[lod].path}/${this.#names[kind]}/`;
    const coords = (time) => (kind === 'data' ? [time, 0, row, col] : [time, row, col]);
    if (!storage.sharded) return this.#readable.get(base + storage.keyOf(coords(t)), { signal, priority, progress });
    const shardIndex = Math.floor(t / storage.shardTime);
    const shardKey = base + storage.keyOf(coords(shardIndex));
    entry.indexKey = `${lod}/${shardKey}`;
    const index = await this.#shardIndex(kind, lod, row, col, shardIndex, shardKey, storage, priority);
    if (index === undefined) return undefined;
    const at = t % storage.shardTime;
    const offset = index[2 * at];
    if (offset < 0) return undefined;
    return this.#readable.getRange(shardKey, { offset, length: index[2 * at + 1] }, { signal, priority, progress });
  }

  /** Shard index: shared by the shard's chunks until the store closes, never tied to one caller's signal. */
  #shardIndex(kind, lod, row, col, shardIndex, shardKey, storage, priority) {
    const cacheKey = `${lod}/${shardKey}`;
    const cached = this.#shardIndexes.get(cacheKey);
    if (cached) {
      if (!cached.settled) {
        this.#network.deduped++;
        if (priority.value === 0 && cached.priority.value !== 0) {
          cached.priority.value = 0;
          this.#limiter.reprioritize();
        }
      }
      return cached.promise;
    }
    const handle = { value: priority.value };
    // shard_bytes covers the data array only.
    const hintAt = kind === 'data' ? { path: this.levels[lod].path, key: `${shardIndex}/${row}/${col}` } : null;
    const promise = this.#readShardIndex({ cacheKey, shardKey, storage, handle, hintAt });
    const cacheEntry = { promise, priority: handle, settled: false };
    promise.then(
      () => (cacheEntry.settled = true),
      () => this.#shardIndexes.delete(cacheKey),
    );
    this.#shardIndexes.set(cacheKey, cacheEntry);
    return promise;
  }

  /**
   * Read one shard index. With a `shard_bytes` length (end-located index) it is the bounded range for that length;
   * otherwise a suffix read (HEAD then range, or `bytes=-N` with suffixRequests). The length is a hint that goes
   * stale when the store is appended to (the trailing shard grows), and then the read lands on chunk bytes: the
   * checksum or length check fails, or the server answers 416. That, and only that, starts a recovery:
   *
   * 1. If a re-read root has replaced the lengths since this read started (or one is in flight), use those; else
   *    re-read the root zarr.json once (past the HTTP cache, `cache: 'reload'`) and adopt its `shard_bytes`. At most once
   *    per shard per minute, and not at all for a minute after a re-read that brought no new lengths (ROOT_REFETCH_INTERVAL_MS),
   *    so a broken store costs a bounded number of reads.
   * 2. Retry the index read with the length for this shard, if the root gave a different one.
   * 3. Still failing, or nothing new to try: read the index with a suffix range, which needs no hint.
   *
   * Chunks the reader already holds an index for are untouched: appends keep old chunks at their offsets. A failure
   * of another kind (network, 5xx, a shard without hint whose checksum fails) is not a stale length and is thrown as is.
   */
  async #readShardIndex({ cacheKey, shardKey, storage, handle, hintAt }) {
    const where = `${redactText(this.url, this.url)}${shardKey}`;
    const lookup = () => (hintAt ? this.#shardBytes?.[hintAt.path]?.[hintAt.key] : undefined);
    const rangeFor = (shardBytes) => shardIndexRange(storage.shardTime, storage.indexHasCrc, storage.indexAtStart, shardBytes);
    // Only an end-located index read with a known shard length can go stale.
    const hinted = (range) => !storage.indexAtStart && 'offset' in range;
    const read = async (shardBytes) => {
      const range = rangeFor(shardBytes);
      const bytes = await this.#readable.getRange(shardKey, range, { signal: this.#closeController.signal, priority: handle, rangeMiss: hinted(range) });
      if (bytes === null) throw new ShardIndexError(`${where}: HTTP 416 for shard index range bytes=${range.offset}-${range.offset + range.length - 1}, the shard is shorter than shard_bytes says (${shardBytes})`);
      return bytes && parseShardIndex(bytes, storage.shardTime, storage.indexHasCrc, where, hinted(range) ? shardBytes : undefined);
    };

    const hint = lookup();
    if (!hinted(rangeFor(hint))) return read(hint);
    const epoch = this.#hintEpoch;
    try {
      return await read(hint);
    } catch (error) {
      if (!isStaleHint(error)) throw error;
    }

    const recoveries = this.#recoveries;
    if (this.#hintEpoch === epoch) {
      if (this.#rootRefresh) await this.#rootRefresh;
      else if (this.#mayRefetchRoot(cacheKey)) await this.#refetchRoot();
      else recoveries.suppressed++;
    }
    const fresh = lookup();
    if (this.#hintEpoch !== epoch && fresh !== hint && hinted(rangeFor(fresh))) {
      try {
        const index = await read(fresh);
        recoveries.retried++;
        return index;
      } catch (error) {
        if (!isStaleHint(error)) throw error;
      }
    }
    recoveries.suffixFallbacks++;
    console.warn(`chronozarr: ${where}: shard_bytes (${hint}) does not match the shard object; reading its index with a suffix range instead`);
    return read(undefined);
  }

  /**
   * True, and recorded, when the root may be re-read on behalf of this shard: once per shard per ROOT_REFETCH_INTERVAL_MS,
   * and not at all for that long after a re-read that found nothing new (a root that stays stale, or cannot be read,
   * would otherwise be asked once for every shard that disagrees with it).
   */
  #mayRefetchRoot(cacheKey) {
    const now = this.#clock();
    if (this.#noNewHintsAt !== null && now - this.#noNewHintsAt < ROOT_REFETCH_INTERVAL_MS) return false;
    const last = this.#recoveredAt.get(cacheKey);
    if (last !== undefined && now - last < ROOT_REFETCH_INTERVAL_MS) return false;
    this.#recoveredAt.set(cacheKey, now);
    return true;
  }

  /**
   * Re-read the root zarr.json past the browser's HTTP cache and adopt its `shard_bytes` (nothing else of it: an index
   * read needs no time axis length, since a shard index always has shard_time entries, and `times` stays as opened).
   * Demand priority: a read is waiting. Never rejects; when the root cannot be read, has no chronozarr block or lists
   * the same lengths as before, they stay as they were and the caller falls back to a suffix read. Shards that fail
   * meanwhile share this read.
   */
  #refetchRoot() {
    this.#recoveries.rootRefetches++;
    const refresh = (async () => {
      try {
        const bytes = await this.#readable.get('/zarr.json', { priority: 0, reload: true, signal: this.#closeController.signal });
        if (this.#closeController.signal.aborted) return;
        if (!bytes) throw new Error('root zarr.json not found');
        const cz = parseStoreJson(bytes, this.url, 'root zarr.json').attributes?.chronozarr;
        if (!cz) throw new Error('the root has no chronozarr attributes');
        const hints = cz.shard_bytes ?? null;
        if (JSON.stringify(hints) !== JSON.stringify(this.#shardBytes)) {
          this.#shardBytes = hints;
          this.#hintEpoch++;
          this.#noNewHintsAt = null;
          return;
        }
      } catch (error) {
        if (isAbort(error)) return;
        console.warn(redactText(`chronozarr: ${this.url}: cannot reload zarr.json to refresh shard_bytes (${error.name}: ${error.message})`, this.url));
      }
      this.#noNewHintsAt = this.#clock();
    })();
    this.#rootRefresh = refresh;
    refresh.then(() => {
      if (this.#rootRefresh === refresh) this.#rootRefresh = null;
    });
    return refresh;
  }

  /**
   * Each caller gets its own promise; a caller that aborts is released, and the last one out cancels the fetch. A background reader keeps
   * the fetch alive but is not a demand reader: it neither counts the request as demand nor holds the count up.
   */
  #subscribe(entry, signal, background = false) {
    if (!background) entry.demandReaders++;
    if (!signal) {
      entry.sticky = true;
      return entry.promise;
    }
    return new Promise((resolve, reject) => {
      entry.waiters++;
      let done = false;
      const finish = () => {
        done = true;
        signal.removeEventListener('abort', onAbort);
        entry.waiters--;
        if (!background) entry.demandReaders--;
      };
      const onAbort = () => {
        if (done) return;
        finish();
        reject(abortError());
        // A seek's own timestep counts until it settles or is aborted. Other requests stop counting when no frame waits for them.
        if (entry.demandReaders === 0 && !entry.seekTarget) this.#uncount(entry);
        this.#cancelIfUnwanted(entry);
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        (data) => {
          if (done) return;
          finish();
          resolve(data);
        },
        (error) => {
          if (done) return;
          finish();
          reject(error);
        },
      );
    });
  }

  #demandIdle(signal) {
    if (this.#demandInflight === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        signal?.removeEventListener('abort', finish);
        const at = this.#demandIdleWaiters.indexOf(finish);
        if (at >= 0) this.#demandIdleWaiters.splice(at, 1);
        resolve();
      };
      this.#demandIdleWaiters.push(finish);
      signal?.addEventListener('abort', finish, { once: true });
      if (signal?.aborted) finish();
    });
  }
}
