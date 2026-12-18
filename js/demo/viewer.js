// chronozarr viewer: renders a chronozarr store with WebGL2, scrubs through time, switches
// products on the GPU and shows decoded values on click. Opens ?store=<base url>.

import { chunkKey, openStore, scrubCost } from '../chronozarr/decoder.js';
import { HistoryIndexUnavailable, HistorySnapshotMismatch, openHistoryIndex, readOverviewHistory } from '../chronozarr/history-index.js';
import { anySignal, isAbort } from '../chronozarr/http.js';
import { Machine } from '../chronozarr/machine.js';
import { buildSeries, chartRange, gapFilledTimes, seriesPath, seriesSpecs, timeFromX, validAt, windowPixels, xFromTime } from './chart.js';
import { ASSUMED_BANDWIDTH, COARSE_FRAME_BYTES, COARSE_MAX_OVERHEAD, STAGE_LEAD_LATENCY_MAX_MS, STAGE_LEAD_MAX_MS, ancestorCells, coarseLoopDrifted, coarseLoopSteps, extraOverviewLod, planCoarseStages, stageLatencyLeadMs, stageLeadMs } from './coarse.js';
import { fetchWithEarlyReads, takeEarlyRootMs } from './early.js';
import { chooseFrame } from './frames.js';
import { frameOutcome } from './status.js';
import { BUFFER_BATCH, DEFAULT_STEPS_PER_SECOND, Playback, SPEEDS, START_BUFFER_SECONDS, bufferBatch, chooseMovieLevel, describeReason, linkAllows, linkSteps, roundSteps, snapSpeed, wireRatio } from './playback.js';
import { applyEmbedAttributes, connectEmbed, parseEmbedParams } from './embed.js';
import { PROBE_MAX_NEED, SCRUB_PREVIEW_STRIDE, SCRUB_WINDOW_MS, ScrubSpeed, chooseScrub, framesInSequence, nextPumpSteps, readyRun, savesData, scrubPreviewDate, scrubPreviewSteps, scrubPumpRequests, stepsAhead } from './scrub.js';
import { DRAWER_BELOW, inspectorLayout } from './layout.js';
import { decodeView, encodeView } from './permalink.js';
import { bindOpenStoreForm, checkUniformChunks, explainOpenError, parseStoreUrl } from './open-store.js';
import { bindCopyLink } from './copy-link.js';
import { isBareVisit, latestCoveredTime } from './start-time.js';
import { redactText, redactUrl } from '../chronozarr/redact.js';
import { toggleExportPanel } from './export.js';
import { FrameMonitor, formatBytes, formatMs, formatRate, hitRate, readStats } from './perf.js';
import { Renderer } from './renderer.js';
import { SliceScheduler } from './yield.js';
import { GpuWindow } from './gpu-window.js';
import { prepareMovieCache } from './cache-policy.js';
import { MAX_SCALE, bindViewerInput } from './input.js';
import { escapeHtml, formatValue, pixelLocation, sidebarHtml } from './inspector.js';
import { COLORMAPS, colormapGradient, colormapIndex } from '../shared/colormaps.js';
import {
  computeStretchLo,
  defaultProductIndex,
  describePixel,
  displayMode,
  dualPolRanges,
  findBand,
  inputConversion,
  inputIndices,
  makeTimeFormatter,
  nodataToCompare,
  normalizeBands,
  percentileRange,
  resolveProducts,
  toPhysical,
} from '../shared/products.js';

const PREFETCH_SETTLE_MS = 30;
const PREFETCH_PLAYBACK_RESTART_MS = 250;
const BEHIND_FACTOR = 2;
const BEHIND_FACTOR_PLAYING = 8;
const GPU_SLICE_FRACTION_OF_FRAME = 0.25;
// While frames follow each other the fill works until this share of the frame has gone since the frame began, then waits for the next one.
const GPU_FILL_BUDGET_FRACTION_OF_FRAME = 0.5;
const POOL_BUDGET_BYTES = 384 * 1024 * 1024;
const GPU_FILL_FRACTION = 0.9;
const GPU_UPLOAD_SLICE_MS = 4;
// Pick the coarsest level that still has at least ~0.7 texels per canvas pixel; a bias of 0 would pick
// the finest level whenever it is even slightly denser than the screen, at 4x the bytes per level.
const LOD_BIAS = 0.5;
const CELL_RETRY_DELAY_MS = 4000;
const MAX_CELL_RETRIES = 3;
// Extra reads after successful delivery but eviction before GPU upload, independent of network-failure retries.
const MAX_CELL_RECOVERIES = 3;
const TOAST_MS = 12000;
const PROGRESS_FADE_MS = 200;
const SPEED_KEY = 'chronozarr.stepsPerSecond';
const STRETCH_SAMPLES_PER_CELL = 300;
const URL_SYNC_MS = 300;
const CHART_BATCH = 4;
const CHART_RENDER_MS = 120;
// While the user scrubs or plays, the chart waits between batches and looks at the cache again this often.
const CHART_YIELD_MS = 250;
// After this many polls without cache progress, allow one background timestep so a chart can finish during continuous playback.
const CHART_EMPTY_POLLS = 4;
// A time change of more than this many steps is a jump: the speculative fetches around the old position are dropped.
const SEEK_DISTANCE = 4;
const PERF_UPDATE_MS = 250;
const GAP_HATCH_PX = 8;
const GAP_MASK_CACHE = 48;
// The stretch of the loop ahead whose frames not in memory the link has to carry, in seconds of playback at the requested speed.
const LINK_WINDOW_SECONDS = 8;
// How long the link's verdict on the speed is kept (it is asked for on every frame).
const LINK_STEPS_REFRESH_MS = 500;
// A movie that the link limits prefetches no further ahead than this many seconds of playback at the speed it delivers.
const LINK_PREFETCH_SECONDS = 2 * START_BUFFER_SECONDS;
// Eviction rank of the chunks of the coarse loop: after what the view shows, before everything else.
const COARSE_LOOP_RANK = 5e5;
// Chart geometry in SVG units (the svg scales to the sidebar width).
const CHART = { width: 264, height: 124, left: 34, right: 256, top: 8, bottom: 104 };

const $ = (id) => document.getElementById(id);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * The viewer's store session. none: no store was asked for. opening: a store's metadata is being read; no store is
 * open. open: `viewer.store` is the open store. failed: the last open failed; no store is open.
 * `viewer.store` is non-null exactly while the session is open, and it is never a closed store.
 */
const SESSION_MOVES = {
  none: { open: 'opening' },
  opening: { open: 'opening', opened: 'open', failed: 'failed' },
  open: { open: 'opening' },
  failed: { open: 'opening' },
};

/** Whether the chart holds what it needs of timestep t: its values and, with a coverage variable, its coverage. */
const chartHolds = (chart, t) => Boolean(chart.readings[t]) && (!chart.coverage || chart.coverage[t] !== undefined);

