// Demand cell loading waves, progressive coarse stages, bounded retries and cache-capacity recovery.

import { chunkKey } from '../chronozarr/decoder.js';
import { redactText } from '../chronozarr/redact.js';
import {
  ASSUMED_BANDWIDTH,
  COARSE_FRAME_BYTES,
  COARSE_MAX_OVERHEAD,
  STAGE_LEAD_LATENCY_MAX_MS,
  STAGE_LEAD_MAX_MS,
  ancestorCells,
  coarseLoopDrifted,
  coarseLoopSteps,
  extraOverviewLod,
  planCoarseStages,
  stageLatencyLeadMs,
  stageLeadMs,
} from './coarse.js';
import { readStats } from './perf.js';
import { wireRatio } from './playback.js';
import { SCRUB_PREVIEW_STRIDE } from './scrub.js';

const BEHIND_FACTOR_PLAYING = 8;
const CELL_RETRY_DELAY_MS = 4000;
const MAX_CELL_RETRIES = 3;
const MAX_CELL_RECOVERIES = 3;

export function hasExtraOverview(levels) {
  return extraOverviewLod(levels) !== null;
}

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

export class WaveLoader {
  #wave = null;
  #coarseLoop = null;
  coarseLoopLod = -1;

  get current() {
    return this.#wave;
  }

