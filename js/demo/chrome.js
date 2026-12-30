// Viewer DOM chrome: progress bar, error/toast notices, overlays, controls, sidebar and page toolbar wiring.

import { redactText } from '../chronozarr/redact.js';
import { COLORMAPS, colormapGradient } from '../shared/colormaps.js';
import { bindCopyLink } from './copy-link.js';
import { fetchWithEarlyReads, takeEarlyRootMs } from './early.js';
import { applyEmbedAttributes, connectEmbed, parseEmbedParams } from './embed.js';
import { toggleExportPanel } from './export.js';
import { bindViewerInput } from './input.js';
import { pixelLocation, sidebarHtml } from './inspector.js';
import { DRAWER_BELOW, inspectorLayout } from './layout.js';
import { FrameMonitor, formatBytes, formatMs, formatRate, hitRate, readStats } from './perf.js';
import { isBareVisit, latestCoveredTime } from './start-time.js';

export { fetchWithEarlyReads, isBareVisit, latestCoveredTime, takeEarlyRootMs };

const PROGRESS_FADE_MS = 200;
const TOAST_MS = 12000;
const PERF_UPDATE_MS = 250;
const GAP_HATCH_PX = 8;
const GAP_MASK_CACHE = 48;

const $ = (id) => document.getElementById(id);

export class ProgressBar {
  #state = 'hidden';
  #timer = 0;

  set(frac) {
    if (frac >= 1) {
      if (this.#state !== 'loading') return;
      this.#state = 'complete';
      const fill = $('progress-fill');
      fill.style.width = '100%';
      this.#timer = setTimeout(() => {
        this.#timer = 0;
        this.#state = 'hidden';
        fill.style.opacity = '0';
      }, PROGRESS_FADE_MS);
      return;
    }
    if (this.#timer !== 0) {
      clearTimeout(this.#timer);
      this.#timer = 0;
    }
    const fill = $('progress-fill');
    if (frac <= 0) {
      this.#state = 'hidden';
      fill.style.opacity = '0';
      fill.style.width = '0';
    } else {
      this.#state = 'loading';
      fill.style.width = `${frac * 100}%`;
      fill.style.opacity = '1';
    }
  }
}

export class NoticeOverlay {
  #notice = null;
  #toastTimer = 0;

  get current() {
    return this.#notice;
  }

  show(title, message, { toast = false, code = 'error', hostMessage = message } = {}, { getGeneration, hook, publishStatus }) {
    const generation = getGeneration();
    hook('error', { code, title, message: hostMessage });
    if (generation !== getGeneration()) return;
    this.publish(title, message, { toast, code }, publishStatus);
  }

  publish(title, message, { toast, code }, publishStatus) {
    clearTimeout(this.#toastTimer);
    $('error-title').textContent = title;
    $('error-message').textContent = message;
    this.#notice = { code, toast };
    const overlay = $('error-overlay');
    overlay.classList.add('visible');
    overlay.classList.toggle('toast', toast);
    if (toast) this.#toastTimer = setTimeout(() => this.hide(publishStatus), TOAST_MS);
    publishStatus();
  }

  hide(publishStatus) {
    this.#notice = null;
    $('error-overlay').classList.remove('visible', 'toast');
    $('open-default-dataset').hidden = true;
    publishStatus();
  }
}

export class PerfOverlay {
  #monitor = new FrameMonitor();
  #timer = 0;

  toggle(viewer, getSummary, getPaintMs) {
    const panel = $('perf-overlay');
    const show = panel.hidden;
    panel.hidden = !show;
    clearInterval(this.#timer);
    this.#timer = 0;
    if (!show) {
      this.#monitor.stop();
      return;
    }
    this.#monitor.reset();
    this.#monitor.start();
    this.update(viewer, getSummary(), getPaintMs());
    this.#timer = setInterval(() => this.update(viewer, getSummary(), getPaintMs()), PERF_UPDATE_MS);
  }

  update(viewer, storeSummary, paintMs) {
    if (!viewer.store) return;
    const stats = readStats(viewer.store);
    const timing = viewer.viewTiming;
    const frames = this.#monitor.snapshot();
    const frameStats = viewer.frameStats;
    const count = (value) => (value === null ? '–' : value.toLocaleString('en-US'));
    const rows = [
      ['store', storeSummary],
      ['cache', `hit ${count(stats.cacheHits)} / miss ${count(stats.cacheMisses)} (${hitRate(stats.cacheHits, stats.cacheMisses)})`],
      ['decoded', `${formatBytes(stats.decodedBytes)} · compressed ${formatBytes(stats.compressedBytes)} · speculative ${formatBytes(stats.speculativeBytes)}`],
      ['GPU', `${viewer.renderer.slots} slots${viewer.store.hasMask ? ' · validity mask' : ''}`],
      ['requests', `in flight ${count(stats.inflight)} · deduped ${count(stats.dedupedRequests)} · total ${count(stats.requests)}`],
      ['transferred', `${formatBytes(stats.transferredBytes)} · ${formatRate(stats.bandwidth)}`],
      ['last view', timing ? `${timing.kind}: coarse ${formatMs(timing.coarseMs)} · full ${formatMs(timing.fullMs)}` : '–'],
      ['paint', paintMs === null ? '–' : formatMs(paintMs)],
      ['frames', `> 16.7 ms: ${frames.over16_7ms} · > 33 ms: ${frames.over33ms} of ${frames.frames}`],
      ['painted', `${frameStats.painted} whole frames · ${frameStats.fallback} at a coarser level · ${frameStats.kept} kept`],
    ];
    $('perf-overlay').textContent = rows.map(([label, value]) => `${label.padEnd(12)}${value}`).join('\n');
  }
}

export class GapOverlay {
  visible = false;
  #masks = new Map();
  #requested = new Set();
  #hatch = null;

