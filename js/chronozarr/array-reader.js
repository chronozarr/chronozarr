// General declared Zarr layouts. The ordinary one-chunk profile stays on the worker fast path.
import { createCodecPipeline } from '../vendor/zarrita/codecs.js';
import { codecLoaders } from './codec-loaders.js';
import { DTYPES } from './metadata.js';
import { indexByteLength, parseShardIndex, shardIndexRange } from './shard.js';

const product = (shape) => shape.reduce((a, b) => a * b, 1);

function defaultCodecLoader(name) {
  const codec = name.startsWith('numcodecs.') ? name.slice('numcodecs.'.length) : name;
  return codecLoaders.get(codec);
}

/** One reusable array handle, with one index per shard. Logical cells always return (band,y,x) C-order. */
export function createArrayReader(storage, path, readable, closeSignal, { wholeCells = false } = {}) {
  const codec = createCodecPipeline({
    dataType: storage.dtype,
    shape: storage.innerShape,
    codecs: storage.innerCodecs,
    fillValue: storage.fillValue,
  }, defaultCodecLoader);
  const indexes = new Map();
  const unsharded = new Map();
  const chunkElements = product(storage.innerShape);
  const rank = storage.shape.length;
  const indexShape = storage.sharded ? storage.shardShape.map((n, i) => n / storage.innerShape[i]) : null;
  const nIndex = indexShape && product(indexShape);
  const shardIndex = (coords) => coords.reduce((n, coordinate, i) => n * indexShape[i] + coordinate % indexShape[i], 0);

  async function chunkBytes(coords, signal, priority, mutableIndexes) {
    const shardCoords = coords.map((n, i) => Math.floor(n / indexShape[i]));
    const key = `${path}/${storage.keyOf(shardCoords)}`;
    // A partial trailing shard can be replaced by append. Without object version metadata, only its
    // current index can locate old values safely. Completed shards keep the session index cache.
    const mutable = storage.shape[0] % storage.shardShape[0] !== 0 && shardCoords[0] === Math.floor(storage.shape[0] / storage.shardShape[0]);
    const cache = mutable ? mutableIndexes : indexes;
    let index = cache.get(key);
    if (!index) {
      const handle = { value: priority.value };
      const promise = readable.getRange(key, shardIndexRange(nIndex, storage.indexHasCrc, storage.indexAtStart), { signal: closeSignal, priority: handle })
        .then((bytes) => bytes && parseShardIndex(bytes, nIndex, storage.indexHasCrc, key));
      index = { promise, priority: handle };
      cache.set(key, index);
      promise.catch(() => cache.delete(key));
    }
    // The shared index has its own priority; link it while this logical cell waits, so a later demand join
    // can promote the index without promoting another cell's background payload.
    const sharedPriorities = priority.sharedPriorities ??= new Set();
    sharedPriorities.add(index.priority);
    index.priority.value = Math.min(index.priority.value, priority.value);
    let entries;
    try {
      entries = await index.promise;
    } finally {
      sharedPriorities.delete(index.priority);
    }
    if (!entries) return undefined;
    const linear = shardIndex(coords);
    const offset = entries[2 * linear];
    if (offset < 0) return undefined;
    return readable.getRange(key, { offset, length: entries[2 * linear + 1] }, { signal, priority });
  }

  async function decode(bytes) {
    if (!bytes) return { decoded: null, encodedBytes: 0 };
    const decoded = await codec.decode(bytes);
    if (!(decoded.data instanceof DTYPES[storage.dtype].Array) || decoded.data.length !== chunkElements) {
      throw new Error(`${path}: decoded chunk does not match declared ${storage.dtype} shape ${storage.innerShape}`);
    }
    return { decoded, encodedBytes: bytes.length };
  }

  // Several logical overview cells can intersect one stored chunk. Share just its live read and
  // decode. Each cell still owns its subscription and the ordinary reader owns the result cache.
  async function readUnsharded(coords, signal, priority) {
    const key = `${path}/${storage.keyOf(coords)}`;
    closeSignal.throwIfAborted();
    let entry = unsharded.get(key);
    if (!entry) {
      const controller = new AbortController();
      const close = () => controller.abort(closeSignal.reason);
      closeSignal.addEventListener('abort', close, { once: true });
      entry = { controller, subscribers: 0, charged: false, priority: { value: priority.value } };
      entry.promise = Promise.resolve()
        .then(() => readable.get(key, { signal: controller.signal, priority: entry.priority }))
        .then(decode)
        .finally(() => {
          closeSignal.removeEventListener('abort', close);
          if (unsharded.get(key) === entry) unsharded.delete(key);
        });
      unsharded.set(key, entry);
    }
    const priorities = priority.sharedPriorities ??= new Set();
    priorities.add(entry.priority);
    entry.priority.value = Math.min(entry.priority.value, priority.value);
    entry.subscribers++;
    let abort;
    try {
      const result = await new Promise((resolve, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        entry.promise.then(resolve, reject);
      });
      signal.throwIfAborted();
      const wireBytes = entry.charged ? 0 : result.encodedBytes;
      entry.charged = true;
      entry.estimatedWireBytes ??= result.encodedBytes / entry.subscribers;
      return { ...result, wireBytes, estimatedWireBytes: entry.estimatedWireBytes };
    } finally {
      signal.removeEventListener('abort', abort);
      priorities.delete(entry.priority);
      if (--entry.subscribers === 0 && unsharded.get(key) === entry) {
        unsharded.delete(key);
        entry.controller.abort();
      }
    }
  }

  return async ({ t, row, col, chunkHeight, chunkWidth, nBand }, signal, priority) => {
    const spatial = [row * chunkHeight, col * chunkWidth];
    const start = rank === 4 ? [t, 0, ...spatial] : [t, ...spatial];
    const end = rank === 4 ? [t + 1, nBand, spatial[0] + chunkHeight, spatial[1] + chunkWidth] : [t + 1, spatial[0] + chunkHeight, spatial[1] + chunkWidth];
    end.forEach((n, i) => { end[i] = Math.min(n, storage.shape[i]); });
    const out = new DTYPES[storage.dtype].Array((rank === 4 ? nBand : 1) * chunkHeight * chunkWidth).fill(storage.fillValue);
    // The history profile splits one map cell into small packets. Displaying that whole cell
    // needs its entire standard shard, while a point read still needs only its intersecting packets.
    const wholeCell = wholeCells && storage.sharded && !storage.indexAtStart && storage.shardShape[0] === 1 &&
      storage.shardShape[rank - 2] === chunkHeight && storage.shardShape[rank - 1] === chunkWidth &&
      (rank === 3 || storage.shardShape[1] === nBand);
    let whole;
    let wholeIndex;
    if (wholeCell) {
      const coords = rank === 4 ? [t, 0, row, col] : [t, row, col];
      const key = `${path}/${storage.keyOf(coords)}`;
      whole = await readable.get(key, { signal, priority });
      if (!whole) return { data: out, wireBytes: 0, estimatedWireBytes: 0 };
      const payloadBytes = whole.length - indexByteLength(nIndex, storage.indexHasCrc);
      wholeIndex = parseShardIndex(whole.subarray(Math.max(0, payloadBytes)), nIndex, storage.indexHasCrc, key, payloadBytes);
    }
    // Copy float32 backing words. A scalar float read can quiet a signaling NaN.
    const float = storage.dtype === 'float32';
    const target = float ? new Uint32Array(out.buffer) : out;
    const chunks = [];
    const visit = (coords, axis) => {
      if (axis === rank) { chunks.push(coords); return; }
      for (let n = Math.floor(start[axis] / storage.innerShape[axis]); n <= Math.floor((end[axis] - 1) / storage.innerShape[axis]); n++) visit([...coords, n], axis + 1);
    };
    visit([], 0);
    let wireBytes = whole?.length ?? 0;
    let estimatedWireBytes = wireBytes;
    const mutableIndexes = new Map();
    await Promise.all(chunks.map(async (coords) => {
      signal.throwIfAborted();
      const read = async () => {
        if (whole) {
          const entry = shardIndex(coords) * 2;
          const offset = wholeIndex[entry];
          return decode(offset < 0 ? undefined : whole.subarray(offset, offset + wholeIndex[entry + 1]));
        }
        if (!storage.sharded) return readUnsharded(coords, signal, priority);
        const bytes = await chunkBytes(coords, signal, priority, mutableIndexes);
        wireBytes += bytes?.length ?? 0;
        estimatedWireBytes += bytes?.length ?? 0;
        return decode(bytes);
      };
      let result;
      try { result = await read(); }
      catch (error) {
        if (whole || !storage.sharded || signal.aborted) throw error;
        const shardKey = `${path}/${storage.keyOf(coords.map((n, i) => Math.floor(n / indexShape[i])))}`;
        indexes.delete(shardKey);
        mutableIndexes.delete(shardKey);
        // Re-read discovery metadata without adopting newer shapes: this array handle remains its opening snapshot.
        await Promise.all([readable.get('/zarr.json', { signal, priority, reload: true }), readable.get(`${path}/zarr.json`, { signal, priority, reload: true })]);
        result = await read();
      }
      const { decoded } = result;
      if (!decoded) return;
      if (!storage.sharded) {
        wireBytes += result.wireBytes;
        estimatedWireBytes += result.estimatedWireBytes;
      }
      const origin = coords.map((n, i) => n * storage.innerShape[i]);
      const lo = origin.map((n, i) => Math.max(n, start[i]));
      const hi = origin.map((n, i) => Math.min(n + storage.innerShape[i], end[i]));
      const data = decoded.data;
      const samples = float ? new Uint32Array(data.buffer, data.byteOffset, data.length) : data;
      const yAxis = rank - 2, xAxis = rank - 1;
      const xStep = decoded.stride[xAxis];
      const width = hi[xAxis] - lo[xAxis];
      const first = (t - origin[0]) * decoded.stride[0] + (lo[xAxis] - origin[xAxis]) * xStep;
      for (let b = rank === 4 ? lo[1] : 0; b < (rank === 4 ? hi[1] : 1); b++) {
        const band = first + (rank === 4 ? (b - origin[1]) * decoded.stride[1] : 0);
        for (let y = lo[yAxis]; y < hi[yAxis]; y++) {
          const source = band + (y - origin[yAxis]) * decoded.stride[yAxis];
          const dest = b * chunkHeight * chunkWidth + (y - spatial[0]) * chunkWidth + lo[xAxis] - spatial[1];
          if (xStep === 1) target.set(samples.subarray(source, source + width), dest);
          else for (let x = 0; x < width; x++) target[dest + x] = samples[source + x * xStep];
        }
      }
    }));
    return { data: out, wireBytes, estimatedWireBytes };
  };
}