/** Resolves after `ms`, or as soon as `signal` aborts. */
function delay(ms, signal) {
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** The last playback speed, if localStorage has a usable one (it can be missing or blocked). */
function loadSpeed() {
  try {
    const stored = localStorage.getItem(SPEED_KEY);
    if (stored !== null && Number.isFinite(Number(stored))) return snapSpeed(Number(stored));
  } catch (error) {
    console.warn('could not read the saved playback speed:', error);
  }
  return DEFAULT_STEPS_PER_SECOND;
}

function saveSpeed(stepsPerSecond) {
  try {
    localStorage.setItem(SPEED_KEY, String(stepsPerSecond));
  } catch (error) {
    console.warn('could not save the playback speed:', error);
  }
}

/** `?a&b` from the non-empty query parts, or the bare path when there are none. */
function composeQuery(...parts) {
  const query = parts.filter(Boolean).join('&');
  return query ? `?${query}` : location.pathname;
}

class Viewer {
  canvas = $('gl-canvas');
  renderer;
  store = null;
  products = [];
  productIndex = 0;
  bandChoice = 0;
  /** Index in COLORMAPS of the single band's colormap; 0 = gray. */
  colormap = 0;
  /** The store's bands as {name, common_name?, scale, offset, divisor, units?}. */
  bands = [];
  /** Data type of the store: uint8, uint16, int16 or float32. */
  dtype = 'uint16';
  t = 0;
  camera = { cx: 0, cy: 0, scale: 1 };
  /** Force one LOD regardless of zoom (benchmarks). */
  lodOverride = null;
  /** Benchmarks set this to receive timestamped events: input, load-start, cell-ready, paint. */
  probe = null;
  /**
   * What the embed bridge listens to (embed.js): ready() when a store has opened, time({t}) on a timestep change,
   * view() on a camera change, click({pixel, t, lod, info}) on a click inside the store, error({code, title, message}),
   * status() when the store, frame outcome, displayed timestep or level, playback, export hold or notice code
   * changes, and after a change of product, band, colormap, stretch, auto exposure or speed.
   * status() is not called when `status.frame` reads 'loading' only because a render is queued. Empty outside an embed.
   */
  hooks = {};
  /** The viewer runs in an iframe of another page (?embed=1): the inspector is always a drawer. */
  embedded = false;
  /** Whether a click opens the inspector (the sidebar and the chart of the clicked pixel); off for an embed with controls=0. */
  inspectorUi = true;
  /** The embed parameters to keep in the address bar next to the store and the view (embed.js parseEmbedParams().query). */
  extraQuery = '';

  /**
   * Timestep of the last complete frame at the level the view settles on: the normal level, or a playing movie's level.
   * A coarser frame that stands in for it (a fallback while that level loads, or a fast scrub's level) does not count.
   */
  paintedT = -1;

  #formatTime = (t) => String(t);
  #direction = 1;
  #stretchLo = null;
  /** Linear stretch of a single band that is not reflectance: the [lo, hi] range (null until measured) and whether the user set it. */
  #autoExposure = false;
  #exposureView = null;
  #contrastRevision = 0;
  /** One recovery: reading → retrying (bounded) or unavailable; detached before any abort observer runs. */
  #contrastJob = null;
  #linear = { range: null, manual: false };
  /** The three per-channel [lo, hi] ranges of the dual-pol composite (null until measured). Held while the timestep changes. */
  #channelRanges = null;
  /** The canvas must be painted again even if the frame to show is the one already on it (the camera, product or size changed). */
  #dirty = true;
  /** The frame on the canvas: {lod, t, cells (a Set of "row/col"), kind}; null until the first one. */
  #shown = null;
  #inspectRequest = 0;
  /** Whether the frame at the level and timestep that were asked for is not the one on screen yet. */
  #loading = false;
  #keptKey = null;
  /** The whole-loop prefetch at the coarsest useful level, {key, controller}, and that level (-1: none). */
  #coarseLoop = null;
  #coarseLoopLod = -1;
  /** Fill the playback buffer, or the buffer of a scrub, at the level in use; the probe pump fills the next sharper level ahead of a scrub: {wanted, lod (null: the level in use), running, controller}. */
  #bufferPump = null;
  #probePump = null;
  /** Detached scrub pumps whose current requests may still be claimed by the replacement frame. */
  #retiringPumps = [];
  #frameStats = { painted: 0, fallback: 0, kept: 0 };
  #view = { lod: 0, cells: new Set() };
  #maxVisibleCells = 0;
  #rafId = 0;
  #prefetchTimer = 0;
  #prefetchStartedAt = -Infinity;
  /** The slices of the GPU fill: one per frame's budget while frames follow each other (#framesInSequence), back to back otherwise. */
  #gpuFill = new SliceScheduler({
    slice: () => this.#fillGpuWindow(),
    isPaced: () => this.#framesInSequence,
    budgetMs: () => this.#frameMs * GPU_FILL_BUDGET_FRACTION_OF_FRAME,
  });
  #gpuWindow = new GpuWindow();
  #cameraMovedAt = -Infinity;
  #prefetchAbort = null;
  #session = new Machine('viewer session', SESSION_MOVES, 'none');
  /** What the last render left on the canvas (status.js frameOutcome): 'none' while no store is open, 'loading' from an open to its first render. */
  #frameOutcome = 'none';
  /** Who waits in whenSettled(); resolved with the status once nothing is pending. */
  #settledWaiters = [];
  /** The values the data-* attributes and the `status` hook were last given (#publishStatus). */
  #published = { store: null, frame: null, shownT: null, level: null, playback: null, exporting: null, error: null };
  /** The notice on screen: null, or {code, toast} for the error box (toast false) or the toast. */
  #notice = null;
  /** Who waits for the next complete frame (whenPainted, and the open's first-frame wait); all are let go when a session ends. */
  #painted = [];
  /** While an open waits for its first frame: ends that wait when every cell the frame misses has failed for good. */
  #firstFrameUnavailable = null;
  #storeGeneration = 0;
  /** Cancels metadata reads of the open in progress when another session takes over. */
  #openController = null;
  #tickElements = [];
  #wave = null;
  #toastTimer = 0;
  /** The progress bar: 'hidden', 'loading' (it shows how much of a load has arrived) or 'complete' (full, its fade pending). */
  #progress = 'hidden';
  /** The fade of a complete progress bar, which hides it PROGRESS_FADE_MS after the load completed. */
  #progressTimer = 0;
  #playback = null;
  #exportHold = null;
  #speed = loadSpeed();
  #movie = { baseLod: 0, lod: 0, reason: null, detail: null };
  #wasPlaying = false;
  #chart = null;
  #chartTimer = 0;
  #history = null;
  #overviewHistory = null;
  #urlTimer = 0;
  #viewTiming = null;
  #movieMemo = null;
  /** The link's verdict on the playback speed, {at, steps}, and when it was reached. */
  #linkVerdict = null;
  #playEpoch = 0;
  /** How fast the user is scrubbing, the level chosen for the latest step ({key, lod, baseLod, levels, need}), and the timer that ends the scrub. */
  #scrub = new ScrubSpeed();
  #scrubMemo = null;
  #scrubTimer = 0;
  #seekPending = false;
  /** How long the store's metadata took to fetch: one round trip to the store, more or less. */
  #roundTripMs = 0;
  #perf = { monitor: new FrameMonitor(), timer: 0 };
  #gaps = { visible: false, masks: new Map(), requested: new Set() };
  #hatch = null;
  #storeSummary = '';
  #paintMs = null;
  /** The store URL to keep in the address bar (?store=), or null for a catalog store. Set by the page. */
  pinnedStore = null;

  constructor() {
    this.renderer = new Renderer(this.canvas);
    this.renderer.evictionScore = (meta) => this.#chunkScore(meta);
    this.#resizeCanvas();
    new ResizeObserver(() => {
      // A fitted view stays fitted when the canvas changes size (the first layout of an embedded pane can be 1 px wide).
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
    this.#bindInput();
    this.#bindChart();
    this.#bindWordmark();
    this.#trackTimelineHeight();
    // Crossing the breakpoint either way starts the drawer closed rather than reopening one left open at the other width.
    window.matchMedia(`(width < ${DRAWER_BELOW}px)`).addEventListener('change', () => this.closeInspector());
    // The data-* attributes of the status are there from the start, before any store is asked for.
    this.#publishStatus();
  }

  /**
   * Open a store and resolve after the first complete frame is painted. The result has the time to open the
   * metadata (`openMs`), to the first frame that covers the whole view at some level (`coarseMs`, from the call;
   * `coarseAfterMetadataMs`) and to the first complete frame at the target level (`firstPaintMs`). When every cell
   * that frame misses has failed for good, it resolves without waiting longer, with `firstPaintMs` null: the store is
   * open, and the frame status and the error toast say what is missing. It resolves null when a newer open took over,
   * and rejects when the store cannot be opened. From the call on, the previous store is closed and no store is open
   * until this one is.
   * @param {string} url
   * @param {{lod?:number, fetch?:typeof fetch, maxCacheBytes?:number, totalBytes?:number, workers?:number, camera?:{cx:number,cy:number,scale:number},
   *   viewSearch?:string, store?:object, history?:{indexUrl:string,manifestSha256:string}, overviewHistory?:{indexUrl:string,manifestSha256:string,levels?:number[]},
   *   startTime?:(store:object, options:{signal:AbortSignal})=>Promise<number>}} [options]  `viewSearch`: a query string whose t, p, b, z, c parameters restore the view (see permalink.js).
   *   `store`: a store the caller has opened and checked (open-store.js); it is used as is, with no second read.
   *   `history`: a trusted index and manifest digest for the immutable store at `url`.
   *   `overviewHistory`: a trusted index and manifest digest for the store's overview pixels, with optional indexed levels.
   *   `startTime`: where to start in time when `viewSearch` names no timestep (start-time.js); without it, the first timestep.
   *   Its signal cancels startup reads when another open takes over.
   */
  async loadStore(url, options = {}) {
    // 1. End the previous session before publishing opening. A status hook can synchronously start another open.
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
    this.#hideError(); // Clearing the old notice also publishes the opening status.
    if (generation !== this.#storeGeneration) {
      if (store !== this.store) store?.close();
      return null;
    }
    const started = performance.now();

    // 2. Read the store and where it starts in time; a newer open may take over at each await.
    try {
      store ??= await openStore(url, { fetch: options.fetch, signal: opening.signal, maxCacheBytes: options.maxCacheBytes, totalBytes: options.totalBytes, workers: options.workers, retainHistoryRoot: Boolean(options.overviewHistory) });
      checkUniformChunks(store);
    } catch (error) {
      // A store that this call opened and then refused is closed here: nothing else holds it or its decoder lease.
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
        // The start is a convenience: a failed read leaves the first timestep, and the store still opens.
        console.warn(`start time for ${redactUrl(url)} not found, starting at the first timestep:`, redactText(error?.message ?? error));
      }
      if (generation !== this.#storeGeneration) {
        if (store !== this.store) store.close();
        return null;
      }
    }
    const openMs = performance.now() - started;
    // A root read that the page started before this script loaded (early.js) took its round trip before `started`.
    this.#roundTripMs = Math.max(openMs, takeEarlyRootMs() ?? 0);

    // 3. Set up the store and its renderer before publishing an open session.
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

    // 4. Wait for the first frame: true once it is painted, false when it cannot be had, true too when a newer open
    // ended this session (the generation tells that case apart).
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
    prepareMovieCache(store, this.renderer.limits.maxSize);
    this.#configurePool(store);
    this.store = store;
    const rootBytes = (options.history || options.overviewHistory) && store.historyRootBytes;
    const historySource = { rootBytes, storeUrl: store.url, fetcher: options.fetch };
    this.#history = rootBytes && options.history ? { ...options.history, ...historySource } : null;
    this.#overviewHistory = rootBytes && options.overviewHistory ? { ...options.overviewHistory, ...historySource } : null;
    store.evictionScore = (entry) => this.#storeScore(entry);
    this.bands = normalizeBands(store.attrs.bands);
    this.dtype = store.dtype;
    this.#playback = this.#createPlayback();
    this.#movieMemo = null;
    // A canvas resize while the store opened asked the next prefetch to seek. An open that restores a camera has nothing
    // to seek from; an open that fits the view asks for the seek again in fit() below.
    this.#seekPending = false;
    this.#clearScrub();
    this.#linear = { range: null, manual: false };
    this.#channelRanges = null;
    this.#gaps = { visible: false, masks: new Map(), requested: new Set() };
    this.#drawGapOverlay();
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
    this.#stretchLo = null;
    this.lodOverride = options.lod ?? null;
    this.#formatTime = makeTimeFormatter(store.times);
    this.#dirty = true;
    const bandNames = this.bands.map((band) => band.name);
    const view = options.viewSearch
      ? decodeView(options.viewSearch, { count: store.times.length, productIds: this.products.filter((p) => p.available).map((p) => p.id), bands: bandNames, transform: store.transform })
      : {};
    if (view.t !== undefined) this.t = view.t;
    else if (startT !== null) this.t = startT;
    if (view.productId !== undefined) this.productIndex = this.products.findIndex((p) => p.id === view.productId);
    if (view.bandName !== undefined) this.bandChoice = bandNames.indexOf(view.bandName);
    if (view.colormapId !== undefined) this.colormap = colormapIndex(view.colormapId);
    if (view.range !== undefined && this.#usesLinearRange()) this.#linear = { range: view.range, manual: true };
    if (options.camera) this.camera = { ...options.camera };
    else if (view.zoom !== undefined || view.center !== undefined) this.#restoreCamera(view);
    else this.fit();
    this.#buildProducts();
    this.#buildTimeline();
    this.#updateTimeUi();
    this.#updateFrameDate([]);
    this.#updateMeta();
    this.#updateSidebar(null);
    this.closeInspector();
    $('click-hint').classList.remove('hidden');
    this.#updateGapToggle();
  }

  /**
   * End the session of the store that is open, or of the open in progress, and leave nothing of it behind: afterwards
   * no request, timer, animation frame or promise continuation of it acts on the viewer, every per-store field is back
   * to its initial value, and the viewer is as it is before the first open (no store, Play and Export off, an empty
   * sidebar). The previous Playback stays, paused, until the next session replaces it. The canvas keeps its last image
   * and the timeline its ticks until the next store draws.
   */
  #endSession() {
    // Detach every outgoing request owner before pausing or clearing the scrub: both paths stop pumps too.
    // An abort observer can synchronously open and configure another store, so all old-session writes finish first.
    const controllers = [
      this.#openController, this.#bufferPump?.controller, this.#probePump?.controller,
      ...this.#retiringPumps.splice(0), this.#coarseLoop?.controller, this.#wave?.controller,
      this.#prefetchAbort, this.#chart?.controller, this.#contrastJob?.controller,
    ];
    this.#openController = null;
    this.#bufferPump = null;
    this.#probePump = null;
    this.#coarseLoop = null;
    this.#wave = null;
    this.#prefetchAbort = null;
    this.#chart = null;
    this.#history = null;
    this.#overviewHistory = null;
    clearTimeout(this.#contrastJob?.retryTimer);
    this.#contrastJob = null;
    // Detach before pausing so the playback callback cannot publish status or queue work during teardown.
    // Close near the end, after the work that still holds its requests has stopped.
    const store = this.store;
    this.store = null;
    this.#frameOutcome = 'none';
    // A click being inspected drops its result once the token has moved on.
    ++this.#inspectRequest;
    this.#playback?.pause();
    // Request owners are detached above; these calls reset the scrub and stop its timers and queued GPU work.
    this.#clearScrub();
    // The pumps, the coarse loop, the demand wave, the GPU fill and the prefetch.
    this.#abortBackground();
    this.#clearChart();
    cancelAnimationFrame(this.#rafId);
    this.#rafId = 0;
    clearTimeout(this.#urlTimer);
    this.#urlTimer = 0;
    this.#coarseLoopLod = -1;
    this.#exportHold = null;
    this.#seekPending = false;
    this.#linkVerdict = null;
    this.#movieMemo = null;
    // The GPU fill reads the cells of the view: with none, a fill that a late callback schedules does nothing.
    this.#view = { lod: 0, cells: new Set() };
    this.#shown = null;
    this.paintedT = -1;
    this.#loading = false;
    this.#keptKey = null;
    this.#viewTiming = null;
    this.#firstFrameUnavailable = null;
    // An open waiting for its first frame wakes up, sees that its generation has passed and resolves null.
    for (const resolve of this.#painted.splice(0)) resolve();
    this.#updateSidebar(null);
    this.closeInspector();
    this.#updatePlayUi();
    this.#updateFrameDate([]);
    // #loading is false from here: the tick of the timestep asked for and the track lose their loading look.
    this.#updateTimeUi();
    for (const controller of controllers) controller?.abort();
    // An abort observer may have handed this same store to a newer open.
    if (store !== this.store) store?.close();
  }

  /**
   * A new view change starts (store open, camera move, time change): the clock for "time to coarse / full frame".
   * A camera move also ends the prefetch for the old view, which would otherwise keep taking the link from the
   * cells the new view is waiting for.
   */
  #beginView(kind) {
    this.#invalidateContrast();
    this.#viewTiming = { kind, startedAt: performance.now(), coarseAt: null, fullAt: null };
    if (kind === 'camera') {
      this.#cameraMovedAt = performance.now();
      this.#stopBufferPumps();
      this.#dropSpeculativeFetches();
      this.#hook('view');
    }
  }

  /** How long the last view change took to show a frame covering the whole view (`coarseMs`) and a complete one (`fullMs`); null while pending. */
  get viewTiming() {
    const timing = this.#viewTiming;
    if (!timing) return null;
    return {
      kind: timing.kind,
      coarseMs: timing.coarseAt === null ? null : timing.coarseAt - timing.startedAt,
      fullMs: timing.fullAt === null ? null : timing.fullAt - timing.startedAt,
    };
  }

  /** Fit the whole store in the canvas, centered. Does nothing while no store is open. */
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

  /** Camera from a decoded permalink: zoom is CSS pixels per level-0 pixel, the center is in level-0 pixels. */
  #restoreCamera({ zoom, center }) {
    const level = this.store.levels[0];
    const scale = zoom === undefined ? this.fitScale : clamp(zoom * (window.devicePixelRatio || 1), this.fitScale * 0.5, MAX_SCALE);
    this.camera = {
      cx: center ? clamp(center.col, 0, level.width) : level.width / 2,
      cy: center ? clamp(center.row, 0, level.height) : level.height / 2,
      scale,
    };
  }

  /** Zoom as the permalink states it: CSS pixels per level-0 data pixel (3 significant digits). */
  get zoom() {
    return Number((this.camera.scale / (window.devicePixelRatio || 1)).toPrecision(3));
  }

  /** Whether the camera is the fitted view, which a link leaves out (z and c) so that it fits any window. */
  get fitted() {
    return Boolean(this.store) && this.#atFit();
  }

  /**
   * Move the camera: `zoom` (see the zoom getter) and `center` ({col, row} in level-0 pixels), either one alone to keep
   * the other as it is. The same limits as the mouse: zoomed out to half the fitted view at most, in to 16 canvas pixels per data pixel.
   */
  setView({ zoom, center } = {}) {
    if (!this.store) return;
    const level = this.store.levels[0];
    const scale = zoom === undefined ? this.camera.scale : clamp(zoom * (window.devicePixelRatio || 1), this.fitScale * 0.5, MAX_SCALE);
    this.camera = {
      cx: center ? clamp(center.col, 0, level.width) : this.camera.cx,
      cy: center ? clamp(center.row, 0, level.height) : this.camera.cy,
      scale,
    };
    this.#beginView('camera');
    this.#dirty = true;
    this.requestRender();
    this.#scheduleUrlSync();
  }

  /** The scale of the fitted view, from the size of the open store's level 0: while no store is open there is none, and reading it throws, as it does before the first open. */
  get fitScale() {
    const level = this.store.levels[0];
    return Math.min(this.canvas.width / level.width, this.canvas.height / level.height) * 0.94;
  }

  /** Whether the camera shows the whole store centered at the fitted scale for the current canvas size. */
  #atFit() {
    const level = this.store.levels[0];
    const { cx, cy, scale } = this.camera;
    return Math.abs(scale / this.fitScale - 1) < 0.01 && Math.abs(cx - level.width / 2) < 1 && Math.abs(cy - level.height / 2) < 1;
  }

  /**
   * Show timestep t. A manual call (keys, buttons, the timeline) pauses playback; playback itself passes
   * `playing` and keeps its direction forward when it loops from the last timestep to the first.
   */
  goToTime(t, { playing = false, direction = null } = {}) {
    const { store } = this;
    if (!store) return;
    if (!playing) {
      const generation = this.#storeGeneration;
      this.#playback?.pause();
      // A status callback can open another store while playback pauses.
      if (generation !== this.#storeGeneration) return;
    }
    const next = clamp(t, 0, store.times.length - 1);
    if (next === this.t) return;
    if (!playing) {
      this.#beginView('time');
      this.#noteScrubStep(Math.abs(next - this.t));
      if (Math.abs(next - this.t) > SEEK_DISTANCE && !this.#scrubMemo?.sampled) {
        // Let the replacement frame take over any requests it shares with the old pumps.
        this.#stopBufferPumps({ handoff: true });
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

  /** A manual step of `distance` timesteps: it counts toward the scrub speed, and the scrub ends SCRUB_WINDOW_MS after the last one. */
  #noteScrubStep(distance) {
    this.#interruptIndexedChart();
    this.#scrub.note(performance.now(), distance);
    clearTimeout(this.#scrubTimer);
    this.#scrubTimer = setTimeout(() => this.endScrub(), SCRUB_WINDOW_MS);
  }

  /** Whether a scrub is drawing at a coarser level than the normal one (a movie that starts takes over). */
  get #scrubCoarser() {
    return !this.#playing && this.#scrubMemo !== null && this.#scrubMemo.lod > this.#scrubMemo.baseLod;
  }

  /** Forget the scrub and stop loading ahead of it. Return whether a render must sharpen the frame or take over pending requests. */
  #clearScrub() {
    clearTimeout(this.#scrubTimer);
    this.#scrubTimer = 0;
    this.#scrub.reset();
    const coarser = this.#scrubCoarser;
    this.#scrubMemo = null;
    if (!this.#playing) {
      const handoff = coarser || this.#rafId !== 0 || this.#retiringPumps.length > 0;
      this.#stopBufferPumps({ handoff });
    }
    return coarser || this.#retiringPumps.length > 0;
  }

  /**
   * The scrub is over (the pointer was released, or no step for SCRUB_WINDOW_MS): draw at the normal level again, so
   * the frame sharpens. A queued frame can take over the reads it needs before the pump stops.
   */
  endScrub() {
    if (this.#clearScrub()) this.requestRender();
  }

  /**
   * After a jump in time or a camera move the prefetch window around the old view is stale: cancel what it still has
   * in flight (what the demand fetches for the new view also need stays), and have the next prefetch say so with `seek`.
   * A GPU fill that waits for a message goes too, as it could run before the frame of the new view and fill the old window;
   * one that waits for a paint comes after that frame and stays, so that a gesture that moves the view in every frame
   * cannot keep it from ever running.
   */
  #dropSpeculativeFetches({ coarseLoop = false } = {}) {
    this.#seekPending = true;
    this.#gpuFill.cancelQueuedTask();
    clearTimeout(this.#prefetchTimer);
    this.#prefetchTimer = 0;
    this.#prefetchAbort?.abort();
    // A seek cancels every speculative request, the coarse loop's too: plan it again from the new timestep.
    if (coarseLoop) {
      this.#coarseLoop?.controller.abort();
      this.#coarseLoop = null;
    }
  }

  /** `store=<url>` when the store is not from the catalog, else nothing. Without a login or signed query: the address bar is history. */
  #storeQuery() {
    return this.pinnedStore ? `store=${encodeURIComponent(redactUrl(this.pinnedStore))}` : '';
  }

  /** The query of the view as it is now: the store when it is not from the catalog, then whatever differs from the default view. */
  #viewQuery() {
    const store = this.#storeQuery();
    if (!this.store) return store;
    const { cx, cy, scale } = this.camera;
    const atFit = this.#atFit();
    const product = this.products[this.productIndex];
    const view = encodeView(
      {
        t: this.t === 0 ? null : this.t,
        productId: this.productIndex === defaultProductIndex(this.products) ? null : product.id,
        bandName: product.id === 'band' && this.bandChoice !== 0 ? this.bands[this.bandChoice].name : null,
        range: this.#usesLinearRange() ? this.stretchRange : null,
        colormapId: product.id === 'band' && this.colormap !== 0 ? COLORMAPS[this.colormap].id : null,
        zoom: atFit ? null : scale / (window.devicePixelRatio || 1),
        center: atFit ? null : { col: cx, row: cy },
      },
      { transform: this.store.transform },
    );
    return [store, view].filter(Boolean).join('&');
  }

  /** The copied query always names the store, including the selected catalog entry; the address bar intentionally does not. */
  #shareQuery() {
    if (!this.store || this.pinnedStore) return this.#viewQuery();
    const store = `store=${encodeURIComponent(redactUrl(this.store.url))}`;
    return [store, this.#viewQuery()].filter(Boolean).join('&');
  }

  /** A shareable full-viewer URL for the current state. The query uses the normal permalink and redacts its store URL. */
  get shareUrl() {
    if (!this.store) return null;
    const url = new URL(location.href);
    url.search = this.#shareQuery();
    url.hash = '';
    return url.href;
  }

  /** The address bar keeps the store (when not from the catalog), whatever differs from the default view, and the embed parameters. */
  syncUrl() {
    clearTimeout(this.#urlTimer);
    this.#urlTimer = 0;
    if (!this.store || this.#playing) return;
    history.replaceState(null, '', composeQuery(this.#viewQuery(), this.extraQuery));
  }

  /** The address bar for a store that is about to open: the store (if pinned) and the embed parameters, no view. */
  resetUrl() {
    history.replaceState(null, '', composeQuery(this.#storeQuery(), this.extraQuery));
  }

  /**
   * The wordmark of an embed links to the full viewer on the same store and view. Its address is written when the link
   * is about to be used (pointer over it, focus, press), so it is current whatever happened since the last address bar sync.
   */
  #bindWordmark() {
    const link = $('embed-wordmark');
    const update = () => {
      const url = new URL(location.href);
      url.search = this.#viewQuery();
      url.hash = '';
      link.href = url.href;
    };
    for (const type of ['pointerenter', 'focus', 'pointerdown']) link.addEventListener(type, update);
    update();
  }

  #scheduleUrlSync() {
    if (this.#urlTimer) return;
    this.#urlTimer = setTimeout(() => this.syncUrl(), URL_SYNC_MS);
  }

  get speed() {
    return this.#speed;
  }

  timeLabel(t) {
    return this.#formatTime(t);
  }

  /** Pause, wait for the current view's contrast, then capture an export without crossing a store or view change. */
  async prepareExportSession({ signal, ...options } = {}) {
    const generation = this.#storeGeneration;
    const revision = this.#contrastRevision;
    const colormap = this.colormap;
    const requireStartingView = () => {
      if (generation !== this.#storeGeneration) throw new Error('The dataset changed during export. Start the export again.');
      if (revision !== this.#contrastRevision || colormap !== this.colormap) throw new Error('The view changed during export preparation. Start the export again.');
    };
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!this.store) throw new Error('createExportSession needs an open store: none is open');
    const sessionSignal = this.#openController?.signal;
    this.pause();
    requireStartingView();
    const key = this.#contrastKey(this.#targetLod(), this.t);
    const waiting = new AbortController();
    const signals = [signal, sessionSignal].filter(Boolean);
    const onAbort = () => waiting.abort();
    for (const source of signals) {
      source.addEventListener('abort', onAbort, { once: true });
      if (source.aborted) waiting.abort();
    }
    try {
      await this.whenSettled({ signal: waiting.signal });
    } catch (error) {
      requireStartingView();
      throw error;
    } finally {
      for (const source of signals) source.removeEventListener('abort', onAbort);
    }
    requireStartingView();
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (key !== this.#contrastKey(this.#targetLod(), this.t)) throw new Error('The view changed during export preparation. Start the export again.');
    const session = this.createExportSession(options);
    try {
      requireStartingView();
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (key !== this.#contrastKey(this.#targetLod(), this.t)) throw new Error('The view changed during export preparation. Start the export again.');
      return session;
    } catch (error) {
      session.close();
      throw error;
    }
  }

  /**
   * An offscreen renderer for exporting the view on screen (same cells, camera center, product and colour
   * stretch), at `scale` times the canvas size. The level is the normal one when `timesteps` steps of the
   * visible cells fit the decoded cache, else the coarser one a movie would play at. It has its own small
   * texture pool and reads the decoded chunk cache, so the viewer keeps working while it runs. See export.js.
   * `timesteps` defaults to every timestep of the store. It throws while no store is open or display contrast is pending.
   */
  createExportSession({ scale = 1, timesteps } = {}) {
    if (this.store === null) throw new Error('createExportSession needs an open store: none is open');
    if (this.#contrastJob?.phase === 'unavailable') throw new Error('Display contrast is unavailable. Check the store connection and change the view or choose Auto stretch to try again.');
    if ((this.#usesLinearRange() && this.#linear.range === null || this.#usesChannelRanges() && this.#channelRanges === null) &&
      this.#exposureView === this.#contrastKey(this.#targetLod(), this.t)) {
      throw new Error('This view has no valid contrast samples. Select a timestep or area with valid data before exporting.');
    }
    if (this.#contrastJob !== null || (this.#needsShadowStretch() && this.#stretchLo === null) ||
      (this.#usesLinearRange() && this.#linear.range === null) || (this.#usesChannelRanges() && this.#channelRanges === null) ||
      (this.#autoExposure && (this.#usesLinearRange() || this.#usesChannelRanges()) && this.#exposureView !== this.#contrastKey(this.#targetLod(), this.t))) {
      throw new Error('Display contrast is still loading. Wait for the view to settle and try the export again.');
    }
    const { store } = this;
    if (timesteps === undefined) timesteps = store.times.length;
    const generation = this.#storeGeneration;
    const isStartingStore = () => this.#storeGeneration === generation;
    const requireStartingStore = () => {
      if (!isStartingStore()) throw new Error('The dataset changed during export. Start the export again.');
    };
    const baseLod = this.#normalLod();
    const deepestLod = Math.max(baseLod, this.#lodForScale(this.camera.scale / 4));
    const lod = this.lodOverride ?? chooseMovieLevel({ baseLod, deepestLod, fits: (candidate) => store.loopFits(candidate, this.#visibleCells(candidate).length, timesteps) }).lod;
    const cells = this.#visibleCells(lod);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(this.canvas.width * scale));
    canvas.height = Math.max(1, Math.round(this.canvas.height * scale));
    const frame = {
      width: canvas.width,
      height: canvas.height,
      ...this.camera,
      scale: this.camera.scale * scale,
      ...this.#productUniforms(),
      stretchLo: this.#stretchLo ?? 0,
      nodata: this.#nodata,
    };
    const renderer = new Renderer(canvas);
    try {
      const first = store.levels[0];
      const bytesPerSample = first.chunkBytes / (first.nBand * first.chunkWidth * first.chunkHeight);
      const slots = renderer.planSlots(first.nBand, first.chunkWidth, first.chunkHeight, POOL_BUDGET_BYTES, Math.max(4, 2 * cells.length + 4), bytesPerSample, store.hasMask, store.compactCacheEnabled);
      if (cells.length > slots) throw new Error(`This export needs ${cells.length} GPU chunk slots, but this device can hold ${slots}. Zoom in to show fewer chunks or use a store with a coarser pyramid level.`);
      renderer.configure({ dtype: this.dtype, nBand: first.nBand, chunkWidth: first.chunkWidth, chunkHeight: first.chunkHeight, slots, hasMask: store.hasMask, compact: store.compactCacheEnabled });
    } catch (error) {
      renderer.dispose();
      throw error;
    }
    const hold = { lod, cells: new Set(cells.map(([row, col]) => `${row}/${col}`)) };
    this.#exportHold = hold;
    clearTimeout(this.#prefetchTimer);
    this.#prefetchTimer = 0;
    this.#prefetchAbort?.abort();
    this.#coarseLoop?.controller.abort();
    this.#coarseLoop = null;
    this.#publishStatus();
    const chunksFor = (t) => cells.flatMap(([row, col]) => [t].map((ct) => [row, col, ct]));
    const masksReady = (t) => !store.hasMask || cells.every(([row, col]) => store.hasCachedMask(lod, row, col, t));
    return {
      canvas,
      lod,
      cellCount: cells.length,
      fits: (timesteps) => store.loopFits(lod, cells.length, timesteps),
      isReady: (t) => isStartingStore() && chunksFor(t).every(([row, col, ct]) => store.hasCachedRaw(lod, row, col, ct)) && masksReady(t),
      /** Fetch timestep t for every cell, with its validity mask, at demand priority. */
      prepare: async (t, signal) => {
        requireStartingStore();
        try {
          return await Promise.all([...chunksFor(t).map(([row, col, ct]) => store.ensureRaw(lod, row, col, ct, { signal })), ...cells.map(([row, col]) => this.#maskRead(lod, row, col, t, signal))]);
        } catch (error) {
          requireStartingStore();
          throw error;
        }
      },
      /** Draw timestep t; false if some cell's chunks or masks are not in the cache (that cell is left empty). */
      render: (t) => {
        requireStartingStore();
        renderer.newFrame();
        const drawable = [];
        let complete = true;
        for (const [row, col] of cells) {
          const slots = this.#slotsFor(lod, row, col, t, renderer);
          if (slots) drawable.push({ row, col, slots });
          else complete = false;
        }
        renderer.beginPaint(frame, { clear: true });
        for (const { row, col, slots } of drawable) this.#drawCell(lod, row, col, slots, renderer);
        return complete;
      },
      readPixels: () => renderer.readFrame(canvas.width, canvas.height),
      close: () => {
        renderer.dispose();
        if (this.#exportHold !== hold) return;
        this.#exportHold = null;
        this.#publishStatus();
        this.#schedulePrefetch();
      },
    };
  }

  get playback() {
    return this.#playback;
  }

  /** Play the movie; nothing while no store is open (the playback of a previous store stays paused). */
  play() {
    if (this.#session.state === 'open') this.#playback?.play();
  }

  pause() {
    this.#playback?.pause();
  }

  togglePlay() {
    if (this.#session.state === 'open') this.#playback?.toggle();
  }

  /** Steps per second for movie playback, kept between visits. */
  setSpeed(stepsPerSecond) {
    this.#speed = snapSpeed(stepsPerSecond);
    saveSpeed(this.#speed);
    this.#playback?.setSpeed(this.#speed);
    this.#updateSpeedUi();
    this.#hook('status');
  }

  /** Whether every visible cell has the chunks for timestep t in memory at the level that is drawn, so showing it needs no fetch. False while no store is open. */
  isTimestepReady(t) {
    if (this.store === null) return false;
    return this.#frameReady(this.#targetLod(), t);
  }

  setProduct(index) {
    if (!this.products[index]?.available) return;
    this.#invalidateContrast();
    this.productIndex = index;
    this.#linear = { range: null, manual: false };
    this.#channelRanges = null;
    this.#updateProductUi();
    const chart = this.#chart;
    if (chart?.history && this.#chartNeedsWindow()) this.#startChart({ ...chart.cell, ...chart.pixel });
    else this.#renderChart();
    this.#dirty = true;
    this.requestRender();
    this.#scheduleUrlSync();
    this.#hook('status');
  }

  /** Colormap of the single-band product, an index in COLORMAPS (0 = gray). */
  setColormap(index) {
    if (!COLORMAPS[index]) return;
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
    this.#linear = { range: null, manual: false };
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

  /** Resolves after the next complete frame, or when the store is replaced before one is painted. */
  whenPainted() {
    return new Promise((resolve) => this.#painted.push(resolve));
  }

  /**
   * What the viewer is doing, as a new plain object on each call:
   * - `store`: the store session. 'none': no store was asked for; 'opening': a store's metadata is being read and no
   *   store is open; 'open': `viewer.store` is the open store; 'failed': the last open failed and no store is open.
   * - `frame`: what the last render left on the canvas. 'none': no store is open; 'loading': the frame asked for is not
   *   on the canvas (a coarser frame, another timestep or nothing stands in), and also whenever a store is open and a
   *   render is queued, since its outcome is not known yet; 'preview': a fast scrub's coarser frame of the timestep asked
   *   for is on the canvas (it sharpens when the scrub ends); 'settled': the frame asked for is on the canvas at the
   *   level the view settles on, and no render is queued; 'unavailable': the frame asked for cannot fit the GPU or
   *   every cell it misses has failed for good (until the view moves to another level or timestep).
   * - `playback`: 'paused': no movie plays (always so while no store is open); 'starting': play was pressed and the
   *   first frames are loading; 'playing': the movie steps; 'rebuffering': it stepped and now waits for frames.
   * - `exporting`: an export session holds the cache (createExportSession, until its close()).
   * - `t`: the timestep asked for. `shownT` and `level`: the timestep and level of the frame on the canvas, null before
   *   the first.
   * - `error`: the notice on screen, null when there is none: `code` as the `error` hook gives it, `toast` true for a
   *   notice that fades on its own, false for the error box that stays until the next open. A page opened with no
   *   store and no catalog shows the 'No store selected' box (reportNoStore): there `store` is 'none' and `error` has
   *   code 'no_store'.
   * @returns {{store: 'none' | 'opening' | 'open' | 'failed', frame: 'none' | 'loading' | 'preview' | 'settled' | 'unavailable',
   *   playback: 'paused' | 'starting' | 'playing' | 'rebuffering', exporting: boolean, t: number, shownT: number | null,
   *   level: number | null, error: null | {code: string, toast: boolean}}}
   */
  get status() {
    const shown = this.#shown;
    const notice = this.#notice;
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

  /**
   * Resolves with the status once nothing is pending: no store is opening, and the frame is 'settled', 'unavailable'
   * or 'none', and display contrast is complete. It resolves on the next microtask when that holds already. A view change made before the call is waited
   * for (its queued render makes the frame read 'loading'), and so is a fast scrub's preview, which sharpens when the
   * scrub ends. It also resolves when the frame cannot be had and when an open fails.
   */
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

  /** The frame of the status: the outcome of the last render, or 'loading' while a store is open and a render is queued. */
  #currentFrame() {
    if (this.#session.state === 'open' && this.#contrastJob?.phase === 'unavailable') return 'unavailable';
    return (this.#rafId !== 0 || this.#contrastJob !== null) && this.#session.state === 'open' ? 'loading' : this.#frameOutcome;
  }

  /** Whether nothing is pending (see whenSettled). */
  #settled() {
    if (this.#session.state === 'opening') return false;
    const frame = this.#currentFrame();
    return frame === 'settled' || frame === 'unavailable' || frame === 'none';
  }

  /**
   * The playback of the status: the phase of the open store's Playback; 'paused' while no store is open, and in the
   * moment of an open between the store and its Playback.
   */
  #playbackPhase() {
    return (this.store ? this.#playback?.phase : null) ?? 'paused';
  }

  /**
   * Publish what changed in the status: the data-store, data-frame and data-playback attributes of <html>, each written
   * only when it differs from what was written last. Notify the `status` hook when the store, frame outcome,
   * displayed timestep or level, playback, export hold or notice code changes. Resolve whenSettled() waiters once
   * nothing is pending. data-frame is the outcome of the last render: it does not turn to 'loading' while a render is
   * queued, so a script that has just changed the view awaits whenSettled() rather than reading the attribute.
   * It runs at the end of every render: on a frame that changes nothing it costs a few comparisons.
   */
  #publishStatus() {
    const published = this.#published;
    const store = this.#session.state;
    const frame = this.#frameOutcome;
    const shownT = this.#shown?.t ?? null;
    const level = this.#shown?.lod ?? null;
    const playback = this.#playbackPhase();
    const exporting = this.#exportHold !== null;
    const error = this.#notice === null ? null : this.#notice.code;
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

  /**
   * Paint the current view now and say whether the frame at the level it wants is complete. A frame is always
   * whole: the complete frame at the target level when every visible cell of it is in memory, else the complete
   * frame of the finest coarser level (the same timestep, less resolution), else the frame that is on screen already
   * if it is still complete for this view (see chooseFrame); when none is, the canvas is left as it is. Never a
   * mixture of cells, levels or timesteps. This repaints even when the frame is the one already shown; the viewer's
   * own callbacks go through #render, which leaves the canvas alone in that case. Returns {complete, ms, lod, cells}
   * for the target level.
   */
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
    const scrub = this.#playing ? null : this.#scrubMemo;
    const sampled = scrub?.sampled && scrub.lod === lod;
    if (scrub && (!scrub.sampled || sampled)) this.#loadAheadOfScrub();
    this.#updateResHint();
    const cells = this.#visibleCells(lod);
    this.#view = { lod, cells: new Set(cells.map(([row, col]) => `${row}/${col}`)) };
    if (cells.length > this.renderer.slots) {
      const generation = this.#storeGeneration;
      const timing = this.#viewTiming;
      this.#playback?.pause();
      if (generation !== this.#storeGeneration || timing !== this.#viewTiming) return { complete: false, ms: performance.now() - started, lod, cells: cells.length };
      this.#abortBackground();
      cancelAnimationFrame(this.#rafId);
      this.#rafId = 0;
      this.#frameOutcome = 'unavailable';
      this.#setLoading(false);
      this.#setProgress(0);
      this.#updateFrameDate([]);
      this.#firstFrameUnavailable?.();
      if (this.#notice?.code === 'gpu_capacity') this.#publishStatus();
      else this.#showError('View exceeds GPU capacity', `This view needs ${cells.length} GPU chunk slots, but this device can hold ${this.renderer.slots}. Zoom in to show fewer chunks or use a store with a coarser pyramid level.`, { toast: true, code: 'gpu_capacity' });
      return { complete: false, ms: performance.now() - started, lod, cells: cells.length };
    }
    const missing = cells.filter(([row, col]) => !this.#cellReady(lod, row, col, t));
    const capacityUnavailable = missing.length > 0 && this.#wave?.capacityView !== null && this.#wave?.capacityView === this.#viewTiming;
    let choice = chooseFrame({
      targetLod: lod,
      // A scrub that draws coarser than the normal level still takes a complete frame of this timestep at any level up to it.
      finestLod: this.#scrubCoarser ? this.#scrubMemo.baseLod : lod,
      coarsestLod: store.levels.length - 1,
      t,
      isReady: (frameLod, frameT) => (frameLod === lod && frameT === t ? missing.length === 0 : this.#frameReady(frameLod, frameT)),
      previous: this.#shown,
    });
    // A fast drag can skip a sampled date. Show it only when it is closer to the selection than the current image.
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
    if (timing && (painted || (same && !this.#dirty)) && this.#contrastJob === null && choice.t === t) {
      const now = performance.now();
      timing.coarseAt ??= now;
      if (choice.kind === 'target') timing.fullAt ??= now;
    }
    if (choice === null) this.#noteKept(lod, t);
    else this.#keptKey = null;
    const contrastUnavailable = this.#contrastJob?.phase === 'unavailable';
    this.#setLoading(!showing && !contrastUnavailable && !capacityUnavailable);

    if (showing) {
      this.#wave?.controller.abort();
      this.#wave = null;
      this.#setProgress(1);
      this.#gpuFill.schedule();
      if (!sampled) this.#schedulePrefetch();
    } else if (missing.length === 0) {
      // Contrast owns its recovery and retry timer; only a missing GPU slot needs another animation frame.
      if (this.#contrastJob === null) this.requestRender();
    } else if (!sampled) {
      this.#requestCells(lod, missing, t);
      if (this.store !== store || this.#viewTiming !== timing || this.t !== t) return { complete: false, ms: performance.now() - started, lod, cells: cells.length };
      if (this.#stopUnadmittedView(this.#view, store, t)) return { complete: false, ms: performance.now() - started, lod, cells: cells.length };
      // A camera change can cancel the queued upload of a cell that already arrived. Refill from this view even when
      // its wave already owns every missing read: otherwise CPU eviction can leave that cell missing on both tiers.
      this.#gpuFill.schedule();
      // Cells that failed for good no longer hold anything back: keep prefetching for the ones that work.
      if (missing.every(([row, col]) => this.#wave.failures.has(`${row}/${col}`))) {
        this.#schedulePrefetch();
      }
      if (this.#firstFrameUnavailable !== null && this.#failedForGood(missing)) this.#firstFrameUnavailable();
    }
    if (this.#retiringPumps.length) this.#abortRetiringPumps();
    // The level the view settles on, as #paintFrame tests it: a fast scrub's coarser level is not.
    const sharp = showing && (!this.#scrubCoarser || choice.lod <= this.#scrubMemo.baseLod);
    // The failures of the wave count only for its own level and timestep: a sampled scrub does not start a wave for this one.
    const wave = this.#wave;
    const failedForGood = !showing && wave !== null && wave.lod === lod && wave.t === t && this.#failedForGood(missing);
    this.#frameOutcome = contrastUnavailable || capacityUnavailable ? 'unavailable' : frameOutcome(true, showing, sharp, missing.length, failedForGood);
    this.#updateFrameDate(missing);
    if (this.#gaps.visible) this.#drawGapOverlay();
    const ms = performance.now() - started;
    if (showing) {
      this.#paintMs = painted ? ms : this.#paintMs;
      for (const resolve of this.#painted.splice(0)) resolve();
    }
    // The outcome is stored before anything publishes: hiding a toast publishes, and the status it gives is this render's.
    if (showing && this.#notice?.toast) this.#hideError();
    else this.#publishStatus();
    return { complete: showing, ms, lod, cells: cells.length };
  }

  /**
   * Draw one whole frame: upload what is not on the GPU yet, clear, draw every visible cell of the level. Returns
   * false, drawing nothing, if a cell or its first complete contrast measurement is unavailable (the canvas keeps what it shows).
   */
  #paintFrame({ lod, t, kind }, targetLod) {
    const { renderer, canvas } = this;
    const started = performance.now();
    const cells = this.#visibleCells(lod);
    renderer.newFrame();
    const uploadBefore = renderer.stats.uploadMs;
    const drawable = [];
    for (const [row, col] of cells) {
      const slots = this.#slotsFor(lod, row, col, t);
      if (!slots) return false;
      drawable.push({ row, col, slots });
    }
    // The opening overview has provisional display ranges. A resize can reset view timing before the first sharp paint.
    const sharp = kind === 'target' && (!this.#scrubCoarser || lod <= this.#scrubMemo.baseLod);
    const contrastKey = this.#contrastKey(lod, t);
    if (sharp && this.paintedT < 0 && this.#shown && extraOverviewLod(this.store.levels) !== null && this.#exposureView !== contrastKey) {
      this.#stretchLo = null;
      if (!this.#linear.manual) this.#linear.range = null;
      this.#channelRanges = null;
    }
    if (!this.#measureContrast(lod, cells, t, contrastKey)) return false;
    renderer.beginPaint(
      {
        width: canvas.width,
        height: canvas.height,
        ...this.camera,
        ...this.#productUniforms(),
        stretchLo: this.#stretchLo ?? 0,
        nodata: this.#nodata,
      },
      { clear: true },
    );
    for (const { row, col, slots } of drawable) this.#drawCell(lod, row, col, slots);
    this.#shown = { lod, t, cells: new Set(cells.map(([row, col]) => `${row}/${col}`)), kind };
    this.#dirty = false;
    // A fast scrub's coarser frame is the target only while the scrub lasts; like a fallback, it does not count as painted.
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

  /** No whole frame is ready for what was asked for, so the canvas stays as it is; probes hear about it once per request. */
  #noteKept(lod, t) {
    const key = `${lod}/${t}/${this.camera.cx}/${this.camera.cy}/${this.camera.scale}`;
    if (this.#keptKey === key) return;
    this.#keptKey = key;
    this.#frameStats.kept++;
    this.#emit({ type: 'kept', t, targetLod: lod });
  }

  /** What the frames painted so far were like: how many, how many came from a coarser level than wanted, how often none was ready. */
  get frameStats() {
    return { ...this.#frameStats };
  }

  /** The frame on the canvas: its level, timestep and kind ('target', 'fallback' or 'previous'), or null before the first. */
  get shownFrame() {
    return this.#shown ? { lod: this.#shown.lod, t: this.#shown.t, kind: this.#shown.kind } : null;
  }

  /** Whether the chunks of timestep t (data and validity mask) of one cell are in memory, decoded or already on the GPU. */
  #cellReady(lod, row, col, t) {
    const { store, renderer } = this;
    for (const ct of [t]) {
      if (!renderer.isResident(chunkKey(lod, row, col, ct)) && !store.hasCachedRaw(lod, row, col, ct)) return false;
    }
    if (store.hasMask) {
      const slot = renderer.peekSlot(chunkKey(lod, row, col, t));
      if (!(slot >= 0 && renderer.hasMaskAt(slot)) && !store.hasCachedMask(lod, row, col, t)) return false;
    }
    return true;
  }

  /** Whether every cell the view needs at this level has timestep t in memory. */
  #frameReady(lod, t) {
    return this.#visibleCells(lod).every(([row, col]) => this.#cellReady(lod, row, col, t));
  }

  /** The timeline marker shows a loading state while the frame for the timestep asked for is not on screen at the level asked for. */
  #setLoading(loading) {
    if (loading === this.#loading) return;
    this.#loading = loading;
    this.#updateTimeUi();
  }

  /**
   * Start background prefetch now and resolve with its result when it finishes or is aborted. `movie` plans it
   * for playback (the movie level, time treated as a loop) even while paused; it defaults to whether a movie plays.
   * While no store is open it does nothing and resolves null.
   */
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
    // A movie plans no more timesteps than its decoded startup/refill window holds (compressed-only speculation must not push
    // those frames out), and, on a link that limits it, no further ahead than the next few seconds of playback at the speed it
    // delivers: the rest would be fetched for nothing if it stops.
    let maxSteps;
    if (movie) {
      maxSteps = this.#playbackCapacity(lod) + 1 + BUFFER_BATCH;
      if (this.#playback?.linkLimited) maxSteps = Math.min(maxSteps, Math.ceil(LINK_PREFETCH_SECONDS * this.#playback.effectiveStepsPerSecond) + 1);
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
          this.#gpuFill.schedule();
          this.#prefetchMask(chunkLod, row, col, t, abort.signal);
          this.#recheckFrame();
        },
      })
      .then((result) => {
        for (const { key, error } of result.errors) console.error(`prefetch failed for chunk ${key}:`, redactText(error));
        return result;
      });
    // The new job has claimed the requests it shares with the old one (the store plans synchronously): now the old one can stop.
    previous?.abort();
    return job;
  }

  /**
   * Prefetch the loop at the coarsest useful level (the level of a view four times further out than the more
   * zoomed-out of the camera and the fitted view; for a store a few cells wide that is its last level, one cell), so
   * that some complete frame is in memory for every timestep. A store with a small extra overview instead warms a
   * sparse grid of dates in both directions, without wrapping at the ends of the timeline. It uses the
   * playing prefetch, which the store's idle limit does not apply to, but as an ambient job, which does not count as the
   * user playing; the horizon prefetch of the current level goes on as before. It plans as many timesteps as the measured
   * link carries in COARSE_LOOP_SECONDS (the whole loop on all but a slow link), nearest first. It runs once per view: again
   * only when the level or its cells change, after a jump in time, or when the playhead has moved a quarter of the window away.
   */
  #prefetchCoarseLoop() {
    const { store } = this;
    if (this.lodOverride !== null || this.#exportHold) return;
    const usefulLod = this.#lodForScale(Math.min(this.camera.scale, this.fitScale) / 4);
    const overview = extraOverviewLod(store.levels);
    const sparse = overview !== null && overview <= usefulLod + 1;
    const lod = Math.max(sparse ? overview : usefulLod, this.#view.lod);
    this.#coarseLoopLod = lod;
    const cells = this.#visibleCells(lod);
    const key = `${lod}:${cells.map(([row, col]) => `${row}/${col}`).join(',')}`;
    if (cells.length === 0) return;
    const count = store.times.length;
    const steps = coarseLoopSteps({ bytesPerStep: this.#wireBytesPerStep(lod, cells), bandwidth: store.bandwidthEstimate(), count });
    const current = this.#coarseLoop;
    const stepStride = sparse ? SCRUB_PREVIEW_STRIDE : 1;
    if (current?.key === key && !coarseLoopDrifted({ t: this.t, planned: current.t, steps: current.steps * stepStride, count })) return;
    const controller = new AbortController();
    const loop = { key, controller, t: this.t, steps };
    this.#coarseLoop = loop;
    store
      .prefetch({
        lod,
        cells,
        t: this.t,
        direction: this.#direction,
        behindFactor: sparse ? 1 : BEHIND_FACTOR_PLAYING,
        loop: !sparse,
        stepStride,
        playing: true,
        ambient: true,
        maxSteps: steps < count ? steps : undefined,
        masks: store.hasMask,
        signal: controller.signal,
        onChunk: (chunkLod, row, col, t) => {
          this.#prefetchMask(chunkLod, row, col, t, controller.signal);
          this.#recheckFrame();
        },
      })
      .then((result) => {
        for (const { key: chunk, error } of result.errors) console.error(`coarse loop: prefetch failed for chunk ${chunk}:`, redactText(error));
        // Chunks that failed are planned again the next time the view settles; the store leaves a failed cell alone for a while.
        if (result.errors.length > 0 && this.#coarseLoop === loop) this.#coarseLoop = null;
      });
    // The new plan has taken over the requests it shares with the old one: now the old one can stop.
    current?.controller.abort();
  }

  /** A chunk landed in memory while the frame that was asked for is not on screen: it may have made a whole frame possible. */
  #recheckFrame() {
    if (this.#loading) this.requestRender();
  }

  /** A chunk the prefetch just decoded needs its validity mask too: read it (a no-op without a mask) and refill the GPU window. */
  #prefetchMask(lod, row, col, t, signal) {
    if (!this.store.hasMask) return;
    this.store.getMask(lod, row, col, t, { signal }).then(
      () => this.#gpuFill.schedule(),
      (error) => {
        if (error.name !== 'AbortError') console.error(`prefetch failed for the mask of chunk ${chunkKey(lod, row, col, t)}:`, redactText(error));
      },
    );
  }

  #createPlayback() {
    return new Playback({
      count: this.store.times.length,
      stepsPerSecond: this.#speed,
      getIndex: () => this.t,
      goTo: (index, direction) => this.goToTime(index, { playing: true, direction }),
      isReady: (index) => this.isTimestepReady(index),
      linkSteps: () => this.#linkStepsAhead(),
      prepare: (indices) => this.#fillBuffer(indices),
      maxAhead: () => this.#playbackCapacity(),
      onChange: () => this.#updatePlayUi(),
    });
  }

  /** Future whole frames retained at the current level. Reserve the shown frame and one demand batch;
   * loopFits also accounts for masks and leaves headroom for unrelated cached chunks. Re-evaluate after
   * camera, pinned-level or cache-budget changes rather than freezing a startup estimate. */
  #playbackCapacity(lod = this.#targetLod()) {
    const cells = this.#visibleCells(lod).length;
    let lo = 0;
    let hi = this.store.times.length;
    while (lo < hi) {
      const frames = Math.ceil((lo + hi) / 2);
      if (this.store.loopFits(lod, cells, frames)) lo = frames;
      else hi = frames - 1;
    }
    // A loop that fits can stay fully warm; otherwise use a rolling window with room for refills.
    return lo >= this.store.times.length ? lo - 1 : Math.max(1, lo - 1 - BUFFER_BATCH);
  }

  /**
   * Playback or a scrub wants these timesteps (the next ones, nearest first) in memory: load the ones that are not, a
   * few at a time and at demand priority, in order, until they all are or playback stops or the scrub ends. They are
   * loaded at the level in use, or at `lod` (the probe of a scrub). The next one starts as soon as one lands, so the few
   * stay in flight. A new request replaces the list of a pump that is already running; the store shares the fetches.
   */
  #fillBuffer(indices, { lod = null, sampled = false } = {}) {
    const pump = lod === null ? (this.#bufferPump ??= { wanted: [], lod: null, running: false, controller: null }) : (this.#probePump ??= { wanted: [], lod, running: false, controller: null });
    pump.wanted = indices;
    pump.lod = sampled ? this.#scrubMemo.lod : lod;
    pump.sampled = sampled;
    // A scrub over timesteps that are in memory asks for none: no controller, no checks of what is ready, nothing on the wire.
    if (pump.running || indices.length === 0) return;
    pump.running = true;
    pump.controller = new AbortController();
    this.#runBufferPump(pump);
  }

  async #runBufferPump(pump) {
    const { signal } = pump.controller;
    const { store } = this;
    // Held from the first timestep it asks for to the end of the run, so that prefetch does not start in the gap between one landing and the next being asked for.
    let release = null;
    let failed = null;
    // The timesteps on the wire, and those that landed and are still not in memory: the cache cannot keep them, so asking again would never end.
    const loading = new Map();
    const unkept = new Set();
    let wanted = pump.wanted;
    try {
      while (!signal.aborted) {
        const lod = pump.lod ?? this.#targetLod();
        if (pump.wanted !== wanted) {
          wanted = pump.wanted;
          unkept.clear();
        }
        const size = pump.sampled ? 1 : this.#bufferBatch(lod);
        for (const t of nextPumpSteps({ wanted, isReady: (step) => this.#frameReady(lod, step), loading, unkept, size })) {
          release ??= store.holdDemand();
          loading.set(
            t,
            this.#loadTimestep(lod, t, signal).then(() => {
              loading.delete(t);
              if (!signal.aborted) {
                if (!this.#frameReady(lod, t)) unkept.add(t);
                if (pump.sampled) this.#recheckFrame();
              }
            }),
          );
        }
        if (loading.size === 0) break;
        await Promise.race(loading.values());
      }
    } catch (error) {
      if (error.name !== 'AbortError') failed = error;
    } finally {
      release?.();
      pump.running = false;
    }
    if (pump !== this.#bufferPump && pump !== this.#probePump) return;
    if (failed && this.#playing) {
      console.error('playback: could not fill the buffer:', failed);
      this.#playback?.pause();
      this.#showError('Playback paused', `${failed.name}: ${failed.message}`, { toast: true, code: 'playback_failed' });
    } else if (failed) {
      console.error('scrub: could not load the timesteps ahead:', failed);
    }
  }

  /** Timesteps the buffer loads at once, at demand priority: BUFFER_BATCH, or fewer on a link that carries less (see bufferBatch), for a scrub as for a movie. */
  #bufferBatch(lod) {
    return bufferBatch({ bytesPerStep: this.#wireBytesPerStep(lod, this.#visibleCells(lod)), bandwidth: this.store.bandwidthEstimate(), max: BUFFER_BATCH });
  }

  /** Stop both pumps. For a scrub handoff, only their current requests survive until the replacement frame claims what it needs. */
  #stopBufferPumps({ handoff = false } = {}) {
    for (const pump of [this.#bufferPump, this.#probePump]) {
      if (!pump?.controller) continue;
      if (handoff && pump.running) {
        pump.wanted = [];
        this.#retiringPumps.push(pump.controller);
      } else {
        pump.controller.abort();
      }
    }
    this.#bufferPump = null;
    this.#probePump = null;
    if (!handoff) this.#abortRetiringPumps();
  }

  #abortRetiringPumps() {
    for (const controller of this.#retiringPumps.splice(0)) controller.abort();
  }

  #stopProbe() {
    this.#probePump?.controller?.abort();
    this.#probePump = null;
  }

  /** The chunks of timestep t of every visible cell of a level, with their masks, at demand priority. */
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

  /** Tell the embed bridge (if there is one). Its failure must not break the viewer. */
  #hook(name, payload) {
    try {
      this.hooks[name]?.(payload);
    } catch (error) {
      console.error(`embed hook "${name}" failed:`, redactText(error));
    }
  }

  #abortBackground() {
    this.#stopBufferPumps();
    this.#coarseLoop?.controller.abort();
    this.#coarseLoop = null;
    this.#wave?.controller.abort();
    this.#wave = null;
    this.#gpuFill.cancel();
    clearTimeout(this.#prefetchTimer);
    this.#prefetchTimer = 0;
    this.#prefetchAbort?.abort();
    this.#prefetchAbort = null;
  }

  #configurePool(store) {
    const { renderer } = this;
    const first = store.levels[0];
    const wanted = store.levels.reduce((n, l) => n + l.gridRows * l.gridCols * l.nTime, 0);
    const bytesPerSample = first.chunkBytes / (first.nBand * first.chunkWidth * first.chunkHeight);
    const slots = renderer.planSlots(first.nBand, first.chunkWidth, first.chunkHeight, POOL_BUDGET_BYTES, wanted, bytesPerSample, store.hasMask, store.compactCacheEnabled);
    renderer.configure({ dtype: store.dtype, nBand: first.nBand, chunkWidth: first.chunkWidth, chunkHeight: first.chunkHeight, slots, hasMask: store.hasMask, compact: store.compactCacheEnabled });
    this.#maxVisibleCells = Math.floor(slots / 2);
  }

  #resizeCanvas() {
    const dpr = window.devicePixelRatio || 1;
    const rect = this.canvas.parentElement.getBoundingClientRect();
    this.canvas.width = Math.max(1, Math.round(rect.width * dpr));
    this.canvas.height = Math.max(1, Math.round(rect.height * dpr));
  }

  /** The level for a camera scale (canvas pixels per level-0 pixel), before limits on the number of cells. */
  #lodForScale(scale) {
    return clamp(Math.floor(Math.log2(1 / scale) + LOD_BIAS + 1e-9), 0, this.store.levels.length - 1);
  }

  /** The level the viewer shows while not playing: sharp enough for the screen, few enough cells for the texture pool. */
  #normalLod() {
    const maxLod = this.store.levels.length - 1;
    let lod = this.#lodForScale(this.camera.scale);
    while (lod < maxLod && this.#visibleCells(lod).length > this.#maxVisibleCells) lod++;
    return lod;
  }

  /**
   * The level to draw at. While a movie plays (or `asPlaying`), the first level from the normal one on where the
   * whole loop for the visible cells fits the decoded cache and, for a loop not in memory yet, where the link can
   * feed it (chooseMovieLevel), but never coarser than the level the viewer would pick at 4x zoom-out. A playing
   * movie keeps its level until the camera, the speed or the playback state changes. While the user scrubs fast
   * the level is the one the link can feed at the scrub speed (see #scrubLod). A level pinned with lodOverride is left alone.
   */
  #targetLod({ asPlaying = this.#playing } = {}) {
    if (this.lodOverride !== null) return this.lodOverride;
    const baseLod = this.#normalLod();
    const deepestLod = Math.max(baseLod, this.#lodForScale(this.camera.scale / 4));
    let choice = { lod: baseLod, reason: null, detail: null };
    if (asPlaying) {
      const key = `${this.#playEpoch}|${baseLod}|${deepestLod}|${this.#visibleCells(baseLod).length}|${this.#speed}`;
      if (this.#playing && this.#movieMemo?.key === key) choice = this.#movieMemo;
      else {
        const links = new Map();
        const { lod, reason } = chooseMovieLevel({
          baseLod,
          deepestLod,
          fits: (candidate) => this.store.loopFits(candidate, this.#visibleCells(candidate).length),
          linkOk: (candidate) => {
            const link = this.#linkCheck(candidate);
            links.set(candidate, link);
            return link.ok;
          },
        });
        choice = { key, lod, reason, detail: this.#movieDetail(reason, links.get(baseLod)) };
        if (this.#playing) this.#movieMemo = choice;
      }
    }
    this.#movie = { baseLod, lod: choice.lod, reason: choice.reason, detail: choice.detail };
    return asPlaying ? choice.lod : this.#scrubLod(baseLod, deepestLod);
  }

  /**
   * The level to draw at while the user scrubs (a drag on the timeline, repeated arrow keys), from how much of the
   * scrub is loaded already: the sharpest level with the next LOOKAHEAD_SECONDS of timesteps in memory, kept until
   * its buffer runs low (chooseScrubLevel), down to `deepestLod`. A fast scrub that exhausts this buffer can use the
   * small extra overview. The normal level when nobody scrubs.
   * It is decided once per step, so chunks landing between two steps do not change the level of a frame that is
   * on its way; the frame, the prefetch window and the eviction order all follow it through #view. When the browser
   * asks to save data (savesData), the scrub stays at the coarsest of those levels.
   */
  #scrubLod(baseLod, deepestLod) {
    const speed = this.#scrub.speed(performance.now());
    if (speed === 0) return baseLod;
    const saving = savesData(globalThis.navigator?.connection);
    const key = `${this.#scrub.latestAt}|${baseLod}|${deepestLod}|${this.#visibleCells(baseLod).length}|${saving}`;
    if (this.#scrubMemo?.key !== key) {
      const choice = chooseScrub({
        speed,
        t: this.t,
        direction: this.#direction,
        count: this.store.times.length,
        baseLod,
        deepestLod,
        cellCount: (lod) => this.#visibleCells(lod).length,
        saving,
        held: this.#scrubMemo?.lod,
        ready: (candidate, need) => this.#readyAhead(candidate, need),
      });
      const overview = extraOverviewLod(this.store.levels);
      const sampled = overview !== null && overview > choice.lod && overview <= deepestLod + 1
        && speed > PROBE_MAX_NEED && choice.need > 0 && choice.lod === choice.levels.at(-1)
        && this.#readyAhead(choice.lod, choice.need) < choice.need;
      this.#scrubMemo = { key, baseLod, saving, ...choice, lod: sampled ? overview : choice.lod, sampled };
    }
    return this.#scrubMemo.lod;
  }

  /** How many timesteps in a row after the one on screen, the way the scrub is going, have a complete frame in memory at `lod`; counted up to `limit`. */
  #readyAhead(lod, limit) {
    const steps = stepsAhead({ t: this.t, direction: this.#direction, count: this.store.times.length, limit });
    return readyRun(steps, (step) => this.#frameReady(lod, step));
  }

  /**
   * Load ahead of a scrub, at demand priority so the next step does not cancel it: the level in use, and, while that
   * level has everything it is asked to hold, a probe of the next sharper one with what is spare, so that a step up
   * can happen (planScrubLoads). The probe stops the moment the level in use has something to load again. A scrub with
   * one level to choose from is left to the prefetch window. A scrub that saves data never probes. The sampled
   * overview keeps just one lookahead read in flight as the selected date changes.
   */
  #loadAheadOfScrub() {
    const { lod, levels, need, saving, sampled } = this.#scrubMemo;
    const count = this.store.times.length;
    if (this.#bufferPump && this.#bufferPump.sampled !== sampled) this.#stopBufferPumps({ handoff: true });
    if (sampled) {
      if (!this.#bufferPump) this.#dropSpeculativeFetches({ coarseLoop: true });
      const steps = scrubPreviewSteps({ t: this.t, direction: this.#direction, count, need });
      this.#fillBuffer(steps, { sampled: true });
      this.#wave?.controller.abort();
      this.#wave = null;
      return;
    }
    const requests = scrubPumpRequests({ saving, t: this.t, direction: this.#direction, count, levels, lod, need, isReady: (candidate, step) => this.#frameReady(candidate, step) });
    if (requests === null) return;
    this.#fillBuffer(requests.fill);
    if (requests.probe) this.#fillBuffer(requests.probe.steps, { lod: requests.probe.lod });
    else this.#stopProbe();
  }

  /**
   * Whether the link can feed a movie at this level: the wire bytes of one step (the visible cells, at the
   * compression the caches show) times the speed, for the part of the loop not in memory yet, against the
   * measured bandwidth (see linkAllows). The numbers go in the hint's tooltip.
   */
  #linkCheck(lod) {
    const { store } = this;
    const bandwidth = store.bandwidthEstimate();
    const cells = this.#visibleCells(lod);
    const count = store.times.length;
    let cold = 0;
    for (const [row, col] of cells) for (let t = 0; t < count; t++) if (!store.hasCachedRaw(lod, row, col, t)) cold++;
    const bytesPerStep = this.#wireBytesPerStep(lod, cells);
    // The speed asked for, not the one the link leaves (#linkStepsAhead): the level is the one that can feed what was asked for.
    const stepsPerSecond = this.#playback?.displayStepsPerSecond ?? this.#speed;
    const coldFraction = cells.length === 0 ? 0 : cold / (cells.length * count);
    return { ok: linkAllows({ bytesPerStep, stepsPerSecond, coldFraction, bandwidth }), cells: cells.length, bytesPerStep, stepsPerSecond, coldFraction, bandwidth };
  }

  /** Bytes on the wire for one timestep of `cells` at `lod`: what the chunks of that level took so far (chunks are stored padded to the chunk size). */
  #wireBytesPerStep(lod, cells) {
    return cells.length * this.store.chunkWireBytes(lod);
  }

  /**
   * How many steps per second the link can feed at the level the movie plays at: the frames of the next LINK_WINDOW_SECONDS
   * of playback at the requested speed that are not in memory have to come over the link before the playhead reaches them
   * (see linkSteps). A movie running into frames it has not loaded slows down to what the link feeds, and speeds up again
   * over frames it has.
   * Infinity when nothing is playing, nothing is measured or nothing is missing. The playback object asks on every frame, so the
   * verdict is kept for LINK_STEPS_REFRESH_MS.
   */
  #linkStepsAhead() {
    if (!this.store || !this.#playing) return Infinity;
    const now = performance.now();
    if (this.#linkVerdict !== null && now - this.#linkVerdict.at < LINK_STEPS_REFRESH_MS) return this.#linkVerdict.steps;
    const count = this.store.times.length;
    const lod = this.#targetLod({ asPlaying: true });
    const cells = this.#visibleCells(lod);
    const requested = this.#playback?.displayStepsPerSecond ?? this.#speed;
    const window = Math.min(count - 1, Math.max(1, Math.ceil(LINK_WINDOW_SECONDS * requested)));
    const coldAhead = [];
    for (let k = 1; k <= window; k++) if (!this.#frameReady(lod, (this.t + k) % count)) coldAhead.push(k);
    const steps = cells.length === 0 ? Infinity : linkSteps({ bytesPerStep: this.#wireBytesPerStep(lod, cells), coldAhead, bandwidth: this.store.bandwidthEstimate() });
    this.#linkVerdict = { at: now, steps };
    return steps;
  }

  /** The tooltip of the resolution hint: what ruled out the normal level. */
  #movieDetail(reason, baseLink) {
    if (reason === null) return null;
    const parts = [];
    if (reason.includes('memory')) parts.push('the whole loop does not fit the decoded cache at the normal level');
    if (reason.includes('link') && baseLink?.bandwidth) {
      const need = baseLink.bytesPerStep * baseLink.stepsPerSecond * baseLink.coldFraction;
      parts.push(`the link: ${baseLink.cells} cells at about ${formatBytes(baseLink.bytesPerStep)} per step, ${Math.round(baseLink.stepsPerSecond)}/s, ${Math.round(baseLink.coldFraction * 100)} % not in memory needs ${formatRate(need)}; measured ${formatRate(baseLink.bandwidth)}, limit 70 %`);
    }
    return parts.join('; ');
  }

  /** While a movie plays: the normal level, the level it plays at (coarser when the loop would not fit the cache or the link cannot feed it), and why. */
  get movieInfo() {
    return { ...this.#movie, playing: this.#playing };
  }

  /** Cells of `lod` intersecting the canvas, as [row, col]. */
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

  /**
   * GPU slots for the true-value chunk and its optional validity mask, or null while anything is missing.
   */
  #slotsFor(lod, row, col, t, renderer = this.renderer) {
    const data = this.#slotForChunk(lod, row, col, t, renderer);
    if (data < 0) return null;
    if (!this.store.hasMask) return { data, mask: -1 };
    return this.#uploadMask(lod, row, col, t, data, renderer) ? { data, mask: data } : null;
  }

  /** Whether slot `slot` holds the mask of timestep t of a cell, uploading it from the cache if it is not there yet. */
  #uploadMask(lod, row, col, t, slot, renderer) {
    if (renderer.hasMaskAt(slot)) return true;
    const mask = this.store.peekMask(lod, row, col, t);
    if (!mask) return false;
    renderer.uploadMask(slot, mask);
    return true;
  }

  /** The validity mask of a cell at t, fetched at the priority of the cell's data; resolves null for a store without a mask. */
  #maskRead(lod, row, col, t, signal, background = false) {
    return this.store.hasMask ? this.store.getMask(lod, row, col, t, { signal, background }) : null;
  }

  #slotForChunk(lod, row, col, t, renderer) {
    const key = chunkKey(lod, row, col, t);
    const resident = renderer.slotOf(key);
    if (resident >= 0) return resident;
    const data = this.store.peekCompact(lod, row, col, t) ?? this.store.peekRaw(lod, row, col, t);
    return data ? renderer.upload(key, { lod, row, col, t }, data) : -1;
  }

  /** Whether frames are drawn one after the other (see framesInSequence): a scrub, a movie that is not buffering, or a camera that is moving. */
  get #framesInSequence() {
    return framesInSequence({
      scrubbing: this.#scrubTimer !== 0,
      playing: this.#playing,
      buffering: this.#playback?.buffering ?? false,
      sinceCameraMoveMs: performance.now() - this.#cameraMovedAt,
    });
  }

  /** The display's frame period: as measured while a movie plays, else 60 Hz. */
  get #frameMs() {
    return this.#playback?.frameMs ?? 1000 / 60;
  }

  /**
   * Keep a window of timesteps around t resident in the texture pool, as wide as the pool holds for the
   * visible cells and reaching further in the scrub direction (wrapping past the last timestep while a movie plays), so the next steps are uniform changes
   * instead of uploads. Uploads come from the decoded cache in slices of GPU_UPLOAD_SLICE_MS, which #gpuFill spaces out. Returns
   * whether the window has more to upload.
   */
  #fillGpuWindow() {
    const view = this.#view;
    const { lod, cells } = view;
    const { store, renderer, t } = this;
    if (cells.size === 0) return false;
    const steps = Math.max(1, Math.floor((renderer.slots * GPU_FILL_FRACTION) / (cells.size)));
    const timesteps = this.#gpuWindow.timesteps(store.times.length, t, { direction: this.#direction, behindFactor: this.#behindFactor, loop: this.#playing }, steps);
    const sliceMs = Math.min(GPU_UPLOAD_SLICE_MS, this.#frameMs * GPU_SLICE_FRACTION_OF_FRAME);
    const started = performance.now();
    for (const tt of timesteps) {
      for (const ct of [tt]) {
        for (const key of cells) {
          const [row, col] = key.split('/').map(Number);
          const chunk = chunkKey(lod, row, col, ct);
          let slot = renderer.peekSlot(chunk);
          if (slot < 0) {
            const data = store.peekCompact(lod, row, col, ct) ?? store.peekRaw(lod, row, col, ct);
            if (!data) continue;
            slot = renderer.upload(chunk, { lod, row, col, t: ct }, data, { background: true });
          }
          if (slot >= 0 && store.hasMask && !renderer.hasMaskAt(slot)) {
            const mask = store.peekMask(lod, row, col, ct);
            if (mask) renderer.uploadMask(slot, mask);
          }
          if (performance.now() - started > sliceMs) return true;
        }
      }
    }
    this.#refillUnretainedCell(view, store, t);
    return false;
  }

  /** Finish current original reads, then recover one lost cell at a time; a lost refill has a bounded retry history. */
  #refillUnretainedCell(view, store, t) {
    const wave = this.#wave;
    if (this.#rafId || this.store !== store || this.#view !== view || !wave || wave.lod !== view.lod || wave.t !== t ||
      this.t !== t || wave.controller.signal.aborted || wave.capacityView !== null) return;
    const cells = [...view.cells].map(key => ({ key, row: Number(key.split('/')[0]), col: Number(key.split('/')[1]) }));
    // A delayed original data or mask read could evict a recovered chunk. Network cooldowns retain their own retry policy.
    if (cells.some(({ key }) => {
      const phase = wave.cells.get(key)?.phase;
      return phase === 'pending' || phase === 'recovering' || (phase === 'failed' && wave.failures.get(key) <= MAX_CELL_RETRIES);
    })) return;
    const onGpu = ({ row, col }) => {
      const slot = this.renderer.peekSlot(chunkKey(view.lod, row, col, t));
      return slot >= 0 && (!store.hasMask || this.renderer.hasMaskAt(slot));
    };
    for (const cell of cells) if (wave.cells.get(cell.key)?.phase === 'recovered') {
      const entry = wave.cells.get(cell.key);
      if (!onGpu(cell) && (this.#cellReady(view.lod, cell.row, cell.col, t) || entry.refills >= MAX_CELL_RECOVERIES)) {
        this.#cacheUnavailable(view, store, wave, cells, t);
        return;
      }
      // A late offscreen demand can displace a completed refill. Retry that loss within the same bounded cell history.
      entry.phase = 'ready';
    }
    const lost = cells.filter(({ key, row, col }) => wave.cells.get(key)?.phase === 'ready' && !this.#cellReady(view.lod, row, col, t));
    if (lost.length === 0) return;
    const { key, row, col } = lost[0];
    const entry = wave.cells.get(key);
    entry.phase = 'recovering';
    ++entry.refills;
    this.#loadCells(wave, [[row, col]]);
  }

  /** A proven capacity failure with no admitted data must settle even when the page grants no animation frame. */
  #stopUnadmittedView(view, store, t) {
    const wave = this.#wave;
    if (this.#rafId || this.store !== store || this.#view !== view || !wave || wave.lod !== view.lod || wave.t !== t ||
      this.t !== t || wave.controller.signal.aborted || wave.capacityView !== null) return false;
    // Missing entries can be historical evictions. Raw chunk size proves non-admission only outside compact mode.
    if (store.maxCacheBytes !== 0 && (store.compactCacheEnabled || store.maxCacheBytes >= store.level(view.lod).chunkBytes)) return false;
    const cells = [];
    for (const key of view.cells) {
      const phase = wave.cells.get(key)?.phase;
      const [row, col] = key.split('/').map(Number);
      if ((phase !== 'ready' && phase !== 'recovered') || store.hasCachedRaw(view.lod, row, col, t) ||
        this.renderer.isResident(chunkKey(view.lod, row, col, t))) return false;
      cells.push({ key, row, col });
    }
    if (cells.length === 0) return false;
    this.#cacheUnavailable(view, store, wave, cells, t);
    return true;
  }

  /** All current reads finished, but a cell could not survive until upload. Settle before notifying any reentrant hook. */
  #cacheUnavailable(view, store, wave, cells, t) {
    const timing = this.#viewTiming;
    const current = () => this.store === store && this.#view === view && this.#wave === wave && this.t === t &&
      this.#viewTiming === timing && this.#rafId === 0;
    if (!current()) return;
    const outgoing = [wave.controller, ...this.#retiringPumps.splice(0)];
    this.#cancelContrast();
    wave.capacityView = timing;
    this.#frameOutcome = 'unavailable';
    this.#dirty = true;
    this.#setLoading(false);
    this.#setProgress(0);
    this.#updateFrameDate(cells.map(({ row, col }) => [row, col]));
    this.#firstFrameUnavailable?.();
    const status = { ...this.status, error: { code: 'cache_capacity', toast: true } };
    for (const resolve of this.#settledWaiters.splice(0)) resolve(status);
    // Only outgoing work is aborted, after every state write. A new view replaces this terminal wave.
    queueMicrotask(() => { for (const controller of outgoing) controller.abort(); });
    const title = 'View cannot be held in memory';
    const message = 'Increase the viewer cache budget, zoom in, or use a store with smaller chunks, then reopen it.';
    this.#publishErrorNotice(title, message, { toast: true, code: 'cache_capacity' });
    if (current()) this.#hook('error', { code: 'cache_capacity', title, message });
  }

  /** Eviction order for decoded chunks and texture slots: outside the view first, then by scrub cost from t. */
  #chunkScore(meta) {
    const cell = `${meta.row}/${meta.col}`;
    const visible = meta.lod === this.#view.lod && this.#view.cells.has(cell);
    // The frame on screen may be a coarser level or an earlier timestep than the view asks for; it must stay drawable.
    const shown = this.#shown;
    const onScreen = shown !== null && meta.lod === shown.lod && shown.cells.has(cell) && meta.t === shown.t;
    // The coarse loop is what a frame falls back to whatever the timestep: it stays ahead of everything else that is not on screen.
    const rank = visible || onScreen ? 0 : meta.lod === this.#coarseLoopLod ? COARSE_LOOP_RANK : 1e6;
    const cost = scrubCost(meta.t - this.t, this.#direction, this.#behindFactor, this.#playing ? this.store.times.length : null);
    return rank + cost;
  }

  /**
   * Eviction order for the decoded-chunk cache: like #chunkScore, except the chunks an export is recording
   * from are kept ahead of everything else, so the viewer's own prefetch cannot push them out mid-export.
   */
  #storeScore(meta) {
    const hold = this.#exportHold;
    if (hold && meta.lod === hold.lod && hold.cells.has(`${meta.row}/${meta.col}`)) return -1;
    return this.#chunkScore(meta);
  }

  #drawCell(lod, row, col, slots, renderer = this.renderer) {
    const level = this.store.levels[lod];
    const factor = 2 ** lod;
    const { width, height } = this.store.cellExtent(lod, row, col);
    renderer.drawCell(
      { x: col * level.chunkWidth * factor, y: row * level.chunkHeight * factor, w: width * factor, h: height * factor },
      { w: width, h: height },
      slots.data,
      slots.mask,
    );
  }

  /** What the shader needs to color the current product: inputs, the stored-to-physical conversion, and the display mode. */
  #productUniforms() {
    const product = this.products[this.productIndex];
    const display = this.#display(product);
    return {
      shader: product.shader,
      inputs: inputIndices(product, this.bandChoice),
      ...inputConversion(product, this.bands, this.bandChoice),
      display: display.mode,
      range: display.range,
      colormap: this.colormap,
    };
  }

  /**
   * How the product is shown (see displayMode): a linear stretch that is not fixed uses the measured or user-set range,
   * and a per-channel one the ranges measured for its channels.
   */
  #display(product) {
    const display = displayMode(product, this.bands, this.bandChoice, this.dtype);
    if (display.perChannel) return { ...display, range: this.#channelRanges ?? [0, 1] };
    return display.mode === 'linear' && !display.fixed ? { ...display, range: this.#linear.range ?? [0, 1] } : display;
  }

  #usesLinearRange() {
    const display = displayMode(this.products[this.productIndex], this.bands, this.bandChoice, this.dtype);
    return display.mode === 'linear' && !display.fixed;
  }

  #usesChannelRanges() {
    return Boolean(displayMode(this.products[this.productIndex], this.bands, this.bandChoice, this.dtype).perChannel);
  }

  /** Cancel after the caller finishes its state changes: custom fetch abort observers may reenter loadStore(). */
  #cancelContrast() {
    const job = this.#contrastJob;
    this.#contrastJob = null;
    if (!job) return;
    clearTimeout(job.retryTimer);
    queueMicrotask(() => job.controller.abort());
  }

  #invalidateContrast() {
    this.#dirty = true;
    ++this.#contrastRevision;
    this.#exposureView = null;
    this.#cancelContrast();
  }

  #contrastKey(lod, t) {
    return [this.#storeGeneration, this.#contrastRevision, lod, t, this.t, this.productIndex, this.bandChoice,
      this.camera.cx, this.camera.cy, this.camera.scale, this.canvas.width, this.canvas.height].join('/');
  }

  /** The same sample positions for cached and recovered reads, either whole-cell or clipped to the viewport. */
  #contrastPixels(lod, row, col, viewportOnly) {
    const level = this.store.levels[lod];
    const { width, height } = this.store.cellExtent(lod, row, col);
    const factor = 2 ** lod;
    const { cx, cy, scale } = this.camera;
    const x0 = viewportOnly ? Math.max(0, Math.ceil((cx - this.canvas.width / 2 / scale) / factor - col * level.chunkWidth)) : 0;
    const x1 = viewportOnly ? Math.min(width, Math.ceil((cx + this.canvas.width / 2 / scale) / factor - col * level.chunkWidth)) : width;
    const y0 = viewportOnly ? Math.max(0, Math.ceil((cy - this.canvas.height / 2 / scale) / factor - row * level.chunkHeight)) : 0;
    const y1 = viewportOnly ? Math.min(height, Math.ceil((cy + this.canvas.height / 2 / scale) / factor - row * level.chunkHeight)) : height;
    const sampleWidth = x1 - x0;
    const count = Math.max(0, sampleWidth) * Math.max(0, y1 - y0);
    const stride = Math.max(1, Math.floor(count / STRETCH_SAMPLES_PER_CELL));
    const pixels = [];
    for (let i = 0; i < count; i += stride) pixels.push([x0 + i % sampleWidth, y0 + Math.floor(i / sampleWidth)]);
    return pixels;
  }

  /** Ratios (NDVI/NDWI) and linear products do not read shadow lift; Water tones its green background and does. */
  #needsShadowStretch() {
    const product = this.products[this.productIndex];
    return displayMode(product, this.bands, this.bandChoice, this.dtype).mode === 'reflectance' && product.id !== 'ndvi' && product.id !== 'ndwi';
  }

  /** Null is an incomplete CPU view; [] is a complete view with no valid samples. Never accept a subset. */
  #sampleCells(lod, cells, t, viewportOnly = false) {
    const { store } = this;
    const samples = [];
    for (const [row, col] of cells) {
      const mask = store.hasMask ? store.peekMask(lod, row, col, t) : null;
      if (store.hasMask && !mask) return null;
      for (const [x, y] of this.#contrastPixels(lod, row, col, viewportOnly)) {
        if (mask && mask[y * store.levels[lod].chunkWidth + x] === 0) continue;
        const values = store.samplePixel(lod, row, col, t, x, y);
        if (!values) return null;
        samples.push(values);
      }
    }
    return samples;
  }

  /** Keep a complete previous range while recovering; without one, keep the previous frame instead of drawing [0, 1]. */
  #measureContrast(lod, cells, t, key) {
    if (this.#contrastJob && this.#contrastJob.key !== key) this.#cancelContrast();
    const shadow = this.#needsShadowStretch();
    if (shadow && this.#stretchLo === null && ['red', 'green', 'blue'].some((common) => findBand(this.bands, common) < 0)) this.#stretchLo = 0;
    const stretch = shadow && this.#stretchLo === null;
    const linear = this.#usesLinearRange() && (this.#linear.range === null || this.#autoExposure) && this.#exposureView !== key;
    const channels = this.#usesChannelRanges() && (this.#channelRanges === null || this.#autoExposure) && this.#exposureView !== key;
    if (stretch || linear || channels) {
      const full = stretch ? this.#sampleCells(lod, cells, t) : null;
      const range = linear || channels ? (!this.#autoExposure && full !== null ? full : this.#sampleCells(lod, cells, t, this.#autoExposure)) : null;
      const need = { stretch, linear, channels };
      if ((stretch && full === null) || ((linear || channels) && range === null)) this.#recoverContrast(lod, cells, t, key, need);
      else {
        this.#cancelContrast();
        this.#acceptContrast(full, range, key, need);
      }
    } else this.#exposureView = key;
    return this.#contrastJob?.phase !== 'unavailable' && (!shadow || this.#stretchLo !== null) &&
      (!this.#usesLinearRange() || this.#linear.range !== null || this.#exposureView === key) &&
      (!this.#usesChannelRanges() || this.#channelRanges !== null || this.#exposureView === key);
  }

  #acceptContrast(full, range, key, need) {
    if (need.stretch) this.#stretchLo = this.#computeStretch(full);
    if (need.linear) this.#measureLinear(range);
    if (need.channels) this.#measureChannelRanges(range);
    this.#exposureView = key;
  }

  /** One cell at a time, at most ~600 pixel samples and one data/mask pair in flight, even below a one-cell cache cap. */
  #recoverContrast(lod, cells, t, key, need) {
    if (this.#contrastJob) return;
    const store = this.store;
    const job = { key, controller: new AbortController(), retryTimer: 0, attempts: 0, phase: 'reading' };
    this.#contrastJob = job;
    // Capture viewport positions before the first await; no stale continuation reads a replacement camera or store.
    const wanted = cells.map(([row, col]) => ({ row, col,
      full: need.stretch ? this.#contrastPixels(lod, row, col, false) : [],
      range: need.linear || need.channels ? this.#contrastPixels(lod, row, col, this.#autoExposure) : [],
    }));
    const collect = async () => {
      const controller = job.controller;
      const { signal } = controller;
      ++job.attempts;
      const current = () => this.#contrastJob === job && job.controller === controller && this.store === store && !signal.aborted && key === this.#contrastKey(lod, t);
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
            if (!mask || mask[y * store.levels[lod].chunkWidth + x] !== 0) (i < fullPixels.length ? full : range).push(values[i]);
          }
        }
        if (!current()) return;
        this.#contrastJob = null;
        this.#acceptContrast(full, range, key, need);
        this.#dirty = true;
        this.requestRender();
      } catch (error) {
        if (!current()) return;
        const permanent = error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
        const terminal = permanent || job.attempts > MAX_CELL_RETRIES;
        if (terminal) {
          job.phase = 'unavailable';
          this.#frameOutcome = 'unavailable';
          this.#dirty = true;
          this.#setLoading(false);
          this.#setProgress(0);
          this.#firstFrameUnavailable?.();
          this.requestRender();
        } else {
          job.phase = 'retrying';
          job.retryTimer = setTimeout(() => {
            if (this.#contrastJob !== job) return;
            job.controller = new AbortController();
            job.phase = 'reading';
            collect();
          }, CELL_RETRY_DELAY_MS);
        }
        // Detach neither a replacement controller nor its observers: this abort belongs only to this attempt.
        queueMicrotask(() => controller.abort());
        console.warn('could not measure display contrast:', redactText(error?.message ?? error));
        // Publishing may synchronously replace the store; all outgoing writes above are finished first.
        if (terminal) this.#showError('Display contrast unavailable', 'Check the store connection and access. Change the view or choose Auto stretch to try again.', { toast: true, code: 'contrast_unavailable' });
      }
    };
    collect();
  }

  /** The range of a linear single band from the data on screen: 2nd to 98th percentile of the valid physical values. */
  #measureLinear(samples) {
    const band = this.bands[this.bandChoice];
    const values = [];
    for (const stored of samples) {
      const value = stored[this.bandChoice];
      if (value !== this.#nodata && Number.isFinite(value)) values.push(toPhysical(value, band));
    }
    const range = percentileRange(values);
    if (range) this.#linear = { range, manual: false };
    this.#updateStretchUi();
  }

  /** The ranges of the dual-pol composite from the data on screen (see dualPolRanges); kept until the product or the store changes. */
  #measureChannelRanges(values) {
    const [copol, crosspol] = this.products[this.productIndex].indices;
    const samples = [];
    for (const stored of values) {
      if (stored[copol] === this.#nodata || stored[crosspol] === this.#nodata) continue;
      samples.push([toPhysical(stored[copol], this.bands[copol]), toPhysical(stored[crosspol], this.bands[crosspol])]);
    }
    this.#channelRanges = dualPolRanges(samples) ?? this.#channelRanges;
  }

  get autoExposure() { return this.#autoExposure; }

  setAutoExposure(enabled) {
    this.#applyAutoExposure(enabled);
    this.#hook('status');
  }

  /** What setAutoExposure does but tell the host: setStretch tells it once, after the range is set. */
  #applyAutoExposure(enabled) {
    this.#invalidateContrast();
    this.#autoExposure = Boolean(enabled);
    if (enabled) this.#linear.manual = false;
    this.#updateStretchUi();
    this.#dirty = true;
    this.requestRender();
    this.#scheduleUrlSync();
  }

  get stretchRange() { return this.#linear.manual ? [...this.#linear.range] : null; }

  /** The user typed a stretch range (physical units). */
  setStretch(lo, hi) {
    if (!(Number.isFinite(lo) && Number.isFinite(hi) && hi > lo)) {
      this.#updateStretchUi();
      return;
    }
    this.#applyAutoExposure(false);
    this.#linear = { range: [lo, hi], manual: true };
    this.#dirty = true;
    this.requestRender();
    this.#scheduleUrlSync();
    this.#hook('status');
  }

  /** Back to the range measured from the data on screen. */
  autoStretch() {
    this.#invalidateContrast();
    this.#linear = { range: null, manual: false };
    this.#channelRanges = null;
    this.#dirty = true;
    this.requestRender();
    this.#scheduleUrlSync();
    this.#hook('status');
  }

  /** 2nd percentile of tone-mapped true-color samples (physical reflectance), kept fixed while scrubbing. 0 without red, green and blue bands. */
  #computeStretch(values) {
    const idx = ['red', 'green', 'blue'].map((common) => findBand(this.bands, common));
    if (idx.some((i) => i < 0)) return 0;
    const samples = [];
    for (const stored of values) samples.push(idx.map((b) => toPhysical(stored[b], this.bands[b])));
    return computeStretchLo(samples);
  }

  /**
   * Fetch the missing cells for timestep t right away, one wave per (level, timestep). A wave for a
   * different timestep or level is stale: it is aborted after the new one has claimed the chunks they
   * share, and requests nobody wants any more are cancelled.
   */
  #requestCells(lod, missing, t) {
    let wave = this.#wave;
    const previous = wave && (wave.lod !== lod || wave.t !== t ||
      (wave.capacityView !== null && wave.capacityView !== this.#viewTiming)) ? wave : null;
    // Each cell retains its ordered read phase and refill count after eviction; capacityView scopes a terminal memory failure.
    if (!wave || previous) wave = { lod, t, controller: new AbortController(), cells: new Map(), failures: new Map(), capacityView: null };
    if (wave.capacityView !== null) return;
    const wanted = missing.filter(([row, col]) => !wave.cells.has(`${row}/${col}`));
    this.#wave = wave;
    if (this.#retiringPumps.length) {
      // Claim the target before its coarse stages can make the target wait.
      for (const [row, col] of missing) this.store.retainCell(lod, row, col, t, wave.controller.signal);
    }
    if (wanted.length > 0) {
      for (const [row, col] of wanted) wave.cells.set(`${row}/${col}`, { phase: 'pending', refills: 0 });
      this.#emit({ type: 'load-start', t, cells: wanted.length });
      this.#setProgress(0.02);
      this.#loadWanted(wave, wanted);
    }
    previous?.controller.abort();
  }

  /**
   * The cells a wave still needs, coarse first: the small coarse levels (see coarse.js), each shown once it is
   * complete, then the target level. Each stage gives the previous one a head start on the link.
   */
  async #loadWanted(wave, wanted) {
    const { lod } = wave;
    const { signal } = wave.controller;
    const stages = this.#coarseStages(lod, wanted, wave.t);
    if (this.#retiringPumps.length) {
      for (const stage of stages) {
        for (const [row, col] of stage.cells) this.store.retainCell(stage.lod, row, col, wave.t, signal);
      }
    }
    for (const stage of stages) {
      if (signal.aborted) return;
      await this.#waitForStage(wave, stage);
    }
    if (!signal.aborted) this.#loadCells(wave, wanted);
  }

  /**
   * Give the preview two round trips to respond. Extend its lead only while every pending body is making progress,
   * with at most 400 ms between bytes and the stage's transfer estimate as the overall limit.
   */
  async #waitForStage(wave, stage) {
    const { signal } = wave.controller;
    const latencyLead = stageLatencyLeadMs(this.#roundTripMs);
    const trackProgress = stage.leadMs > latencyLead;
    const deadline = performance.now() + stage.leadMs;
    const loaded = this.#loadStage(wave, stage, trackProgress).then(() => true);
    let wait = latencyLead;
    while (!(await Promise.race([loaded, delay(wait, signal)]))) {
      if (!trackProgress || signal.aborted) return;
      const lastProgress = this.store.coarseFrameProgressAt(stage.lod, stage.cells, wave.t);
      wait = Math.min(deadline, lastProgress + STAGE_LEAD_LATENCY_MAX_MS) - performance.now();
      if (wait <= 0) return;
    }
  }

  /** Load one coarse stage and show it when it has landed whole. Never rejects: a stage that fails only costs the preview. */
  async #loadStage(wave, stage, trackProgress) {
    const { t } = wave;
    const { signal } = wave.controller;
    const { lod, cells } = stage;
    const { store } = this;
    const started = performance.now();
    try {
      const reads = [store.getCoarseFrame(lod, cells, t, { signal, materialize: false, trackProgress })];
      if (store.hasMask) for (const [row, col] of cells) reads.push(store.getMask(lod, row, col, t, { signal, trackProgress }));
      await Promise.all(reads);
    } catch (error) {
      if (error.name !== 'AbortError') console.warn(`coarse frame failed (level ${stage.lod}, cells ${JSON.stringify(stage.cells)}, timestep ${t}); the target level loads anyway:`, redactText(error));
      return;
    }
    if (signal.aborted) return;
    this.#emit({ type: 'coarse-frame', t, lod: stage.lod, cells: stage.cells.length, ms: performance.now() - started });
    this.#render({ force: false });
  }

  /**
   * Levels to show before `lod` for the cells about to load at timestep t, coarsest first, as {lod, cells, leadMs}; none for
   * a pinned level or a movie. A stage is skipped by the plan when its frame is in memory already (the coarse loop
   * got there first) or when the frame asked for would arrive soon anyway. `leadMs` is how long the next stage waits for this one
   * (stageLeadMs), given the time its cells' chunks that are not in memory take to arrive at the measured or assumed bandwidth.
   */
  #coarseStages(lod, cells, t) {
    if (this.lodOverride !== null || this.#playing) return [];
    const { store } = this;
    const frameBytes = (level) => this.#frameBytes(level, ancestorCells(cells, lod, level), t);
    const overview = extraOverviewLod(store.levels);
    if (this.#viewTiming?.kind === 'open' && overview !== null && overview > lod) {
      const target = frameBytes(lod);
      const preview = frameBytes(overview);
      if (target > COARSE_FRAME_BYTES && preview > 0 && preview <= COARSE_MAX_OVERHEAD * target) {
        return [{ lod: overview, cells: ancestorCells(cells, lod, overview), leadMs: STAGE_LEAD_MAX_MS }];
      }
    }
    const bandwidth = store.bandwidthEstimate() ?? ASSUMED_BANDWIDTH;
    const levels = planCoarseStages({
      targetLod: lod,
      coarsestLod: store.levels.length - 1,
      frameBytes,
      bandwidth,
      wireRatio: wireRatio(readStats(store)),
    });
    return levels.map((level) => {
      const stageCells = ancestorCells(cells, lod, level);
      const missing = stageCells.filter(([row, col]) => !store.hasCachedRaw(level, row, col, t));
      const wireBytes = missing.length * store.chunkWireBytes(level);
      return { lod: level, cells: stageCells, leadMs: stageLeadMs({ wireBytes, bandwidth, roundTripMs: this.#roundTripMs }) };
    });
  }

  /** Decoded bytes of the valid pixels of the chunks of timestep t  that these cells of one level do not have in memory yet. */
  #frameBytes(lod, cells, t) {
    const { store } = this;
    const level = store.levels[lod];
    const bytesPerPixel = level.chunkBytes / (level.chunkWidth * level.chunkHeight);
    const chunks = [t];
    let pixels = 0;
    for (const [row, col] of cells) {
      const { width, height } = store.cellExtent(lod, row, col);
      for (const ct of chunks) if (!store.hasCachedRaw(lod, row, col, ct)) pixels += width * height;
    }
    return pixels * bytesPerPixel;
  }

  /** Fetch the target-level cells of a wave; the frame is painted when the last one has arrived (earlier ones only change what is ready). */
  #loadCells(wave, wanted) {
    const { lod, t } = wave;
    const { signal } = wave.controller;
    let done = 0;
    for (const [row, col] of wanted) {
      Promise.all([this.store.ensureRaw(lod, row, col, t, { signal }), this.#maskRead(lod, row, col, t, signal)]).then(
        () => {
          if (signal.aborted) return;
          const key = `${row}/${col}`;
          // pending: original read; ready: success; recovering: reread; recovered: reread awaiting GPU; failed: read rejected.
          const entry = wave.cells.get(key);
          entry.phase = entry.phase === 'recovering' ? 'recovered' : 'ready';
          this.#setProgress((++done / wanted.length) * 0.98);
          this.#emit({ type: 'cell-ready', t, row, col });
          this.#render({ force: false });
          // The cells that have landed go to the GPU while the rest of the frame is still on its way, so the paint that completes it has little left to upload.
          this.#gpuFill.schedule();
        },
        (error) => {
          if (signal.aborted || error.name === 'AbortError') return;
          this.#chunkFailed(wave, { lod, row, col, t }, error);
        },
      );
    }
  }

  /** Whether every cell of `missing` has failed for good in the current wave: none is asked for again until the view moves to another level or timestep. */
  #failedForGood(missing) {
    if (this.#wave?.capacityView !== null && this.#wave?.capacityView === this.#viewTiming) return true;
    const failures = this.#wave?.failures;
    return failures !== undefined && missing.length > 0 && missing.every(([row, col]) => failures.get(`${row}/${col}`) > MAX_CELL_RETRIES);
  }

  /**
   * A chunk failed after the decoder's own retries. Not fatal: the cell keeps its coarser level or previous
   * timestep, the failure is shown as a toast with the URL, status and error, and the cell is requested again
   * after a growing pause, up to MAX_CELL_RETRIES times or until the view moves to another timestep.
   */
  #chunkFailed(wave, { lod, row, col, t }, error) {
    const cell = `${row}/${col}`;
    wave.cells.get(cell).phase = 'failed';
    const failures = (wave.failures.get(cell) ?? 0) + 1;
    wave.failures.set(cell, failures);
    console.error(`chunk load failed (lod ${lod}, row ${row}, col ${col}, timestep ${t}, failure ${failures}):`, redactText(error));
    const outcome = failures > MAX_CELL_RETRIES ? 'Giving up on it until the timestep changes.' : 'Retrying shortly.';
    this.#showError(
      'Chunk load failed',
      `Level ${lod}, cell (${row}, ${col}), ${this.#formatTime(t)}: ${error.name}: ${error.message}. The cell keeps its previous data. ${outcome}`,
      { toast: true, code: 'chunk_load_failed' },
    );
    this.#setProgress(0);
    if (failures > MAX_CELL_RETRIES) {
      // Rendered now, as a cell that lands is: the frame that says the cell cannot be had, and the open or the
      // whenSettled() that waits on it, must not wait for an animation frame, which a hidden page never grants.
      if (!wave.controller.signal.aborted) this.#render({ force: false });
      return;
    }
    setTimeout(() => {
      if (this.#wave !== wave) return;
      wave.cells.delete(cell);
      // Hidden pages may withhold animation callbacks, but the retry must still advance the frame.
      this.#render({ force: false });
    }, CELL_RETRY_DELAY_MS * failures);
  }

  /**
   * Restart background prefetch shortly after a complete frame. A pending restart is kept rather than pushed
   * back, so frames arriving faster than the settle time (movie playback) cannot starve it, and while playing
   * the window is only re-planned every PREFETCH_PLAYBACK_RESTART_MS.
   */
  #schedulePrefetch() {
    if (this.#prefetchTimer || this.#exportHold) return;
    const sinceStart = performance.now() - this.#prefetchStartedAt;
    const wait = this.#playing ? Math.max(PREFETCH_SETTLE_MS, PREFETCH_PLAYBACK_RESTART_MS - sinceStart) : PREFETCH_SETTLE_MS;
    this.#prefetchTimer = setTimeout(() => {
      this.#prefetchCoarseLoop();
      this.prefetchNow();
    }, wait);
  }

  get #playing() {
    return this.#playback?.playing ?? false;
  }

  /** The nodata value to compare stored values with (none for a store with a validity mask: see nodataToCompare). */
  get #nodata() {
    return this.store ? nodataToCompare(this.store) : null;
  }

  /** Behind the scrub direction costs more while a movie plays: it never goes back. */
  get #behindFactor() {
    return this.#playing ? BEHIND_FACTOR_PLAYING : BEHIND_FACTOR;
  }

  // ---- inspector: a side panel from DRAWER_BELOW wide, a drawer over the map below ----

  /** Whether the inspector is a drawer (a narrow window) that is currently shown. */
  get inspectorOpen() {
    return $('sidebar').classList.contains('open');
  }

  /** Show the drawer; the side panel of a wide window is always shown. */
  openInspector() {
    if (inspectorLayout(window.innerWidth, { embedded: this.embedded }) === 'drawer') $('sidebar').classList.add('open');
  }

  closeInspector() {
    $('sidebar').classList.remove('open');
  }

  /** The export panel sits above the timeline bar, which grows when it wraps on a narrow window: tell the stylesheet how tall it is. */
  #trackTimelineHeight() {
    const bar = document.querySelector('.timeline-bar');
    const update = () => document.documentElement.style.setProperty('--timeline-h', `${bar.getBoundingClientRect().height}px`);
    new ResizeObserver(update).observe(bar);
    update();
  }

  // ---- click to query ----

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
      this.#clearChart();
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
      // A toast, like a cell that fails to load: the frame on screen is still right, only this pixel's values are missing.
      if (request === this.#inspectRequest) {
        this.#showError('Chunk load failed', redactText(error?.message ?? error), { toast: true, code: 'chunk_load_failed' });
      }
      return;
    }
    if (request !== this.#inspectRequest) return;
    const observed = await this.#observedAt(lod, row, col, t, cellX, cellY);
    if (request !== this.#inspectRequest) return;
    const maskValue = mask ? mask[cellY * level.chunkWidth + cellX] : null;
    const info = { t, lod, pixel: { x: Math.floor(worldX), y: Math.floor(worldY) }, observed, masked: maskValue === 0, ...describePixel(values, this.bands, this.#nodata, maskValue) };
    this.#hook('click', { pixel: info.pixel, t, lod, info });
    // The hook can replace the store or start another pixel inspection.
    if (request !== this.#inspectRequest || !this.inspectorUi) return;
    this.#updateSidebar(info);
    this.openInspector();
    this.#startChart({ lod, row, col, x: cellX, y: cellY });
  }

  /** How many observations (scenes) stand behind the pixel at timestep t: null when the store has no coverage variable or it cannot be read. */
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

  // ---- chart of the clicked pixel over time ----

  #chartNeedsWindow() {
    return seriesSpecs(this.products[this.productIndex], this.bands, this.bandChoice).some((spec) => spec.window > 0);
  }

  #interruptIndexedChart() {
    const indexed = this.#chart?.indexedRead;
    if (indexed) queueMicrotask(() => indexed.abort());
  }

  /** A new click: forget the old chart, read what is cached, then fetch the rest of the cell's timesteps. */
  #startChart({ lod, row, col, x, y }) {
    this.#clearChart();
    const { width, height } = this.store.cellExtent(lod, row, col);
    const index = lod === 0 ? this.#history : this.#overviewHistory;
    const indexedLevel = index && (index.levels?.includes(lod) ?? true);
    const history = indexedLevel && !this.#chartNeedsWindow() ? index : null;
    const chart = {
      cell: { lod, row, col },
      pixel: { x, y },
      window: windowPixels(x, y, width, height, history ? 0 : 1),
      history,
      readings: new Array(this.store.times.length).fill(undefined),
      // Observations behind the pixel per timestep (undefined = not loaded, null = unreadable); null without a coverage variable.
      coverage: this.store.hasCoverage ? new Array(this.store.times.length).fill(undefined) : null,
      controller: new AbortController(),
      indexedRead: null,
      failed: 0,
      done: false,
      hover: null,
    };
    this.#chart = chart;
    this.#renderChart();
    this.#fillChart(chart);
  }

  #clearChart() {
    this.#chart?.controller.abort();
    this.#chart = null;
    clearTimeout(this.#chartTimer);
    this.#chartTimer = 0;
  }

  async #fillChart(chart) {
    const { store } = this;
    const { lod, row, col } = chart.cell;
    const coverageOffset = chart.pixel.y * store.levels[lod].chunkWidth + chart.pixel.x;
    this.#readChartCache(chart);
    this.#renderChart();
    // Timesteps still missing their values or (with a coverage variable) their coverage, nearest to the one on screen first.
    const missing = chart.readings.flatMap((_, t) => (chartHolds(chart, t) ? [] : [t])).sort((a, b) => Math.abs(a - this.t) - Math.abs(b - this.t));
    const { signal } = chart.controller;
    if (chart.history && !this.#playing && this.#scrubTimer === 0) {
      const dates = lod > 0 ? missing : missing.filter((t) => !chart.readings[t]);
      if (dates.length) {
        const indexed = new AbortController();
        chart.indexedRead = indexed;
        try {
          await this.#readIndexedChart(chart, dates, anySignal([signal, indexed.signal]));
        } catch (error) {
          if (signal.aborted) return;
          const interrupted = indexed.signal.aborted && isAbort(error);
          if (!interrupted && !(error instanceof HistoryIndexUnavailable)) {
            chart.failed = dates.filter((t) => !chart.readings[t]).length;
            chart.done = true;
            this.#renderChart();
            const title = error instanceof HistorySnapshotMismatch ? 'Pixel history could not be verified' : 'Pixel history load failed';
            this.#showError(title, redactText(error?.message ?? error), { toast: true, code: 'chunk_load_failed' });
            return;
          }
          if (!interrupted) console.warn('Pixel history index unavailable:', redactText(error?.message ?? error));
        } finally {
          chart.indexedRead = null;
        }
      }
    }
    for (let next = 0; next < missing.length; ) {
      const size = await this.#chartBatchSize(chart, missing.slice(next));
      if (size === 0 || signal.aborted) return;
      // What the cache gave while the chart waited is not read again.
      const batch = [];
      for (; next < missing.length && batch.length < size; next++) if (!chartHolds(chart, missing[next])) batch.push(missing[next]);
      await Promise.all(
        batch.map(async (t) => {
          const observed = chart.coverage && chart.coverage[t] === undefined ? this.#loadChartCoverage(chart, t, coverageOffset) : null;
          if (!chart.readings[t]) {
            try {
              const [pixels, mask] = await Promise.all([
                store.readPixels(lod, row, col, t, chart.window, { signal, background: true }),
                this.#maskRead(lod, row, col, t, signal, true),
              ]);
              chart.readings[t] = this.#chartReading(chart, pixels, mask);
            } catch (error) {
              if (error.name === 'AbortError') return;
              chart.failed++;
              console.error(`chart: chunk load failed (lod ${lod}, row ${row}, col ${col}, timestep ${t}):`, redactText(error));
            }
          }
          await observed;
        }),
      );
      if (signal.aborted) return;
      this.#scheduleChartRender();
    }
    chart.done = true;
    this.#renderChart();
  }

  async #readIndexedChart(chart, dates, signal) {
    const { store } = this;
    const { lod, row, col } = chart.cell;
    const level = store.level(lod);
    const { width, height, nBand, chunkWidth, chunkHeight } = level;
    const x = col * chunkWidth + chart.pixel.x;
    const y = row * chunkHeight + chart.pixel.y;
    const onDate = (t, values, validity, coverage) => {
      chart.readings[t] ??= { pixels: [values], ...(validity === null ? {} : { valid: [validity !== 0] }) };
      if (chart.coverage && coverage != null) chart.coverage[t] ??= coverage;
      this.#scheduleChartRender();
    };
    if (lod > 0) {
      return readOverviewHistory({ ...chart.history, level, dtype: store.dtype, hasMask: store.hasMask,
        hasCoverage: store.hasCoverage, x, y, dates, signal, onDate });
    }
    const index = await openHistoryIndex({ ...chart.history, signal });
    signal.throwIfAborted();
    if (index.width !== width || index.height !== height || index.nBand !== nBand ||
        index.nTime !== chart.readings.length || index.dtype !== store.dtype || index.hasMask !== store.hasMask) {
      throw new HistorySnapshotMismatch('The history index does not describe the open store');
    }
    const bands = Array.from({ length: nBand }, (_, i) => i);
    await index.read(x, y, bands, dates, { signal, onDate });
  }

  /**
   * Take the timesteps that the cache holds from the chart's missing ones, with no fetch. The window pixels are read where they lie in
   * the cached chunk: a packed chunk (compact mode) is not expanded to read nine pixels. True if it added anything.
   */
  #readChartCache(chart) {
    const { store } = this;
    const { lod, row, col } = chart.cell;
    const coverageOffset = chart.pixel.y * store.levels[lod].chunkWidth + chart.pixel.x;
    let added = false;
    for (let t = 0; t < chart.readings.length; t++) {
      if (!chart.readings[t]) {
        const mask = store.hasMask ? store.peekMask(lod, row, col, t) : null;
        if (store.hasCachedRaw(lod, row, col, t) && (!store.hasMask || mask)) {
          chart.readings[t] = this.#chartReading(
            chart,
            chart.window.map(([x, y]) => store.samplePixel(lod, row, col, t, x, y)),
            mask,
          );
          added = true;
        }
      }
      if (chart.coverage && chart.coverage[t] === undefined) {
        const coverage = store.peekCoverage(lod, row, col, t);
        if (coverage) {
          chart.coverage[t] = coverage[coverageOffset];
          added = true;
        }
      }
    }
    return added;
  }

  /** What the chart keeps of one timestep: the values of its window pixels and, with a validity mask, which of them are valid. */
  #chartReading(chart, pixels, mask) {
    return { pixels, ...(mask ? { valid: validAt(mask, this.store.levels[chart.cell.lod].chunkWidth, chart.window) } : {}) };
  }

  /**
   * How many timesteps the chart reads next, 0 when the chart is cleared first. While the frame loads it reads one timestep at a time.
   * During a scrub or movie, first give the cache a chance to supply missing timesteps. A chart may need coverage or cells the movie
   * never reads, so after a stretch without cache progress it reads one background timestep before yielding again.
   */
  async #chartBatchSize(chart, pending) {
    const { signal } = chart.controller;
    let emptyPolls = 0;
    while ((this.#playing || this.#scrubTimer !== 0) && !pending.every((t) => chartHolds(chart, t))) {
      await delay(CHART_YIELD_MS, signal);
      if (signal.aborted) return 0;
      if (this.#readChartCache(chart)) {
        this.#scheduleChartRender();
        emptyPolls = 0;
      } else if (++emptyPolls === CHART_EMPTY_POLLS && (this.#playing || this.#scrubTimer !== 0)) {
        return 1;
      }
    }
    return this.#loading ? 1 : CHART_BATCH;
  }

  /** The coverage of the charted pixel at timestep t, into chart.coverage (null when it cannot be read). */
  async #loadChartCoverage(chart, t, offset) {
    const { lod, row, col } = chart.cell;
    try {
      const coverage = await this.store.getCoverage(lod, row, col, t, { signal: chart.controller.signal, background: true });
      chart.coverage[t] = coverage ? coverage[offset] : null;
    } catch (error) {
      if (error.name === 'AbortError') return;
      chart.coverage[t] = null;
      console.error(`chart: coverage load failed (lod ${lod}, row ${row}, col ${col}, timestep ${t}):`, redactText(error));
    }
  }

  #scheduleChartRender() {
    if (this.#chartTimer) return;
    this.#chartTimer = setTimeout(() => {
      this.#chartTimer = 0;
      this.#renderChart();
    }, CHART_RENDER_MS);
  }

  /** Draw the chart for the current product from the readings loaded so far. */
  #renderChart() {
    const target = $('chart');
    const chart = this.#chart;
    if (!chart || !target) return;
    const { store } = this;
    const specs = seriesSpecs(this.products[this.productIndex], this.bands, this.bandChoice);
    chart.series = buildSeries(specs, chart.readings, this.#nodata);
    const [lo, hi] = chartRange(chart.series);
    const n = store.times.length;
    const xOf = (t) => xFromTime(t, n, CHART.left, CHART.right);
    const yOf = (value) => CHART.bottom - ((value - lo) / (hi - lo)) * (CHART.bottom - CHART.top);
    const fmt = (value) => (Math.abs(hi - lo) >= 2 ? value.toFixed(1) : value.toFixed(2));
    const grid = [hi, (lo + hi) / 2, lo]
      .map((value) => `<line x1="${CHART.left}" x2="${CHART.right}" y1="${yOf(value)}" y2="${yOf(value)}" class="chart-grid"/><text x="${CHART.left - 4}" y="${yOf(value) + 3}" text-anchor="end" class="chart-axis">${fmt(value)}</text>`)
      .join('');
    const lines = chart.series.map((s) => `<path d="${seriesPath(s.values, xOf, yOf)}" fill="none" stroke="${s.color}" stroke-width="1.5" stroke-linejoin="round"/>`).join('');
    // Hollow points mark timesteps where nothing was observed at the pixel and the value was filled in from another month.
    const gaps = chart.series
      .flatMap((s) => gapFilledTimes(s.values, chart.coverage).map((t) => `<circle cx="${xOf(t).toFixed(1)}" cy="${yOf(s.values[t]).toFixed(1)}" r="2.6" fill="var(--surface)" stroke="${s.color}" stroke-width="1.3"/>`))
      .join('');
    const anyGap = chart.coverage?.some((c) => c === 0) ?? false;
    target.innerHTML = `
      <svg class="chart-svg" viewBox="0 0 ${CHART.width} ${CHART.height}" role="img" aria-label="${escapeHtml(chart.series.map((s) => s.label).join(', '))} over time">
        ${grid}${lines}${gaps}
        <line id="chart-marker" y1="${CHART.top}" y2="${CHART.bottom}" class="chart-marker"/>
        <line id="chart-hover" y1="${CHART.top}" y2="${CHART.bottom}" class="chart-hover" visibility="hidden"/>
        <text x="${CHART.left}" y="${CHART.height - 4}" class="chart-axis">${this.#formatTime(0)}</text>
        <text x="${CHART.right}" y="${CHART.height - 4}" text-anchor="end" class="chart-axis">${this.#formatTime(n - 1)}</text>
      </svg>`;
    $('chart-legend').innerHTML =
      chart.series.map((s) => `<span style="color:${s.color}">${escapeHtml(s.label)}</span>`).join('') +
      (anyGap ? '<span class="chart-gap-key" title="No scene observed this pixel this month; its value is carried over from another month"><i></i>gap-filled</span>' : '');
    this.#updateChartMarker();
    this.#updateChartStatus();
  }

  #updateChartMarker() {
    const marker = $('chart-marker');
    if (!marker || !this.#chart) return;
    const x = xFromTime(this.t, this.store.times.length, CHART.left, CHART.right);
    marker.setAttribute('x1', x);
    marker.setAttribute('x2', x);
  }

  /** Under the chart: what the pointer is on, or how much of the series has loaded. */
  #updateChartStatus() {
    const chart = this.#chart;
    const status = $('chart-status');
    if (!chart || !status) return;
    const n = chart.readings.length;
    if (chart.hover !== null) {
      const t = chart.hover;
      const values = chart.series.map((s) => (typeof s.values[t] === 'number' ? formatValue(s.values[t]) : s.values[t] === null ? 'no data' : '…'));
      const gap = chart.coverage?.[t] === 0 ? ' · gap-filled' : '';
      status.textContent = `${this.#formatTime(t)} · ${values.join(' · ')}${gap}`;
      return;
    }
    const loaded = chart.readings.filter(Boolean).length;
    const failed = chart.failed > 0 ? ` · ${chart.failed} failed` : '';
    const gapCount = chart.coverage?.filter((c) => c === 0).length ?? 0;
    const gapNote = gapCount > 0 ? ` · ${gapCount} gap-filled` : '';
    status.textContent = chart.done ? `${loaded} of ${n} timesteps${failed}${gapNote} · click to jump` : `loading ${loaded} of ${n} timesteps…`;
  }

  #bindChart() {
    const content = $('sidebar-content');
    const timeAt = (e) => {
      const svg = e.target.closest('.chart-svg');
      if (!svg || !this.#chart) return null;
      const rect = svg.getBoundingClientRect();
      return timeFromX(((e.clientX - rect.left) * CHART.width) / rect.width, this.store.times.length, CHART.left, CHART.right);
    };
    content.addEventListener('click', (e) => {
      const t = timeAt(e);
      if (t !== null) this.goToTime(t);
    });
    content.addEventListener('pointermove', (e) => {
      const chart = this.#chart;
      const t = timeAt(e);
      if (!chart) return;
      if (t === null) {
        if (chart.hover !== null) {
          chart.hover = null;
          $('chart-hover')?.setAttribute('visibility', 'hidden');
          this.#updateChartStatus();
        }
        return;
      }
      chart.hover = t;
      const x = xFromTime(t, this.store.times.length, CHART.left, CHART.right);
      const line = $('chart-hover');
      line.setAttribute('x1', x);
      line.setAttribute('x2', x);
      line.setAttribute('visibility', 'visible');
      this.#updateChartStatus();
    });
    content.addEventListener('pointerleave', () => {
      if (!this.#chart) return;
      this.#chart.hover = null;
      $('chart-hover')?.setAttribute('visibility', 'hidden');
      this.#updateChartStatus();
    });
  }

  // ---- performance overlay (key "d") ----

  /** Show or hide the performance overlay: cache, requests, transfer, time to frame and slow frames, refreshed 4 times a second while visible. */
  togglePerfOverlay() {
    const panel = $('perf-overlay');
    const show = panel.hidden;
    panel.hidden = !show;
    const perf = this.#perf;
    clearInterval(perf.timer);
    perf.timer = 0;
    if (!show) {
      perf.monitor.stop();
      return;
    }
    perf.monitor.reset();
    perf.monitor.start();
    this.#updatePerfOverlay();
    perf.timer = setInterval(() => this.#updatePerfOverlay(), PERF_UPDATE_MS);
  }

  #updatePerfOverlay() {
    if (!this.store) return;
    const stats = readStats(this.store);
    const timing = this.viewTiming;
    const frames = this.#perf.monitor.snapshot();
    const count = (value) => (value === null ? '–' : value.toLocaleString('en-US'));
    const rows = [
      ['store', this.#storeSummary],
      ['cache', `hit ${count(stats.cacheHits)} / miss ${count(stats.cacheMisses)} (${hitRate(stats.cacheHits, stats.cacheMisses)})`],
      ['decoded', `${formatBytes(stats.decodedBytes)} · compressed ${formatBytes(stats.compressedBytes)} · speculative ${formatBytes(stats.speculativeBytes)}`],
      ['GPU', `${this.renderer.slots} slots${this.store.hasMask ? ' · validity mask' : ''}`],
      ['requests', `in flight ${count(stats.inflight)} · deduped ${count(stats.dedupedRequests)} · total ${count(stats.requests)}`],
      ['transferred', `${formatBytes(stats.transferredBytes)} · ${formatRate(stats.bandwidth)}`],
      ['last view', timing ? `${timing.kind}: coarse ${formatMs(timing.coarseMs)} · full ${formatMs(timing.fullMs)}` : '–'],
      ['paint', this.#paintMs === null ? '–' : formatMs(this.#paintMs)],
      ['frames', `> 16.7 ms: ${frames.over16_7ms} · > 33 ms: ${frames.over33ms} of ${frames.frames}`],
      ['painted', `${this.#frameStats.painted} whole frames · ${this.#frameStats.fallback} at a coarser level · ${this.#frameStats.kept} kept`],
    ];
    $('perf-overlay').textContent = rows.map(([label, value]) => `${label.padEnd(12)}${value}`).join('\n');
  }

  // ---- gap-filled pixels on the map ----

  /** Hatch the pixels that no scene observed in this timestep (coverage 0) over the map, or stop. */
  toggleGaps() {
    this.#gaps.visible = !this.#gaps.visible;
    this.#updateGapToggle();
    this.#drawGapOverlay();
  }

  #updateGapToggle() {
    const button = $('gap-toggle');
    button.hidden = !this.store?.hasCoverage;
    button.classList.toggle('active', this.#gaps.visible);
    button.setAttribute('aria-pressed', String(this.#gaps.visible));
  }

  /** Redraw the hatching for the cells on screen: each cell's coverage-0 pixels as a mask, scaled like the map, filled with stripes. */
  #drawGapOverlay() {
    const overlay = $('gap-canvas');
    const { width, height } = this.canvas;
    if (overlay.width !== width || overlay.height !== height) {
      overlay.width = width;
      overlay.height = height;
    }
    const ctx = overlay.getContext('2d');
    ctx.clearRect(0, 0, width, height);
    const { store } = this;
    const frame = this.#shown;
    if (!this.#gaps.visible || !store?.hasCoverage || !frame) return;
    const { lod } = frame;
    const level = store.levels[lod];
    const factor = 2 ** lod;
    const { cx, cy, scale } = this.camera;
    ctx.imageSmoothingEnabled = false;
    for (const key of frame.cells) {
      const [row, col] = key.split('/').map(Number);
      const mask = this.#gapMask(lod, row, col, frame.t);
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

  /** A canvas the size of the cell's valid pixels, opaque where coverage is 0; null while the coverage chunk loads (the overlay redraws when it has). */
  #gapMask(lod, row, col, t) {
    const { store } = this;
    const key = `${lod}/${row}/${col}/${t}`;
    const { masks, requested } = this.#gaps;
    const cached = masks.get(key);
    if (cached) return cached;
    const coverage = store.peekCoverage(lod, row, col, t);
    if (!coverage) {
      if (coverage === undefined && !requested.has(key)) {
        requested.add(key);
        store.getCoverage(lod, row, col, t).then(
          () => {
            requested.delete(key);
            this.#drawGapOverlay();
          },
          (error) => {
            requested.delete(key);
            // Closing the store at the end of its session aborts the read: that is no failure.
            if (error.name !== 'AbortError') console.error(`gap overlay: coverage load failed (lod ${lod}, row ${row}, col ${col}, timestep ${t}):`, redactText(error));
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

  /** Diagonal white stripes, GAP_HATCH_PX apart on screen whatever the pixel ratio. */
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

  // ---- input ----

  #bindInput() {
    bindViewerInput(this, {
      inspect: (x, y) => this.#inspect(x, y),
      cameraChanged: () => {
        this.#beginView('camera');
        this.#dirty = true;
        this.requestRender();
        this.#scheduleUrlSync();
      },
    });
    this.#updateSpeedUi();
  }

  // ---- UI ----

  /** The products as buttons (wide screens) and as a select (below COMPACT_BELOW; the stylesheet shows one of them). */
  #buildProducts() {
    const container = $('products');
    container.replaceChildren();
    const productSelect = $('product-select');
    productSelect.replaceChildren();
    this.products.forEach((product, index) => {
      const button = document.createElement('button');
      button.textContent = product.name;
      button.dataset.index = index;
      button.disabled = !product.available;
      if (!product.available) button.title = `needs bands: ${product.missing.join(', ')}`;
      button.addEventListener('click', () => this.setProduct(index));
      container.appendChild(button);
      const option = new Option(product.name, index);
      option.disabled = !product.available;
      if (!product.available) option.title = `needs bands: ${product.missing.join(', ')}`;
      productSelect.add(option);
    });
    const select = $('band-select');
    select.replaceChildren(...this.bands.map((band, i) => new Option(band.name, i)));
    select.value = String(this.bandChoice);
    const colormaps = $('colormap-select');
    colormaps.replaceChildren(...COLORMAPS.map((colormap, i) => new Option(colormap.name, i)));
    colormaps.value = String(this.colormap);
    this.#updateProductUi();
  }

  #updateProductUi() {
    for (const button of $('products').children) button.classList.toggle('active', Number(button.dataset.index) === this.productIndex);
    $('product-select').value = String(this.productIndex);
    const singleBand = this.products[this.productIndex].id === 'band';
    $('band-select').hidden = !singleBand;
    $('colormap-select').hidden = !singleBand;
    this.#updateStretchUi();
  }

  /** The min/max stretch controls show only while a band is displayed with an adjustable linear stretch. */
  #updateStretchUi() {
    const visible = Boolean(this.store) && this.#usesLinearRange();
    const toggle = $('auto-exposure');
    toggle.hidden = !this.store || !(this.#usesLinearRange() || this.#usesChannelRanges());
    toggle.setAttribute('aria-pressed', String(this.#autoExposure));
    $('stretch').hidden = !visible;
    if (!visible) return;
    $('stretch-ramp').style.backgroundImage = colormapGradient(this.colormap);
    const [lo, hi] = this.#linear.range ?? [0, 1];
    for (const [id, value] of [['stretch-min', lo], ['stretch-max', hi]]) {
      const input = $(id);
      if (document.activeElement !== input) input.value = String(Number(value.toPrecision(5)));
    }
  }

  #buildTimeline() {
    const track = $('timeline-track');
    track.querySelectorAll('.timeline-tick').forEach((tick) => tick.remove());
    const n = this.store.times.length;
    track.setAttribute('aria-valuemax', String(n - 1));
    this.#tickElements = this.store.times.map((_, i) => {
      const tick = document.createElement('div');
      tick.className = 'timeline-tick';
      tick.style.left = n > 1 ? `calc(8px + (100% - 16px) * ${i / (n - 1)})` : '50%';
      tick.title = this.#formatTime(i);
      track.appendChild(tick);
      return tick;
    });
  }

  #updatePlayUi() {
    // While no store is open the previous store's paused Playback is not asked anything: its callbacks read the store.
    const playback = this.store ? this.#playback : null;
    const playing = playback?.playing ?? false;
    if (playback && playing !== this.#wasPlaying) {
      if (playing) this.#interruptIndexedChart();
      this.requestRender();
      this.#scheduleUrlSync();
    }
    if (playing !== this.#wasPlaying) this.#playEpoch++;
    this.#wasPlaying = playing;
    const button = $('play-btn');
    button.classList.toggle('playing', playing);
    button.title = playing ? 'Pause (Space)' : 'Play (Space)';
    button.setAttribute('aria-label', button.title);
    button.disabled = !this.store;
    $('export-btn').disabled = !this.store;
    const buffering = playback?.buffering ?? false;
    button.classList.toggle('buffering', buffering);
    button.setAttribute('aria-busy', String(buffering));
    const hint = $('buffer-hint');
    const { ahead, needed } = playback?.buffered ?? { ahead: 0, needed: 0 };
    const text = buffering ? `buffering ${ahead} / ${needed}` : '';
    if (hint.textContent !== text) hint.textContent = text;
    if (buffering) {
      // Before the first step the movie starts; after it ran out of frames it resumes.
      const wait = playback.phase === 'rebuffering' ? 'resumes' : 'starts';
      button.title = `Buffering: playback ${wait} when the next frames are loaded (Space to cancel)`;
    }
    if (!playing) this.#stopBufferPumps();
    this.#updateSpeedUi();
    if (playback) this.#publishStatus();
  }

  /** The slider shows the requested speed; when the display or the link cannot keep up the label adds what is delivered. */
  #updateSpeedUi() {
    $('speed').value = String(SPEEDS.indexOf(this.#speed));
    const effective = this.#playback?.playing ? roundSteps(this.#playback.effectiveStepsPerSecond) : this.#speed;
    $('speed-label').textContent = effective < this.#speed ? `${this.#speed} /s → ${effective}` : `${this.#speed} /s`;
    this.#updateResHint();
  }

  /**
   * What the link does to the movie, in the hint next to the speed: "playing at 1/2 res · fits memory" (or "· link") while the
   * movie level is coarser than the normal one, and "0.7 step/s: link too slow for 4" while the link, not the display, sets the
   * speed. The tooltip has the numbers.
   */
  #updateResHint() {
    const { baseLod, lod, reason, detail } = this.#movie;
    const coarser = this.#playing && lod > baseLod;
    const slowed = this.#playing && this.#playback.linkLimited;
    const parts = [];
    if (coarser) parts.push(`playing at 1/${2 ** (lod - baseLod)} res · ${describeReason(reason)}`);
    if (slowed) parts.push(`${roundSteps(this.#playback.effectiveStepsPerSecond)} step/s: link too slow for ${this.#speed}`);
    const text = parts.join(' · ');
    const title = [coarser ? detail : null, slowed ? `The measured link feeds about ${roundSteps(this.#playback.linkStepsPerSecond)} frames per second of the ones not loaded yet; playback speeds up over frames that are.` : null].filter(Boolean).join(' ');
    const hint = $('res-hint');
    if (hint.textContent !== text) {
      hint.textContent = text;
      hint.title = title;
    }
  }

  #updateTimeUi() {
    this.#updateChartMarker();
    const track = $('timeline-track');
    track.setAttribute('aria-valuenow', String(this.t));
    track.setAttribute('aria-valuetext', this.#formatTime(this.t));
    this.#tickElements.forEach((tick, i) => {
      tick.classList.toggle('active', i === this.t);
      tick.classList.toggle('loading', i === this.t && this.#loading);
    });
    track.classList.toggle('loading', this.#loading);
  }

  /** Date of the canvas image, independent of the timeline's selected date and the target resolution. */
  #updateFrameDate(missing) {
    const label = $('time-label');
    const status = $('frame-date-status');
    const shown = this.#shown?.t;
    const date = shown === undefined ? '—' : this.#formatTime(shown);
    if (label.textContent !== date) label.textContent = date;

    let message = '';
    // While no store is open there is no timestep to load.
    if (this.store !== null && shown !== this.t) {
      const action = this.#frameOutcome === 'unavailable' || this.#failedForGood(missing) ? 'Unavailable' : this.#scrubMemo?.sampled && !this.#playing ? 'Selected' : 'Loading';
      message = `${action} ${this.#formatTime(this.t)}.`;
      if (shown !== undefined) message += ` Showing ${date}.`;
    }
    if (status.textContent !== message) status.textContent = message;
  }

  /** What the performance overlay says about the store: its name, bands, timesteps and size (kept out of the header). */
  #updateMeta() {
    const level = this.store.levels[0];
    const name = new URL(this.store.url, location.href).pathname.replace(/\/$/, '').split('/').pop();
    this.#storeSummary = `${name} · ${this.bands.map((band) => band.name).join(' ')} · ${this.store.times.length} steps · ${level.width}×${level.height} · ${this.dtype}`;
    this.#paintMs = null;
  }

  /** The progress bar shows a load (0 < frac < 1), completes it (frac >= 1, then fades) or is hidden (frac <= 0). */
  #setProgress(frac) {
    if (frac >= 1) {
      // Every frame shown calls this, each frame of a movie too: only a bar that shows a load fills up and starts its
      // fade. One that is complete already (its fade pending) or hidden stays as it is, with no new timer.
      if (this.#progress !== 'loading') return;
      this.#progress = 'complete';
      const fill = $('progress-fill');
      fill.style.width = '100%';
      this.#progressTimer = setTimeout(() => {
        this.#progressTimer = 0;
        this.#progress = 'hidden';
        fill.style.opacity = '0';
      }, PROGRESS_FADE_MS);
      return;
    }
    // A fade that is still pending belongs to a load that has finished: it must not hide the bar of this one.
    if (this.#progressTimer !== 0) {
      clearTimeout(this.#progressTimer);
      this.#progressTimer = 0;
    }
    const fill = $('progress-fill');
    if (frac <= 0) {
      this.#progress = 'hidden';
      fill.style.opacity = '0';
      fill.style.width = '0';
    } else {
      this.#progress = 'loading';
      fill.style.width = `${frac * 100}%`;
      fill.style.opacity = '1';
    }
  }

  /**
   * A toast is a non-blocking notice that fades on its own; otherwise the box stays until the next load. #publishErrorNotice
   * and #hideError are the only writers of the notice and overlay. `hostMessage` is the message
   * the `error` hook gives the host page when it must say more than the box (the box is the same as `message` otherwise).
   */
  #showError(title, message, { toast = false, code = 'error', hostMessage = message } = {}) {
    const generation = this.#storeGeneration;
    this.#hook('error', { code, title, message: hostMessage });
    if (generation !== this.#storeGeneration) return;
    this.#publishErrorNotice(title, message, { toast, code });
  }

  /** Publish a notice without notifying the error hook; terminal callers finish their state first. */
  #publishErrorNotice(title, message, { toast, code }) {
    clearTimeout(this.#toastTimer);
    $('error-title').textContent = title;
    $('error-message').textContent = message;
    this.#notice = { code, toast };
    const overlay = $('error-overlay');
    overlay.classList.add('visible');
    overlay.classList.toggle('toast', toast);
    if (toast) this.#toastTimer = setTimeout(() => this.#hideError(), TOAST_MS);
    this.#publishStatus();
  }

  #hideError() {
    this.#notice = null;
    $('error-overlay').classList.remove('visible', 'toast');
    $('open-default-dataset').hidden = true;
    this.#publishStatus();
  }

  reportStoreOpenError(failure) {
    this.#showError('Could not open store', failure.text, { code: 'store_open_failed' });
  }

  /**
   * The page has no store to open and no catalog to fall back to: the box says how to give one, and the host page of
   * an embed hears it as the error `no_store`, with the iframe URL as the place to add it.
   */
  reportNoStore() {
    this.#showError('No store selected', 'Open this page with ?store=<base URL of a chronozarr store>.', {
      code: 'no_store',
      hostMessage: 'the iframe URL needs ?store=<base URL of a chronozarr store>.',
    });
  }

  #updateSidebar(info) {
    const empty = $('sidebar-empty');
    const content = $('sidebar-content');
    empty.style.display = info ? 'none' : 'flex';
    content.style.display = info ? 'block' : 'none';
    if (!info) {
      content.replaceChildren();
      return;
    }
    content.innerHTML = sidebarHtml(info, this.#formatTime(info.t));
    const store = this.store;
    const tuple = content.querySelector('#coordinate-tuple');
    const copy = content.querySelector('#copy-coordinates');
    pixelLocation(info.pixel, store).then((location) => {
      if (store !== this.store || !content.contains(tuple)) return;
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
    this.#renderChart();
  }
}

async function loadCatalog(fetchEarly) {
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
          entry[key] = { indexUrl: indexUrl.href, manifestSha256: descriptor.manifestSha256,
            ...(levels === undefined ? {} : { levels }) };
        }
      } catch {
        // An invalid optional index address leaves the ordinary store usable.
      }
    }
    return entry;
  });
}

function storeDirectoryHref(url) {
  const directory = new URL(url);
  // Match the directory used for Zarr requests without collapsing distinct object paths.
  if (!directory.pathname.endsWith('/')) directory.pathname += '/';
  return directory.href;
}

async function main() {
  // The embed layout is CSS on attributes of <html>; the inline script of index.html has set them already, this makes sure.
  const embed = parseEmbedParams(location.search, document.referrer);
  applyEmbedAttributes(document.documentElement, embed);
  const viewer = new Viewer();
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

  // The first read of catalog.json and of the store's root zarr.json is the one that index.html started before this script loaded.
  const fetchEarly = fetchWithEarlyReads();
  // An embed has no catalog selector and must never show another store than the one asked for, so it does not fetch the catalog.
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
    // Keep an explicit store in a link pinned, including a catalog store. The bare demo follows the catalog.
    viewer.pinnedStore = (pin ?? !entry) ? url : null;
    viewer.resetUrl();
    select.value = entry?.url ?? url;
    $('copy-link').disabled = true;
    // An external store earns a dropdown entry only once it has loaded, so a dead URL from an old
    // permalink never lingers as an option.
    const optionFor = (value) => [...select.options].find((option) => option.value === value);
    const { history, overviewHistory } = entry ?? {};
    // Labels and logs carry the address without a login or signed query (redact.js); the option's value is the URL to read.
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
  // "Open store URL": the store is opened and checked before open() lets go of the current one, and the address bar changes only then.
  const opener = embed.embed
    ? null
    : bindOpenStoreForm(
        { form: $('open-store'), input: $('open-store-url'), status: $('open-store-status'), error: $('open-store-error') },
        {
          open: (url, options) => openStore(url, { ...options, retainHistoryRoot: Boolean(catalogEntry(url)?.overviewHistory) }),
          load: async ({ url, store }) => {
            // undefined means the open failed after the store was checked; null, that another store took the viewer over.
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
    // The demo opened with no store and no view in the address starts at its latest well-covered timestep; any link
    // to a view (with a store, a timestep, a product, a zoom...) keeps meaning what it meant, t=0 when t is left out.
    open(catalog[0].url, { viewSearch: initialSearch, startTime: isBareVisit(initialSearch) ? latestCoveredTime : undefined });
  } else {
    viewer.reportNoStore();
  }

}

main();