  /** Detach active wave and coarse-loop controllers without aborting yet so session teardown aborts all controllers last. */
  detach() {
    const controllers = [this.#wave?.controller ?? null, this.#coarseLoop?.controller ?? null];
    this.#wave = null;
    this.#coarseLoop = null;
    this.coarseLoopLod = -1;
    return controllers;
  }

  abort() {
    this.#wave?.controller.abort();
    this.#wave = null;
  }

  abortCoarseLoop() {
    this.#coarseLoop?.controller.abort();
    this.#coarseLoop = null;
  }

  prefetchCoarseLoop(viewer, hooks) {
    const { store } = viewer;
    if (viewer.lodOverride !== null || hooks.isExporting()) return;
    const usefulLod = hooks.lodForScale(Math.min(viewer.camera.scale, viewer.fitScale) / 4);
    const overview = extraOverviewLod(store.levels);
    const sparse = overview !== null && overview <= usefulLod + 1;
    const lod = Math.max(sparse ? overview : usefulLod, hooks.currentView().lod);
    this.coarseLoopLod = lod;
    const cells = hooks.visibleCells(lod);
    const key = `${lod}:${cells.map(([row, col]) => `${row}/${col}`).join(',')}`;
    if (cells.length === 0) return;
    const count = store.times.length;
    const bytesPerStep = cells.length * store.chunkWireBytes(lod);
    const steps = coarseLoopSteps({ bytesPerStep, bandwidth: store.bandwidthEstimate(), count });
    const current = this.#coarseLoop;
    const stepStride = sparse ? SCRUB_PREVIEW_STRIDE : 1;
    if (current?.key === key && !coarseLoopDrifted({ t: viewer.t, planned: current.t, steps: current.steps * stepStride, count })) return;
    const controller = new AbortController();
    const loop = { key, controller, t: viewer.t, steps };
    this.#coarseLoop = loop;
    store
      .prefetch({
        lod,
        cells,
        t: viewer.t,
        direction: hooks.direction(),
        behindFactor: sparse ? 1 : BEHIND_FACTOR_PLAYING,
        loop: !sparse,
        stepStride,
        playing: true,
        ambient: true,
        maxSteps: steps < count ? steps : undefined,
        masks: store.hasMask,
        signal: controller.signal,
        onChunk: (chunkLod, row, col, t) => {
          hooks.prefetchMask(chunkLod, row, col, t, controller.signal);
          hooks.recheckFrame();
        },
      })
      .then((result) => {
        for (const { key: chunk, error } of result.errors) {
          console.error(`coarse loop: prefetch failed for chunk ${chunk}:`, redactText(error));
        }
        if (result.errors.length > 0 && this.#coarseLoop === loop) this.#coarseLoop = null;
      });
    current?.controller.abort();
  }

  isCapacityUnavailable(missingCount, viewTiming) {
    return missingCount > 0 && this.#wave?.capacityView !== null && this.#wave?.capacityView === viewTiming;
  }

  allMissingFailed(missing) {
    return Boolean(this.#wave) && missing.every(([row, col]) => this.#wave.failures.has(`${row}/${col}`));
  }

  failedForGood(missing, viewTiming) {
    if (this.#wave?.capacityView !== null && this.#wave?.capacityView === viewTiming) return true;
    const failures = this.#wave?.failures;
    return failures !== undefined && missing.length > 0 &&
      missing.every(([row, col]) => failures.get(`${row}/${col}`) > MAX_CELL_RETRIES);
  }

  failedForWave(lod, t, missing, viewTiming) {
    return this.#wave !== null && this.#wave.lod === lod && this.#wave.t === t &&
      this.failedForGood(missing, viewTiming);
  }

  requestCells(viewer, lod, missing, t, hooks) {
    let wave = this.#wave;
    const previous = wave && (wave.lod !== lod || wave.t !== t ||
      (wave.capacityView !== null && wave.capacityView !== hooks.viewTiming())) ? wave : null;
    if (!wave || previous) {
      wave = { lod, t, controller: new AbortController(), cells: new Map(), failures: new Map(), capacityView: null };
    }
    if (wave.capacityView !== null) return;
    const wanted = missing.filter(([row, col]) => !wave.cells.has(`${row}/${col}`));
    this.#wave = wave;
    if (hooks.hasRetiringPumps()) {
      for (const [row, col] of missing) viewer.store.retainCell(lod, row, col, t, wave.controller.signal);
    }
    if (wanted.length > 0) {
      for (const [row, col] of wanted) wave.cells.set(`${row}/${col}`, { phase: 'pending', refills: 0 });
      hooks.emit({ type: 'load-start', t, cells: wanted.length });
      hooks.setProgress(0.02);
      this.#loadWanted(viewer, wave, wanted, hooks);
    }
    previous?.controller.abort();
  }

  async #loadWanted(viewer, wave, wanted, hooks) {
    const { lod } = wave;
    const { signal } = wave.controller;
    const stages = this.#coarseStages(viewer, lod, wanted, wave.t, hooks);
    if (hooks.hasRetiringPumps()) {
      for (const stage of stages) {
        for (const [row, col] of stage.cells) viewer.store.retainCell(stage.lod, row, col, wave.t, signal);
      }
    }
    for (const stage of stages) {
      if (signal.aborted) return;
      await this.#waitForStage(viewer, wave, stage, hooks);
    }
    if (!signal.aborted) this.loadCells(viewer, wave, wanted, hooks);
  }

  async #waitForStage(viewer, wave, stage, hooks) {
    const { signal } = wave.controller;
    const latencyLead = stageLatencyLeadMs(hooks.roundTripMs());
    const trackProgress = stage.leadMs > latencyLead;
    const deadline = performance.now() + stage.leadMs;
    const loaded = this.#loadStage(viewer, wave, stage, trackProgress, hooks).then(() => true);
    let wait = latencyLead;
    while (!(await Promise.race([loaded, delay(wait, signal)]))) {
      if (!trackProgress || signal.aborted) return;
      const lastProgress = viewer.store.coarseFrameProgressAt(stage.lod, stage.cells, wave.t);
      wait = Math.min(deadline, lastProgress + STAGE_LEAD_LATENCY_MAX_MS) - performance.now();
      if (wait <= 0) return;
    }
  }

  async #loadStage(viewer, wave, stage, trackProgress, hooks) {
    const { t } = wave;
    const { signal } = wave.controller;
    const { lod, cells } = stage;
    const { store } = viewer;
    const started = performance.now();
    try {
      const reads = [store.getCoarseFrame(lod, cells, t, { signal, materialize: false, trackProgress })];
      if (store.hasMask) for (const [row, col] of cells) reads.push(store.getMask(lod, row, col, t, { signal, trackProgress }));
      await Promise.all(reads);
    } catch (error) {
      if (error.name !== 'AbortError') {
        console.warn(`coarse frame failed (level ${stage.lod}, cells ${JSON.stringify(stage.cells)}, timestep ${t}); the target level loads anyway:`, redactText(error));
      }
      return;
    }
    if (signal.aborted) return;
    hooks.emit({ type: 'coarse-frame', t, lod: stage.lod, cells: stage.cells.length, ms: performance.now() - started });
    hooks.renderUnforced();
  }

  #coarseStages(viewer, lod, cells, t, hooks) {
    if (viewer.lodOverride !== null || hooks.isPlaying()) return [];
    const { store } = viewer;
    const frameBytes = (level) => this.#frameBytes(store, level, ancestorCells(cells, lod, level), t);
    const overview = extraOverviewLod(store.levels);
    if (hooks.viewTiming()?.kind === 'open' && overview !== null && overview > lod) {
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
    const roundTripMs = hooks.roundTripMs();
    return levels.map((level) => {
      const stageCells = ancestorCells(cells, lod, level);
      const missing = stageCells.filter(([row, col]) => !store.hasCachedRaw(level, row, col, t));
      const wireBytes = missing.length * store.chunkWireBytes(level);
      return { lod: level, cells: stageCells, leadMs: stageLeadMs({ wireBytes, bandwidth, roundTripMs }) };
    });
  }

  #frameBytes(store, lod, cells, t) {
    const level = store.levels[lod];
    const bytesPerPixel = level.chunkBytes / (level.chunkWidth * level.chunkHeight);
    let pixels = 0;
    for (const [row, col] of cells) {
      const { width, height } = store.cellExtent(lod, row, col);
      if (!store.hasCachedRaw(lod, row, col, t)) pixels += width * height;
    }
    return pixels * bytesPerPixel;
  }

