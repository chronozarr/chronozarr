# chronozarr

The npm package provides a browser and Node reader for [chronozarr](https://github.com/chronozarr/chronozarr) stores, a MapLibre GL JS layer and a self-hosted viewer. This guide uses npm **0.6.0**, paired with Python **0.6.0**. See the [release notes](https://chronozarr.org/reference/release-0.6.0) for changes and [source installation](https://chronozarr.org/guides/development) for development. Installing the package does not update the hosted viewer.

A chronozarr store is a Zarr v3 time series of rasters with a multiscale pyramid. The writer makes one object per chunk by default and can shard the chunks. A client reads one timestep of one map cell with one HTTP request. For an unsharded store that request is a plain `GET` of one chunk. For a sharded store it is one range read of a shard, once the shard index is cached.

The reader turns `(lod, row, col, t)` into a typed array. It caches the shard indexes of sharded stores, decodes in a worker pool and prefetches a window of the time axis around the current timestep. It reads spec 0.3 and 0.4 stores ([spec](https://github.com/chronozarr/chronozarr/blob/main/spec/CHRONOZARR.md)). The Python package `chronozarr` writes them.

The reader and map layer are ES modules that need no build step or runtime dependency installation. zarrita and numcodecs are vendored (see [Licenses](#licenses)). `chronozarr-viewer` copies the viewer bundle built during packaging by `js/support/build-viewer.mjs` and esbuild.

The viewer loads nothing from a third-party host at runtime and uses no web font. The MapLibre demo page, `js/maplibre/index.html`, loads a pinned version of maplibre-gl from a CDN.

## Install

```bash
npm install chronozarr@0.6.0
```

```js
import { openStore } from 'chronozarr';
import { ChronozarrLayer } from 'chronozarr/maplibre';
```

For local development, use a source checkout directly. From its root:

```bash
npm ci --prefix js --min-release-age=7
```

```js
import { openStore } from './js/chronozarr/decoder.js';
import { ChronozarrLayer } from './js/maplibre/layer.js';
```

Without a bundler, map the names in an import map. For a released installation, point them into `node_modules`:

```html
<script type="importmap">
{ "imports": {
  "chronozarr": "/node_modules/chronozarr/chronozarr/decoder.js",
  "chronozarr/maplibre": "/node_modules/chronozarr/maplibre/layer.js"
} }
</script>
```

or use the pinned 0.6.0 reader from a CDN:

```html
<script type="importmap">
{ "imports": {
  "chronozarr": "https://cdn.jsdelivr.net/npm/chronozarr@0.6.0/chronozarr/decoder.js",
  "chronozarr/maplibre": "https://cdn.jsdelivr.net/npm/chronozarr@0.6.0/maplibre/layer.js"
} }
</script>
```

| Import | Content |
|---|---|
| `chronozarr` | `openStore(url, options)` and the `ChronoStore` that it resolves to |
| `chronozarr/history` | `readPixelHistory`, opt-in single-pixel time series at native resolution |
| `chronozarr/maplibre` | `ChronozarrLayer`, a MapLibre GL JS custom layer |
| `chronozarr/decode-worker` | The module worker that `openStore` starts for decoding |
| `chronozarr/geolibre` | `createChronozarrPlugin`, a GeoLibre plugin that adds a store as a MapLibre layer |

The `chronozarr` import also exports the helpers `chunkKey`, `defaultTotalBytes`, `FetchError`, `samplePixelFrom`, `scrubCost` and `windowOrder`. `import.meta.resolve('chronozarr/decode-worker')` returns the URL of the worker, for example for the `spawnWorker` option.

`openStore` finds the decode worker relative to `decoder.js`, with `new URL('./decode-worker.js', import.meta.url)`. The worker therefore loads from wherever the package files are served: `node_modules`, a static host or a CDN.

A script from a CDN is cross-origin. The reader starts it through a same-origin `blob:` URL that imports it. The CDN must send CORS headers, and jsDelivr and unpkg do. A page with a Content Security Policy needs `worker-src blob:`.

In Node, and with `{ workers: 0 }`, chunks decode on the calling thread.

## Read a store

```js
import { openStore } from 'chronozarr';

const store = await openStore('https://your-host/v03-store');
console.log(store.times.length, store.bands, store.dtype, store.crs);
// 117 [ 'B02', 'B03', 'B04', 'B08' ] uint16 EPSG:32718

const lod = store.levels.length - 1; // the coarsest pyramid level
const { data, chunkWidth, chunkHeight } = await store.getCell(lod, 0, 0, 5); // row 0, col 0, timestep 5
// data: typed array of the store's dtype, laid out [band][y][x] over the padded chunk. Do not write to it: the cache holds this array.
const stored = (band, y, x) => data[band * chunkHeight * chunkWidth + y * chunkWidth + x];
const { scale, offset } = store.attrs.bands[2]; // B04
console.log(stored(2, 100, 100) * scale + offset); // reflectance

store.close(); // aborts in-flight requests and releases the decode workers
```

`getCell` returns the exact stored values at every timestep. `store.levels[lod]` describes each pyramid level with `gridRows`, `gridCols`, `width`, `height`, `resolution` and `transform`. `store.prefetch({ lod, cells, t })` fills the caches around a timestep. `store.stats()` reports requests, bytes and cache hits.

`store.crs` is the authority code the arrays declare as `proj:code`, or `null` for a store that declares none (spec 0.4 allows a CRS with no code). `store.wkt2` and `store.projjson` hold `proj:wkt2` and `proj:projjson`, `null` where absent. At least one of the three is set, and where they disagree the WKT2 outranks PROJJSON, which outranks the code.

`store.notes` reports metadata deviations that leave values readable, including optional mirrors or `_ARRAY_DIMENSIONS` being absent, alternate registrations and unknown patch versions. The reader decodes declared time/band splits, nonsquare chunks and independent mask/coverage layouts into a padded `(band, y, x)` cell. Every level uses level 0's inner spatial chunk size for logical cells, even when its storage chunks differ. The one-request guarantee applies to the writer's ordinary one-cell layout; another declared layout can need several reads, assembles on the calling thread and caches decoded cells without a compressed tier. Stores with no `chronozarr` block remain a Python-reader feature.

`prefetch` takes `playing: true` to extend the window to the whole loop. It takes `masks: true` to fetch the masks alongside the chunks.

Prefetch starts nothing while a read waits for a frame. A caller whose reads come back to back, with short gaps between them, calls `store.holdDemand()` for the length of the run and ends the hold with the function it returns. `getRaw`, `ensureRaw`, `getMask` and `getCoverage` take `{ background: true }` for a read that no frame waits for, such as a chart of one pixel over time: it runs at the priority of prefetch and does not hold prefetch back.

`openStore` takes these options. `chronozarr/decoder.js` documents all of them.

| Option | Default | Meaning |
|---|---|---|
| `fetch` | `globalThis.fetch` | The fetch implementation. |
| `workers` | cores minus 1, at most 8 | The number of decode workers. With 0 the calling thread decodes. |
| `totalBytes` | 1.5 GiB on machines that report 8 GB or more, else 768 MiB | The joint cap for the decoded and compressed tiers. |
| `horizonSteps` | 12 | The timesteps on either side of `t` that idle prefetch covers. |
| `idleBytes` | 32 MiB | The most bytes that idle prefetch may start per idle episode. |
| `idleSeconds` | 1 | The seconds of the measured bandwidth that idle prefetch may spend per idle episode, when that is less than `idleBytes`. A slow link speculates less. |
| `idleMs` | 3000 | The quiet time after the last scrub or playback before the viewer counts as idle. |
| `maxRequests` | 12 | The cap on concurrent requests to the store. |
| `retryDelaysMs` | `[200, 600, 1500]` | The delay before each retry of a failed request. |

The host must send CORS headers. A sharded store also needs byte-range requests, and an unsharded store needs only `GET`. `chronozarr doctor <url>` from the Python package checks the host. The [hosting requirements](https://github.com/chronozarr/chronozarr/blob/main/docs/hosting-requirements.md) has the details.

## Draw a store on a MapLibre map

```js
import * as maplibregl from 'maplibre-gl';
import { ChronozarrLayer } from 'chronozarr/maplibre';

const map = new maplibregl.Map({ container: 'map', style: 'https://demotiles.maplibre.org/style.json' });
const layer = new ChronozarrLayer({
  url: 'https://your-host/v03-store', // store root (holds zarr.json)
  product: 'true_color', // layer.products lists what the store's bands support
  t: 0, // timestep index
  prefetch: true, // fill the reader's caches around t in the background
});
layer.on('open', () => map.fitBounds(layer.bounds, { padding: 40, duration: 0 }));
layer.on('error', (event) => console.error(event.error));
map.on('load', () => map.addLayer(layer));

slider.oninput = () => layer.setTime(Number(slider.value)); // no refetch when the timestep is cached
button.onclick = () => layer.setProduct('ndvi');
map.on('click', async (event) => console.log(await layer.getValueAt(event.lngLat))); // stored values of the pixel
```

The layer needs MapLibre GL JS 5 or later. The host page loads MapLibre, which is not a dependency of this package. The tested version is in [evidence.md](https://github.com/chronozarr/chronozarr/blob/main/docs/evidence.md#javascript-dependencies).

The layer draws on the Web Mercator projection. It supports stores in UTM, EPSG:3857 and EPSG:4326, and stores whose arrays carry the CRS as `proj:wkt2` or `proj:projjson` in the Lambert conformal conic, sinusoidal, Albers, Lambert azimuthal, stereographic and transverse Mercator projections. Definitions load proj4 by `import()` to verify their meaning; stores declaring only a built-in EPSG code need no parser. Options, events, limits and the level-of-detail rule are in [js/maplibre/README.md](https://github.com/chronozarr/chronozarr/blob/main/js/maplibre/README.md).

## Licenses

chronozarr is Apache-2.0 (`LICENSE`). The package vendors six MIT-licensed packages.

Trevor Manz wrote zarrita, @zarrita/storage and numcodecs. Their licenses sit beside the vendored files. The zarrita and @zarrita/storage files retain their published code with browser-local import paths, and each header records the package version and SHA-256 of the published file.

| Path | Package | Version | License |
|---|---|---|---|
| `vendor/zarrita/` | [zarrita](https://github.com/manzt/zarrita.js) | 0.7.5 | MIT |
| `vendor/zarrita-storage/` | [@zarrita/storage](https://github.com/manzt/zarrita.js) | 0.2.0 | MIT |
| `vendor/numcodecs/` | [numcodecs](https://github.com/manzt/numcodecs.js) | 0.3.2 | MIT |
| `vendor/gifenc.esm.js` | [gifenc](https://github.com/mattdesl/gifenc) | 1.0.3 | MIT |
| `vendor/proj4/` | [proj4js](https://github.com/proj4js/proj4js) | 2.22.0 | MIT |
| `vendor/proj4/` | [wkt-parser](https://github.com/proj4js/wkt-parser) | 1.5.6 | MIT |

The viewer export uses gifenc, written by Matt DesLauriers. It is one file, and its license text is in the header of that file, which the viewer build keeps at the end of `viewer.js`. The built viewer has the license texts of the other four packages in `demo/LICENSES.txt`; their header comments stay in its scripts, where the files are bundled.

`vendor/numcodecs/blosc.js`, `lz4.js` and `zstd.js` are bundled individually so the browser can retry each from a single URL. Their headers record the numcodecs and esbuild versions, the published entry's SHA-256 and a hash of all bundled sources. The modules embed WebAssembly builds of Blosc (with its bundled zlib and snappy), LZ4 and Zstandard. Those C libraries carry their own permissive upstream licenses, BSD-style and zlib. numcodecs ships no separate notice for them.

`vendor/proj4/proj4.js` is not a copy of a published file. esbuild bundles and minifies proj4's core, wkt-parser and the projections stores use (`js/support/proj4-entry.js`), which is about 26 KB gzipped against 42.3 KB for proj4's own build. Its header records both versions, the esbuild version and a SHA-256 over every source file, and both licenses sit beside it. `node js/support/vendor.mjs` regenerates it and `--check` verifies it.
