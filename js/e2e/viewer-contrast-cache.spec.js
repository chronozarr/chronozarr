// Contrast must measure the complete view even when its CPU copies were evicted after GPU upload.
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { test, expect } from './fixtures.js';
import { openViewer, captureFrame } from './viewer-helpers.js';
import { buildSyntheticStore } from '../support/synthetic-store.js';

let server, url;
test.beforeAll(async () => {
  const small = buildSyntheticStore({ dtype: 'float32', nTime: 1, nBand: 1, height: 64, width: 128, chunk: 64,
    sharded: false, nLevels: 1, consolidated: true, nodata: null,
    bandObjects: [{ name: 'signal', scale: 1, units: 'm' }],
    values: (t, b, y, x) => x < 64 ? 10 + x / 64 : 100 + (x - 64) / 64 }).files;
  const multiSpec = { nTime: 2, nBand: 5, height: 64, width: 128, chunk: 64, sharded: false, nLevels: 1, consolidated: true, nodata: null,
    bandObjects: [{ name: 'red' }, { name: 'green' }, { name: 'blue' }, { name: 'VV', units: 'dB' }, { name: 'VH', units: 'dB' }],
    values: (t, b, y, x) => t * 20 + [x < 64 ? 10 + x / 64 : 100 + (x - 64) / 64, 500 + x % 64, 50 + (x % 64) * 2, 2 + x % 31, 1 + y % 23][b] };
  const multi = buildSyntheticStore({ dtype: 'float32', ...multiSpec }).files;
  const compact = buildSyntheticStore({ dtype: 'uint16', ...multiSpec }).files;
  const empty = buildSyntheticStore({ dtype: 'float32', nTime: 1, nBand: 1, height: 64, width: 128, chunk: 64,
    sharded: false, nLevels: 1, consolidated: true, nodata: null, mask: true, values: () => 10000,
    bandObjects: [{ name: 'empty', units: 'm' }] }).files;
  for (const [key, bytes] of empty) if (key.includes('/mask/c/')) bytes.fill(0);
  const rgb = buildSyntheticStore({ dtype: 'float32', nTime: 1, nBand: 3, height: 64, width: 128, chunk: 64,
    sharded: false, nLevels: 1, consolidated: true, nodata: null, mask: true,
    bandObjects: ['red', 'green', 'blue'].map(name => ({ name, units: 'reflectance' })),
    values: (t, b, y, x) => (x < 64 ? 0.005 + x / 10000 : 0.2 + (x - 64) / 300) * (1 + b / 4) }).files;
  const fixtures = { small, multi, compact, empty, rgb };
  const masked = buildSyntheticStore({ dtype: 'float32', nTime: 1, nBand: 1, height: 2048, width: 4096, chunk: 2048,
    sharded: false, nLevels: 1, consolidated: true, nodata: null, mask: true,
    bandObjects: [{ name: 'signal', scale: 1, units: 'm' }],
    values: (t, b, y, x) => (y * 3 + x * 5) % 4 === 0 ? 10000 : 10 + (x % 101) / 100 }).files;
  // The 80 dates really have identical bytes; avoid building 2.5 GiB just to pressure the public auxiliary cache.
  const root = JSON.parse(new TextDecoder().decode(masked.get('/zarr.json')));
  root.attributes.chronozarr.times = Array.from({ length: 80 }, (_, t) => new Date(Date.UTC(2024, 0, 1 + t)).toISOString());
  for (const [key, meta] of Object.entries(root.consolidated_metadata.metadata)) {
    if (!key.endsWith('/data') && !key.endsWith('/mask')) continue;
    meta.shape[0] = 80;
    masked.set(`/${key}/zarr.json`, new TextEncoder().encode(JSON.stringify(meta)));
  }
  masked.set('/zarr.json', new TextEncoder().encode(JSON.stringify(root)));
  fixtures.masked = masked;
  server = createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const name = pathname.split('/')[1];
    const key = pathname.slice(name.length + 1).replace(name === 'masked' ? /\/(data|mask)\/c\/\d+\// : /$^/, '/$1/c/0/');
    const bytes = fixtures[name]?.get(key);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');
    if (!bytes) { res.writeHead(404); res.end(); return; }
    res.setHeader('Content-Length', bytes.length);
    res.end(bytes);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}`;
});
test.afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });

test('auto exposure recovers every GPU-resident cell under a one-cell CPU budget', async ({ page, servers }, testInfo) => {
  await openViewer(page, servers, `${url}/small/`);
  await page.evaluate(() => {
    const { viewer } = window.chronozarr;
    viewer.setAutoExposure(true);
    viewer.setView({ center: { col: 64.25, row: 32 } });
  });
  const expected = await captureFrame(page, [[30, 32], [64, 32], [110, 32]]);
  const state = await page.evaluate(() => {
    const { viewer } = window.chronozarr;
    viewer.setView({ center: { col: 64, row: 32 } }); viewer.renderNow();
    viewer.store.setBudgets({ totalBytes: 20000, decodedBytes: 20000, compressedBytes: 0 });
    const cpu = [0, 1].map((col) => Boolean(viewer.store.samplePixel(0, 0, col, 0, 1, 1)));
    const gpu = [0, 1].map((col) => viewer.renderer.isResident(`0/0/${col}/0`));
    viewer.setView({ center: { col: 64.25, row: 32 } });
    return { cpu, gpu };
  });
  expect(state.cpu.filter(Boolean)).toHaveLength(1);
  expect(state.gpu).toEqual([true, true]);
  const actual = await captureFrame(page, [[30, 32], [64, 32], [110, 32]]);
  await writeFile(testInfo.outputPath('complete-vs-evicted.json'), JSON.stringify({ state, expected, actual }, null, 2));
  expect(actual.frame.range).toEqual(expected.frame.range);
  expect(actual.samples).toEqual(expected.samples);
  expect(actual.glError).toBe(0);
  expect(actual.complete).toBe(true);
});

test('auto stretch reloads a missing reader mask while its valid GPU mask stays resident', async ({ page, servers }, testInfo) => {
  await openViewer(page, servers, `${url}/small/`);
  await page.evaluate(async (storeUrl) => {
    await window.chronozarr.viewer.loadStore(storeUrl, { workers: 0, totalBytes: 96 * 1024 ** 2,
      startTime(store) { store.setBudgets({ totalBytes: 96 * 1024 ** 2, decodedBytes: 96 * 1024 ** 2, compressedBytes: 0 }); return 0; },
      camera: { cx: 1024, cy: 1024, scale: 1 } });
    window.chronozarr.viewer.setAutoExposure(true);
  }, `${url}/masked/`);
  const expected = await captureFrame(page, [[900, 1024], [1025, 1024], [1100, 1024]]);
  const state = await page.evaluate(async () => {
    const { viewer } = window.chronozarr, store = viewer.store;
    viewer.setView({ center: { col: 3072, row: 1024 }, zoom: 1 });
    await viewer.whenSettled();
    for (let t = 1; t < 80; t++) await store.getMask(0, 0, 1, t);
    const missingMask = store.peekMask(0, 0, 0, 0) === undefined;
    await store.getRaw(0, 0, 0, 0);
    const cpuData = store.samplePixel(0, 0, 0, 0, 1, 1) !== null;
    const slot = viewer.renderer.peekSlot('0/0/0/0');
    const gpuMask = slot >= 0 && viewer.renderer.hasMaskAt(slot);
    viewer.setView({ center: { col: 1024, row: 1024 }, zoom: 1 });
    viewer.autoStretch();
    return { missingMask, cpuData, gpuMask };
  });
  expect(state).toEqual({ missingMask: true, cpuData: true, gpuMask: true });
  const actual = await captureFrame(page, [[900, 1024], [1025, 1024], [1100, 1024]]);
  await writeFile(testInfo.outputPath('complete-vs-evicted-mask.json'), JSON.stringify({ state, expected, actual }, null, 2));
  expect(actual.frame.range).toEqual(expected.frame.range);
  expect(actual.samples).toEqual(expected.samples);
  expect(actual.glError).toBe(0);
});

for (const kind of ['multi', 'compact']) test(`${kind}: zero CPU cache still measures all cells without growing its budget`, async ({ page, servers }, testInfo) => {
  await openViewer(page, servers, `${url}/small/`);
  await page.evaluate(async ({ storeUrl, compact }) => {
    const { viewer } = window.chronozarr;
    await viewer.loadStore(storeUrl, { workers: 0, totalBytes: compact ? 100000 : undefined, viewSearch: '?p=band' });
    viewer.setAutoExposure(true);
  }, { storeUrl: `${url}/${kind}/`, compact: kind === 'compact' });
  const expected = await captureFrame(page, [[30, 32], [64, 32], [110, 32]]);
  const state = await page.evaluate(() => {
    const { viewer } = window.chronozarr, store = viewer.store;
    const compact = store.compactCacheEnabled;
    store.setBudgets({ totalBytes: 0, decodedBytes: 0, compressedBytes: 0 });
    const cpu = [0, 1].map(col => Boolean(store.samplePixel(0, 0, col, 0, 1, 1)));
    const gpu = [0, 1].map(col => viewer.renderer.isResident(`0/0/${col}/0`));
    viewer.autoStretch();
    return { compact, cpu, gpu };
  });
  expect(state).toEqual({ compact: kind === 'compact', cpu: [false, false], gpu: [true, true] });
  const actual = await captureFrame(page, [[30, 32], [64, 32], [110, 32]]);
  expect(actual.frame.range).toEqual(expected.frame.range);
  expect(actual.samples).toEqual(expected.samples);
  expect(await page.evaluate(() => window.chronozarr.viewer.store.cacheInfo().bytes)).toBe(0);
  await writeFile(testInfo.outputPath('zero-cache.json'), JSON.stringify({ state, expected, actual }, null, 2));
});

test('a complete all-masked view settles without interpreting missing CPU data as all-valid', async ({ page, servers }) => {
  await openViewer(page, servers, `${url}/empty/`);
  const capture = await captureFrame(page, [[30, 32], [64, 32], [110, 32]]);
  expect(capture.complete).toBe(true);
  expect(capture.frame.range).toEqual([0, 1]);
  expect(capture.samples.map(s => s.rgb)).toEqual([[9, 12, 18], [9, 12, 18], [9, 12, 18]]);
});

for (const change of ['pan', 'band', 'product', 'manual', 'time', 'store']) test(`a ${change} change owns the frame while a prior contrast response is held`, async ({ page, servers }, testInfo) => {
  await openViewer(page, servers, `${url}/multi/`);
  await page.evaluate(() => {
    const { viewer } = window.chronozarr;
    viewer.setProduct(viewer.products.findIndex(p => p.id === 'band'));
    viewer.setAutoExposure(true);
    window.changeContrastView = (change, replacement) => {
      if (change === 'pan') viewer.setView({ center: { col: 128, row: 32 }, zoom: 16 });
      if (change === 'band') viewer.setBandChoice(1);
      if (change === 'product') viewer.setProduct(viewer.products.findIndex(p => p.id === 'dual_pol'));
      if (change === 'manual') viewer.setStretch(0, 600);
      if (change === 'time') { viewer.goToTime(1); viewer.endScrub(); }
      if (change === 'store') return viewer.loadStore(replacement, { workers: 0 });
    };
  });
  const before = await captureFrame(page, [[30, 32], [64, 32], [110, 32]]);
  await page.evaluate(({ change, replacement }) => window.changeContrastView(change, replacement), { change, replacement: `${url}/small/` });
  const expected = await captureFrame(page, [[30, 32], [64, 32], [110, 32]]);
  await page.evaluate(async (storeUrl) => {
    const { viewer } = window.chronozarr;
    await viewer.loadStore(storeUrl, { workers: 0, viewSearch: '?p=band' });
    viewer.setAutoExposure(true);
  }, `${url}/multi/`);
  await captureFrame(page);
  if (change === 'time') await page.evaluate(async () => {
    const { viewer } = window.chronozarr;
    viewer.goToTime(1); viewer.endScrub(); await viewer.whenSettled();
    viewer.goToTime(0); viewer.endScrub(); await viewer.whenSettled();
  });
  const previousChecksum = await page.evaluate(() => {
    const { viewer } = window.chronozarr;
    viewer.renderNow();
    return viewer.renderer.readFrame(viewer.canvas.width, viewer.canvas.height).reduce((s, b) => (s * 33 + b) >>> 0, 5381);
  });
  let held;
  await page.route(`${url}/multi/0/data/c/0/0/0/0`, route => {
    if (!held) held = route;
    else return route.continue();
  });
  const waiting = await page.evaluate(() => {
    const { viewer } = window.chronozarr, store = viewer.store;
    // Observe cancellation without changing sampling results or reader/cache behavior.
    window.sampleAborts = 0;
    const read = store.readPixels;
    store.readPixels = function (...args) {
      args[5]?.signal?.addEventListener('abort', () => ++window.sampleAborts, { once: true });
      return read.apply(this, args);
    };
    store.setBudgets({ totalBytes: 0, decodedBytes: 0, compressedBytes: 0 });
    viewer.autoStretch();
    const result = viewer.renderNow();
    const rgba = viewer.renderer.readFrame(viewer.canvas.width, viewer.canvas.height);
    let exportError;
    try { viewer.createExportSession().close(); } catch (error) { exportError = error.message; }
    return { result, checksum: rgba.reduce((s, b) => (s * 33 + b) >>> 0, 5381), status: viewer.status.frame, exportError };
  });
  await expect.poll(() => Boolean(held)).toBe(true);
  expect(waiting.result.complete, 'no fabricated first range may clear the existing canvas').toBe(false);
  expect(waiting.status).toBe('loading');
  expect(waiting.exportError).toMatch(/contrast is still loading/);
  expect(waiting.checksum, 'the complete previous framebuffer remains intact').toBe(previousChecksum);
  await page.evaluate(({ change, replacement }) => { window.replacement = window.changeContrastView(change, replacement); }, { change, replacement: `${url}/small/` });
  await expect.poll(() => page.evaluate(() => window.sampleAborts)).toBeGreaterThan(0);
  await held.continue().catch(() => {});
  await page.evaluate(() => window.replacement);
  const actual = await captureFrame(page, [[30, 32], [64, 32], [110, 32]]);
  expect(actual.frame.range).toEqual(expected.frame.range);
  expect(actual.samples).toEqual(expected.samples);
  expect(actual.frame.shader).toBe(expected.frame.shader);
  expect(actual.t).toBe(expected.t);
  await writeFile(testInfo.outputPath('cancelled-view.json'), JSON.stringify({ change, before, waiting, expected, actual }, null, 2));
});

for (const boundary of ['view', 'teardown']) test(`a contrast ${boundary} abort observer can synchronously open its replacement`, async ({ page, servers }, testInfo) => {
  await openViewer(page, servers, `${url}/small/`);
  await page.evaluate(async ({ primary, replacement }) => {
    const { viewer } = window.chronozarr;
    window.abortTakeover = null;
    window.abortArmed = false;
    await viewer.loadStore(primary, { workers: 0, viewSearch: '?p=band', fetch(request) {
      if (window.abortArmed && request.url.endsWith('/0/data/c/0/0/0/0')) request.signal.addEventListener('abort', () => {
        if (!window.abortTakeover) window.abortTakeover = viewer.loadStore(replacement, { workers: 0 });
      }, { once: true });
      return fetch(request);
    } });
    viewer.setAutoExposure(true);
  }, { primary: `${url}/multi/`, replacement: `${url}/small/` });
  await captureFrame(page);
  let held;
  await page.route(`${url}/multi/0/data/c/0/0/0/0`, route => { held = route; });
  await page.evaluate(() => {
    const { viewer } = window.chronozarr;
    window.abortArmed = true;
    viewer.store.setBudgets({ totalBytes: 0, decodedBytes: 0, compressedBytes: 0 });
    viewer.autoStretch(); viewer.renderNow();
  });
  await expect.poll(() => Boolean(held)).toBe(true);
  await page.evaluate(({ boundary, attempted }) => {
    const { viewer } = window.chronozarr;
    if (boundary === 'view') viewer.setBandChoice(1);
    else window.attemptedOpen = viewer.loadStore(attempted, { workers: 0 });
  }, { boundary, attempted: `${url}/compact/` });
  await page.waitForFunction(() => window.abortTakeover !== null);
  const result = await page.evaluate(() => window.abortTakeover);
  expect(result.firstPaintMs).toEqual(expect.any(Number));
  if (boundary === 'teardown') expect(await page.evaluate(() => window.attemptedOpen)).toBeNull();
  expect(await page.evaluate(() => window.chronozarr.viewer.store.url)).toBe(`${url}/small/`);
  await held.continue().catch(() => {});
  const capture = await captureFrame(page, [[30, 32], [64, 32], [110, 32]]);
  expect(capture.frame.range[0]).toBeLessThan(20);
  expect(capture.frame.range[1]).toBeGreaterThan(100);
  expect(capture.glError).toBe(0);
  await writeFile(testInfo.outputPath('abort-takeover.json'), JSON.stringify({ boundary, result, capture }, null, 2));
});

test('the first RGB shadow-lift measurement recovers the cell evicted during GPU upload', async ({ page, servers }, testInfo) => {
  await openViewer(page, servers, `${url}/rgb/`);
  const expected = await captureFrame(page, [[30, 32], [64, 32], [110, 32]]);
  let secondCell;
  await page.route(`${url}/rgb/0/data/c/0/0/0/1`, route => {
    if (!secondCell) secondCell = route;
    else return route.continue();
  });
  await page.evaluate(storeUrl => {
    const { viewer } = window.chronozarr;
    window.rgbOpening = viewer.loadStore(storeUrl, { workers: 0, totalBytes: 60000,
      startTime(store) { store.setBudgets({ totalBytes: 60000, decodedBytes: 60000, compressedBytes: 0 }); return 0; } });
  }, `${url}/rgb/`);
  await expect.poll(() => Boolean(secondCell)).toBe(true);
  // A supported arrival order: the first cell is uploaded while the second response is still on the wire.
  await page.waitForFunction(() => window.chronozarr.viewer.renderer.isResident('0/0/0/0'));
  await secondCell.continue();
  await page.evaluate(() => window.rgbOpening);
  const actual = await captureFrame(page, [[30, 32], [64, 32], [110, 32]]);
  expect(actual.complete).toBe(true);
  expect(actual.frame.stretchLo).toBe(expected.frame.stretchLo);
  expect(actual.samples).toEqual(expected.samples);
  expect(await page.evaluate(() => window.chronozarr.viewer.store.cacheInfo().bytes)).toBeLessThanOrEqual(60000);
  await writeFile(testInfo.outputPath('rgb-first-range.json'), JSON.stringify({ expected, actual }, null, 2));
});

test('a failed first range retains the image, blocks export and retries once after a bounded cooldown', async ({ page, servers, consoleErrors }, testInfo) => {
  await openViewer(page, servers, `${url}/multi/`);
  await page.evaluate(() => {
    const { viewer } = window.chronozarr;
    viewer.setProduct(viewer.products.findIndex(p => p.id === 'band'));
    viewer.setBandChoice(1);
  });
  const expected = await captureFrame(page, [[30, 32], [64, 32], [110, 32]]);
  await page.evaluate(async storeUrl => {
    const { viewer } = window.chronozarr;
    window.rejectMeasurement = false; window.blockRecoveryAttempt = true; window.failedReads = 0; window.successfulRecoveryReads = 0;
    await viewer.loadStore(storeUrl, { workers: 0, viewSearch: '?p=band', fetch(request) {
      if (window.rejectMeasurement && request.url.endsWith('/0/data/c/0/0/0/0')) {
        if (window.blockRecoveryAttempt) { ++window.failedReads; return Promise.resolve(new Response('Unavailable', { status: 503 })); }
        ++window.successfulRecoveryReads;
      }
      return fetch(request);
    } });
  }, `${url}/multi/`);
  await captureFrame(page);
  const warnings = [];
  page.on('console', message => { if (message.type() === 'warning' && message.text().startsWith('could not measure display contrast:')) warnings.push(message.text()); });
  await page.evaluate(() => {
    const { viewer } = window.chronozarr, store = viewer.store;
    window.sampleChecks = 0;
    const sample = store.samplePixel;
    store.samplePixel = function (...args) { ++window.sampleChecks; return sample.apply(this, args); };
    window.rejectMeasurement = true;
    store.setBudgets({ totalBytes: 0, decodedBytes: 0, compressedBytes: 0 });
    viewer.setBandChoice(1); viewer.renderNow();
  });
  await expect.poll(() => warnings.length).toBe(1);
  const expectedFailureLog = [];
  const collectExpectedErrors = () => {
    for (let i = consoleErrors.length - 1; i >= 0; --i) {
      const message = consoleErrors[i];
      // Existing subscribers may forward this same deliberately injected chunk failure. No other errors are accepted.
      if (message.includes('/multi/0/data/c/0/0/0/0') && message.includes('HTTP 503') &&
        /^console.error: (chronozarr: request failed, giving up|coarse loop: prefetch failed for chunk 0\/0\/0\/0:|prefetch failed for chunk 0\/0\/0\/0:)/.test(message)) {
        expectedFailureLog.push(...consoleErrors.splice(i, 1));
      }
    }
  };
  collectExpectedErrors();
  expect(expectedFailureLog.filter(message => message.startsWith('console.error: chronozarr: request failed, giving up'))).toHaveLength(1);
  await page.evaluate(() => { window.blockRecoveryAttempt = false; });
  const failed = await page.evaluate(() => {
    const { viewer } = window.chronozarr;
    let exportError;
    try { viewer.createExportSession().close(); } catch (error) { exportError = error.message; }
    return { checks: window.sampleChecks, reads: window.failedReads, status: viewer.status.frame, result: viewer.renderNow(), exportError };
  });
  expect(failed.reads).toBeGreaterThan(0);
  expect(failed.status).toBe('loading');
  expect(failed.result.complete).toBe(false);
  expect(failed.exportError).toMatch(/contrast is still loading/);
  // No busy request or sample loop while the job owns its single retry timer.
  const checks = await page.evaluate(() => window.sampleChecks);
  await page.waitForTimeout(600);
  expect(await page.evaluate(() => ({ reads: window.failedReads, checks: window.sampleChecks }))).toEqual({ reads: failed.reads, checks });
  const actual = await captureFrame(page, [[30, 32], [64, 32], [110, 32]]);
  expect(await page.evaluate(() => window.failedReads)).toBe(failed.reads);
  expect(await page.evaluate(() => window.successfulRecoveryReads)).toBeGreaterThan(0);
  expect(actual.frame.range).toEqual(expected.frame.range);
  expect(actual.samples).toEqual(expected.samples);
  collectExpectedErrors();
  await writeFile(testInfo.outputPath('failure-retry.json'), JSON.stringify({ failed, expectedFailureLog, expected, actual }, null, 2));
});
