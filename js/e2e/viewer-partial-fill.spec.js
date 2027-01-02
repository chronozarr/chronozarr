// A camera/refit may cancel a queued upload while a frame still waits for another cell.
import { createServer } from 'node:http';
import { writeFile } from 'node:fs/promises';
import { test, expect } from './fixtures.js';
import { openViewer, captureFrame } from './viewer-helpers.js';
import { buildSyntheticStore } from '../support/synthetic-store.js';

let server, url, denied = false, reads = [];
test.beforeAll(async () => {
  const build = (offset, width = 128) => buildSyntheticStore({ dtype: 'float32', nTime: 1, nBand: 3, height: 64, width, chunk: 64,
    nLevels: 1, mask: true, sharded: false, consolidated: true, nodata: null,
    bandObjects: ['red', 'green', 'blue'].map(name => ({ name, units: 'reflectance' })),
    values: (t, b, y, x) => offset + .005 + x / 300 + y / 500 + b / 12 }).files;
  const packed = buildSyntheticStore({ dtype: 'uint16', nTime: 1, nBand: 1, height: 64, width: 320, chunk: 64,
    nLevels: 1, mask: true, sharded: false, consolidated: true, nodata: null,
    bandObjects: [{ name: 'height', units: 'm' }], values: (t, b, y, x) => 1000 + (x * 7 + y * 3) % 16 }).files;
  const fixtures = { rgb: build(0), replacement: build(.25), sweep: build(0, 320), packed };
  server = createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const name = pathname.split('/')[1], bytes = fixtures[name]?.get(pathname.slice(name.length + 1));
    const data = /\/data\/c\//.test(pathname);
    if (data) reads.push(pathname);
    const fail = denied && pathname === '/rgb/0/data/c/0/0/0/0' && reads.filter(path => path === pathname).length > 1;
    res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Cache-Control', 'no-store');
    if (fail) { res.writeHead(403); res.end('Forbidden recovery sample'); return; }
    if (!bytes) { res.writeHead(404); res.end(); return; }
    res.setHeader('Content-Length', bytes.length); res.end(bytes);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}`;
});
test.afterAll(async () => { await new Promise(resolve => server.close(resolve)); });

async function installUploadControls(page) {
  await page.clock.install();
  // As in viewer-jump-fill: delay native task delivery without changing data, readiness, cache or renderer behavior.
  await page.addInitScript(() => {
    const messages = [], NativeMessageChannel = window.MessageChannel;
    window.MessageChannel = class extends NativeMessageChannel {
      constructor() {
        super();
        this.port2.postMessage = data => messages.push(() => this.port1.onmessage?.(new MessageEvent('message', { data })));
      }
    };
    window.fillMessages = () => messages.length;
    window.drainFillTasks = async () => {
      for (let count = 0; messages.length; count++) {
        if (count > 100) throw new Error('GPU fill did not yield or finish');
        await Promise.resolve(); messages.shift()();
      }
    };
  });
}

async function prepare(page, servers, held, { delayMask = false } = {}) {
  await installUploadControls(page);
  await openViewer(page, servers, `${url}/replacement/`);
  const replacement = await captureFrame(page, [[20, 20], [100, 20]]);
  await page.evaluate(store => window.chronozarr.viewer.loadStore(store, { workers: 0 }), `${url}/rgb/`);
  const expected = await captureFrame(page, [[20, 20], [100, 20]]);
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
  await page.evaluate(() => window.drainFillTasks());
  for (const col of [0, 1]) await page.route(`${url}/rgb/0/data/c/0/0/0/${col}`, route => {
    if (!held[col]) held[col] = route;
    else return route.continue();
  });
  if (delayMask) await page.route(`${url}/rgb/0/mask/c/0/0/0`, route => {
    if (!held.mask) held.mask = route;
    else return route.continue();
  });
  reads = [];
  await page.evaluate(store => {
    const { viewer } = window.chronozarr;
    window.partialEvents = []; window.partialOutcome = 'pending';
    viewer.probe = event => { if (['cell-ready', 'paint'].includes(event.type)) window.partialEvents.push(event); };
    viewer.hooks.view = () => window.partialEvents.push({ type: 'camera', at: performance.now() });
    window.partialOpen = viewer.loadStore(store, { workers: 0, totalBytes: 60000,
      startTime(store) { store.setBudgets({ totalBytes: 60000, decodedBytes: 60000, compressedBytes: 0 }); return 0; },
    }).then(result => { window.partialOutcome = result; return result; });
  }, `${url}/rgb/`);
  await expect.poll(() => held.filter(Boolean).length).toBe(2);
  await page.evaluate(() => { window.chronozarr.viewer.fit(); window.chronozarr.viewer.renderNow(); });
  await held[0].continue();
  if (delayMask) await expect.poll(() => page.evaluate(() => window.chronozarr.viewer.store.hasCachedRaw(0, 0, 0, 0))).toBe(true);
  else await expect.poll(() => page.evaluate(() => window.partialEvents.some(event => event.type === 'cell-ready' && event.col === 0))).toBe(true);
  await page.clock.runFor(20);
  expect(await page.evaluate(() => window.fillMessages())).toBeGreaterThan(0);
  const queued = await state(page);
  expect(queued.cached).toEqual([true, false]);
  expect(queued.resident).toEqual([false, false]);
  // The real public refit cancels the queued task. Its new render must refill from its current view.
  await page.evaluate(() => window.chronozarr.viewer.fit());
  await page.evaluate(() => window.drainFillTasks());
  expect((await state(page)).resident).toEqual([false, false]);
  return { expected, replacement, queued };
}

const state = page => page.evaluate(() => {
  const { viewer } = window.chronozarr, store = viewer.store;
  return { status: viewer.status, shown: viewer.shownFrame, camera: { ...viewer.camera }, viewTiming: viewer.viewTiming,
    cache: store?.cacheInfo(), budgets: store?.budgets(), outcome: window.partialOutcome,
    cached: store ? [0, 1].map(col => store.hasCachedRaw(0, 0, col, 0)) : [],
    masks: store ? [0, 1].map(col => store.peekMask(0, 0, col, 0)?.length ?? null) : [],
    resident: [0, 1].map(col => viewer.renderer.isResident(`0/0/${col}/0`)), events: window.partialEvents };
});

async function nextFill(page) {
  await page.clock.runFor(40);
  await page.evaluate(() => window.drainFillTasks());
}

async function finish(page, held, testInfo, evidence, consoleErrors, allow403 = false) {
  try { evidence.final = await state(page); } catch (error) { evidence.readError = error.message; }
  evidence.reads = [...reads];
  evidence.expectedErrors = [];
  if (allow403) for (let i = consoleErrors.length - 1; i >= 0; --i) if (/status.*403|status of 403/.test(consoleErrors[i])) evidence.expectedErrors.push(...consoleErrors.splice(i, 1));
  await writeFile(testInfo.outputPath('partial-fill.json'), JSON.stringify(evidence, null, 2));
  denied = false;
  for (const route of held) await route?.continue().catch(() => {});
  await held.mask?.continue().catch(() => {});
  await page.evaluate(() => window.drainFillTasks()).catch(() => {});
}

for (const { order, fail } of [
  { order: 'upload-first', fail: false }, { order: 'upload-first', fail: true },
  { order: 'responses-first', fail: false }, { order: 'mask-last', fail: false },
]) test(`after refit with ${order}, ${fail ? 'a first RGB recovery failure settles unavailable' : 'successful responses settle and preserve the framebuffer'}`, async ({ page, servers, consoleErrors }, testInfo) => {
  const held = [], evidence = {};
  try {
    evidence.setup = await prepare(page, servers, held, { delayMask: order === 'mask-last' });
    denied = fail;
    if (order === 'upload-first') await nextFill(page);
    evidence.beforeSecond = await state(page);
    await held[1].continue();
    await expect.poll(() => page.evaluate(() => window.chronozarr.viewer.store.hasCachedRaw(0, 0, 1, 0))).toBe(true);
    await nextFill(page);
    if (order === 'mask-last') {
      await held.mask.continue();
      await expect.poll(() => page.evaluate(() => window.partialEvents.some(event => event.type === 'cell-ready' && event.col === 0))).toBe(true);
    }
    await expect.poll(async () => {
      // Recovery uses real network tasks and requests a final paint after they finish; keep supplying controlled frames.
      await nextFill(page);
      return page.evaluate(() => window.chronozarr.viewer.status.frame);
    }).toBe(fail ? 'unavailable' : 'settled');
    expect(await page.evaluate(() => window.partialOutcome)).toMatchObject({ firstPaintMs: fail ? null : expect.any(Number) });
    if (fail) {
      expect(await page.evaluate(() => window.chronozarr.viewer.status.error?.code)).toBe('contrast_unavailable');
      expect(reads.filter(path => path === '/rgb/0/data/c/0/0/0/0')).toHaveLength(2);
    } else {
      const actual = await captureFrame(page, [[20, 20], [100, 20]]);
      evidence.actual = actual;
      expect(actual.complete).toBe(true); expect(actual.glError).toBe(0);
      expect(actual.frame.stretchLo).toEqual(evidence.setup.expected.frame.stretchLo);
      expect(actual.samples).toEqual(evidence.setup.expected.samples);
    }
  } finally { await finish(page, held, testInfo, evidence, consoleErrors, fail); }
});

for (const change of [null, 'store', 'camera']) test(`cache admission failure ${change ? `permits ${change} replacement from its error hook` : 'settles and stays unavailable after another render'}`, async ({ page, servers }, testInfo) => {
  const evidence = {};
  await installUploadControls(page);
  await openViewer(page, servers, `${url}/replacement/`);
  evidence.replacement = await captureFrame(page, [[20, 20], [100, 20]]);
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
  await page.evaluate(() => window.drainFillTasks());
  reads = [];
  try {
    await page.evaluate(({ store, replacement, change }) => {
      const { viewer } = window.chronozarr;
      window.partialOutcome = 'pending'; window.partialEvents = []; window.capacitySettled = null;
      viewer.hooks.error = error => {
        if (error.code !== 'cache_capacity') return;
        window.capacityObserved = { status: viewer.status, attribute: document.documentElement.dataset.frame };
        delete viewer.hooks.error;
        if (change === 'store') window.replacementOpen = viewer.loadStore(replacement, { workers: 0 });
        if (change === 'camera') {
          viewer.store.setBudgets({ totalBytes: 1000000, decodedBytes: 1000000, compressedBytes: 0 });
          viewer.setView({ center: { col: 112, row: 32 }, zoom: 16 });
          viewer.renderNow();
        }
      };
      window.partialOpen = viewer.loadStore(store, { workers: 0, totalBytes: 0,
        startTime(store) { store.setBudgets({ totalBytes: 0, decodedBytes: 0, compressedBytes: 0 }); return 0; },
      }).then(result => { window.partialOutcome = result; return result; });
      viewer.whenSettled().then(status => { window.capacitySettled = status; });
    }, { store: `${url}/rgb/`, replacement: `${url}/replacement/`, change });
    await expect.poll(async () => { await nextFill(page); return page.evaluate(() => window.capacitySettled?.frame); }).toBe('unavailable');
    const terminal = await page.evaluate(() => ({ observed: window.capacityObserved, settled: window.capacitySettled }));
    evidence.terminal = terminal;
    expect(terminal.observed).toMatchObject({ attribute: 'unavailable', status: { frame: 'unavailable', error: { code: 'cache_capacity' } } });
    expect(terminal.settled).toMatchObject({ frame: 'unavailable', error: { code: 'cache_capacity' } });
    if (change) {
      await expect.poll(async () => { await nextFill(page); return page.evaluate(() => window.chronozarr.viewer.status.frame); }).toBe('settled');
      expect(await page.evaluate(() => window.chronozarr.viewer.status.error)).toBeNull();
      if (change === 'store') {
        expect(await page.evaluate(() => window.partialOutcome)).toBeNull();
        const actual = await captureFrame(page, [[20, 20], [100, 20]]);
        expect(actual.samples).toEqual(evidence.replacement.samples);
      } else expect((await state(page)).camera.cx).toBe(112);
    } else {
      expect(await page.evaluate(() => window.partialOutcome)).toMatchObject({ firstPaintMs: null });
      const count = reads.length;
      await page.evaluate(() => { window.chronozarr.viewer.renderNow(); window.chronozarr.viewer.requestRender(); });
      await nextFill(page);
      expect((await state(page)).status).toMatchObject({ frame: 'unavailable', error: { code: 'cache_capacity' } });
      expect(await page.locator('#timeline-track').getAttribute('class')).not.toMatch(/loading/);
      expect(await page.locator('#progress-fill').evaluate(el => el.style.opacity)).toBe('0');
      expect(reads).toHaveLength(count);
    }
  } finally {
    evidence.final = await state(page); evidence.reads = [...reads];
    await writeFile(testInfo.outputPath('capacity.json'), JSON.stringify(evidence, null, 2));
  }
});

for (const change of ['store', 'camera']) test(`a refit hook replacing the ${change} cannot refill the outgoing partial view`, async ({ page, servers, consoleErrors }, testInfo) => {
  const held = [], evidence = {};
  try {
    evidence.setup = await prepare(page, servers, held);
    await page.evaluate(({ change, replacement }) => {
      const { viewer } = window.chronozarr;
      viewer.hooks.view = () => {
        delete viewer.hooks.view;
        if (change === 'store') window.replacementOpen = viewer.loadStore(replacement, { workers: 0 });
        else viewer.setView({ center: { col: 112, row: 32 }, zoom: 16 });
      };
      viewer.fit();
    }, { change, replacement: `${url}/replacement/` });
    await nextFill(page);
    if (change === 'store') {
      await page.evaluate(() => window.replacementOpen);
      expect(await page.evaluate(() => window.partialOutcome)).toBeNull();
      const actual = await captureFrame(page, [[20, 20], [100, 20]]);
      evidence.actual = actual;
      expect(actual.samples).toEqual(evidence.setup.replacement.samples);
    } else {
      expect((await state(page)).camera.cx).toBe(112);
      expect((await state(page)).resident[0]).toBe(false);
    }
    await held[1].continue().catch(() => {});
    await nextFill(page);
    await expect.poll(() => page.evaluate(() => window.chronozarr.viewer.status.frame)).toBe('settled');
    evidence.afterLateResponse = await state(page);
    expect(evidence.afterLateResponse.status).toMatchObject({ store: 'open', frame: 'settled', playback: 'paused', t: 0, shownT: 0 });
    if (change === 'camera') expect(evidence.afterLateResponse.camera.cx).toBe(112);
  } finally { await finish(page, held, testInfo, evidence, consoleErrors); }
});

for (const losses of [1, 3]) test(`${losses} late offscreen demand ${losses === 1 ? 'recovers without a false capacity error' : 'losses exhaust bounded recovery without cancelling its caller'}`, async ({ page, servers }, testInfo) => {
  await installUploadControls(page);
  await openViewer(page, servers, `${url}/sweep/`);
  await page.evaluate(store => window.chronozarr.viewer.loadStore(store, { workers: 0, camera: { cx: 208, cy: 32, scale: 4 } }), `${url}/sweep/`);
  const pixels = [[100, 20], [150, 20], [220, 20], [300, 20]];
  const expected = await captureFrame(page, pixels);
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
  await page.evaluate(() => window.drainFillTasks());
  const pending = Array.from({ length: 5 }, () => []), evidence = { losses, checkpoints: [] };
  let allowFurther = false;
  await page.route(`${url}/sweep/0/data/c/0/0/0/*`, route => {
    const col = Number(new URL(route.request().url()).pathname.split('/').at(-1));
    pending[col].push(route);
    if (allowFurther) return route.continue();
  });
  const release = async (col, index = 0) => {
    await expect.poll(() => pending[col].length).toBeGreaterThan(index);
    await pending[col][index].continue();
  };
  const cached = col => page.evaluate(col => window.chronozarr.viewer.store.hasCachedRaw(0, 0, col, 0), col);
  const snapshot = () => page.evaluate(() => {
    const { viewer } = window.chronozarr, store = viewer.store;
    return { status: viewer.status, camera: { ...viewer.camera }, cache: store.cacheInfo(), budgets: store.budgets(), outcome: window.partialOutcome,
      cached: Array.from({ length: 5 }, (_, col) => store.hasCachedRaw(0, 0, col, 0)),
      gpu: Array.from({ length: 5 }, (_, col) => viewer.renderer.isResident(`0/0/${col}/0`)) };
  });
  reads = [];
  try {
    await page.evaluate(store => {
      window.partialOutcome = 'pending'; window.partialEvents = []; window.externalReads = 0;
      window.partialOpen = window.chronozarr.viewer.loadStore(store, { workers: 0, totalBytes: 60000,
        camera: { cx: 64, cy: 32, scale: 8 },
        startTime(store) { store.setBudgets({ totalBytes: 60000, decodedBytes: 60000, compressedBytes: 0 }); return 0; },
      }).then(result => { window.partialOutcome = result; return result; });
    }, `${url}/sweep/`);
    await release(1);
    await expect.poll(() => cached(1)).toBe(true);
    await nextFill(page);
    expect((await snapshot()).gpu[1]).toBe(true);
    await page.evaluate(() => window.chronozarr.viewer.setView({ center: { col: 208, row: 32 }, zoom: 4 }));
    await page.clock.runFor(20);
    for (const col of [2, 3, 4]) { await release(col); await expect.poll(() => cached(col)).toBe(true); }
    await nextFill(page);
    for (let loss = 0; loss < losses; loss++) {
      await release(2, loss + 1);
      await expect.poll(() => cached(2)).toBe(true);
      evidence.checkpoints.push({ phase: 'recovered-before-upload', loss, state: await snapshot() });
      if (loss === 0) await release(0);
      else {
        await page.evaluate(() => { window.externalRead = window.chronozarr.viewer.store.ensureRaw(0, 0, 0, 0).then(() => { ++window.externalReads; }); });
        await release(0, loss);
        await page.evaluate(() => window.externalRead);
      }
      await expect.poll(() => cached(0)).toBe(true);
      evidence.checkpoints.push({ phase: 'late-offscreen-read', loss, state: await snapshot() });
      expect(await cached(2)).toBe(false);
      await nextFill(page);
    }
    if (losses === 1) {
      allowFurther = true;
      // Release the retry already queued before the auto-release flag changed; later refills and contrast reads run normally.
      await release(2, 2);
      await expect.poll(async () => { await nextFill(page); return page.evaluate(() => window.chronozarr.viewer.status.frame); }).toBe('settled');
      expect((await snapshot()).status.error).toBeNull();
      const actual = await captureFrame(page, pixels);
      expect(actual.samples).toEqual(expected.samples);
    } else {
      expect((await snapshot()).status).toMatchObject({ frame: 'unavailable', error: { code: 'cache_capacity' } });
      expect(await page.evaluate(() => window.externalReads)).toBe(2);
      expect(pending[2]).toHaveLength(4);
      const count = reads.length;
      await page.evaluate(() => window.chronozarr.viewer.renderNow());
      await nextFill(page);
      expect(reads).toHaveLength(count);
    }
    expect((await snapshot()).cache.bytes).toBeLessThanOrEqual(60000);
  } finally {
    evidence.final = await snapshot(); evidence.reads = [...reads];
    await writeFile(testInfo.outputPath('offscreen-demand.json'), JSON.stringify(evidence, null, 2));
    for (const group of pending) for (const route of group) await route.continue().catch(() => {});
    await page.evaluate(() => window.drainFillTasks()).catch(() => {});
  }
});

test('zero-cache admission settles loadStore and whenSettled without any animation frame', async ({ page, servers }, testInfo) => {
  await page.clock.install();
  await openViewer(page, servers, `${url}/rgb/`);
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
  const held = [];
  for (const col of [0, 1]) await page.route(`${url}/rgb/0/data/c/0/0/0/${col}`, route => {
    if (!held[col]) held[col] = route;
    else return route.continue();
  });
  reads = [];
  try {
    await page.evaluate(store => {
      let id = -1;
      window.requestAnimationFrame = () => id--;
      window.cancelAnimationFrame = () => {};
      window.partialOutcome = 'pending'; window.partialEvents = []; window.capacitySettled = 'pending';
      const { viewer } = window.chronozarr;
      window.partialOpen = viewer.loadStore(store, { workers: 0, totalBytes: 0,
        startTime(store) { store.setBudgets({ totalBytes: 0, decodedBytes: 0, compressedBytes: 0 }); return 0; },
      }).then(result => { window.partialOutcome = result; });
      viewer.whenSettled().then(status => { window.capacitySettled = status; });
    }, `${url}/rgb/`);
    await expect.poll(() => held.filter(Boolean).length).toBe(2);
    await page.evaluate(() => { window.chronozarr.viewer.fit(); window.chronozarr.viewer.renderNow(); });
    for (const route of held) await route.continue();
    await expect.poll(() => page.evaluate(() => window.chronozarr.viewer.store.stats.network.inflight)).toBe(0);
    await expect.poll(() => page.evaluate(() => window.chronozarr.viewer.status.frame)).toBe('unavailable');
    expect(await page.evaluate(() => window.partialOutcome)).toMatchObject({ firstPaintMs: null });
    expect(await page.evaluate(() => window.capacitySettled)).toMatchObject({ frame: 'unavailable', error: { code: 'cache_capacity' } });
  } finally {
    const final = await state(page), settled = await page.evaluate(() => window.capacitySettled);
    await writeFile(testInfo.outputPath('no-raf.json'), JSON.stringify({ final, settled, reads }, null, 2));
    for (const route of held) await route.continue().catch(() => {});
  }
});

for (const { name, budget } of [{ name: 'sweep', budget: 98304 }, { name: 'packed', budget: 5000 }]) test(`returning to evicted ${name} cells with no GPU copy recovers under the unchanged fitting budget`, async ({ page, servers }, testInfo) => {
  await installUploadControls(page);
  const storeUrl = `${url}/${name}/`;
  await openViewer(page, servers, storeUrl);
  await page.evaluate(store => window.chronozarr.viewer.loadStore(store, { workers: 0, camera: { cx: 64, cy: 32, scale: 8 } }), storeUrl);
  const pixels = [[20, 20], [100, 20]], expected = await captureFrame(page, pixels);
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
  await page.evaluate(() => window.drainFillTasks());
  const held = Array.from({ length: 5 }, () => []), evidence = { name, budget };
  let allow = false;
  await page.route(`${storeUrl}0/data/c/0/0/0/*`, route => {
    const col = Number(new URL(route.request().url()).pathname.split('/').at(-1));
    held[col].push(route);
    if (allow) return route.continue();
  });
  const release = async col => { await expect.poll(() => held[col].length).toBeGreaterThan(0); await held[col][0].continue(); };
  const cached = col => page.evaluate(col => window.chronozarr.viewer.store.hasCachedRaw(0, 0, col, 0), col);
  const snapshot = () => page.evaluate(() => {
    const { viewer } = window.chronozarr, store = viewer.store;
    return { status: viewer.status, camera: { ...viewer.camera }, budget: store.budgets(), cache: store.cacheInfo(),
      compact: store.compactCacheEnabled, chunkBytes: store.level(0).chunkBytes, outcome: window.partialOutcome,
      cached: Array.from({ length: 5 }, (_, col) => store.hasCachedRaw(0, 0, col, 0)),
      gpu: Array.from({ length: 5 }, (_, col) => viewer.renderer.isResident(`0/0/${col}/0`)) };
  });
  reads = [];
  try {
    await page.evaluate(({ store, budget }) => {
      window.partialOutcome = 'pending'; window.partialEvents = [];
      window.partialOpen = window.chronozarr.viewer.loadStore(store, { workers: 0, totalBytes: budget,
        camera: { cx: 64, cy: 32, scale: 8 },
        startTime(store) { store.setBudgets({ totalBytes: budget, decodedBytes: budget, compressedBytes: 0 }); return 0; },
      }).then(result => { window.partialOutcome = result; });
    }, { store: storeUrl, budget });
    await expect.poll(() => held[0].length + held[1].length).toBe(2);
    await page.evaluate(() => { window.chronozarr.viewer.setView({ center: { col: 240, row: 32 }, zoom: 6 }); window.chronozarr.viewer.renderNow(); });
    for (const col of [2, 3, 4]) await expect.poll(() => held[col].length).toBeGreaterThan(0);
    for (const col of [0, 1]) { await release(col); await expect.poll(() => cached(col)).toBe(true); }
    evidence.offscreenCompleted = await snapshot();
    for (const col of [2, 3]) { await release(col); await expect.poll(() => cached(col)).toBe(true); }
    evidence.beforeReturn = await snapshot();
    expect(evidence.beforeReturn.cached.slice(0, 2)).toEqual([false, false]);
    expect(evidence.beforeReturn.gpu.slice(0, 2)).toEqual([false, false]);
    if (name === 'packed') {
      expect(evidence.beforeReturn.compact).toBe(true);
      expect(evidence.beforeReturn.chunkBytes).toBeGreaterThan(budget);
    }
    await page.evaluate(() => { window.chronozarr.viewer.setView({ center: { col: 64, row: 32 }, zoom: 8 }); window.chronozarr.viewer.renderNow(); });
    evidence.afterReturn = await snapshot();
    allow = true;
    await expect.poll(async () => { await nextFill(page); return page.evaluate(() => window.chronozarr.viewer.status.frame); }).toBe('settled');
    expect((await snapshot()).status.error).toBeNull();
    const actual = await captureFrame(page, pixels);
    expect(actual.samples).toEqual(expected.samples);
    expect((await snapshot()).cache.bytes).toBeLessThanOrEqual(budget);
  } finally {
    evidence.final = await snapshot(); evidence.reads = [...reads];
    await writeFile(testInfo.outputPath('pan-back.json'), JSON.stringify(evidence, null, 2));
    for (const group of held) for (const route of group) await route.continue().catch(() => {});
    await page.evaluate(() => window.drainFillTasks());
  }
});

test('cache admission failure defers buffer-pump aborts so synchronous abort listeners cannot corrupt replacement opens', async ({ page, servers }) => {
  const { files } = buildSyntheticStore({
    dtype: 'uint16', nTime: 40, nBand: 1, height: 128, width: 128, chunk: 64,
    nLevels: 2, sharded: false, consolidated: true, nodata: null,
  });
  const scrubStore = `${servers.appUrl}/scrub-capacity/`;
  await page.route(`${scrubStore}**`, (route) => {
    const key = new URL(route.request().url()).pathname.slice('/scrub-capacity'.length);
    const bytes = files.get(key);
    return route.fulfill({ status: bytes ? 200 : 404, body: bytes ? Buffer.from(bytes) : '' });
  });
  await openViewer(page, servers, `${url}/replacement/`);
  const result = await page.evaluate(async ({ scrubStore, replacement }) => {
    const { viewer } = window.chronozarr;
    let heldPumpFetch = false;
    let reentered = false;
    let replacementOpen;
    let replacementSettled;
    const customFetch = (request) => {
      if (/\/0\/data\/c\/1\//.test(request.url) && !heldPumpFetch) {
        heldPumpFetch = true;
        request.signal.addEventListener('abort', () => {
          reentered = true;
          replacementOpen = viewer.loadStore(replacement, { workers: 0 });
          replacementSettled = viewer.whenSettled();
        }, { once: true });
        return new Promise((_, reject) => {
          request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
        });
      }
      return fetch(request);
    };
    await viewer.loadStore(scrubStore, {
      workers: 0,
      fetch: customFetch,
      startTime: (store) => { store.holdDemand(); return 0; },
    });
    await viewer.whenSettled();
    viewer.play();
    for (let i = 0; i < 60 && !heldPumpFetch; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    viewer.store.setBudgets({ totalBytes: 0, decodedBytes: 0, compressedBytes: 0 });
    viewer.goToTime(15, { playing: true });
    viewer.renderNow();
    for (let i = 0; i < 60 && !reentered; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await replacementOpen;
    const settled = await replacementSettled;
    return {
      heldPumpFetch,
      reentered,
      settled,
      overlayVisible: document.getElementById('error-overlay').classList.contains('visible'),
      storeUrl: viewer.store?.url,
    };
  }, { scrubStore, replacement: `${url}/replacement/` });
  expect(result).toMatchObject({
    heldPumpFetch: true,
    reentered: true,
    settled: { store: 'open', frame: 'settled', error: null },
    overlayVisible: false,
    storeUrl: `${url}/replacement/`,
  });
});
