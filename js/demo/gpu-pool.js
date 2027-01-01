// WebGL2 texture pool wrapper and paced background GPU window filler.

import { chunkKey } from '../chronozarr/decoder.js';
import { prepareMovieCache } from './cache-policy.js';
import { GpuWindow } from './gpu-window.js';
import { chooseMovieLevel } from './playback.js';
import { Renderer } from './renderer.js';
import { SliceScheduler } from './yield.js';

export const POOL_BUDGET_BYTES = 384 * 1024 * 1024;
const GPU_SLICE_FRACTION_OF_FRAME = 0.25;
const GPU_FILL_BUDGET_FRACTION_OF_FRAME = 0.5;
const GPU_FILL_FRACTION = 0.9;
const GPU_UPLOAD_SLICE_MS = 4;

export class GpuPool {
  renderer;
  maxVisibleCells = 0;
  #window = new GpuWindow();
  #scheduler;

  constructor(canvas, { evictionScore, isPaced, frameMs, onWindowFilled }) {
    this.renderer = new Renderer(canvas);
    this.renderer.evictionScore = evictionScore;
    this.#scheduler = new SliceScheduler({
      slice: () => this.#fillSlice(frameMs, onWindowFilled),
      isPaced,
      budgetMs: () => frameMs() * GPU_FILL_BUDGET_FRACTION_OF_FRAME,
    });
  }

  #context = null;

  bindContext(getContext) {
    this.#context = getContext;
  }

  configureStore(store) {
    prepareMovieCache(store, this.renderer.limits.maxSize);
    const first = store.levels[0];
    const wanted = store.levels.reduce((n, l) => n + l.gridRows * l.gridCols * l.nTime, 0);
    const bytesPerSample = first.chunkBytes / (first.nBand * first.chunkWidth * first.chunkHeight);
    const slots = this.renderer.planSlots(
      first.nBand, first.chunkWidth, first.chunkHeight, POOL_BUDGET_BYTES,
      wanted, bytesPerSample, store.hasMask, store.compactCacheEnabled,
    );
    this.renderer.configure({
      dtype: store.dtype, nBand: first.nBand, chunkWidth: first.chunkWidth, chunkHeight: first.chunkHeight,
      slots, hasMask: store.hasMask, compact: store.compactCacheEnabled,
    });
    this.maxVisibleCells = Math.floor(slots / 2);
  }

  schedule() {
    this.#scheduler.schedule();
  }

  cancel() {
    this.#scheduler.cancel();
  }

  cancelQueuedTask() {
    this.#scheduler.cancelQueuedTask();
  }

  cellReady(store, lod, row, col, t) {
    const key = chunkKey(lod, row, col, t);
    if (!this.renderer.isResident(key) && !store.hasCachedRaw(lod, row, col, t)) return false;
    if (store.hasMask) {
      const slot = this.renderer.peekSlot(key);
      if (!(slot >= 0 && this.renderer.hasMaskAt(slot)) && !store.hasCachedMask(lod, row, col, t)) return false;
    }
    return true;
  }

  slotsFor(store, lod, row, col, t, targetRenderer = this.renderer) {
    const data = this.#slotForChunk(store, lod, row, col, t, targetRenderer);
    if (data < 0) return null;
    if (!store.hasMask) return { data, mask: -1 };
    return this.#uploadMask(store, lod, row, col, t, data, targetRenderer) ? { data, mask: data } : null;
  }

  #uploadMask(store, lod, row, col, t, slot, targetRenderer) {
    if (targetRenderer.hasMaskAt(slot)) return true;
    const mask = store.peekMask(lod, row, col, t);
    if (!mask) return false;
    targetRenderer.uploadMask(slot, mask);
    return true;
  }

  #slotForChunk(store, lod, row, col, t, targetRenderer) {
    const key = chunkKey(lod, row, col, t);
    const resident = targetRenderer.slotOf(key);
    if (resident >= 0) return resident;
    const data = store.peekCompact(lod, row, col, t) ?? store.peekRaw(lod, row, col, t);
    return data ? targetRenderer.upload(key, { lod, row, col, t }, data) : -1;
  }

  drawCell(store, lod, row, col, slots, targetRenderer = this.renderer) {
    const level = store.levels[lod];
    const factor = 2 ** lod;
    const { width, height } = store.cellExtent(lod, row, col);
    targetRenderer.drawCell(
      { x: col * level.chunkWidth * factor, y: row * level.chunkHeight * factor, w: width * factor, h: height * factor },
      { w: width, h: height },
      slots.data,
      slots.mask,
    );
  }

  #fillSlice(frameMs, onWindowFilled) {
    const ctx = this.#context?.();
    if (!ctx || !ctx.store) return false;
    const { view, store, t, direction, behindFactor, playing } = ctx;
    const { lod, cells } = view;
    if (cells.size === 0) return false;
    const steps = Math.max(1, Math.floor((this.renderer.slots * GPU_FILL_FRACTION) / cells.size));
    const timesteps = this.#window.timesteps(store.times.length, t, { direction, behindFactor, loop: playing }, steps);
    const sliceMs = Math.min(GPU_UPLOAD_SLICE_MS, frameMs() * GPU_SLICE_FRACTION_OF_FRAME);
    const started = performance.now();
    for (const ct of timesteps) {
      for (const key of cells) {
        const [row, col] = key.split('/').map(Number);
        const chunk = chunkKey(lod, row, col, ct);
        let slot = this.renderer.peekSlot(chunk);
        if (slot < 0) {
          const data = store.peekCompact(lod, row, col, ct) ?? store.peekRaw(lod, row, col, ct);
          if (!data) continue;
          slot = this.renderer.upload(chunk, { lod, row, col, t: ct }, data, { background: true });
        }
        if (slot >= 0 && store.hasMask && !this.renderer.hasMaskAt(slot)) {
          const mask = store.peekMask(lod, row, col, ct);
          if (mask) this.renderer.uploadMask(slot, mask);
        }
        if (performance.now() - started > sliceMs) return true;
      }
    }
    onWindowFilled(view, store, t);
    return false;
  }
}