  reset() {
    this.visible = false;
    this.#masks = new Map();
    this.#requested = new Set();
  }

  toggle(viewer, getShown) {
    this.visible = !this.visible;
    this.updateToggle(viewer.store);
    this.draw(viewer, getShown);
  }

  updateToggle(store) {
    const button = $('gap-toggle');
    button.hidden = !store?.hasCoverage;
    button.classList.toggle('active', this.visible);
    button.setAttribute('aria-pressed', String(this.visible));
  }

  draw(viewer, getShown) {
    const overlay = $('gap-canvas');
    const { width, height } = viewer.canvas;
    if (overlay.width !== width || overlay.height !== height) {
      overlay.width = width;
      overlay.height = height;
    }
    const ctx = overlay.getContext('2d');
    ctx.clearRect(0, 0, width, height);
    const { store } = viewer;
    const frame = getShown();
    if (!this.visible || !store?.hasCoverage || !frame) return;
    const { lod } = frame;
    const level = store.levels[lod];
    const factor = 2 ** lod;
    const { cx, cy, scale } = viewer.camera;
    ctx.imageSmoothingEnabled = false;
    for (const key of frame.cells) {
      const [row, col] = key.split('/').map(Number);
      const mask = this.#gapMask(viewer, getShown, lod, row, col, frame.t);
      if (!mask) continue;
      const x = (col * level.chunkWidth * factor - cx) * scale + width / 2;
      const y = (row * level.chunkHeight * factor - cy) * scale + height / 2;
      ctx.drawImage(mask, 0, 0, mask.width, mask.height, x, y, mask.width * factor * scale, mask.height * factor * scale);
    }
    ctx.globalCompositeOperation = 'source-in';
    ctx.fillStyle = this.#hatchPattern(ctx);
    ctx.fillRect(0, 0, width, height);
    ctx.globalCompositeOperation = 'source-over';
  }

  #gapMask(viewer, getShown, lod, row, col, t) {
    const { store } = viewer;
    const key = `${lod}/${row}/${col}/${t}`;
    const masks = this.#masks;
    const requested = this.#requested;
    const cached = masks.get(key);
    if (cached) return cached;
    const coverage = store.peekCoverage(lod, row, col, t);
    if (!coverage) {
      if (coverage === undefined && !requested.has(key)) {
        requested.add(key);
        store.getCoverage(lod, row, col, t).then(
          () => {
            requested.delete(key);
            if (this.#requested === requested) this.draw(viewer, getShown);
          },
          (error) => {
            requested.delete(key);
            if (error.name !== 'AbortError') {
              console.error(`gap overlay: coverage load failed (lod ${lod}, row ${row}, col ${col}, timestep ${t}):`, redactText(error));
            }
          },
        );
      }
      return null;
    }
    const { width, height } = store.cellExtent(lod, row, col);
    const stride = store.levels[lod].chunkWidth;
    const mask = document.createElement('canvas');
    mask.width = width;
    mask.height = height;
    const maskContext = mask.getContext('2d');
    const image = maskContext.createImageData(width, height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) if (coverage[y * stride + x] === 0) image.data[(y * width + x) * 4 + 3] = 255;
    }
    maskContext.putImageData(image, 0, 0);
    masks.set(key, mask);
    if (masks.size > GAP_MASK_CACHE) masks.delete(masks.keys().next().value);
    return mask;
  }

