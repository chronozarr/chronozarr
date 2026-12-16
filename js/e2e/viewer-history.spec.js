import { fixture, hash, quote, x, y } from '../support/history-fixture.js';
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
