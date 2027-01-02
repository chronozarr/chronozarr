// A small standard Zarr snapshot and matching paged index for reader and browser tests.
import { createHash } from 'node:crypto';
import { buildSyntheticStore, crc32c } from './synthetic-store.js';
import Zstd from '../vendor/numcodecs/zstd.js';

const codec = Zstd.fromConfig({ level: 1 });
export const encodeJson = (value) => new TextEncoder().encode(JSON.stringify(value));
export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const quote = (value) => '"' + value + '"';
export const arrays = { uint8: Uint8Array, uint16: Uint16Array, int16: Int16Array, float32: Float32Array };
const empty = 0xffffffffffffffffn;
export const x = 66, y = 33;
const cells = 4, selectedCell = 2, edge = 64;
const nTime = 19, nBand = 3;
export const signalNaN = 0x7f800007;
export const minusZero = 0x80000000;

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

export async function fixture(dtype = 'uint16', mask = true, { etags = true, version = 0, variable, bandObjects, complete = false, profileAttribute = true } = {}) {
  const fill = dtype === 'int16' ? -51 : 0;
  const value = (t, b) => t === 4 || (t === 17 && b === 1) ? fill :
    dtype === 'int16' ? -25 * t - b - 1 - version : 11 * t + b + 1 + version;
  const valid = (t) => t !== 17 && t % 2 === 0 ? 1 : 0;
  const source = buildSyntheticStore({ dtype, mask, nTime, nBand, width: 67, height: 35, chunk: edge, sharded: false, nodata: fill, bandObjects });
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
    if (kind === 'data' && profileAttribute) {
      meta.attributes = { ...meta.attributes, chronozarr_storage_profile: 'exact-pixel-history-v1' };
    }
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
      const data = t === 4 && !complete ? null : pack(dataShards);
      const validity = !mask || (t === 17 && !complete) ? null : pack(validityShards);
      if (complete) {
        put(storePath + dataPath + '/c/' + t + '/0/0/0', pack(Array(nBand * cells).fill(null)).bytes);
        if (mask) put(storePath + '/0/mask/c/' + t + '/0/0', pack(Array(cells).fill(null)).bytes);
      }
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

/** One region with clipped 32 × 32 blocks. Float samples are raw 32-bit words. */
export async function overviewFixture({ storeUrl, rootBytes, level, dtype, value, mask, coverage }) {
  const { lod, width, height, nTime, nBand } = level;
  const indexUrl = new URL('/overview-history/', storeUrl).href;
  const indexPath = new URL(indexUrl).pathname;
  const files = new Map();
  const put = (body) => {
    const id = hash(body);
    files.set(indexPath + 'objects/' + id, body);
    return [id, body.length];
  };
  const pages = [];
  const packetPaths = [];
  for (let first = 0; first < nTime; first += 16) {
    const blocks = [];
    const count = Math.min(16, nTime - first);
    for (let y = 0; y < height; y += 32) {
      for (let x = 0; x < width; x += 32) {
        const h = Math.min(32, height - y), w = Math.min(32, width - x);
        const cells = h * w;
        const Data = dtype === 'float32' ? Uint32Array : arrays[dtype];
        const data = new Data(count * nBand * cells);
        const plane = count * cells;
        const packed = new Uint8Array(data.byteLength + (Number(Boolean(mask)) + Number(Boolean(coverage))) * plane);
        for (let t = 0; t < count; t++) for (let yy = 0; yy < h; yy++) for (let xx = 0; xx < w; xx++) {
          const cell = yy * w + xx;
          const row = y + yy, col = x + xx;
          for (let b = 0; b < nBand; b++) data[(t * nBand + b) * cells + cell] = value(first + t, b, row, col);
          const offset = data.byteLength + t * cells + cell;
          if (mask) packed[offset] = mask(first + t, row, col);
          if (coverage) packed[offset + Number(Boolean(mask)) * plane] = coverage(first + t, row, col);
        }
        packed.set(new Uint8Array(data.buffer));
        const ref = put(await codec.encode(packed));
        packetPaths.push(indexPath + 'objects/' + ref[0]);
        blocks.push(ref);
      }
    }
    pages.push(put(encodeJson({ blocks })));
  }
  const tile = put(encodeJson({ tile: [lod, 0, 0], pages }));
  const manifest = encodeJson({
    profile: 'overview-pixel-history-v1', storeUrl, root: hash(rootBytes),
    levels: { [lod]: { shape: [nTime, nBand, height, width], dtype, mask: Boolean(mask), coverage: Boolean(coverage), tiles: { '0/0': tile } } },
  });
  files.set(indexPath + 'manifest.json', manifest);
  return { files, packetPaths, indexPath, descriptor: { indexUrl, manifestSha256: hash(manifest) } };
}