  #hatchPattern(ctx) {
    const size = Math.max(4, Math.round(GAP_HATCH_PX * (window.devicePixelRatio || 1)));
    if (this.#hatch?.size !== size) {
      const tile = document.createElement('canvas');
      tile.width = size;
      tile.height = size;
      const tileContext = tile.getContext('2d');
      tileContext.strokeStyle = 'rgba(255, 255, 255, 0.8)';
      tileContext.lineWidth = Math.max(1, size / 6);
      tileContext.beginPath();
      for (const shift of [-size, 0, size]) {
        tileContext.moveTo(shift, size);
        tileContext.lineTo(shift + size, 0);
      }
      tileContext.stroke();
      this.#hatch = { size, tile };
    }
    return ctx.createPattern(this.#hatch.tile, 'repeat');
  }
}

export function formatMovieDetail(reason, baseLink) {
  if (reason === null) return null;
  const parts = [];
  if (reason.includes('memory')) parts.push('the whole loop does not fit the decoded cache at the normal level');
  if (reason.includes('link') && baseLink?.bandwidth) {
    const need = baseLink.bytesPerStep * baseLink.stepsPerSecond * baseLink.coldFraction;
    parts.push(`the link: ${baseLink.cells} cells at about ${formatBytes(baseLink.bytesPerStep)} per step, ${Math.round(baseLink.stepsPerSecond)}/s, ${Math.round(baseLink.coldFraction * 100)} % not in memory needs ${formatRate(need)}; measured ${formatRate(baseLink.bandwidth)}, limit 70 %`);
  }
  return parts.join('; ');
}

export function isDrawerInspector(embedded) {
  return inspectorLayout(window.innerWidth, { embedded }) === 'drawer';
}

export function bindLayoutChrome(viewer, { getViewQuery, inspect, cameraChanged }) {
  bindViewerInput(viewer, { inspect, cameraChanged });

  const link = $('embed-wordmark');
  const updateLink = () => {
    const url = new URL(location.href);
    url.search = getViewQuery();
    url.hash = '';
    link.href = url.href;
  };
  for (const type of ['pointerenter', 'focus', 'pointerdown']) link.addEventListener(type, updateLink);
  updateLink();

  const bar = document.querySelector('.timeline-bar');
  const updateHeight = () => document.documentElement.style.setProperty('--timeline-h', `${bar.getBoundingClientRect().height}px`);
  new ResizeObserver(updateHeight).observe(bar);
  updateHeight();

  window.matchMedia(`(width < ${DRAWER_BELOW}px)`).addEventListener('change', () => viewer.closeInspector());
}

export function initPageChrome(viewer) {
  const embed = parseEmbedParams(location.search, document.referrer);
  applyEmbedAttributes(document.documentElement, embed);
  viewer.embedded = embed.embed;
  viewer.inspectorUi = embed.controls;
  if (embed.controls) viewer.canvas.tabIndex = 0;
  viewer.extraQuery = embed.query;
  if (embed.embed) connectEmbed(viewer, embed);

  window.chronozarr = {
    viewer,
    bench: (options) => import('./bench.js').then((m) => m.runBenchmarks(viewer, options)),
    scrubBench: (options) => import('./bench.js').then((m) => m.runScrubBenchmarks(viewer, options)),
    playBench: (options) => import('./bench.js').then((m) => m.playBench(viewer, options)),
    interactionBench: (options) => import('./bench.js').then((m) => m.interactionBench(viewer, options)),
  };

  $('export-btn').addEventListener('click', () => toggleExportPanel(viewer));
  bindCopyLink({
    button: $('copy-link'),
    status: $('copy-link-status'),
    getUrl: () => viewer.shareUrl,
    showFallback: (url) => {
      const dialog = $('copy-link-fallback');
      const field = $('copy-link-url');
      field.value = url;
      dialog.showModal();
      field.focus();
      field.select();
    },
  });
  return embed;
}

export function buildProductsDom(viewer, contrast) {
  const container = $('products');
  container.replaceChildren();
  const productSelect = $('product-select');
  productSelect.replaceChildren();
  viewer.products.forEach((product, index) => {
    const button = document.createElement('button');
    button.textContent = product.name;
    button.dataset.index = index;
    button.disabled = !product.available;
    if (!product.available) button.title = `needs bands: ${product.missing.join(', ')}`;
    button.addEventListener('click', () => viewer.setProduct(index));
    container.appendChild(button);
    const option = new Option(product.name, index);
    option.disabled = !product.available;
    if (!product.available) option.title = `needs bands: ${product.missing.join(', ')}`;
    productSelect.add(option);
  });
  const select = $('band-select');
  select.replaceChildren(...viewer.bands.map((band, i) => new Option(band.name, i)));
  select.value = String(viewer.bandChoice);
  const colormaps = $('colormap-select');
  colormaps.replaceChildren(...COLORMAPS.map((colormap, i) => new Option(colormap.name, i)));
  colormaps.value = String(viewer.colormap);
  updateProductDom(viewer, contrast);
}

export function updateProductDom(viewer, contrast) {
  for (const button of $('products').children) {
    button.classList.toggle('active', Number(button.dataset.index) === viewer.productIndex);
  }
  $('product-select').value = String(viewer.productIndex);
  const singleBand = viewer.products[viewer.productIndex].id === 'band';
  $('band-select').hidden = !singleBand;
  $('colormap-select').hidden = !singleBand;
  updateStretchDom(viewer, contrast);
}

export function updateStretchDom(viewer, contrast) {
  const visible = Boolean(viewer.store) && contrast.usesLinearRange(viewer);
  const toggle = $('auto-exposure');
  toggle.hidden = !viewer.store || !(contrast.usesLinearRange(viewer) || contrast.usesChannelRanges(viewer));
  toggle.setAttribute('aria-pressed', String(contrast.autoExposure));
  $('stretch').hidden = !visible;
  if (!visible) return;
  $('stretch-ramp').style.backgroundImage = colormapGradient(viewer.colormap);
  const [lo, hi] = contrast.linearRange ?? [0, 1];
  for (const [id, value] of [['stretch-min', lo], ['stretch-max', hi]]) {
    const input = $(id);
    if (document.activeElement !== input) input.value = String(Number(value.toPrecision(5)));
  }
}

export function buildTimelineDom(store, formatTime) {
  const track = $('timeline-track');
  track.querySelectorAll('.timeline-tick').forEach((tick) => tick.remove());
  const n = store.times.length;
  track.setAttribute('aria-valuemax', String(n - 1));
  return store.times.map((_, i) => {
    const tick = document.createElement('div');
    tick.className = 'timeline-tick';
    tick.style.left = n > 1 ? `calc(8px + (100% - 16px) * ${i / (n - 1)})` : '50%';
    tick.title = formatTime(i);
    track.appendChild(tick);
    return tick;
  });
}

export function updateSidebarDom(viewer, info, onRenderChart) {
  const empty = $('sidebar-empty');
  const content = $('sidebar-content');
  empty.style.display = info ? 'none' : 'flex';
  content.style.display = info ? 'block' : 'none';
  if (!info) {
    content.replaceChildren();
    return;
  }
  content.innerHTML = sidebarHtml(info, viewer.timeLabel(info.t));
  const store = viewer.store;
  const tuple = content.querySelector('#coordinate-tuple');
  const copy = content.querySelector('#copy-coordinates');
  pixelLocation(info.pixel, store).then((location) => {
    if (store !== viewer.store || !content.contains(tuple)) return;
    tuple.textContent = location ? `(${location.lat.toFixed(6)}, ${location.lon.toFixed(6)})` : 'Unavailable';
    copy.hidden = !location;
  });
  if (copy) copy.addEventListener('click', async () => {
    const status = content.querySelector('#coordinate-copy-status');
    try {
      await navigator.clipboard.writeText(tuple.textContent);
      status.textContent = 'Copied';
    } catch {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(tuple);
      selection.removeAllRanges();
      selection.addRange(range);
      status.textContent = 'Select and copy the coordinates manually.';
    }
  });
  onRenderChart();
}

export async function loadCatalog(fetchEarly) {
  const url = new URL('catalog.json', location.href);
  const response = await fetchEarly(url);
  if (response.status === 404) return [];
  if (!response.ok) throw new Error(`catalog.json: HTTP ${response.status}`);
  const entries = await response.json();
  return entries.map(({ name, url: storeUrl, history, overviewHistory }) => {
    const entry = { name, url: new URL(storeUrl, url).href };
    for (const [key, descriptor] of Object.entries({ history, overviewHistory })) {
      if (typeof descriptor?.indexUrl !== 'string' || typeof descriptor.manifestSha256 !== 'string' ||
          !/^[a-f0-9]{64}$/.test(descriptor.manifestSha256)) continue;
      const levels = key === 'overviewHistory' ? descriptor.levels : undefined;
      if (levels !== undefined && (!Array.isArray(levels) ||
          !levels.every((lod) => Number.isSafeInteger(lod) && lod > 0))) continue;
      try {
        const indexUrl = new URL(descriptor.indexUrl, url);
        if (['https:', 'http:'].includes(indexUrl.protocol) && !indexUrl.username && !indexUrl.password) {
          entry[key] = {
            indexUrl: indexUrl.href,
            manifestSha256: descriptor.manifestSha256,
            ...(levels === undefined ? {} : { levels }),
          };
        }
      } catch {
        // An invalid optional index address leaves the ordinary store usable.
      }
    }
    return entry;
  });
}

export function storeDirectoryHref(url) {
  const directory = new URL(url);
  if (!directory.pathname.endsWith('/')) directory.pathname += '/';
  return directory.href;
}
