// Display contrast, linear stretch, dual-pol ranges and bounded cell-by-cell recovery.

import { redactText } from '../chronozarr/redact.js';
import {
  computeStretchLo,
  displayMode,
  dualPolRanges,
  findBand,
  inputConversion,
  inputIndices,
  percentileRange,
  toPhysical,
} from '../shared/products.js';

const CELL_RETRY_DELAY_MS = 4000;
const MAX_CELL_RETRIES = 3;
const STRETCH_SAMPLES_PER_CELL = 300;

export class ContrastController {
  #stretchLo = null;
  #autoExposure = false;
  #exposureView = null;
  #revision = 0;
  #job = null;
  #linear = { range: null, manual: false };
  #channelRanges = null;

  get stretchLo() { return this.#stretchLo; }
  get autoExposure() { return this.#autoExposure; }
  get stretchRange() { return this.#linear.manual ? [...this.#linear.range] : null; }
  get linearRange() { return this.#linear.range; }
  get revision() { return this.#revision; }
  get hasJob() { return this.#job !== null; }
  get unavailable() { return this.#job?.phase === 'unavailable'; }

  resetForStore() {
    this.#linear = { range: null, manual: false };
    this.#channelRanges = null;
    this.#stretchLo = null;
  }

  clearRanges() {
    this.#linear = { range: null, manual: false };
    this.#channelRanges = null;
  }

  clearLinearRange() {
    this.#linear = { range: null, manual: false };
  }

  setManualRange(range) {
    this.#linear = { range, manual: true };
  }

  /** Detach the active job without aborting yet so session teardown can abort all controllers last. */
  detach() {
    const controller = this.#job?.controller ?? null;
    clearTimeout(this.#job?.retryTimer);
    this.#job = null;
    return controller;
  }

  /** Cancel after the caller finishes its state changes: custom fetch abort observers may reenter loadStore(). */
  cancel() {
    const job = this.#job;
    this.#job = null;
    if (!job) return;
    clearTimeout(job.retryTimer);
    queueMicrotask(() => job.controller.abort());
  }

  invalidate() {
    ++this.#revision;
    this.#exposureView = null;
    this.cancel();
  }

  key(viewer, storeGeneration, lod, t) {
    return [
      storeGeneration, this.#revision, lod, t, viewer.t, viewer.productIndex, viewer.bandChoice,
      viewer.camera.cx, viewer.camera.cy, viewer.camera.scale, viewer.canvas.width, viewer.canvas.height,
    ].join('/');
  }

  resetProvisionalSharp(contrastKey) {
    if (this.#exposureView === contrastKey) return;
    this.#stretchLo = null;
    if (!this.#linear.manual) this.#linear.range = null;
    this.#channelRanges = null;
  }

  display(viewer, product = viewer.products[viewer.productIndex]) {
    const display = displayMode(product, viewer.bands, viewer.bandChoice, viewer.dtype);
    if (display.perChannel) return { ...display, range: this.#channelRanges ?? [0, 1] };
    return display.mode === 'linear' && !display.fixed ? { ...display, range: this.#linear.range ?? [0, 1] } : display;
  }

  productUniforms(viewer) {
    const product = viewer.products[viewer.productIndex];
    const display = this.display(viewer, product);
    return {
      shader: product.shader,
      inputs: inputIndices(product, viewer.bandChoice),
      ...inputConversion(product, viewer.bands, viewer.bandChoice),
      display: display.mode,
      range: display.range,
      colormap: viewer.colormap,
    };
  }

  usesLinearRange(viewer) {
    const display = displayMode(viewer.products[viewer.productIndex], viewer.bands, viewer.bandChoice, viewer.dtype);
    return display.mode === 'linear' && !display.fixed;
  }

  usesChannelRanges(viewer) {
    return Boolean(displayMode(viewer.products[viewer.productIndex], viewer.bands, viewer.bandChoice, viewer.dtype).perChannel);
  }

  /** Ratios (NDVI/NDWI) and linear products do not read shadow lift; Water tones its green background and does. */
  needsShadowStretch(viewer) {
    const product = viewer.products[viewer.productIndex];
    return displayMode(product, viewer.bands, viewer.bandChoice, viewer.dtype).mode === 'reflectance' &&
      product.id !== 'ndvi' && product.id !== 'ndwi';
  }

  assertExportReady(viewer, key) {
    if (this.unavailable) {
      throw new Error('Display contrast is unavailable. Check the store connection and change the view or choose Auto stretch to try again.');
    }
    if (((this.usesLinearRange(viewer) && this.#linear.range === null) ||
      (this.usesChannelRanges(viewer) && this.#channelRanges === null)) &&
      this.#exposureView === key) {
      throw new Error('This view has no valid contrast samples. Select a timestep or area with valid data before exporting.');
    }
    if (this.#job !== null || (this.needsShadowStretch(viewer) && this.#stretchLo === null) ||
      (this.usesLinearRange(viewer) && this.#linear.range === null) ||
      (this.usesChannelRanges(viewer) && this.#channelRanges === null) ||
      (this.#autoExposure && (this.usesLinearRange(viewer) || this.usesChannelRanges(viewer)) && this.#exposureView !== key)) {
      throw new Error('Display contrast is still loading. Wait for the view to settle and try the export again.');
    }
  }

  #contrastPixels(viewer, lod, row, col, viewportOnly) {
    const level = viewer.store.levels[lod];
    const { width, height } = viewer.store.cellExtent(lod, row, col);
    const factor = 2 ** lod;
    const { cx, cy, scale } = viewer.camera;
    const x0 = viewportOnly ? Math.max(0, Math.ceil((cx - viewer.canvas.width / 2 / scale) / factor - col * level.chunkWidth)) : 0;
    const x1 = viewportOnly ? Math.min(width, Math.ceil((cx + viewer.canvas.width / 2 / scale) / factor - col * level.chunkWidth)) : width;
    const y0 = viewportOnly ? Math.max(0, Math.ceil((cy - viewer.canvas.height / 2 / scale) / factor - row * level.chunkHeight)) : 0;
    const y1 = viewportOnly ? Math.min(height, Math.ceil((cy + viewer.canvas.height / 2 / scale) / factor - row * level.chunkHeight)) : height;
    const sampleWidth = x1 - x0;
    const count = Math.max(0, sampleWidth) * Math.max(0, y1 - y0);
    const stride = Math.max(1, Math.floor(count / STRETCH_SAMPLES_PER_CELL));
    const pixels = [];
    for (let i = 0; i < count; i += stride) pixels.push([x0 + i % sampleWidth, y0 + Math.floor(i / sampleWidth)]);
    return pixels;
  }

  /** Null is an incomplete CPU view; [] is a complete view with no valid samples. Never accept a subset. */
  #sampleCells(viewer, lod, cells, t, viewportOnly = false) {
    const { store } = viewer;
    const samples = [];
    for (const [row, col] of cells) {
      const mask = store.hasMask ? store.peekMask(lod, row, col, t) : null;
      if (store.hasMask && !mask) return null;
      for (const [x, y] of this.#contrastPixels(viewer, lod, row, col, viewportOnly)) {
        if (mask && mask[y * store.levels[lod].chunkWidth + x] === 0) continue;
        const values = store.samplePixel(lod, row, col, t, x, y);
        if (!values) return null;
        samples.push(values);
      }
    }
    return samples;
  }

  /** Keep a complete previous range while recovering; without one, keep the previous frame instead of drawing [0, 1]. */
  measure(viewer, lod, cells, t, key, hooks) {
    if (this.#job && this.#job.key !== key) this.cancel();
    const shadow = this.needsShadowStretch(viewer);
    if (shadow && this.#stretchLo === null && ['red', 'green', 'blue'].some((common) => findBand(viewer.bands, common) < 0)) {
      this.#stretchLo = 0;
    }
    const stretch = shadow && this.#stretchLo === null;
    const linear = this.usesLinearRange(viewer) && (this.#linear.range === null || this.#autoExposure) && this.#exposureView !== key;
    const channels = this.usesChannelRanges(viewer) && (this.#channelRanges === null || this.#autoExposure) && this.#exposureView !== key;
    if (stretch || linear || channels) {
      const full = stretch ? this.#sampleCells(viewer, lod, cells, t) : null;
      const range = linear || channels
        ? (!this.#autoExposure && full !== null ? full : this.#sampleCells(viewer, lod, cells, t, this.#autoExposure))
        : null;
      const need = { stretch, linear, channels };
      if ((stretch && full === null) || ((linear || channels) && range === null)) {
        this.#recover(viewer, lod, cells, t, key, need, hooks);
      } else {
        this.cancel();
        this.#accept(viewer, full, range, key, need, hooks);
      }
    } else this.#exposureView = key;
    return !this.unavailable && (!shadow || this.#stretchLo !== null) &&
      (!this.usesLinearRange(viewer) || this.#linear.range !== null || this.#exposureView === key) &&
      (!this.usesChannelRanges(viewer) || this.#channelRanges !== null || this.#exposureView === key);
  }

  #accept(viewer, full, range, key, need, hooks) {
    if (need.stretch) this.#stretchLo = this.#computeStretch(viewer, full);
    if (need.linear) this.#measureLinear(viewer, range, hooks.nodata, hooks.updateStretchUi);
    if (need.channels) this.#measureChannelRanges(viewer, range, hooks.nodata);
    this.#exposureView = key;
  }

  #recover(viewer, lod, cells, t, key, need, hooks) {
    if (this.#job) return;
    const store = viewer.store;
    const job = { key, controller: new AbortController(), retryTimer: 0, attempts: 0, phase: 'reading' };
    this.#job = job;
    const wanted = cells.map(([row, col]) => ({
      row,
      col,
      full: need.stretch ? this.#contrastPixels(viewer, lod, row, col, false) : [],
      range: need.linear || need.channels ? this.#contrastPixels(viewer, lod, row, col, this.#autoExposure) : [],
    }));
    const collect = async () => {
      const controller = job.controller;
      const { signal } = controller;
      ++job.attempts;
      const current = () => this.#job === job && job.controller === controller &&
        viewer.store === store && !signal.aborted && key === hooks.keyFor(lod, t);
      try {
        const full = [], range = [];
        for (const { row, col, full: fullPixels, range: rangePixels } of wanted) {
          const pixels = [...fullPixels, ...rangePixels];
          const [values, mask] = await Promise.all([
            store.readPixels(lod, row, col, t, pixels, { signal }),
            store.hasMask ? store.getMask(lod, row, col, t, { signal }) : null,
          ]);
          if (!current()) return;
          for (let i = 0; i < pixels.length; i++) {
            const [x, y] = pixels[i];
            if (!mask || mask[y * store.levels[lod].chunkWidth + x] !== 0) {
              (i < fullPixels.length ? full : range).push(values[i]);
            }
          }
        }
        if (!current()) return;
        this.#job = null;
        this.#accept(viewer, full, range, key, need, hooks);
        hooks.onRecovered();
      } catch (error) {
        if (!current()) return;
        const permanent = error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
        const terminal = permanent || job.attempts > MAX_CELL_RETRIES;
        if (terminal) {
          job.phase = 'unavailable';
          hooks.onUnavailableState();
        } else {
          job.phase = 'retrying';
          job.retryTimer = setTimeout(() => {
            if (this.#job !== job) return;
            job.controller = new AbortController();
            job.phase = 'reading';
            collect();
          }, CELL_RETRY_DELAY_MS);
        }
        queueMicrotask(() => controller.abort());
        console.warn('could not measure display contrast:', redactText(error?.message ?? error));
        if (terminal) hooks.onUnavailableNotice();
      }
    };
    collect();
  }

  #measureLinear(viewer, samples, nodata, updateStretchUi) {
    const band = viewer.bands[viewer.bandChoice];
    const values = [];
    for (const stored of samples) {
      const value = stored[viewer.bandChoice];
      if (value !== nodata && Number.isFinite(value)) values.push(toPhysical(value, band));
    }
    const range = percentileRange(values);
    if (range) this.#linear = { range, manual: false };
    updateStretchUi();
  }

  #measureChannelRanges(viewer, values, nodata) {
    const [copol, crosspol] = viewer.products[viewer.productIndex].indices;
    const samples = [];
    for (const stored of values) {
      if (stored[copol] === nodata || stored[crosspol] === nodata) continue;
      samples.push([toPhysical(stored[copol], viewer.bands[copol]), toPhysical(stored[crosspol], viewer.bands[crosspol])]);
    }
    this.#channelRanges = dualPolRanges(samples) ?? this.#channelRanges;
  }

  applyAutoExposure(enabled, { onInvalidate, updateStretchUi, scheduleUrlSync }) {
    this.invalidate();
    this.#autoExposure = Boolean(enabled);
    if (enabled) this.#linear.manual = false;
    updateStretchUi();
    onInvalidate();
    scheduleUrlSync();
  }

  setStretch(lo, hi, hooks) {
    if (!(Number.isFinite(lo) && Number.isFinite(hi) && hi > lo)) {
      hooks.updateStretchUi();
      return false;
    }
    this.applyAutoExposure(false, hooks);
    this.#linear = { range: [lo, hi], manual: true };
    hooks.onInvalidate();
    hooks.scheduleUrlSync();
    return true;
  }

  autoStretch(hooks) {
    this.invalidate();
    this.#linear = { range: null, manual: false };
    this.#channelRanges = null;
    hooks.onInvalidate();
    hooks.scheduleUrlSync();
  }

  #computeStretch(viewer, values) {
    const idx = ['red', 'green', 'blue'].map((common) => findBand(viewer.bands, common));
    if (idx.some((i) => i < 0)) return 0;
    const samples = [];
    for (const stored of values) samples.push(idx.map((b) => toPhysical(stored[b], viewer.bands[b])));
    return computeStretchLo(samples);
  }
}