export async function prepareViewerExportSession(viewer, ctx, { signal, ...options } = {}) {
  const generation = ctx.getGeneration();
  const revision = ctx.contrast.revision;
  const colormap = viewer.colormap;
  const requireStartingView = () => {
    if (generation !== ctx.getGeneration()) throw new Error('The dataset changed during export. Start the export again.');
    if (revision !== ctx.contrast.revision || colormap !== viewer.colormap) {
      throw new Error('The view changed during export preparation. Start the export again.');
    }
  };
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  if (!viewer.store) throw new Error('createExportSession needs an open store: none is open');
  const sessionSignal = ctx.getSessionSignal();
  viewer.pause();
  requireStartingView();
  const key = ctx.contrastKey();
  const waiting = new AbortController();
  const signals = [signal, sessionSignal].filter(Boolean);
  const onAbort = () => waiting.abort();
  for (const source of signals) {
    source.addEventListener('abort', onAbort, { once: true });
    if (source.aborted) waiting.abort();
  }
  try {
    await viewer.whenSettled({ signal: waiting.signal });
  } catch (error) {
    requireStartingView();
    throw error;
  } finally {
    for (const source of signals) source.removeEventListener('abort', onAbort);
  }
  requireStartingView();
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  if (key !== ctx.contrastKey()) throw new Error('The view changed during export preparation. Start the export again.');
  const session = viewer.createExportSession(options);
  try {
    requireStartingView();
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (key !== ctx.contrastKey()) throw new Error('The view changed during export preparation. Start the export again.');
    return session;
  } catch (error) {
    session.close();
    throw error;
  }
}

