import { openStore } from './decoder.js';
import { HistoryIndexUnavailable, openHistoryIndex } from './history-index.js';
import { DTYPES } from './metadata.js';

const indexes = (length) => Array.from({ length }, (_, i) => i);
const inBounds = (value, length) => Number.isInteger(value) && value >= 0 && value < length;

async function readCanonical(store, x, y, bands, dates, signal) {
  const { width, height, nBand, nTime } = store.level(0);
  bands ??= indexes(nBand);
  dates ??= indexes(nTime);
  if (!inBounds(x, width) || !inBounds(y, height)
    || !bands.every((band) => inBounds(band, nBand))
    || !dates.every((date) => inBounds(date, nTime))) {
    throw new RangeError('Invalid pixel, band or timestep');
  }
  const values = new DTYPES[store.dtype].Array(dates.length * bands.length);
  const validity = store.hasMask ? new Uint8Array(dates.length) : null;
  const float = store.dtype === 'float32';
  const words = float ? new Uint32Array(values.buffer) : values;
  for (let start = 0; start < dates.length; start += 6) {
    await Promise.all(dates.slice(start, start + 6).map(async (date, i) => {
      const { data, mask } = await store.readNativePoint(x, y, date, { signal, includeValues: bands.length > 0 });
      const frame = start + i;
      if (validity) validity[frame] = mask;
      if (!data) return;
      const samples = float ? new Uint32Array(data.buffer, data.byteOffset, data.length) : data;
      for (const [b, band] of bands.entries()) {
        words[frame * bands.length + b] = samples[band];
      }
    }));
  }
  return { values, validity };
}

/**
 * Raw level-0 values for a pixel, in date-major order with the requested bands per date.
 * When opting into the index, pass the immutable store URL, its index URL, and a trusted
 * manifest SHA-256. The canonical read also uses that generation URL if the index is absent.
 */
export async function readPixelHistory(storeUrl, x, y, {
  indexUrl, manifestSha256, dates, bands, fetch: fetcher = globalThis.fetch, signal,
} = {}) {
  signal?.throwIfAborted();
  if (bands != null) bands = Array.from(bands);
  if (dates != null) dates = Array.from(dates);
  if (Boolean(indexUrl) !== Boolean(manifestSha256)) {
    throw new TypeError('Provide the index URL and trusted manifest SHA-256 together');
  }
  if (indexUrl) {
    try {
      const index = await openHistoryIndex({ storeUrl, indexUrl, manifestSha256, fetcher, signal });
      return await index.read(x, y, bands ?? indexes(index.nBand), dates ?? indexes(index.nTime), { signal });
    } catch (error) {
      if (!(error instanceof HistoryIndexUnavailable)) throw error;
      signal?.throwIfAborted();
    }
  }
  const store = await openStore(storeUrl, { fetch: fetcher, signal });
  let abort;
  try {
    signal?.throwIfAborted();
    const pending = readCanonical(store, x, y, bands, dates, signal);
    if (!signal) return await pending;
    const cancelled = new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
    return await Promise.race([pending, cancelled]);
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
    store.close();
  }
}
