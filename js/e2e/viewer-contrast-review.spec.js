// Review regressions: empty initial contrast, bounded failure and export after a movie changes LOD.
import { createServer } from 'node:http';
import { writeFile } from 'node:fs/promises';
import { test, expect } from './fixtures.js';
import { openViewer, captureFrame } from './viewer-helpers.js';
import { buildSyntheticStore } from '../support/synthetic-store.js';

let server, url, outage = null;
test.beforeAll(async () => {
  const bandObjects = [{ name: 'VV', units: 'dB' }, { name: 'VH', units: 'dB' }];
  const build = spec => buildSyntheticStore({ dtype: 'float32', nTime: 2, nBand: 2, height: 64, width: 128, chunk: 64,
    sharded: false, nLevels: 1, consolidated: true, nodata: null, mask: true, bandObjects,
    values: (t, b, y, x) => -40 + t * 3 + b * 8 + (x % 31) / 3 + (y % 23) / 5, ...spec }).files;
  const emptyTime = build({});
  for (const [key, bytes] of emptyTime) if (key.includes('/mask/c/0/')) bytes.fill(0);
  const emptyPan = build({ nTime: 1, height: 128, width: 256, chunk: 128 });
  for (const [key, bytes] of emptyPan) if (key.includes('/mask/c/') && key.endsWith('/0')) bytes.fill(0);
  const rgb = build({ nTime: 1, nBand: 3, bandObjects: ['red', 'green', 'blue'].map(name => ({ name, units: 'reflectance' })),
    values: (t,b,y,x) => (x < 64 ? .005 + x / 10000 : .2 + (x - 64) / 300) * (1 + b / 4) });
  const movie = build({ nTime: 4, nBand: 1, height: 256, width: 256, chunk: 128, nLevels: 3, mask: false,
    bandObjects: [{ name: 'height', units: 'm' }], values: (t,b,y,x) => t * 5 + x + 2 * y });
  const optical = build({ nTime: 1, nBand: 4, bandObjects: ['red','green','blue','nir'].map(name => ({ name, units: 'reflectance' })),
    values: (t,b,y,x) => (.02 + b * .1 + (x % 31) / 1000 + (y % 23) / 2000) });
  const fixtures = { emptyTime, emptyPan, rgb, movie, optical };
  server = createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (outage && pathname === outage.path) { ++outage.requests; res.setHeader('Access-Control-Allow-Origin', '*'); res.writeHead(503); res.end('Unavailable'); return; }
    const name = pathname.split('/')[1];
    const bytes = fixtures[name]?.get(pathname.slice(name.length + 1));
    res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Cache-Control', 'no-store');
    if (!bytes) { res.writeHead(404); res.end(); return; }
    res.setHeader('Content-Length', bytes.length); res.end(bytes);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}`;
});
test.afterAll(async () => { await new Promise(resolve => server.close(resolve)); });

function takeExpectedErrors(errors, match) {
  const expected = [];
  for (let i = errors.length - 1; i >= 0; --i) if (match.test(errors[i])) expected.push(...errors.splice(i, 1));
  return expected;
}

for (const product of ['band', 'dual_pol']) for (const change of ['time', 'pan']) test(`an empty first ${product} view remeasures after a valid ${change} change with auto exposure off`, async ({ page, servers }, testInfo) => {
  await openViewer(page, servers, `${url}/emptyTime/`);
  const storeUrl = `${url}/${change === 'time' ? 'emptyTime' : 'emptyPan'}/`;
  const open = async valid => page.evaluate(async ({ storeUrl, product, change, valid }) => {
    const { viewer } = window.chronozarr;
    await viewer.loadStore(storeUrl, { workers: 0, viewSearch: `?p=${product}&t=${change === 'time' && valid ? 1 : 0}`,
      ...(change === 'pan' ? { camera: { cx: valid ? 192 : 64, cy: 64, scale: 16 } } : {}) });
  }, { storeUrl, product, change, valid });
  await open(true);
  const expected = await captureFrame(page, change === 'pan' ? [[170, 60], [200, 60]] : [[30, 32], [100, 32]]);
  await open(false);
  const empty = await captureFrame(page);
  expect(empty.complete).toBe(true);
  const exportError = await page.evaluate(() => { try { window.chronozarr.viewer.createExportSession().close(); } catch (error) { return error.message; } });
  expect(exportError).toMatch(/no valid contrast samples/);
  expect(await page.evaluate(() => window.chronozarr.viewer.autoExposure)).toBe(false);
  await page.evaluate(change => {
    const { viewer } = window.chronozarr;
    if (change === 'time') { viewer.goToTime(1); viewer.endScrub(); }
    else viewer.setView({ center: { col: 192, row: 64 }, zoom: 16 });
  }, change);
  const actual = await captureFrame(page, change === 'pan' ? [[170, 60], [200, 60]] : [[30, 32], [100, 32]]);
  await writeFile(testInfo.outputPath('empty-to-valid.json'), JSON.stringify({ product, change, empty, expected, actual }, null, 2));
  expect(actual.frame.range).toEqual(expected.frame.range);
  expect(actual.samples).toEqual(expected.samples);
});

test('a persistent 403 contrast failure becomes unavailable and Auto can explicitly retry', async ({ page, servers, consoleErrors }, testInfo) => {
  await openViewer(page, servers, `${url}/emptyTime/`);
  await page.evaluate(async storeUrl => {
    const { viewer } = window.chronozarr;
    window.failSamples = false; window.deniedReads = 0;
    await viewer.loadStore(storeUrl, { workers: 0, viewSearch: '?p=band&t=1', fetch(request) {
      if (window.failSamples && request.url.endsWith('/0/data/c/1/0/0/0')) {
        ++window.deniedReads; return Promise.resolve(new Response('Forbidden', { status: 403 }));
      }
      return fetch(request);
    } });
  }, `${url}/emptyTime/`);
  const expected = await captureFrame(page, [[30, 32], [100, 32]]);
  await page.evaluate(() => {
    const { viewer } = window.chronozarr;
    window.failSamples = true;
    viewer.store.setBudgets({ totalBytes: 0, decodedBytes: 0, compressedBytes: 0 });
    viewer.autoStretch(); viewer.renderNow();
    window.failureSettled = null;
    viewer.whenSettled().then(status => { window.failureSettled = status; });
  });
  try {
    await expect.poll(() => page.evaluate(() => window.chronozarr.viewer.status.frame), { timeout: 14000 }).toBe('unavailable');
    expect(await page.evaluate(() => window.failureSettled?.frame)).toBe('unavailable');
    const denied = await page.evaluate(() => window.deniedReads);
    await page.waitForTimeout(4500);
    expect(await page.evaluate(() => window.deniedReads)).toBe(denied);
    expect(await page.evaluate(() => window.chronozarr.viewer.status.error?.code)).toBe('contrast_unavailable');
    await expect(page.locator('#error-message')).toContainText(/retry|try again/);
    await page.evaluate(() => { window.failSamples = false; window.chronozarr.viewer.autoStretch(); });
    const actual = await captureFrame(page, [[30, 32], [100, 32]]);
    expect(actual.frame.range).toEqual(expected.frame.range);
    expect(actual.samples).toEqual(expected.samples);
  } finally {
    const state = await page.evaluate(() => ({ status: window.chronozarr.viewer.status, reads: window.deniedReads, settled: window.failureSettled }));
    const expectedErrors = takeExpectedErrors(consoleErrors, /chronozarr: request failed, giving up.*status: 403/);
    await writeFile(testInfo.outputPath('persistent-failure.json'), JSON.stringify({ state, expectedErrors }, null, 2));
  }
});

test('a first RGB range failure settles loadStore unavailable before the lost server replies again', async ({ page, servers, consoleErrors }, testInfo) => {
  await openViewer(page, servers, `${url}/emptyTime/`);
  let second;
  await page.route(`${url}/rgb/0/data/c/0/0/0/1`, route => { if (!second) second = route; else return route.continue(); });
  await page.evaluate(storeUrl => {
    const { viewer } = window.chronozarr;
    window.rgbReads = 0; window.rgbOutcome = 'pending';
    window.rgbOpen = viewer.loadStore(storeUrl, { workers: 0, totalBytes: 60000,
      startTime(store) { store.setBudgets({ totalBytes: 60000, decodedBytes: 60000, compressedBytes: 0 }); return 0; },
      fetch(request) {
        if (request.url.endsWith('/0/data/c/0/0/0/0') && ++window.rgbReads > 1) return Promise.resolve(new Response('Forbidden', { status: 403 }));
        return fetch(request);
      },
    }).then(result => { window.rgbOutcome = result; return result; });
  }, `${url}/rgb/`);
  await expect.poll(() => Boolean(second)).toBe(true);
  await page.waitForFunction(() => window.chronozarr.viewer.renderer.isResident('0/0/0/0'));
  await second.continue();
  try {
    await expect.poll(() => page.evaluate(() => window.chronozarr.viewer.status.frame), { timeout: 14000 }).toBe('unavailable');
    expect(await page.evaluate(() => window.rgbOutcome)).toMatchObject({ firstPaintMs: null });
  } finally {
    const state = await page.evaluate(() => ({ status: window.chronozarr.viewer.status, reads: window.rgbReads, outcome: window.rgbOutcome }));
    const expectedErrors = takeExpectedErrors(consoleErrors, /chronozarr: request failed, giving up.*status: 403/);
    await writeFile(testInfo.outputPath('first-range-failure.json'), JSON.stringify({ state, expectedErrors }, null, 2));
  }
});

test('the first Export click waits for normal-LOD contrast after a coarser movie pauses', async ({ page, servers, consoleErrors }, testInfo) => {
  await openViewer(page, servers, `${url}/movie/`);
  await page.evaluate(() => {
    const { viewer } = window.chronozarr;
    viewer.setAutoExposure(true); viewer.renderNow();
    viewer.store.setBudgets({ totalBytes: 400000, decodedBytes: 400000, compressedBytes: 0 });
    // Preload the chosen coarse loop through public reads, retaining the old normal frame on the GPU.
    viewer.store.clearCache();
    window.movieSetup = Promise.all(Array.from({ length: 4 }, (_, t) => viewer.store.ensureRaw(1, 0, 0, t))).then(() => { viewer.setSpeed(1); viewer.play(); });
  });
  const setup = {};
  const readSetup = () => page.evaluate(() => {
    const { viewer } = window.chronozarr, store = viewer.store;
    return { status: viewer.status, phase: viewer.playback.phase, movie: viewer.movieInfo, shown: viewer.shownFrame,
      camera: { ...viewer.camera }, canvas: { width: viewer.canvas.width, height: viewer.canvas.height },
      budgets: store.budgets(), cache: store.cacheInfo(),
      cachedCoarse: Array.from({ length: store.times.length }, (_, t) => store.hasCachedRaw(1, 0, 0, t)),
      fits: store.levels.map((level, lod) => store.loopFits(lod, level.gridRows * level.gridCols)) };
  });
  try {
    await page.evaluate(() => window.movieSetup);
    setup.beforeWait = await readSetup();
    await page.waitForFunction(() => {
      const { viewer } = window.chronozarr;
      return viewer.playback.phase === 'playing' && viewer.movieInfo.lod > viewer.movieInfo.baseLod && viewer.shownFrame.lod === viewer.movieInfo.lod;
    });
  } finally {
    try { setup.afterWait = await readSetup(); } catch (error) { setup.readError = error.message; }
    await writeFile(testInfo.outputPath('movie-setup.json'), JSON.stringify(setup, null, 2));
  }
  const movie = await page.evaluate(() => ({ info: window.chronozarr.viewer.movieInfo, status: window.chronozarr.viewer.status }));
  await page.locator('#export-btn').click();
  await page.locator('#export-format').selectOption('gif');
  await page.locator('#export-from').selectOption('0'); await page.locator('#export-to').selectOption('0');
  await page.locator('#export-size').selectOption('0.25'); await page.locator('#export-start').click();
  await page.waitForFunction(() => /^(Done|Export failed)/.test(document.querySelector('#export-status').textContent));
  const status = await page.locator('#export-status').textContent();
  const expectedErrors = takeExpectedErrors(consoleErrors, /export failed: Error: Display contrast is still loading/);
  await writeFile(testInfo.outputPath('movie-export.json'), JSON.stringify({ movie, status, expectedErrors }, null, 2));
  expect(status).toMatch(/^Done/);
  await expect(page.locator('#export-download')).toBeVisible();
});

test('NDVI does not block its fixed-range frame on an unused RGB shadow measurement', async ({ page, servers, consoleErrors }, testInfo) => {
  await openViewer(page, servers, `${url}/optical/`);
  await page.evaluate(storeUrl => window.chronozarr.viewer.loadStore(storeUrl, { workers: 0, viewSearch: '?p=ndvi' }), `${url}/optical/`);
  const expected = await captureFrame(page, [[30, 32], [100, 32]]);
  let second;
  await page.route(`${url}/optical/0/data/c/0/0/0/1`, route => { if (!second) second = route; else return route.continue(); });
  await page.evaluate(storeUrl => {
    const { viewer } = window.chronozarr;
    window.opticalReads = 0; window.opticalOutcome = 'pending';
    viewer.loadStore(storeUrl, { workers: 0, totalBytes: 80000, viewSearch: '?p=ndvi',
      startTime(store) { store.setBudgets({ totalBytes: 80000, decodedBytes: 80000, compressedBytes: 0 }); return 0; },
      fetch(request) {
        if (request.url.endsWith('/0/data/c/0/0/0/0') && ++window.opticalReads > 1) return Promise.resolve(new Response('Forbidden', { status: 403 }));
        return fetch(request);
      },
    }).then(result => { window.opticalOutcome = result; });
  }, `${url}/optical/`);
  await expect.poll(() => Boolean(second)).toBe(true);
  await page.waitForFunction(() => window.chronozarr.viewer.renderer.isResident('0/0/0/0'));
  await second.continue();
  try {
    await expect.poll(() => page.evaluate(() => window.opticalOutcome), { timeout: 2000 }).not.toBe('pending');
    expect(await page.evaluate(() => window.opticalReads)).toBe(1);
    const actual = await captureFrame(page, [[30, 32], [100, 32]]);
    expect(actual.samples).toEqual(expected.samples);
    expect(actual.complete).toBe(true);
  } finally {
    const state = await page.evaluate(() => ({ status: window.chronozarr.viewer.status, reads: window.opticalReads, outcome: window.opticalOutcome }));
    const expectedErrors = takeExpectedErrors(consoleErrors, /chronozarr: request failed, giving up.*status: 403/);
    await writeFile(testInfo.outputPath('unused-shadow.json'), JSON.stringify({ state, expectedErrors, expected }, null, 2));
  }
});

test('a persistent real HTTP 503 exhausts a bounded retry budget and settles unavailable', async ({ page, servers, consoleErrors }, testInfo) => {
  await openViewer(page, servers, `${url}/emptyTime/`);
  await page.evaluate(storeUrl => window.chronozarr.viewer.loadStore(storeUrl, { workers: 0, viewSearch: '?p=band&t=1' }), `${url}/emptyTime/`);
  await captureFrame(page);
  const warnings = [];
  page.on('console', message => { if (message.type() === 'warning' && message.text().startsWith('could not measure display contrast:')) warnings.push(message.text()); });
  outage = { path: '/emptyTime/0/data/c/1/0/0/0', requests: 0 };
  await page.evaluate(() => {
    const { viewer } = window.chronozarr;
    viewer.store.setBudgets({ totalBytes: 0, decodedBytes: 0, compressedBytes: 0 }); viewer.autoStretch(); viewer.renderNow();
    window.outageSettled = null; viewer.whenSettled().then(status => { window.outageSettled = status; });
  });
  try {
    await expect.poll(() => page.evaluate(() => window.outageSettled?.frame), { timeout: 40000 }).toBe('unavailable');
    expect(warnings).toHaveLength(4);
    const requests = outage.requests;
    await page.waitForTimeout(4500);
    expect(outage.requests).toBe(requests);
  } finally {
    const state = await page.evaluate(() => window.chronozarr.viewer.status);
    const requests = outage.requests; outage = null;
    const expectedErrors = takeExpectedErrors(consoleErrors, /Failed to load resource:.*503|chronozarr: request failed, giving up.*status: 503/);
    await writeFile(testInfo.outputPath('bounded-http-failure.json'), JSON.stringify({ state, requests, warnings, expectedErrors }, null, 2));
  }
});

for (const change of ['cancel', 'store', 'view']) test(`export preparation handles a ${change} change while its contrast measurement is delayed`, async ({ page, servers, consoleErrors }, testInfo) => {
  await openViewer(page, servers, `${url}/emptyTime/`);
  await page.evaluate(storeUrl => window.chronozarr.viewer.loadStore(storeUrl, { workers: 0, viewSearch: '?p=band&t=1' }), `${url}/emptyTime/`);
  await captureFrame(page);
  await page.locator('#export-btn').click(); await page.locator('#export-format').selectOption('gif');
  await page.locator('#export-from').selectOption('1'); await page.locator('#export-to').selectOption('1');
  await page.locator('#export-size').selectOption('0.25');
  const missing = await page.evaluate(() => {
    const { store } = window.chronozarr.viewer;
    store.setBudgets({ totalBytes: 40000, decodedBytes: 40000, compressedBytes: 0 });
    return [0,1].filter(col => !store.samplePixel(0,0,col,1,1,1));
  });
  expect(missing).toHaveLength(1);
  const held = [];
  await page.route(`${url}/emptyTime/0/data/c/1/0/0/${missing[0]}`, route => { held.push(route); });
  await page.evaluate(() => { const { viewer } = window.chronozarr; viewer.autoStretch(); viewer.renderNow(); });
  await expect.poll(() => held.length).toBeGreaterThan(0);
  await page.locator('#export-start').click();
  await expect.poll(() => held.length).toBeGreaterThan(0);
  expect(await page.evaluate(() => window.chronozarr.viewer.status.exporting)).toBe(false);
  if (change === 'cancel') await page.locator('#export-cancel').click();
  if (change === 'store') await page.evaluate(storeUrl => { window.exportReplacement = window.chronozarr.viewer.loadStore(storeUrl, { workers: 0, viewSearch: '?p=band&t=0' }); }, `${url}/emptyPan/`);
  if (change === 'view') await page.evaluate(() => window.chronozarr.viewer.setColormap(1));
  await Promise.all(held.map(route => route.continue().catch(() => {})));
  if (change === 'store') await page.evaluate(() => window.exportReplacement);
  await page.waitForFunction(() => /^(Cancelled|Export failed)/.test(document.querySelector('#export-status').textContent));
  const status = await page.locator('#export-status').textContent();
  expect(status).toMatch(change === 'cancel' ? /^Cancelled/ : change === 'store' ? /dataset changed during export/ : /view changed during export preparation/);
  await expect(page.locator('#export-download')).toBeHidden();
  expect(await page.evaluate(() => window.chronozarr.viewer.status.exporting)).toBe(false);
  const expectedErrors = takeExpectedErrors(consoleErrors, /export failed: Error: (The dataset changed during export|The view changed during export preparation)/);
  await writeFile(testInfo.outputPath('export-preparation-ownership.json'), JSON.stringify({ change, missing, status, expectedErrors, heldRequests: held.length }, null, 2));
});

test('a complete synchronous cache measurement retires an in-flight sampling job without touching its preload owner', async ({ page, servers }, testInfo) => {
  await openViewer(page, servers, `${url}/emptyTime/`);
  await page.evaluate(storeUrl => window.chronozarr.viewer.loadStore(storeUrl, { workers: 0, viewSearch: '?p=band&t=1' }), `${url}/emptyTime/`);
  const expected = await captureFrame(page, [[30, 32], [100, 32]]);
  const missing = await page.evaluate(() => {
    const { store } = window.chronozarr.viewer;
    store.setBudgets({ totalBytes: 40000, decodedBytes: 40000, compressedBytes: 0 });
    return [0,1].filter(col => !store.samplePixel(0,0,col,1,1,1));
  });
  expect(missing).toHaveLength(1);
  const col = missing[0];
  let held;
  await page.route(`${url}/emptyTime/0/data/c/1/0/0/${col}`, route => { held = route; });
  await page.evaluate(col => {
    const { viewer } = window.chronozarr, store = viewer.store;
    window.preloadedContrast = store.getRaw(0,0,col,1);
  }, col);
  await expect.poll(() => Boolean(held)).toBe(true);
  await page.evaluate(() => {
    const { viewer } = window.chronozarr, store = viewer.store;
    const read = store.readPixels;
    store.readPixels = function (...args) { window.sampleSignal = args[5].signal; return read.apply(this,args); };
    viewer.autoStretch(); viewer.renderNow();
    store.setBudgets({ totalBytes: 1024 ** 2, decodedBytes: 1024 ** 2, compressedBytes: 0 });
    window.syncMeasurement = window.preloadedContrast.then(data => {
      const before = viewer.status.frame;
      const signalWasActive = !window.sampleSignal.aborted;
      const result = viewer.renderNow();
      return { before, signalWasActive, result, after: viewer.status.frame, stored: data[0] };
    });
  });
  await held.continue();
  const synchronous = await page.evaluate(() => window.syncMeasurement);
  expect(synchronous.before).toBe('loading');
  expect(synchronous.signalWasActive).toBe(true);
  expect(synchronous.after).toBe('settled');
  expect(synchronous.result.complete).toBe(true);
  await page.waitForFunction(() => window.sampleSignal.aborted);
  const actual = await captureFrame(page, [[30, 32], [100, 32]]);
  expect(actual.frame.range).toEqual(expected.frame.range);
  expect(actual.samples).toEqual(expected.samples);
  await writeFile(testInfo.outputPath('synchronous-cache-completion.json'), JSON.stringify({ missing, synchronous, expected, actual }, null, 2));
});

test('terminal contrast status and its attributes agree before another animation frame is delivered', async ({ page, servers, consoleErrors }, testInfo) => {
  await openViewer(page, servers, `${url}/emptyTime/`);
  await page.evaluate(async storeUrl => {
    const { viewer } = window.chronozarr;
    window.denyContrast = false;
    await viewer.loadStore(storeUrl, { workers: 0, viewSearch: '?p=band&t=1', fetch(request) {
      if (window.denyContrast && request.url.endsWith('/0/data/c/1/0/0/0')) return Promise.resolve(new Response('Forbidden', { status: 403 }));
      return fetch(request);
    } });
  }, `${url}/emptyTime/`);
  await captureFrame(page);
  const state = await page.evaluate(async () => {
    const { viewer } = window.chronozarr;
    // Hidden pages may never receive the requested frame: terminal publication must not rely on it.
    window.heldAnimationFrames = [];
    window.requestAnimationFrame = callback => { window.heldAnimationFrames.push(callback); return 1000000 + window.heldAnimationFrames.length; };
    window.denyContrast = true;
    viewer.store.setBudgets({ totalBytes: 0, decodedBytes: 0, compressedBytes: 0 });
    viewer.autoStretch(); viewer.renderNow();
    const status = await viewer.whenSettled();
    return { status, attribute: document.documentElement.dataset.frame, heldAnimationFrames: window.heldAnimationFrames.length };
  });
  const expectedErrors = takeExpectedErrors(consoleErrors, /chronozarr: request failed, giving up.*status: 403/);
  await writeFile(testInfo.outputPath('terminal-status-attributes.json'), JSON.stringify({ state, expectedErrors }, null, 2));
  expect(state.status.frame).toBe('unavailable');
  expect(state.heldAnimationFrames).toBeGreaterThan(0);
  expect(state.attribute).toBe(state.status.frame);
});

test('returning to the already shown timestep before the next load completes keeps the first Export usable', async ({ page, servers, consoleErrors }, testInfo) => {
  const held = [];
  await page.route(`${url}/movie/0/data/c/1/**`, route => { held.push(route); });
  await openViewer(page, servers, `${url}/movie/`);
  await page.locator('#export-btn').click(); await page.locator('#export-format').selectOption('gif');
  await page.locator('#export-from').selectOption('0'); await page.locator('#export-to').selectOption('0');
  await page.locator('#export-size').selectOption('0.25');
  await page.evaluate(() => {
    const { viewer } = window.chronozarr;
    viewer.setAutoExposure(true); viewer.renderNow();
    window.returnDemandStarted = false;
    viewer.probe = event => { if (event.type === 'load-start' && event.t === 1) window.returnDemandStarted = true; };
    viewer.goToTime(1); viewer.endScrub();
  });
  await expect.poll(() => held.length).toBeGreaterThan(0);
  await page.waitForFunction(() => window.returnDemandStarted);
  const returned = await page.evaluate(async () => {
    const { viewer } = window.chronozarr;
    viewer.goToTime(0); viewer.endScrub();
    const status = await viewer.whenSettled();
    // Do not force renderNow here: it would hide the stale-key bug this sequence used to leave behind.
    return { status, frame: viewer.shownFrame, attribute: document.documentElement.dataset.frame };
  });
  expect(returned.status.frame).toBe('settled');
  expect(returned.frame.t).toBe(0);
  await page.locator('#export-start').click();
  await page.waitForFunction(() => /^(Done|Export failed)/.test(document.querySelector('#export-status').textContent));
  const status = await page.locator('#export-status').textContent();
  const expectedErrors = takeExpectedErrors(consoleErrors, /export failed: Error: Display contrast is still loading/);
  await writeFile(testInfo.outputPath('return-to-shown-export.json'), JSON.stringify({ returned, status, heldRequests: held.length, expectedErrors }, null, 2));
  await Promise.all(held.map(route => route.continue().catch(() => {})));
  expect(status).toMatch(/^Done/);
  await expect(page.locator('#export-download')).toBeVisible();
});

test('a previous load completing before the queued return frame cannot leave contrast stale for Export', async ({ page, servers, consoleErrors }, testInfo) => {
  const held = [];
  await page.route(`${url}/movie/0/data/c/1/**`, route => { held.push(route); });
  await openViewer(page, servers, `${url}/movie/`);
  await page.locator('#export-btn').click(); await page.locator('#export-format').selectOption('gif');
  await page.locator('#export-from').selectOption('0'); await page.locator('#export-to').selectOption('0');
  await page.locator('#export-size').selectOption('0.25');
  await page.evaluate(() => {
    const { viewer } = window.chronozarr;
    viewer.setAutoExposure(true); viewer.renderNow();
    window.returnDemandStarted = false;
    viewer.probe = event => { if (event.type === 'load-start' && event.t === 1) window.returnDemandStarted = true; };
    viewer.goToTime(1); viewer.endScrub();
  });
  await expect.poll(() => held.length).toBeGreaterThan(0);
  await page.waitForFunction(() => window.returnDemandStarted);
  await page.evaluate(() => {
    const { viewer } = window.chronozarr;
    window.nativeReturnRAF = window.requestAnimationFrame;
    // A network completion may run before the browser delivers the next animation frame (or while hidden).
    window.returnFrames = [];
    window.requestAnimationFrame = callback => { window.returnFrames.push(callback); return 2000000 + window.returnFrames.length; };
    viewer.goToTime(0); viewer.endScrub(); window.returnedStatus = viewer.whenSettled();
  });
  await Promise.all(held.map(route => route.continue().catch(() => {})));
  const returned = await page.evaluate(async () => {
    const status = await window.returnedStatus;
    window.requestAnimationFrame = window.nativeReturnRAF;
    return { status, framesHeld: window.returnFrames.length, shown: window.chronozarr.viewer.shownFrame };
  });
  expect(returned.status.frame).toBe('settled');
  expect(returned.shown.t).toBe(0);
  expect(returned.framesHeld).toBeGreaterThan(0);
  await page.locator('#export-start').click();
  await page.waitForFunction(() => /^(Done|Export failed)/.test(document.querySelector('#export-status').textContent));
  const status = await page.locator('#export-status').textContent();
  const expectedErrors = takeExpectedErrors(consoleErrors, /export failed: Error: Display contrast is still loading/);
  await writeFile(testInfo.outputPath('load-before-return-frame.json'), JSON.stringify({ returned, status, expectedErrors }, null, 2));
  expect(status).toMatch(/^Done/);
});
