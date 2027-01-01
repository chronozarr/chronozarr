// chronozarr viewer: renders a chronozarr store with WebGL2, scrubs through time, switches
// products on the GPU and shows decoded values on click. Opens ?store=<base url>.

import { chunkKey, openStore, scrubCost } from '../chronozarr/decoder.js';
import { Machine } from '../chronozarr/machine.js';
import { redactText, redactUrl } from '../chronozarr/redact.js';
import {
  defaultProductIndex,
  describePixel,
  makeTimeFormatter,
  nodataToCompare,
  normalizeBands,
  resolveProducts,
} from '../shared/products.js';
import { ChartSession } from './chart-session.js';
import {
  GapOverlay,
  NoticeOverlay,
  PerfOverlay,
  ProgressBar,
  bindLayoutChrome,
  buildProductsDom,
  buildTimelineDom,
  fetchWithEarlyReads,
  initPageChrome,
  isBareVisit,
  isDrawerInspector,
  latestCoveredTime,
  loadCatalog,
  storeDirectoryHref,
  takeEarlyRootMs,
  updateProductDom,
  updateSidebarDom,
  updateStretchDom,
} from './chrome.js';
import { ContrastController } from './contrast.js';
import { chooseFrame } from './frames.js';
import { GpuPool, POOL_BUDGET_BYTES, createViewerExportSession, prepareViewerExportSession } from './gpu-pool.js';
import { bindOpenStoreForm, checkUniformChunks, explainOpenError, parseStoreUrl } from './open-store.js';
import { BUFFER_BATCH, LINK_PREFETCH_SECONDS, TimelinePumps, scrubPreviewDate } from './pumps.js';
import { frameOutcome } from './status.js';
import {
  clampCamera,
  composeQuery,
  decodeInitialView,
  encodeViewerState,
  isValidColormap,
  restoreInitialCamera,
} from './url-state.js';
import { WaveLoader, hasExtraOverview } from './wave-loader.js';

const PREFETCH_SETTLE_MS = 30;
const PREFETCH_PLAYBACK_RESTART_MS = 250;
const BEHIND_FACTOR = 2;
const BEHIND_FACTOR_PLAYING = 8;
const LOD_BIAS = 0.5;
const URL_SYNC_MS = 300;
const SEEK_DISTANCE = 4;
const COARSE_LOOP_RANK = 5e5;

const $ = (id) => document.getElementById(id);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const SESSION_MOVES = {
  none: { open: 'opening' },
  opening: { open: 'opening', opened: 'open', failed: 'failed' },
  open: { open: 'opening' },
  failed: { open: 'opening' },
};

class Viewer {
  canvas = $('gl-canvas');
  renderer;
  store = null;
  products = [];
  productIndex = 0;
  bandChoice = 0;
  colormap = 0;
  bands = [];
  dtype = 'uint16';
  t = 0;
  camera = { cx: 0, cy: 0, scale: 1 };
  lodOverride = null;
  probe = null;
  hooks = {};
  embedded = false;
  inspectorUi = true;
  extraQuery = '';
  paintedT = -1;
  pinnedStore = null;

  #formatTime = (t) => String(t);
  #direction = 1;
  #contrast = new ContrastController();
  #dirty = true;
  #shown = null;
  #inspectRequest = 0;
  #loading = false;
  #keptKey = null;
  #frameStats = { painted: 0, fallback: 0, kept: 0 };
  #view = { lod: 0, cells: new Set() };
  #rafId = 0;
  #prefetchTimer = 0;
  #prefetchStartedAt = -Infinity;
  #cameraMovedAt = -Infinity;
  #prefetchAbort = null;
  #session = new Machine('viewer session', SESSION_MOVES, 'none');
  #frameOutcome = 'none';
  #settledWaiters = [];
  #published = { store: null, frame: null, shownT: null, level: null, playback: null, exporting: null, error: null };
  #notices = new NoticeOverlay();
  #painted = [];
  #firstFrameUnavailable = null;
  #storeGeneration = 0;
  #openController = null;
  #tickElements = [];
  #waves = new WaveLoader();
  #progressBar = new ProgressBar();
  #pumps = new TimelinePumps();
  #exportHold = null;
  #chartSession = new ChartSession();
  #urlTimer = 0;
  #viewTiming = null;
  #seekPending = false;
  #roundTripMs = 0;
  #perfOverlay = new PerfOverlay();
  #gapOverlay = new GapOverlay();
  #storeSummary = '';
  #paintMs = null;
  #gpu;

