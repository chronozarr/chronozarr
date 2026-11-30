// The movie's chosen level must own retention while its first buffer is still loading.
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { test, expect } from './fixtures.js';
import { openViewer } from './viewer-helpers.js';
import { buildSyntheticStore } from '../support/synthetic-store.js';

let server, url;
test.beforeAll(async () => {
  const { files } = buildSyntheticStore({ dtype: 'float32', nTime: 4, nBand: 1, height: 256, width: 256, chunk: 128,
    nLevels: 3, mask: false, sharded: false, consolidated: true, nodata: null,
    bandObjects: [{ name: 'height', units: 'm' }], values: (t, b, y, x) => t * 5 + x + 2 * y });
  server = createServer((req, res) => {
    const bytes = files.get(new URL(req.url, 'http://localhost').pathname);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');
    if (!bytes) { res.writeHead(404); res.end(); return; }
    res.setHeader('Content-Length', bytes.length); res.end(bytes);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}/`;
});
test.afterAll(async () => { await new Promise(resolve => server.close(resolve)); });

async function prepare(page, servers, storeUrl, { coarse = false, warm = false } = {}) {
  await page.clock.install();
  await openViewer(page, servers, storeUrl);
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  return page.evaluate(async ({ storeUrl, coarse, warm }) => {
    const { viewer } = window.chronozarr;
    const probe = { armed: false, reads: [], held: [], calls: [], paints: [] };
    probe.release = (t = null) => {
      for (const held of probe.held) if (t === null || held.t === t) held.resolve();
    };
    const fetchChunk = async request => {
      const match = /\/(\d+)\/data\/c\/(\d+)\//.exec(new URL(request.url).pathname);
      if (probe.armed && match) {
        const [, lod, t] = match.map(Number);
        const read = { lod, t, aborted: request.signal.aborted };
        probe.reads.push(read);
        request.signal.addEventListener('abort', () => { read.aborted = true; }, { once: true });
        const gate = Promise.withResolvers();
        probe.held.push({ ...gate, lod, t });
        await new Promise((resolve, reject) => {
          const abort = () => reject(request.signal.reason);
          request.signal.addEventListener('abort', abort, { once: true });
          gate.promise.then(() => { request.signal.removeEventListener('abort', abort); resolve(); });
          if (request.signal.aborted) abort();
        });
      }
      return fetch(request);
    };
    await viewer.loadStore(storeUrl, { workers: 0, fetch: fetchChunk });
    const store = viewer.store;
    const ensureFrame = t => {
      const level = store.levels[0];
      return Promise.all(Array.from({ length: level.gridRows }, (_, row) =>
        Array.from({ length: level.gridCols }, (_, col) => store.ensureRaw(0, row, col, t))).flat());
    };
    if (coarse || warm) await Promise.all(store.times.map((_, t) => ensureFrame(t)));
    if (coarse) {
      // A supported budget reduction with cached normal frames: only one coarse date survives before playback owns it.
      store.setBudgets({ totalBytes: 400000, decodedBytes: 400000, compressedBytes: 0 });
      await Promise.all(store.times.map((_, t) => store.ensureRaw(1, 0, 0, t)));
    }
    const ensureRaw = store.ensureRaw.bind(store);
    store.ensureRaw = (lod, row, col, t, options) => {
      if (probe.armed) probe.calls.push({ lod, row, col, t, signal: options?.signal });
      return ensureRaw(lod, row, col, t, options);
    };
    viewer.probe = event => { if (event.type === 'paint') probe.paints.push({ lod: event.lod, t: event.t }); };
    viewer.setSpeed(1);
    probe.snapshot = () => ({
      status: viewer.status, phase: viewer.playback.phase, movie: viewer.movieInfo, shown: viewer.shownFrame,
      budgets: store.budgets(), cache: store.cacheInfo(),
      coarseCached: store.times.map((_, t) => store.hasCachedRaw(1, 0, 0, t)),
      coarseOnGpu: store.times.map((_, t) => viewer.renderer.isResident(`1/0/0/${t}`)),
      fits: store.levels.map((level, lod) => store.loopFits(lod, level.gridRows * level.gridCols)),
      reads: probe.reads, calls: probe.calls.map(({ signal, ...call }) => ({ ...call, aborted: signal?.aborted ?? false })),
      paints: probe.paints,
    });
    window.startupProbe = probe;
    probe.armed = true;
    return probe.snapshot();
  }, { storeUrl, coarse, warm });
}

async function finish(page, testInfo, before) {
  const receipt = { before };
  try { receipt.after = await page.evaluate(() => window.startupProbe.snapshot()); }
  catch (error) { receipt.readError = error.message; }
  await writeFile(testInfo.outputPath('startup.json'), JSON.stringify(receipt, null, 2));
  await page.evaluate(() => { window.chronozarr.viewer.pause(); window.startupProbe.release(); });
}

test('a cold coarse movie starts after normal cached frames had priority before Play', async ({ page, servers }, testInfo) => {
  // Same float32 chunk geometry as the coarser-movie Export regression: 4 normal chunks/frame and 1 coarse chunk/frame.
  const before = await prepare(page, servers, url, { coarse: true });
  try {
    expect(before.fits.slice(0, 2)).toEqual([false, true]);
    expect(before.coarseCached.filter(Boolean)).toHaveLength(1);
    await page.evaluate(() => window.chronozarr.viewer.play());
    await page.clock.runFor(20);
    await expect.poll(() => page.evaluate(() => window.startupProbe.reads.some(read => read.lod === 1 && read.t === 0))).toBe(true);
    const loading = await page.evaluate(() => window.startupProbe.snapshot());
    before.loading = loading;
    expect(loading.phase).toBe('starting');
    expect(loading.reads.filter(read => read.lod === 1 && read.t > 0).length).toBeGreaterThan(0);
    expect(loading.reads.every(read => !read.aborted)).toBe(true);
    await page.evaluate(() => window.startupProbe.release(0));
    await expect.poll(() => page.evaluate(() => window.chronozarr.viewer.shownFrame)).toMatchObject({ lod: 1, t: 0 });
    expect(await page.evaluate(() => window.startupProbe.reads.filter(read => read.t > 0).every(read => !read.aborted))).toBe(true);
    await page.evaluate(() => window.startupProbe.release());
    await expect.poll(() => page.evaluate(() => [1, 2].every(t => window.chronozarr.viewer.isTimestepReady(t)))).toBe(true);
    await page.clock.runFor(40);
    await expect.poll(() => page.evaluate(() => window.chronozarr.viewer.playback.phase)).toBe('playing');
    expect(await page.evaluate(() => window.chronozarr.viewer.shownFrame)).toMatchObject({ lod: 1, t: 1 });
    expect(await page.evaluate(() => window.chronozarr.viewer.store.cacheInfo().bytes)).toBeLessThanOrEqual(400000);
  } finally { await finish(page, testInfo, before); }
});

test('an already ready movie starts with no old-current demand wave and keeps pending movie reads', async ({ page, servers }, testInfo) => {
  const before = await prepare(page, servers, url, { warm: true });
  try {
    await page.evaluate(() => {
      const { viewer } = window.chronozarr;
      // A still-running public read for a different frame must survive the ready-buffer branch.
      viewer.store.clearCache();
    });
    // Refill the current and two future frames, then start the viewer's real movie prefetch for the last date.
    await page.evaluate(async () => {
      const { viewer } = window.chronozarr, probe = window.startupProbe, level = viewer.store.levels[0];
      probe.armed = false;
      await Promise.all([0, 1, 2].flatMap(t => Array.from({ length: level.gridRows }, (_, row) =>
        Array.from({ length: level.gridCols }, (_, col) => viewer.store.ensureRaw(0, row, col, t))).flat()));
      probe.armed = true;
      probe.pending = viewer.prefetchNow({ movie: true }).then(result => { probe.pendingDone = result; });
      viewer.play();
    });
    await page.clock.runFor(20);
    const started = await page.evaluate(() => window.startupProbe.snapshot());
    before.started = started;
    expect(started.phase).toBe('playing');
    expect(started.shown).toMatchObject({ lod: 0, t: 1 });
    expect(started.calls.filter(call => call.t === 0)).toEqual([]);
    expect(started.reads).toHaveLength(4);
    expect(started.reads.every(read => read.lod === 0 && read.t === 3 && !read.aborted)).toBe(true);
    await page.evaluate(async () => { window.startupProbe.release(); await window.startupProbe.pending; });
    expect(await page.evaluate(() => window.startupProbe.pendingDone.errors)).toEqual([]);
  } finally { await finish(page, testInfo, before); }
});

test('a normal default-budget cold movie adds no current-frame demand while it starts', async ({ page, servers }, testInfo) => {
  const before = await prepare(page, servers, url);
  try {
    await page.evaluate(() => window.chronozarr.viewer.play());
    await page.clock.runFor(20);
    const loading = await page.evaluate(() => window.startupProbe.snapshot());
    before.loading = loading;
    expect(loading.phase).toBe('starting');
    expect(loading.movie).toMatchObject({ baseLod: 0, lod: 0 });
    expect(loading.calls.filter(call => call.t === 0)).toEqual([]);
    expect(loading.reads.filter(read => read.t === 0)).toEqual([]);
    expect(loading.reads).toHaveLength(8);
    expect(loading.reads.every(read => !read.aborted)).toBe(true);
    await page.evaluate(() => window.startupProbe.release());
    // Network and decode use real tasks; only advance the paused frame clock after those frames actually arrived.
    await expect.poll(() => page.evaluate(() => [1, 2].every(t => window.chronozarr.viewer.isTimestepReady(t)))).toBe(true);
    await page.clock.runFor(40);
    await expect.poll(() => page.evaluate(() => window.chronozarr.viewer.playback.phase)).toBe('playing');
  } finally { await finish(page, testInfo, before); }
});

test('replacing a starting coarse movie aborts its old current-frame and future reads', async ({ page, servers, storeUrl }, testInfo) => {
  const replacement = await storeUrl('u8_rgb');
  const before = await prepare(page, servers, url, { coarse: true });
  try {
    await page.evaluate(() => window.chronozarr.viewer.play());
    await page.clock.runFor(20);
    await expect.poll(() => page.evaluate(() => window.startupProbe.reads.some(read => read.lod === 1 && read.t === 0))).toBe(true);
    await page.evaluate(url => window.chronozarr.viewer.loadStore(url, { workers: 0 }), replacement);
    const opened = await page.evaluate(() => window.chronozarr.viewer.status);
    expect(opened).toMatchObject({ store: 'open', frame: 'settled', playback: 'paused', t: 0, shownT: 0, level: 0, error: null });
    expect(await page.evaluate(() => window.startupProbe.reads.every(read => read.aborted))).toBe(true);
    await page.evaluate(() => window.startupProbe.release());
    await page.clock.runFor(40);
    expect(await page.evaluate(() => window.chronozarr.viewer.status)).toEqual(opened);
  } finally { await finish(page, testInfo, before); }
});