  loadCells(viewer, wave, wanted, hooks) {
    const { lod, t } = wave;
    const { signal } = wave.controller;
    let done = 0;
    for (const [row, col] of wanted) {
      Promise.all([viewer.store.ensureRaw(lod, row, col, t, { signal }), hooks.maskRead(lod, row, col, t, signal)]).then(
        () => {
          if (signal.aborted) return;
          const key = `${row}/${col}`;
          const entry = wave.cells.get(key);
          entry.phase = entry.phase === 'recovering' ? 'recovered' : 'ready';
          hooks.setProgress((++done / wanted.length) * 0.98);
          hooks.emit({ type: 'cell-ready', t, row, col });
          hooks.renderUnforced();
          hooks.scheduleGpuFill();
        },
        (error) => {
          if (signal.aborted || error.name === 'AbortError') return;
          this.#chunkFailed(viewer, wave, { lod, row, col, t }, error, hooks);
        },
      );
    }
  }

  #chunkFailed(viewer, wave, { lod, row, col, t }, error, hooks) {
    const cell = `${row}/${col}`;
    wave.cells.get(cell).phase = 'failed';
    const failures = (wave.failures.get(cell) ?? 0) + 1;
    wave.failures.set(cell, failures);
    console.error(`chunk load failed (lod ${lod}, row ${row}, col ${col}, timestep ${t}, failure ${failures}):`, redactText(error));
    const outcome = failures > MAX_CELL_RETRIES ? 'Giving up on it until the timestep changes.' : 'Retrying shortly.';
    hooks.showError(
      'Chunk load failed',
      `Level ${lod}, cell (${row}, ${col}), ${viewer.timeLabel(t)}: ${error.name}: ${error.message}. The cell keeps its previous data. ${outcome}`,
      { toast: true, code: 'chunk_load_failed' },
    );
    hooks.setProgress(0);
    if (failures > MAX_CELL_RETRIES) {
      if (!wave.controller.signal.aborted) hooks.renderUnforced();
      return;
    }
    setTimeout(() => {
      if (this.#wave !== wave) return;
      wave.cells.delete(cell);
      hooks.renderUnforced();
    }, CELL_RETRY_DELAY_MS * failures);
  }

  refillUnretainedCell(viewer, view, store, t, hooks) {
    const wave = this.#wave;
    if (hooks.hasQueuedRender() || viewer.store !== store || hooks.currentView() !== view || !wave ||
      wave.lod !== view.lod || wave.t !== t || viewer.t !== t ||
      wave.controller.signal.aborted || wave.capacityView !== null) return;
    const cells = [...view.cells].map((key) => ({ key, row: Number(key.split('/')[0]), col: Number(key.split('/')[1]) }));
    if (cells.some(({ key }) => {
      const phase = wave.cells.get(key)?.phase;
      return phase === 'pending' || phase === 'recovering' || (phase === 'failed' && wave.failures.get(key) <= MAX_CELL_RETRIES);
    })) return;
    const onGpu = ({ row, col }) => {
      const slot = viewer.renderer.peekSlot(chunkKey(view.lod, row, col, t));
      return slot >= 0 && (!store.hasMask || viewer.renderer.hasMaskAt(slot));
    };
    for (const cell of cells) if (wave.cells.get(cell.key)?.phase === 'recovered') {
      const entry = wave.cells.get(cell.key);
      if (!onGpu(cell) && (hooks.cellReady(view.lod, cell.row, cell.col, t) || entry.refills >= MAX_CELL_RECOVERIES)) {
        hooks.onCacheUnavailable(view, store, wave, cells, t);
        return;
      }
      entry.phase = 'ready';
    }
    const lost = cells.filter(({ key, row, col }) => wave.cells.get(key)?.phase === 'ready' && !hooks.cellReady(view.lod, row, col, t));
    if (lost.length === 0) return;
    const { key, row, col } = lost[0];
    const entry = wave.cells.get(key);
    entry.phase = 'recovering';
    ++entry.refills;
    this.loadCells(viewer, wave, [[row, col]], hooks);
  }

  stopUnadmittedView(viewer, view, store, t, hooks) {
    const wave = this.#wave;
    if (hooks.hasQueuedRender() || viewer.store !== store || hooks.currentView() !== view || !wave ||
      wave.lod !== view.lod || wave.t !== t || viewer.t !== t ||
      wave.controller.signal.aborted || wave.capacityView !== null) return false;
    if (store.maxCacheBytes !== 0 && (store.compactCacheEnabled || store.maxCacheBytes >= store.level(view.lod).chunkBytes)) return false;
    const cells = [];
    for (const key of view.cells) {
      const phase = wave.cells.get(key)?.phase;
      const [row, col] = key.split('/').map(Number);
      if ((phase !== 'ready' && phase !== 'recovered') || store.hasCachedRaw(view.lod, row, col, t) ||
        viewer.renderer.isResident(chunkKey(view.lod, row, col, t))) return false;
      cells.push({ key, row, col });
    }
    if (cells.length === 0) return false;
    hooks.onCacheUnavailable(view, store, wave, cells, t);
    return true;
  }
}
