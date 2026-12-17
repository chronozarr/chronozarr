import { fixture, hash, overviewFixture, quote, x, y } from '../support/history-fixture.js';
import { buildSyntheticStore, coverageValue, defaultValues, maskValue } from '../support/synthetic-store.js';
import { expect, test } from './fixtures.js';
import { clickStorePixel, openViewer } from './viewer-helpers.js';

test('an opted-in native chart uses the index and switching to water reads the full window', async ({ page, servers }) => {
  const snapshot = await fixture('uint16', true, {
    complete: true,
    bandObjects: ['B03', 'B08', 'B04'].map((name) => ({ name, scale: 0.0001 })),
  });
  const requested = [];
  const origin = new URL(servers.appUrl).origin;
  await page.route((url) => url.origin === origin && snapshot.files.has(url.pathname), async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const data = snapshot.files.get(path);
    const range = request.headers().range;
    const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? '');
    const suffix = /^bytes=-(\d+)$/.exec(range ?? '');
    const start = match ? Number(match[1]) : suffix ? data.length - Number(suffix[1]) : 0;
    const end = match ? Number(match[2]) : data.length - 1;
    const headers = { ETag: quote(hash(data)), 'Content-Length': String(end - start + 1) };
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${data.length}`;
    requested.push({ path, range, validator: request.headers()['if-match'] });
    await route.fulfill({ status: range ? 206 : 200, headers, body: Buffer.from(data.subarray(start, end + 1)) });
  });
  const storeUrl = origin + snapshot.storePath;
  await openViewer(page, servers, storeUrl);
  await page.evaluate(({ url, history }) => window.chronozarr.viewer.loadStore(url, {
    history,
    // Keep future timesteps uncached so the chart has to request its samples.
    startTime: (store) => {
      store.holdDemand();
      return 0;
    },
  }), {
    url: storeUrl,
    history: { indexUrl: origin + snapshot.indexPath, manifestSha256: snapshot.args.manifestSha256 },
  });
  requested.length = 0;
  await clickStorePixel(page, x, y);
  await expect(page.locator('#chart-status')).toHaveText(/^19 of 19 timesteps · click to jump$/);
  expect(requested.some(({ path }) => path === snapshot.indexPath + '/manifest.json')).toBe(true);
  expect(requested.some(({ path, range, validator }) => path.includes('/data/c/') && range && validator)).toBe(true);

  requested.length = 0;
  await page.evaluate(() => {
    const { viewer } = window.chronozarr;
    viewer.setProduct(viewer.products.findIndex((product) => product.id === 'water' && product.available));
  });
  await expect(page.locator('#sidebar-content')).toContainText('Water fraction (3×3)');
  await expect(page.locator('#chart-status')).toHaveText(/^19 of 19 timesteps · click to jump$/);
  expect(requested.some(({ path, range }) => path.includes('/data/c/') && !range)).toBe(true);
  expect(requested.some(({ path }) => path.startsWith(snapshot.indexPath))).toBe(false);
});

test('an overview chart reads verified packets across origins and recovers the exact chart on corruption', async ({ page, servers }) => {
  const dataOrigin = new URL(servers.dataUrl).origin;
  const storePath = '/overview-store';
  const storeUrl = dataOrigin + storePath + '/';
  const dtype = 'uint16';
  const source = buildSyntheticStore({ dtype, width: 130, height: 130, chunk: 64, nBand: 4, nTime: 19, nLevels: 2,
    sharded: false, consolidated: true, mask: true, coverage: true, bands: ['B02', 'B03', 'B04', 'B08'] });
  const level = { lod: 1, width: 65, height: 65, nBand: 4, nTime: 19 };
  const overview = await overviewFixture({ storeUrl, rootBytes: source.files.get('/zarr.json'), level, dtype,
    value: (t, b, y, x) => defaultValues(dtype)(t, b, y, x, level.lod),
    mask: (t, y, x) => maskValue(t, y, x, level.lod),
    coverage: (t, y, x) => coverageValue(t, y, x, level.lod) });
  const packets = new Set(overview.packetPaths);
  const files = new Map([...source.files].map(([path, body]) => [storePath + path, body]));
  for (const [path, body] of overview.files) files.set(path, body);
  const requests = [];
  let damagedPacket;
  await page.route((url) => url.origin === dataOrigin && files.has(url.pathname), (route) => {
    const path = new URL(route.request().url()).pathname;
    const bytes = files.get(path);
    const body = Buffer.from(bytes);
    if (path === damagedPacket) body[0] ^= 1;
    requests.push(path);
    return route.fulfill({ body, headers: { 'Access-Control-Allow-Origin': '*' } });
  });

  await openViewer(page, servers, storeUrl);
  await page.evaluate(({ url, index }) => window.chronozarr.viewer.loadStore(url, {
    lod: 1, overviewHistory: index,
    startTime: (store) => { store.holdDemand(); return 0; },
  }), { url: storeUrl, index: overview.descriptor });
  requests.length = 0;
  await clickStorePixel(page, 50, 40);
  const done = /^19 of 19 timesteps · \d+ gap-filled · click to jump$/;
  await expect(page.locator('#chart-status')).toHaveText(done);
  await expect(page.locator('#sidebar-content')).toContainText('1 (2× coarser)');
  const loadedPackets = requests.filter((path) => packets.has(path));
  expect(loadedPackets).toHaveLength(2);
  const laterChunk = (path) => /\/1\/(?:data|mask|coverage)\/c\/[1-9]/.test(path);
  expect(requests.some(laterChunk)).toBe(false);
  const expectedChart = await page.locator('#chart').innerHTML();

  damagedPacket = loadedPackets[1];
  requests.length = 0;
  await clickStorePixel(page, 50, 40);
  await expect.poll(() => requests.some(laterChunk)).toBe(true);
  await expect(page.locator('#chart-status')).toHaveText(done);
  expect(requests.filter(laterChunk).every((path) => /\/c\/1[678]\//.test(path))).toBe(true);
  expect(await page.locator('#chart').innerHTML()).toBe(expectedChart);

  requests.length = 0;
  await page.getByRole('button', { name: 'Water', exact: true }).click();
  await expect(page.locator('#sidebar-content')).toContainText('Water fraction (3×3)');
  await expect(page.locator('#chart-status')).toHaveText(done);
  expect(requests.some((path) => path.startsWith(overview.indexPath))).toBe(false);
});