export function createViewerExportSession(viewer, ctx, { scale = 1, timesteps } = {}) {
  if (viewer.store === null) throw new Error('createExportSession needs an open store: none is open');
  ctx.contrast.assertExportReady(viewer, ctx.contrastKey());
  const { store } = viewer;
  if (timesteps === undefined) timesteps = store.times.length;
  const generation = ctx.getGeneration();
  const isStartingStore = () => ctx.getGeneration() === generation;
  const requireStartingStore = () => {
    if (!isStartingStore()) throw new Error('The dataset changed during export. Start the export again.');
  };
  const baseLod = ctx.normalLod();
  const deepestLod = Math.max(baseLod, ctx.lodForScale(viewer.camera.scale / 4));
  const lod = viewer.lodOverride ?? chooseMovieLevel({
    baseLod,
    deepestLod,
    fits: (candidate) => store.loopFits(candidate, ctx.visibleCells(candidate).length, timesteps),
  }).lod;
  const cells = ctx.visibleCells(lod);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(viewer.canvas.width * scale));
  canvas.height = Math.max(1, Math.round(viewer.canvas.height * scale));
  const frame = {
    width: canvas.width,
    height: canvas.height,
    ...viewer.camera,
    scale: viewer.camera.scale * scale,
    ...ctx.contrast.productUniforms(viewer),
    stretchLo: ctx.contrast.stretchLo ?? 0,
    nodata: ctx.nodata(),
  };
  const renderer = new Renderer(canvas);
  try {
    const first = store.levels[0];
    const bytesPerSample = first.chunkBytes / (first.nBand * first.chunkWidth * first.chunkHeight);
    const slots = renderer.planSlots(
      first.nBand, first.chunkWidth, first.chunkHeight, POOL_BUDGET_BYTES,
      Math.max(4, 2 * cells.length + 4), bytesPerSample, store.hasMask, store.compactCacheEnabled,
    );
    if (cells.length > slots) {
      throw new Error(`This export needs ${cells.length} GPU chunk slots, but this device can hold ${slots}. Zoom in to show fewer chunks or use a store with a coarser pyramid level.`);
    }
    renderer.configure({
      dtype: viewer.dtype, nBand: first.nBand, chunkWidth: first.chunkWidth, chunkHeight: first.chunkHeight,
      slots, hasMask: store.hasMask, compact: store.compactCacheEnabled,
    });
  } catch (error) {
    renderer.dispose();
    throw error;
  }
  const hold = { lod, cells: new Set(cells.map(([row, col]) => `${row}/${col}`)) };
  ctx.acquireExportHold(hold);
  const chunksFor = (t) => cells.map(([row, col]) => [row, col, t]);
  const masksReady = (t) => !store.hasMask || cells.every(([row, col]) => store.hasCachedMask(lod, row, col, t));
  return {
    canvas,
    lod,
    cellCount: cells.length,
    fits: (n) => store.loopFits(lod, cells.length, n),
    isReady: (t) => isStartingStore() && chunksFor(t).every(([row, col, ct]) => store.hasCachedRaw(lod, row, col, ct)) && masksReady(t),
    prepare: async (t, signal) => {
      requireStartingStore();
      try {
        return await Promise.all([
          ...chunksFor(t).map(([row, col, ct]) => store.ensureRaw(lod, row, col, ct, { signal })),
          ...cells.map(([row, col]) => ctx.maskRead(lod, row, col, t, signal)),
        ]);
      } catch (error) {
        requireStartingStore();
        throw error;
      }
    },
    render: (t) => {
      requireStartingStore();
      renderer.newFrame();
      const drawable = [];
      let complete = true;
      for (const [row, col] of cells) {
        const slots = ctx.slotsFor(lod, row, col, t, renderer);
        if (slots) drawable.push({ row, col, slots });
        else complete = false;
      }
      renderer.beginPaint(frame, { clear: true });
      for (const { row, col, slots } of drawable) ctx.drawCell(lod, row, col, slots, renderer);
      return complete;
    },
    readPixels: () => renderer.readFrame(canvas.width, canvas.height),
    close: () => {
      renderer.dispose();
      ctx.releaseExportHold(hold);
    },
  };
}