  constructor() {
    this.#gpu = new GpuPool(this.canvas, {
      evictionScore: (meta) => this.#chunkScore(meta),
      isPaced: () => this.#pumps.framesInSequence(performance.now() - this.#cameraMovedAt),
      frameMs: () => this.#pumps.frameMs,
      onWindowFilled: (view, store, t) => this.#waves.refillUnretainedCell(this, view, store, t, this.#waveHooks()),
    });
    this.#gpu.bindContext(() => ({
      view: this.#view,
      store: this.store,
      t: this.t,
      direction: this.#direction,
      behindFactor: this.#behindFactor,
      playing: this.#playing,
    }));
    this.renderer = this.#gpu.renderer;
    this.#resizeCanvas();
    new ResizeObserver(() => {
      const refit = Boolean(this.store) && this.#atFit();
      this.#resizeCanvas();
      if (refit) {
        this.fit();
        return;
      }
      this.#beginView('camera');
      this.#dirty = true;
      this.requestRender();
    }).observe(this.canvas.parentElement);
    bindLayoutChrome(this, {
      getViewQuery: () => this.#viewQuery(),
      inspect: (x, y) => this.#inspect(x, y),
      cameraChanged: () => {
        this.#beginView('camera');
        this.#dirty = true;
        this.requestRender();
        this.#scheduleUrlSync();
      },
    });
    this.#pumps.updateSpeedUi();
    this.#chartSession.bind(this);
    this.#publishStatus();
  }

  async loadStore(url, options = {}) {
    this.#session.send('open');
    const generation = ++this.#storeGeneration;
    this.#endSession();
    let store = options.store ?? null;
    if (generation !== this.#storeGeneration) {
      if (store !== this.store) store?.close();
      return null;
    }
    const opening = new AbortController();
    this.#openController = opening;
    this.#setProgress(0.02);
    this.#hideError();
    if (generation !== this.#storeGeneration) {
      if (store !== this.store) store?.close();
      return null;
    }
    const started = performance.now();

    try {
      store ??= await openStore(url, {
        fetch: options.fetch,
        signal: opening.signal,
        maxCacheBytes: options.maxCacheBytes,
        totalBytes: options.totalBytes,
        workers: options.workers,
        retainHistoryRoot: Boolean(options.history || options.overviewHistory),
      });
      checkUniformChunks(store);
    } catch (error) {
      if (store !== null && store !== options.store && store !== this.store) store.close();
      if (generation !== this.#storeGeneration) return null;
      await this.#failOpen(error, url, generation);
      throw error;
    }
    if (generation !== this.#storeGeneration) {
      if (store !== this.store) store.close();
      return null;
    }
    let startT = null;
    if (options.startTime) {
      try {
        startT = await options.startTime(store, { signal: opening.signal });
      } catch (error) {
        if (generation !== this.#storeGeneration) {
          if (store !== this.store) store.close();
          return null;
        }
        console.warn(`start time for ${redactUrl(url)} not found, starting at the first timestep:`, redactText(error?.message ?? error));
      }
      if (generation !== this.#storeGeneration) {
        if (store !== this.store) store.close();
        return null;
      }
    }
    const openMs = performance.now() - started;
    this.#roundTripMs = Math.max(openMs, takeEarlyRootMs() ?? 0);

    try {
      this.#initializeStore(store, options, startT);
    } catch (error) {
      if (this.store === store) this.#endSession();
      else store.close();
      await this.#failOpen(error, url, generation);
      throw error;
    }
    this.#session.send('opened');
    this.#frameOutcome = 'loading';
    this.#updatePlayUi();
    if (generation !== this.#storeGeneration) return null;
    this.#hook('ready');
    if (generation !== this.#storeGeneration) return null;

    const firstFrame = new Promise((resolve) => {
      this.#painted.push(() => resolve(true));
      this.#firstFrameUnavailable = () => resolve(false);
    });
    this.#beginView('open');
    this.renderNow();
    const painted = await firstFrame;
    if (generation !== this.#storeGeneration) return null;
    this.#firstFrameUnavailable = null;
    if (painted) this.#setProgress(1);
    this.syncUrl();
    const { startedAt, coarseAt } = this.#viewTiming;
    return {
      openMs,
      firstPaintMs: painted ? performance.now() - started : null,
      coarseMs: coarseAt === null ? null : coarseAt - started,
      coarseAfterMetadataMs: coarseAt === null ? null : coarseAt - startedAt,
    };
  }

  async #failOpen(error, url, generation) {
    const failure = await explainOpenError(error, { url });
    if (generation !== this.#storeGeneration) return;
    this.#session.send('failed');
    this.#setProgress(0);
    this.reportStoreOpenError(failure);
  }

  #initializeStore(store, options, startT) {
    this.#gpu.configureStore(store);
    this.store = store;
    this.#chartSession.configure(store, options);
    store.evictionScore = (entry) => this.#storeScore(entry);
    this.bands = normalizeBands(store.attrs.bands);
    this.dtype = store.dtype;
    this.#pumps.createForStore(this, this.#pumpHooks());
    this.#seekPending = false;
    this.#clearScrub();
    this.#contrast.resetForStore();
    this.#gapOverlay.reset();
    this.#gapOverlay.draw(this, () => this.#shown);
    this.products = resolveProducts(this.bands);
    this.productIndex = defaultProductIndex(this.products);
    this.bandChoice = 0;
    this.colormap = 0;
    this.t = 0;
    this.paintedT = -1;
    this.#shown = null;
    this.#loading = false;
    this.#keptKey = null;
    this.#frameStats = { painted: 0, fallback: 0, kept: 0 };
    this.#direction = 1;
    this.lodOverride = options.lod ?? null;
    this.#formatTime = makeTimeFormatter(store.times);
    this.#dirty = true;
    const bandNames = this.bands.map((band) => band.name);
    const view = decodeInitialView(options.viewSearch, store, this.products, bandNames);
    if (view.t !== undefined) this.t = view.t;
    else if (startT !== null) this.t = startT;
    if (view.productId !== undefined) this.productIndex = this.products.findIndex((p) => p.id === view.productId);
    if (view.bandName !== undefined) this.bandChoice = bandNames.indexOf(view.bandName);
    if (view.colormap !== undefined) this.colormap = view.colormap;
    if (view.range !== undefined && this.#contrast.usesLinearRange(this)) this.#contrast.setManualRange(view.range);
    if (options.camera) this.camera = { ...options.camera };
    else if (view.zoom !== undefined || view.center !== undefined) {
      this.camera = restoreInitialCamera(store, this.fitScale, view);
    } else this.fit();
    buildProductsDom(this, this.#contrast);
    this.#tickElements = buildTimelineDom(store, this.#formatTime);
    this.#updateTimeUi();
    this.#updateFrameDate([]);
    this.#updateMeta();
    this.#updateSidebar(null);
    this.closeInspector();
    $('click-hint').classList.remove('hidden');
    this.#gapOverlay.updateToggle(this.store);
  }

  #endSession() {
    const controllers = [
      this.#openController,
      ...this.#pumps.detach(),
      ...this.#waves.detach(),
      this.#prefetchAbort,
      this.#chartSession.detach(),
      this.#contrast.detach(),
    ];
    this.#openController = null;
    this.#prefetchAbort = null;
    const store = this.store;
    this.store = null;
    this.#frameOutcome = 'none';
    ++this.#inspectRequest;
    this.#pumps.playback?.pause();
    this.#clearScrub();
    this.#abortBackground();
    cancelAnimationFrame(this.#rafId);
    this.#rafId = 0;
    clearTimeout(this.#urlTimer);
    this.#urlTimer = 0;
    this.#exportHold = null;
    this.#seekPending = false;
    this.#view = { lod: 0, cells: new Set() };
    this.#shown = null;
    this.paintedT = -1;
    this.#loading = false;
    this.#keptKey = null;
    this.#viewTiming = null;
    this.#firstFrameUnavailable = null;
    for (const resolve of this.#painted.splice(0)) resolve();
    this.#updateSidebar(null);
    this.closeInspector();
    this.#updatePlayUi();
    this.#updateFrameDate([]);
    this.#updateTimeUi();
    for (const controller of controllers) controller?.abort();
    if (store !== this.store) store?.close();
  }

  #beginView(kind) {
    this.#invalidateContrast();
    this.#viewTiming = { kind, startedAt: performance.now(), coarseAt: null, fullAt: null };
    if (kind === 'camera') {
      this.#cameraMovedAt = performance.now();
      this.#pumps.stopBufferPumps();
      this.#dropSpeculativeFetches();
      this.#hook('view');
    }
  }

  get viewTiming() {
    const timing = this.#viewTiming;
    if (!timing) return null;
    return {
      kind: timing.kind,
      coarseMs: timing.coarseAt === null ? null : timing.coarseAt - timing.startedAt,
      fullMs: timing.fullAt === null ? null : timing.fullAt - timing.startedAt,
    };
  }

  fit() {
    if (this.store === null) return;
    const level = this.store.levels[0];
    const { width, height } = this.canvas;
    const scale = Math.min(width / level.width, height / level.height) * 0.94;
    this.camera = { cx: level.width / 2, cy: level.height / 2, scale };
    this.#beginView('camera');
    this.#dirty = true;
    this.requestRender();
    this.#scheduleUrlSync();
  }

  get zoom() {
    return Number((this.camera.scale / (window.devicePixelRatio || 1)).toPrecision(3));
  }

  get fitted() {
    return Boolean(this.store) && this.#atFit();
  }

  setView({ zoom, center } = {}) {
    if (!this.store) return;
    this.camera = clampCamera(this.store, this.fitScale, this.camera, { zoom, center });
    this.#beginView('camera');
    this.#dirty = true;
    this.requestRender();
    this.#scheduleUrlSync();
  }

  get fitScale() {
    const level = this.store.levels[0];
    return Math.min(this.canvas.width / level.width, this.canvas.height / level.height) * 0.94;
  }

  #atFit() {
    const level = this.store.levels[0];
    const { cx, cy, scale } = this.camera;
    return Math.abs(scale / this.fitScale - 1) < 0.01 && Math.abs(cx - level.width / 2) < 1 && Math.abs(cy - level.height / 2) < 1;
  }

  goToTime(t, { playing = false, direction = null } = {}) {
    const { store } = this;
    if (!store) return;
    if (!playing) {
      const generation = this.#storeGeneration;
      this.#pumps.playback?.pause();
      if (generation !== this.#storeGeneration) return;
    }
    const next = clamp(t, 0, store.times.length - 1);
    if (next === this.t) return;
    if (!playing) {
      this.#beginView('time');
      this.#chartSession.interruptIndexed();
      this.#pumps.noteScrubStep(Math.abs(next - this.t), () => this.endScrub());
      if (Math.abs(next - this.t) > SEEK_DISTANCE && !this.#pumps.scrubMemo?.sampled) {
        this.#pumps.stopBufferPumps({ handoff: true });
        this.#dropSpeculativeFetches({ coarseLoop: true });
      }
    }
    this.#direction = direction ?? (next > this.t ? 1 : -1);
    this.t = next;
    this.#emit({ type: 'input', t: next });
    this.#hook('time', { t: next });
    this.#updateTimeUi();
    if (playing) this.renderNow();
    else {
      this.requestRender();
      this.#scheduleUrlSync();
    }
  }

  #clearScrub() {
    return this.#pumps.clearScrub(this.#rafId !== 0);
  }

  endScrub() {
    if (this.#clearScrub()) this.requestRender();
  }

  #dropSpeculativeFetches({ coarseLoop = false } = {}) {
    this.#seekPending = true;
    this.#gpu.cancelQueuedTask();
    clearTimeout(this.#prefetchTimer);
    this.#prefetchTimer = 0;
    this.#prefetchAbort?.abort();
    if (coarseLoop) this.#waves.abortCoarseLoop();
  }

  #storeQuery() {
    return this.pinnedStore ? `store=${encodeURIComponent(redactUrl(this.pinnedStore))}` : '';
  }

  #viewQuery() {
    const store = this.#storeQuery();
    if (!this.store) return store;
    const view = encodeViewerState(this, {
      atFit: this.#atFit(),
      usesLinearRange: this.#contrast.usesLinearRange(this),
    });
    return [store, view].filter(Boolean).join('&');
  }

  #shareQuery() {
    if (!this.store || this.pinnedStore) return this.#viewQuery();
    const store = `store=${encodeURIComponent(redactUrl(this.store.url))}`;
    return [store, this.#viewQuery()].filter(Boolean).join('&');
  }

  get shareUrl() {
    if (!this.store) return null;
    const url = new URL(location.href);
    url.search = this.#shareQuery();
    url.hash = '';
    return url.href;
  }

  syncUrl() {
    clearTimeout(this.#urlTimer);
    this.#urlTimer = 0;
    if (!this.store || this.#playing) return;
    history.replaceState(null, '', composeQuery(this.#viewQuery(), this.extraQuery));
  }

  resetUrl() {
    history.replaceState(null, '', composeQuery(this.#storeQuery(), this.extraQuery));
  }

  #scheduleUrlSync() {
    if (this.#urlTimer) return;
    this.#urlTimer = setTimeout(() => this.syncUrl(), URL_SYNC_MS);
  }

  get speed() {
    return this.#pumps.speed;
  }

  timeLabel(t) {
    return this.#formatTime(t);
  }

  #exportContext() {
    return {
      contrast: this.#contrast,
      poolBudgetBytes: POOL_BUDGET_BYTES,
      getGeneration: () => this.#storeGeneration,
      getSessionSignal: () => this.#openController?.signal,
      contrastKey: () => this.#contrastKey(this.#targetLod(), this.t),
      normalLod: () => this.#normalLod(),
      lodForScale: (scale) => this.#lodForScale(scale),
      visibleCells: (lod) => this.#visibleCells(lod),
      nodata: () => this.#nodata,
      maskRead: (lod, row, col, t, signal) => this.#maskRead(lod, row, col, t, signal),
      slotsFor: (lod, row, col, t, renderer) => this.#gpu.slotsFor(this.store, lod, row, col, t, renderer),
      drawCell: (lod, row, col, slots, renderer) => this.#gpu.drawCell(this.store, lod, row, col, slots, renderer),
      acquireExportHold: (hold) => {
        this.#exportHold = hold;
        clearTimeout(this.#prefetchTimer);
        this.#prefetchTimer = 0;
        this.#prefetchAbort?.abort();
        this.#waves.abortCoarseLoop();
        this.#publishStatus();
      },
      releaseExportHold: (hold) => {
        if (this.#exportHold !== hold) return;
        this.#exportHold = null;
        this.#publishStatus();
        this.#schedulePrefetch();
      },
    };
  }

  prepareExportSession(options = {}) {
    return prepareViewerExportSession(this, this.#exportContext(), options);
  }

  createExportSession(options = {}) {
    return createViewerExportSession(this, this.#exportContext(), options);
  }

  get playback() {
    return this.#pumps.playback;
  }

  play() {
    if (this.#session.state === 'open') return this.#pumps.playback?.play();
  }

  pause() {
    this.#pumps.playback?.pause();
  }

  togglePlay() {
    if (this.#session.state === 'open') return this.#pumps.playback?.toggle();
  }

  setSpeed(stepsPerSecond) {
    this.#pumps.setSpeed(this, stepsPerSecond, {
      requestRender: () => this.requestRender(),
      hookStatus: () => this.#hook('status'),
    });
  }

  isTimestepReady(t) {
    if (this.store === null) return false;
    return this.#frameReady(this.#targetLod(), t);
  }

  setProduct(index) {
    if (!this.products[index]?.available) return;
    this.#invalidateContrast();
    this.productIndex = index;
    this.#contrast.clearRanges();
    updateProductDom(this, this.#contrast);
    this.#chartSession.onProductChanged(this, this.#chartHooks());
    this.#dirty = true;
    this.requestRender();
    this.#scheduleUrlSync();
    this.#hook('status');
  }

  setColormap(index) {
    if (!isValidColormap(index)) return;
    this.colormap = index;
    $('colormap-select').value = String(index);
    this.#updateStretchUi();
    this.#dirty = true;
    this.requestRender();
    this.#scheduleUrlSync();
    this.#hook('status');
  }

  setBandChoice(index) {
    this.#invalidateContrast();
    this.bandChoice = index;
    $('band-select').value = String(index);
    this.#contrast.clearLinearRange();
    this.#updateStretchUi();
    this.#renderChart();
    this.#dirty = true;
    this.requestRender();
    this.#scheduleUrlSync();
    this.#hook('status');
  }

  requestRender() {
    if (this.#rafId) return;
    this.#rafId = requestAnimationFrame(() => {
      this.#rafId = 0;
      this.renderNow();
    });
  }

  whenPainted() {
    return new Promise((resolve) => this.#painted.push(resolve));
  }

  get status() {
    const shown = this.#shown;
    const notice = this.#notices.current;
    return {
      store: this.#session.state,
      frame: this.#currentFrame(),
      playback: this.#playbackPhase(),
      exporting: this.#exportHold !== null,
      t: this.t,
      shownT: shown === null ? null : shown.t,
      level: shown === null ? null : shown.lod,
      error: notice === null ? null : { code: notice.code, toast: notice.toast },
    };
  }

  whenSettled({ signal } = {}) {
    if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
    if (this.#settled()) return Promise.resolve(this.status);
    return new Promise((resolve, reject) => {
      const finish = (status) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(status);
      };
      const onAbort = () => {
        const index = this.#settledWaiters.indexOf(finish);
        if (index >= 0) this.#settledWaiters.splice(index, 1);
        reject(new DOMException('Aborted', 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#settledWaiters.push(finish);
    });
  }

  #currentFrame() {
    if (this.#session.state === 'open' && this.#contrast.unavailable) return 'unavailable';
    return (this.#rafId !== 0 || this.#contrast.hasJob) && this.#session.state === 'open' ? 'loading' : this.#frameOutcome;
  }

  #settled() {
    if (this.#session.state === 'opening') return false;
    const frame = this.#currentFrame();
    return frame === 'settled' || frame === 'unavailable' || frame === 'none';
  }

  #playbackPhase() {
    return this.store ? this.#pumps.phase : 'paused';
  }

  #publishStatus() {
    const published = this.#published;
    const store = this.#session.state;
    const frame = this.#frameOutcome;
    const shownT = this.#shown?.t ?? null;
    const level = this.#shown?.lod ?? null;
    const playback = this.#playbackPhase();
    const exporting = this.#exportHold !== null;
    const notice = this.#notices.current;
    const error = notice === null ? null : notice.code;
    const attributesChanged = store !== published.store || frame !== published.frame || playback !== published.playback;
    if (attributesChanged) {
      const { dataset } = document.documentElement;
      if (store !== published.store) dataset.store = store;
      if (frame !== published.frame) dataset.frame = frame;
      if (playback !== published.playback) dataset.playback = playback;
      published.store = store;
      published.frame = frame;
      published.playback = playback;
    }
    if (attributesChanged || shownT !== published.shownT || level !== published.level || exporting !== published.exporting || error !== published.error) {
      published.shownT = shownT;
      published.level = level;
      published.exporting = exporting;
      published.error = error;
      this.#hook('status');
    }
    if (this.#settledWaiters.length > 0 && this.#settled()) {
      const status = this.status;
      for (const resolve of this.#settledWaiters.splice(0)) resolve(status);
    }
  }

  renderNow() {
    return this.#render({ force: true });
  }

  #render({ force }) {
    if (this.#rafId) {
      cancelAnimationFrame(this.#rafId);
      this.#rafId = 0;
    }
    if (!this.store) return { complete: false, ms: 0, lod: 0, cells: 0 };
    const started = performance.now();
    const { store, t } = this;
    const lod = this.#targetLod();
    const scrub = this.#playing ? null : this.#pumps.scrubMemo;
    const sampled = scrub?.sampled && scrub.lod === lod;
    if (scrub && (!scrub.sampled || sampled)) this.#pumps.loadAheadOfScrub(this, this.#pumpHooks());
    this.#pumps.updateResHint();
    const cells = this.#visibleCells(lod);
    this.#view = { lod, cells: new Set(cells.map(([row, col]) => `${row}/${col}`)) };
    if (cells.length > this.renderer.slots) {
      const generation = this.#storeGeneration;
      const timing = this.#viewTiming;
      this.#pumps.playback?.pause();
      if (generation !== this.#storeGeneration || timing !== this.#viewTiming) {
        return { complete: false, ms: performance.now() - started, lod, cells: cells.length };
      }
      this.#abortBackground();
      cancelAnimationFrame(this.#rafId);
      this.#rafId = 0;
      this.#frameOutcome = 'unavailable';
      this.#setLoading(false);
      this.#setProgress(0);
      this.#updateFrameDate([]);
      this.#firstFrameUnavailable?.();
      if (this.#notices.current?.code === 'gpu_capacity') this.#publishStatus();
      else {
        this.#showError(
          'View exceeds GPU capacity',
          `This view needs ${cells.length} GPU chunk slots, but this device can hold ${this.renderer.slots}. Zoom in to show fewer chunks or use a store with a coarser pyramid level.`,
          { toast: true, code: 'gpu_capacity' },
        );
      }
      return { complete: false, ms: performance.now() - started, lod, cells: cells.length };
    }
    const missing = cells.filter(([row, col]) => !this.#cellReady(lod, row, col, t));
    const capacityUnavailable = this.#waves.isCapacityUnavailable(missing.length, this.#viewTiming);
    let choice = chooseFrame({
      targetLod: lod,
      finestLod: this.#pumps.scrubCoarser ? this.#pumps.scrubMemo.baseLod : lod,
      coarsestLod: store.levels.length - 1,
      t,
      isReady: (frameLod, frameT) => (frameLod === lod && frameT === t ? missing.length === 0 : this.#frameReady(frameLod, frameT)),
      previous: this.#shown,
    });
    if (sampled && choice?.kind !== 'target') {
      const step = scrubPreviewDate(t, this.#direction);
      const previousDistance = choice ? Math.abs(choice.t - t) : Infinity;
      if (step < store.times.length && Math.abs(step - t) < previousDistance && this.#frameReady(lod, step)) {
        choice = { lod, t: step, kind: 'fallback' };
      }
    }

    const shown = this.#shown;
    const same = choice !== null && shown !== null && shown.lod === choice.lod && shown.t === choice.t;
    const painted = choice !== null && !capacityUnavailable && (force || this.#dirty || !same) && this.#paintFrame(choice, lod);
    const showing = choice !== null && (painted || (same && !this.#dirty)) && choice.kind === 'target';
    const timing = this.#viewTiming;
    if (timing && (painted || (same && !this.#dirty)) && !this.#contrast.hasJob && choice.t === t) {
      const now = performance.now();
      timing.coarseAt ??= now;
      if (choice.kind === 'target') timing.fullAt ??= now;
    }
    if (choice === null) this.#noteKept(lod, t);
    else this.#keptKey = null;
    const contrastUnavailable = this.#contrast.unavailable;
    this.#setLoading(!showing && !contrastUnavailable && !capacityUnavailable);

    if (showing) {
      this.#waves.abort();
      this.#setProgress(1);
      this.#gpu.schedule();
      if (!sampled) this.#schedulePrefetch();
    } else if (missing.length === 0) {
      if (!this.#contrast.hasJob) this.requestRender();
    } else if (!sampled) {
      const waveHooks = this.#waveHooks();
      this.#waves.requestCells(this, lod, missing, t, waveHooks);
      if (this.store !== store || this.#viewTiming !== timing || this.t !== t) {
        return { complete: false, ms: performance.now() - started, lod, cells: cells.length };
      }
      if (this.#waves.stopUnadmittedView(this, this.#view, store, t, waveHooks)) {
        return { complete: false, ms: performance.now() - started, lod, cells: cells.length };
      }
      this.#gpu.schedule();
      if (this.#waves.allMissingFailed(missing)) this.#schedulePrefetch();
      if (this.#firstFrameUnavailable !== null && this.#waves.failedForGood(missing, this.#viewTiming)) {
        this.#firstFrameUnavailable();
      }
    }
    if (this.#pumps.hasRetiringPumps) this.#pumps.abortRetiringPumps();
    const sharp = showing && (!this.#pumps.scrubCoarser || choice.lod <= this.#pumps.scrubMemo.baseLod);
    const failedForGood = !showing && this.#waves.failedForWave(lod, t, missing, this.#viewTiming);
    this.#frameOutcome = contrastUnavailable || capacityUnavailable
      ? 'unavailable'
      : frameOutcome(true, showing, sharp, missing.length, failedForGood);
    this.#updateFrameDate(missing);
    if (this.#gapOverlay.visible) this.#gapOverlay.draw(this, () => this.#shown);
    const ms = performance.now() - started;
    if (showing) {
      this.#paintMs = painted ? ms : this.#paintMs;
      for (const resolve of this.#painted.splice(0)) resolve();
    }
    if (showing && this.#notices.current?.toast) this.#hideError();
    else this.#publishStatus();
    return { complete: showing, ms, lod, cells: cells.length };
  }

  #paintFrame({ lod, t, kind }, targetLod) {
    const { renderer, canvas } = this;
    const started = performance.now();
    const cells = this.#visibleCells(lod);
    renderer.newFrame();
    const uploadBefore = renderer.stats.uploadMs;
    const drawable = [];
    for (const [row, col] of cells) {
      const slots = this.#gpu.slotsFor(this.store, lod, row, col, t);
      if (!slots) return false;
      drawable.push({ row, col, slots });
    }
    const sharp = kind === 'target' && (!this.#pumps.scrubCoarser || lod <= this.#pumps.scrubMemo.baseLod);
    const contrastKey = this.#contrastKey(lod, t);
    if (sharp && this.paintedT < 0 && this.#shown && hasExtraOverview(this.store.levels)) {
      this.#contrast.resetProvisionalSharp(contrastKey);
    }
    if (!this.#measureContrast(lod, cells, t, contrastKey)) return false;
    renderer.beginPaint(
      {
        width: canvas.width,
        height: canvas.height,
        ...this.camera,
        ...this.#contrast.productUniforms(this),
        stretchLo: this.#contrast.stretchLo ?? 0,
        nodata: this.#nodata,
      },
      { clear: true },
    );
    for (const { row, col, slots } of drawable) this.#gpu.drawCell(this.store, lod, row, col, slots);
    this.#shown = { lod, t, cells: new Set(cells.map(([row, col]) => `${row}/${col}`)), kind };
    this.#dirty = false;
    if (sharp) this.paintedT = t;
    this.#frameStats.painted++;
    if (lod > targetLod) this.#frameStats.fallback++;
    const ms = performance.now() - started;
    const uploadMs = renderer.stats.uploadMs - uploadBefore;
    this.#emit({
      type: 'paint',
      t,
      lod,
      targetLod,
      kind,
      complete: kind === 'target',
      partial: false,
      covered: true,
      fallback: lod > targetLod,
      cells: cells.length,
      ready: cells.length,
      uploadMs,
      renderMs: ms - uploadMs,
    });
    return true;
  }

  #noteKept(lod, t) {
    const key = `${lod}/${t}/${this.camera.cx}/${this.camera.cy}/${this.camera.scale}`;
    if (this.#keptKey === key) return;
    this.#keptKey = key;
    this.#frameStats.kept++;
    this.#emit({ type: 'kept', t, targetLod: lod });
  }

  get frameStats() {
    return { ...this.#frameStats };
  }

  get shownFrame() {
    return this.#shown ? { lod: this.#shown.lod, t: this.#shown.t, kind: this.#shown.kind } : null;
  }

  #cellReady(lod, row, col, t) {
    return this.#gpu.cellReady(this.store, lod, row, col, t);
  }

  #frameReady(lod, t) {
    return this.#visibleCells(lod).every(([row, col]) => this.#cellReady(lod, row, col, t));
  }

  #setLoading(loading) {
    if (loading === this.#loading) return;
    this.#loading = loading;
    this.#updateTimeUi();
  }

  prefetchNow({ movie = this.#playing } = {}) {
    if (this.store === null) return Promise.resolve(null);
    clearTimeout(this.#prefetchTimer);
    this.#prefetchTimer = 0;
    this.#prefetchStartedAt = performance.now();
    const previous = this.#prefetchAbort;
    const abort = new AbortController();
    this.#prefetchAbort = abort;
    const lod = movie ? this.#targetLod({ asPlaying: true }) : this.#view.lod;
    const cells = movie ? this.#visibleCells(lod) : [...this.#view.cells].map((k) => k.split('/').map(Number));
    const seek = !movie && this.#seekPending;
    if (!movie) this.#seekPending = false;
    let maxSteps;
    if (movie) {
      maxSteps = this.#pumps.playbackCapacity(this, lod, this.#pumpHooks()) + 1 + BUFFER_BATCH;
      if (this.#pumps.playback?.linkLimited) {
        maxSteps = Math.min(maxSteps, Math.ceil(LINK_PREFETCH_SECONDS * this.#pumps.playback.effectiveStepsPerSecond) + 1);
      }
    }
    const job = this.store
      .prefetch({
        lod,
        cells,
        t: this.t,
        direction: this.#direction,
        behindFactor: movie ? BEHIND_FACTOR_PLAYING : BEHIND_FACTOR,
        loop: movie,
        playing: movie,
        maxSteps,
        masks: this.store.hasMask,
        seek,
        signal: abort.signal,
        onChunk: (chunkLod, row, col, t) => {
          this.#gpu.schedule();
          this.#prefetchMask(chunkLod, row, col, t, abort.signal);
          this.#recheckFrame();
        },
      })
      .then((result) => {
        for (const { key, error } of result.errors) console.error(`prefetch failed for chunk ${key}:`, redactText(error));
        return result;
      });
    previous?.abort();
    return job;
  }

  #recheckFrame() {
    if (this.#loading) this.requestRender();
  }

  #prefetchMask(lod, row, col, t, signal) {
    if (!this.store.hasMask) return;
    this.store.getMask(lod, row, col, t, { signal }).then(
      () => this.#gpu.schedule(),
      (error) => {
        if (error.name !== 'AbortError') console.error(`prefetch failed for the mask of chunk ${chunkKey(lod, row, col, t)}:`, redactText(error));
      },
    );
  }

  #loadTimestep(lod, t, signal) {
    return Promise.all(
      this.#visibleCells(lod).map(([row, col]) =>
        Promise.all([this.store.ensureRaw(lod, row, col, t, { signal }), this.#maskRead(lod, row, col, t, signal)]),
      ),
    );
  }

  #emit(event) {
    this.probe?.({ at: performance.now(), ...event });
  }

  #hook(name, payload) {
    try {
      this.hooks[name]?.(payload);
    } catch (error) {
      console.error(`embed hook "${name}" failed:`, redactText(error));
    }
  }

  #abortBackground() {
    this.#pumps.stopBufferPumps();
    this.#waves.abortCoarseLoop();
    this.#waves.abort();
    this.#gpu.cancel();
    clearTimeout(this.#prefetchTimer);
    this.#prefetchTimer = 0;
    this.#prefetchAbort?.abort();
    this.#prefetchAbort = null;
  }

  #resizeCanvas() {
    const dpr = window.devicePixelRatio || 1;
    const rect = this.canvas.parentElement.getBoundingClientRect();
    this.canvas.width = Math.max(1, Math.round(rect.width * dpr));
    this.canvas.height = Math.max(1, Math.round(rect.height * dpr));
  }

  #lodForScale(scale) {
    return clamp(Math.floor(Math.log2(1 / scale) + LOD_BIAS + 1e-9), 0, this.store.levels.length - 1);
  }

  #normalLod() {
    const maxLod = this.store.levels.length - 1;
    let lod = this.#lodForScale(this.camera.scale);
    while (lod < maxLod && this.#visibleCells(lod).length > this.#gpu.maxVisibleCells) lod++;
    return lod;
  }

  #targetLod({ asPlaying = this.#playing } = {}) {
    if (this.lodOverride !== null) return this.lodOverride;
    const baseLod = this.#normalLod();
    const deepestLod = Math.max(baseLod, this.#lodForScale(this.camera.scale / 4));
    return this.#pumps.targetLod(this, { asPlaying, baseLod, deepestLod }, this.#pumpHooks());
  }

  get movieInfo() {
    return { ...this.#pumps.movie, playing: this.#playing };
  }

  #visibleCells(lod) {
    const level = this.store.levels[lod];
    const { cx, cy, scale } = this.camera;
    const factor = 2 ** lod;
    const x0 = (cx - this.canvas.width / 2 / scale) / factor;
    const x1 = (cx + this.canvas.width / 2 / scale) / factor;
    const y0 = (cy - this.canvas.height / 2 / scale) / factor;
    const y1 = (cy + this.canvas.height / 2 / scale) / factor;
    if (x1 < 0 || y1 < 0 || x0 >= level.width || y0 >= level.height) return [];
    const colMin = Math.max(0, Math.floor(x0 / level.chunkWidth));
    const colMax = Math.min(level.gridCols - 1, Math.floor(x1 / level.chunkWidth));
    const rowMin = Math.max(0, Math.floor(y0 / level.chunkHeight));
    const rowMax = Math.min(level.gridRows - 1, Math.floor(y1 / level.chunkHeight));
    const cells = [];
    for (let row = rowMin; row <= rowMax; row++) for (let col = colMin; col <= colMax; col++) cells.push([row, col]);
    return cells;
  }

  #maskRead(lod, row, col, t, signal, background = false) {
    return this.store.hasMask ? this.store.getMask(lod, row, col, t, { signal, background }) : null;
  }

  #cacheUnavailable(view, store, wave, cells, t) {
    const timing = this.#viewTiming;
    const current = () => this.store === store && this.#view === view && this.#waves.current === wave && this.t === t &&
      this.#viewTiming === timing && this.#rafId === 0;
    if (!current()) return;
    const outgoing = [wave.controller, ...this.#pumps.takeBufferPumps()];
    this.#contrast.cancel();
    wave.capacityView = timing;
    this.#frameOutcome = 'unavailable';
    this.#dirty = true;
    this.#setLoading(false);
    this.#setProgress(0);
    this.#updateFrameDate(cells.map(({ row, col }) => [row, col]));
    this.#firstFrameUnavailable?.();
    const status = { ...this.status, error: { code: 'cache_capacity', toast: true } };
    for (const resolve of this.#settledWaiters.splice(0)) resolve(status);
    queueMicrotask(() => { for (const controller of outgoing) controller.abort(); });
    const title = 'View cannot be held in memory';
    const message = 'Increase the viewer cache budget, zoom in, or use a store with smaller chunks, then reopen it.';
    this.#notices.publish(title, message, { toast: true, code: 'cache_capacity' }, () => this.#publishStatus());
    if (current()) this.#hook('error', { code: 'cache_capacity', title, message });
  }

  #chunkScore(meta) {
    const cell = `${meta.row}/${meta.col}`;
    const visible = meta.lod === this.#view.lod && this.#view.cells.has(cell);
    const shown = this.#shown;
    const onScreen = shown !== null && meta.lod === shown.lod && shown.cells.has(cell) && meta.t === shown.t;
    const rank = visible || onScreen ? 0 : meta.lod === this.#waves.coarseLoopLod ? COARSE_LOOP_RANK : 1e6;
    const cost = scrubCost(meta.t - this.t, this.#direction, this.#behindFactor, this.#playing ? this.store.times.length : null);
    return rank + cost;
  }

  #storeScore(meta) {
    const hold = this.#exportHold;
    if (hold && meta.lod === hold.lod && hold.cells.has(`${meta.row}/${meta.col}`)) return -1;
    return this.#chunkScore(meta);
  }

  #invalidateContrast() {
    this.#dirty = true;
    this.#contrast.invalidate();
  }

  #contrastKey(lod, t) {
    return this.#contrast.key(this, this.#storeGeneration, lod, t);
  }

  #contrastHooks() {
    return {
      nodata: this.#nodata,
      updateStretchUi: () => this.#updateStretchUi(),
      keyFor: (lod, t) => this.#contrastKey(lod, t),
      onInvalidate: () => {
        this.#dirty = true;
        this.requestRender();
      },
      scheduleUrlSync: () => this.#scheduleUrlSync(),
      onRecovered: () => {
        this.#dirty = true;
        this.requestRender();
      },
      onUnavailableState: () => {
        this.#frameOutcome = 'unavailable';
        this.#dirty = true;
        this.#setLoading(false);
        this.#setProgress(0);
        this.#firstFrameUnavailable?.();
        this.requestRender();
      },
      onUnavailableNotice: () => {
        this.#showError(
          'Display contrast unavailable',
          'Check the store connection and access. Change the view or choose Auto stretch to try again.',
          { toast: true, code: 'contrast_unavailable' },
        );
      },
    };
  }

  #measureContrast(lod, cells, t, key) {
    return this.#contrast.measure(this, lod, cells, t, key, this.#contrastHooks());
  }

  get autoExposure() { return this.#contrast.autoExposure; }

  setAutoExposure(enabled) {
    this.#contrast.applyAutoExposure(enabled, this.#contrastHooks());
    this.#hook('status');
  }

  get stretchRange() { return this.#contrast.stretchRange; }

  setStretch(lo, hi) {
    if (this.#contrast.setStretch(lo, hi, this.#contrastHooks())) this.#hook('status');
  }

  autoStretch() {
    this.#contrast.autoStretch(this.#contrastHooks());
    this.#hook('status');
  }

  #pumpHooks() {
    return {
      targetLod: (opts) => this.#targetLod(opts),
      visibleCells: (lod) => this.#visibleCells(lod),
      frameReady: (lod, t) => this.#frameReady(lod, t),
      direction: () => this.#direction,
      dropSpeculativeFetches: (opts) => this.#dropSpeculativeFetches(opts),
      abortWave: () => this.#waves.abort(),
      loadTimestep: (lod, t, signal) => this.#loadTimestep(lod, t, signal),
      recheckFrame: () => this.#recheckFrame(),
      showError: (title, message, opts) => this.#showError(title, message, opts),
      interruptIndexedChart: () => this.#chartSession.interruptIndexed(),
      requestRender: () => this.requestRender(),
      scheduleUrlSync: () => this.#scheduleUrlSync(),
      publishStatus: () => this.#publishStatus(),
    };
  }

  #waveHooks() {
    return {
      viewTiming: () => this.#viewTiming,
      hasRetiringPumps: () => this.#pumps.hasRetiringPumps,
      emit: (event) => this.#emit(event),
      setProgress: (frac) => this.#setProgress(frac),
      roundTripMs: () => this.#roundTripMs,
      renderUnforced: () => this.#render({ force: false }),
      isPlaying: () => this.#playing,
      maskRead: (lod, row, col, t, signal) => this.#maskRead(lod, row, col, t, signal),
      scheduleGpuFill: () => this.#gpu.schedule(),
      showError: (title, message, opts) => this.#showError(title, message, opts),
      hasQueuedRender: () => this.#rafId !== 0,
      currentView: () => this.#view,
      cellReady: (lod, row, col, t) => this.#cellReady(lod, row, col, t),
      onCacheUnavailable: (view, store, wave, cells, t) => this.#cacheUnavailable(view, store, wave, cells, t),
      isExporting: () => Boolean(this.#exportHold),
      lodForScale: (scale) => this.#lodForScale(scale),
      visibleCells: (lod) => this.#visibleCells(lod),
      direction: () => this.#direction,
      prefetchMask: (lod, row, col, t, signal) => this.#prefetchMask(lod, row, col, t, signal),
      recheckFrame: () => this.#recheckFrame(),
    };
  }

  #schedulePrefetch() {
    if (this.#prefetchTimer || this.#exportHold) return;
    const sinceStart = performance.now() - this.#prefetchStartedAt;
    const wait = this.#playing ? Math.max(PREFETCH_SETTLE_MS, PREFETCH_PLAYBACK_RESTART_MS - sinceStart) : PREFETCH_SETTLE_MS;
    this.#prefetchTimer = setTimeout(() => {
      this.#waves.prefetchCoarseLoop(this, this.#waveHooks());
      this.prefetchNow();
    }, wait);
  }

  get #playing() {
    return this.#pumps.playing;
  }

  get #nodata() {
    return this.store ? nodataToCompare(this.store) : null;
  }

  get #behindFactor() {
    return this.#playing ? BEHIND_FACTOR_PLAYING : BEHIND_FACTOR;
  }

  get inspectorOpen() {
    return $('sidebar').classList.contains('open');
  }

  openInspector() {
    if (isDrawerInspector(this.embedded)) $('sidebar').classList.add('open');
  }

  closeInspector() {
    $('sidebar').classList.remove('open');
  }

  async #inspect(clientX, clientY) {
    if (!this.store) return;
    const request = ++this.#inspectRequest;
    const { store } = this;
    $('click-hint').classList.add('hidden');
    const rect = this.canvas.getBoundingClientRect();
    const px = ((clientX - rect.left) * this.canvas.width) / rect.width;
    const py = ((clientY - rect.top) * this.canvas.height) / rect.height;
    const { cx, cy, scale } = this.camera;
    const worldX = cx + (px - this.canvas.width / 2) / scale;
    const worldY = cy + (py - this.canvas.height / 2) / scale;
    const frame = this.#shown;
    if (!frame) return;
    const lod = frame.lod;
    const level = store.levels[lod];
    const factor = 2 ** lod;
    const x = Math.floor(worldX / factor);
    const y = Math.floor(worldY / factor);
    if (x < 0 || y < 0 || x >= level.width || y >= level.height) {
      this.#chartSession.clear();
      this.#updateSidebar(null);
      this.closeInspector();
      return;
    }
    const row = Math.floor(y / level.chunkHeight);
    const col = Math.floor(x / level.chunkWidth);
    const { t } = frame;
    const cellX = x - col * level.chunkWidth;
    const cellY = y - row * level.chunkHeight;
    let values;
    let mask = null;
    try {
      [[values], mask] = await Promise.all([store.readPixels(lod, row, col, t, [[cellX, cellY]]), this.#maskRead(lod, row, col, t)]);
    } catch (error) {
      if (request === this.#inspectRequest) {
        this.#showError('Chunk load failed', redactText(error?.message ?? error), { toast: true, code: 'chunk_load_failed' });
      }
      return;
    }
    if (request !== this.#inspectRequest) return;
    const observed = await this.#observedAt(lod, row, col, t, cellX, cellY);
    if (request !== this.#inspectRequest) return;
    const maskValue = mask ? mask[cellY * level.chunkWidth + cellX] : null;
    const info = {
      t,
      lod,
      pixel: { x: Math.floor(worldX), y: Math.floor(worldY) },
      observed,
      masked: maskValue === 0,
      ...describePixel(values, this.bands, this.#nodata, maskValue),
    };
    this.#hook('click', { pixel: info.pixel, t, lod, info });
    if (request !== this.#inspectRequest || !this.inspectorUi) return;
    this.#updateSidebar(info);
    this.openInspector();
    this.#chartSession.start(this, { lod, row, col, x: cellX, y: cellY }, this.#chartHooks());
  }

  async #observedAt(lod, row, col, t, x, y) {
    const { store } = this;
    if (!store.hasCoverage) return null;
    try {
      const coverage = await store.getCoverage(lod, row, col, t);
      return coverage ? coverage[y * store.levels[lod].chunkWidth + x] : null;
    } catch (error) {
      console.error(`coverage load failed (lod ${lod}, row ${row}, col ${col}, timestep ${t}):`, redactText(error));
      return null;
    }
  }

  #chartHooks() {
    return {
      isBusy: () => this.#playing || this.#pumps.scrubbing,
      isLoading: () => this.#loading,
      nodata: () => this.#nodata,
      maskRead: (lod, row, col, t, signal, background) => this.#maskRead(lod, row, col, t, signal, background),
      showError: (title, message, options) => this.#showError(title, message, options),
    };
  }

  #renderChart() {
    this.#chartSession.render(this, this.#chartHooks());
  }

  togglePerfOverlay() {
    this.#perfOverlay.toggle(this, () => this.#storeSummary, () => this.#paintMs);
  }

  toggleGaps() {
    this.#gapOverlay.toggle(this, () => this.#shown);
  }

  #updateStretchUi() {
    updateStretchDom(this, this.#contrast);
  }

  #updatePlayUi() {
    this.#pumps.updatePlayUi(this, this.#pumpHooks());
  }

  #updateTimeUi() {
    this.#chartSession.updateMarker(this);
    const track = $('timeline-track');
    track.setAttribute('aria-valuenow', String(this.t));
    track.setAttribute('aria-valuetext', this.#formatTime(this.t));
    this.#tickElements.forEach((tick, i) => {
      tick.classList.toggle('active', i === this.t);
      tick.classList.toggle('loading', i === this.t && this.#loading);
    });
    track.classList.toggle('loading', this.#loading);
  }

  #updateFrameDate(missing) {
    const label = $('time-label');
    const status = $('frame-date-status');
    const shown = this.#shown?.t;
    const date = shown === undefined ? '—' : this.#formatTime(shown);
    if (label.textContent !== date) label.textContent = date;

    let message = '';
    if (this.store !== null && shown !== this.t) {
      const action = this.#frameOutcome === 'unavailable' || this.#waves.failedForGood(missing, this.#viewTiming)
        ? 'Unavailable'
        : this.#pumps.scrubMemo?.sampled && !this.#playing
          ? 'Selected'
          : 'Loading';
      message = `${action} ${this.#formatTime(this.t)}.`;
      if (shown !== undefined) message += ` Showing ${date}.`;
    }
    if (status.textContent !== message) status.textContent = message;
  }

  #updateMeta() {
    const level = this.store.levels[0];
    const name = new URL(this.store.url, location.href).pathname.replace(/\/$/, '').split('/').pop();
    this.#storeSummary = `${name} · ${this.bands.map((band) => band.name).join(' ')} · ${this.store.times.length} steps · ${level.width}×${level.height} · ${this.dtype}`;
    this.#paintMs = null;
  }

  #setProgress(frac) {
    this.#progressBar.set(frac);
  }

  #showError(title, message, options = {}) {
    this.#notices.show(title, message, options, {
      getGeneration: () => this.#storeGeneration,
      hook: (name, payload) => this.#hook(name, payload),
      publishStatus: () => this.#publishStatus(),
    });
  }

  #hideError() {
    this.#notices.hide(() => this.#publishStatus());
  }

  reportStoreOpenError(failure) {
    this.#showError('Could not open store', failure.text, { code: 'store_open_failed' });
  }

  reportNoStore() {
    this.#showError('No store selected', 'Open this page with ?store=<base URL of a chronozarr store>.', {
      code: 'no_store',
      hostMessage: 'the iframe URL needs ?store=<base URL of a chronozarr store>.',
    });
  }

  #updateSidebar(info) {
    updateSidebarDom(this, info, () => this.#renderChart());
  }
}

async function main() {
  const viewer = new Viewer();
  const embed = initPageChrome(viewer);

  const fetchEarly = fetchWithEarlyReads();
  const catalog = embed.embed
    ? []
    : await loadCatalog(fetchEarly).catch((error) => {
        console.warn('catalog.json not usable:', error);
        return [];
      });
  const select = $('catalog-select');
  const openDefault = $('open-default-dataset');
  const catalogEntry = (url) => {
    const directory = storeDirectoryHref(url);
    return catalog.find((entry) => storeDirectoryHref(entry.url) === directory);
  };
  const initialSearch = location.search;
  const open = (url, { viewSearch, store, startTime, pin } = {}) => {
    const entry = catalogEntry(url);
    viewer.pinnedStore = (pin ?? !entry) ? url : null;
    viewer.resetUrl();
    select.value = entry?.url ?? url;
    $('copy-link').disabled = true;
    const optionFor = (value) => [...select.options].find((option) => option.value === value);
    const { history, overviewHistory } = entry ?? {};
    const opening = viewer
      .loadStore(url, { viewSearch, store, startTime, fetch: fetchEarly, history, overviewHistory })
      .then((result) => {
        if (window.chronozarr.ready !== opening) return null;
        $('copy-link').disabled = !viewer.shareUrl;
        if (!entry && catalog.length > 0 && !optionFor(url)) {
          select.add(new Option(redactUrl(url).replace(/^https?:\/\//, ''), url));
          select.value = url;
        }
        return result;
      })
      .catch((error) => {
        if (window.chronozarr.ready !== opening) return null;
        console.error(`loadStore(${redactUrl(url)}) failed:`, redactText(error?.message ?? error));
        if (!entry) optionFor(url)?.remove();
        openDefault.hidden = catalog.length === 0 || catalog[0] === entry;
      });
    return (window.chronozarr.ready = opening);
  };
  const opener = embed.embed
    ? null
    : bindOpenStoreForm(
        { form: $('open-store'), input: $('open-store-url'), status: $('open-store-status'), error: $('open-store-error') },
        {
          open: (url, options) => openStore(url, {
            ...options,
            retainHistoryRoot: Boolean(catalogEntry(url)?.history || catalogEntry(url)?.overviewHistory),
          }),
          load: async ({ url, store }) => {
            if ((await open(url, { store })) === undefined) throw new Error('the viewer could not show the store');
          },
        },
      );
  if (catalog.length > 0) {
    select.replaceChildren(...catalog.map((entry) => new Option(entry.name, entry.url)));
    select.hidden = false;
    select.addEventListener('change', () => {
      opener?.cancel();
      open(select.value, { startTime: latestCoveredTime });
    });
    openDefault.addEventListener('click', () => {
      opener?.cancel();
      open(catalog[0].url, { startTime: latestCoveredTime });
    });
  }

  const requested = new URLSearchParams(location.search).get('store');
  if (requested !== null) {
    try {
      const { url } = parseStoreUrl(requested, location, { trimTrailingSlash: false });
      open(url, { viewSearch: initialSearch, pin: true });
    } catch (error) {
      viewer.reportStoreOpenError(error);
      openDefault.hidden = catalog.length === 0;
      window.chronozarr.ready = Promise.resolve();
    }
  } else if (catalog.length > 0) {
    open(catalog[0].url, { viewSearch: initialSearch, startTime: isBareVisit(initialSearch) ? latestCoveredTime : undefined });
  } else {
    viewer.reportNoStore();
  }
}

main();
