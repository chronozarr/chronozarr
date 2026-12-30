// Interactive sidebar time-series chart session: cache reads, indexed pixel histories and SVG updates.

import { HistoryIndexUnavailable, HistorySnapshotMismatch, openHistoryIndex, readOverviewHistory } from '../chronozarr/history-index.js';
import { anySignal, isAbort } from '../chronozarr/http.js';
import { redactText } from '../chronozarr/redact.js';
import { buildSeries, chartRange, gapFilledTimes, seriesPath, seriesSpecs, timeFromX, validAt, windowPixels, xFromTime } from './chart.js';
import { escapeHtml, formatValue } from './inspector.js';

const CHART_BATCH = 4;
const CHART_RENDER_MS = 120;
const CHART_YIELD_MS = 250;
const CHART_EMPTY_POLLS = 4;
const CHART = { width: 264, height: 124, left: 34, right: 256, top: 8, bottom: 104 };

const $ = (id) => document.getElementById(id);
const chartHolds = (chart, t) => Boolean(chart.readings[t]) && (!chart.coverage || chart.coverage[t] !== undefined);

function delay(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const done = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', done);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

export class ChartSession {
  #chart = null;
  #chartTimer = 0;
  #history = null;
  #overviewHistory = null;

  configure(store, options) {
    const rootBytes = (options.history || options.overviewHistory) && store.historyRootBytes;
    const historySource = { rootBytes, storeUrl: store.url, fetcher: options.fetch };
    this.#history = rootBytes && options.history ? { ...options.history, ...historySource } : null;
    this.#overviewHistory = rootBytes && options.overviewHistory ? { ...options.overviewHistory, ...historySource } : null;
  }

  /** Detach the active chart controller without aborting yet so session teardown aborts all controllers last. */
  detach() {
    const controller = this.#chart?.controller ?? null;
    this.#chart = null;
    this.#history = null;
    this.#overviewHistory = null;
    clearTimeout(this.#chartTimer);
    this.#chartTimer = 0;
    return controller;
  }

  clear() {
    this.#chart?.controller.abort();
    this.#chart = null;
    clearTimeout(this.#chartTimer);
    this.#chartTimer = 0;
  }

  interruptIndexed() {
    const indexed = this.#chart?.indexedRead;
    if (indexed) queueMicrotask(() => indexed.abort());
  }

  onProductChanged(viewer, hooks) {
    const chart = this.#chart;
    if (chart?.history && this.#needsWindow(viewer)) {
      this.start(viewer, { ...chart.cell, ...chart.pixel }, hooks);
    } else {
      this.render(viewer, hooks);
    }
  }

  #needsWindow(viewer) {
    return seriesSpecs(viewer.products[viewer.productIndex], viewer.bands, viewer.bandChoice).some((spec) => spec.window > 0);
  }

  start(viewer, { lod, row, col, x, y }, hooks) {
    this.clear();
    const { width, height } = viewer.store.cellExtent(lod, row, col);
    const index = lod === 0 ? this.#history : this.#overviewHistory;
    const indexedLevel = index && (index.levels?.includes(lod) ?? true);
    const history = indexedLevel && !this.#needsWindow(viewer) ? index : null;
    const chart = {
      cell: { lod, row, col },
      pixel: { x, y },
      window: windowPixels(x, y, width, height, history ? 0 : 1),
      history,
      readings: new Array(viewer.store.times.length).fill(undefined),
      coverage: viewer.store.hasCoverage ? new Array(viewer.store.times.length).fill(undefined) : null,
      controller: new AbortController(),
      indexedRead: null,
      failed: 0,
      done: false,
      hover: null,
    };
    this.#chart = chart;
    this.render(viewer, hooks);
    this.#fill(viewer, chart, hooks);
  }

  async #fill(viewer, chart, hooks) {
    const { store } = viewer;
    const { lod, row, col } = chart.cell;
    const coverageOffset = chart.pixel.y * store.levels[lod].chunkWidth + chart.pixel.x;
    this.#readCache(store, chart);
    this.render(viewer, hooks);
    const missing = chart.readings
      .flatMap((_, t) => (chartHolds(chart, t) ? [] : [t]))
      .sort((a, b) => Math.abs(a - viewer.t) - Math.abs(b - viewer.t));
    const { signal } = chart.controller;
    if (chart.history && !hooks.isBusy()) {
      const dates = lod > 0 ? missing : missing.filter((t) => !chart.readings[t]);
      if (dates.length) {
        const indexed = new AbortController();
        chart.indexedRead = indexed;
        try {
          await this.#readIndexed(viewer, chart, dates, anySignal([signal, indexed.signal]), hooks);
        } catch (error) {
          if (signal.aborted) return;
          const interrupted = indexed.signal.aborted && isAbort(error);
          if (!interrupted && !(error instanceof HistoryIndexUnavailable)) {
            chart.failed = dates.filter((t) => !chart.readings[t]).length;
            chart.done = true;
            this.render(viewer, hooks);
            const title = error instanceof HistorySnapshotMismatch
              ? 'Pixel history could not be verified'
              : 'Pixel history load failed';
            hooks.showError(title, redactText(error?.message ?? error), { toast: true, code: 'chunk_load_failed' });
            return;
          }
          if (!interrupted) console.warn('Pixel history index unavailable:', redactText(error?.message ?? error));
        } finally {
          chart.indexedRead = null;
        }
      }
    }
    for (let next = 0; next < missing.length; ) {
      const size = await this.#batchSize(viewer, chart, missing.slice(next), hooks);
      if (size === 0 || signal.aborted) return;
      const batch = [];
      for (; next < missing.length && batch.length < size; next++) {
        if (!chartHolds(chart, missing[next])) batch.push(missing[next]);
      }
      await Promise.all(
        batch.map(async (t) => {
          const observed = chart.coverage && chart.coverage[t] === undefined
            ? this.#loadCoverage(store, chart, t, coverageOffset)
            : null;
          if (!chart.readings[t]) {
            try {
              const [pixels, mask] = await Promise.all([
                store.readPixels(lod, row, col, t, chart.window, { signal, background: true }),
                hooks.maskRead(lod, row, col, t, signal, true),
              ]);
              chart.readings[t] = this.#reading(store, chart, pixels, mask);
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
      this.#scheduleRender(viewer, hooks);
    }
    chart.done = true;
    this.render(viewer, hooks);
  }

  async #readIndexed(viewer, chart, dates, signal, hooks) {
    const { store } = viewer;
    const { lod, row, col } = chart.cell;
    const level = store.level(lod);
    const { width, height, nBand, chunkWidth, chunkHeight } = level;
    const x = col * chunkWidth + chart.pixel.x;
    const y = row * chunkHeight + chart.pixel.y;
    const onDate = (t, values, validity, coverage) => {
      chart.readings[t] ??= { pixels: [values], ...(validity === null ? {} : { valid: [validity !== 0] }) };
      if (chart.coverage && coverage != null) chart.coverage[t] ??= coverage;
      this.#scheduleRender(viewer, hooks);
    };
    if (lod > 0) {
      return readOverviewHistory({
        ...chart.history, level, dtype: store.dtype, hasMask: store.hasMask,
        hasCoverage: store.hasCoverage, x, y, dates, signal, onDate,
      });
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

  #readCache(store, chart) {
    const { lod, row, col } = chart.cell;
    const coverageOffset = chart.pixel.y * store.levels[lod].chunkWidth + chart.pixel.x;
    let added = false;
    for (let t = 0; t < chart.readings.length; t++) {
      if (!chart.readings[t]) {
        const mask = store.hasMask ? store.peekMask(lod, row, col, t) : null;
        if (store.hasCachedRaw(lod, row, col, t) && (!store.hasMask || mask)) {
          chart.readings[t] = this.#reading(
            store,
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

  #reading(store, chart, pixels, mask) {
    return { pixels, ...(mask ? { valid: validAt(mask, store.levels[chart.cell.lod].chunkWidth, chart.window) } : {}) };
  }

  async #batchSize(viewer, chart, pending, hooks) {
    const { signal } = chart.controller;
    let emptyPolls = 0;
    while (hooks.isBusy() && !pending.every((t) => chartHolds(chart, t))) {
      await delay(CHART_YIELD_MS, signal);
      if (signal.aborted) return 0;
      if (this.#readCache(viewer.store, chart)) {
        this.#scheduleRender(viewer, hooks);
        emptyPolls = 0;
      } else if (++emptyPolls === CHART_EMPTY_POLLS && hooks.isBusy()) {
        return 1;
      }
    }
    return hooks.isLoading() ? 1 : CHART_BATCH;
  }

  async #loadCoverage(store, chart, t, offset) {
    const { lod, row, col } = chart.cell;
    try {
      const coverage = await store.getCoverage(lod, row, col, t, { signal: chart.controller.signal, background: true });
      chart.coverage[t] = coverage ? coverage[offset] : null;
    } catch (error) {
      if (error.name === 'AbortError') return;
      chart.coverage[t] = null;
      console.error(`chart: coverage load failed (lod ${lod}, row ${row}, col ${col}, timestep ${t}):`, redactText(error));
    }
  }

  #scheduleRender(viewer, hooks) {
    if (this.#chartTimer) return;
    this.#chartTimer = setTimeout(() => {
      this.#chartTimer = 0;
      this.render(viewer, hooks);
    }, CHART_RENDER_MS);
  }

  render(viewer, hooks) {
    const target = $('chart');
    const chart = this.#chart;
    if (!chart || !target || !viewer.store) return;
    const { store } = viewer;
    const specs = seriesSpecs(viewer.products[viewer.productIndex], viewer.bands, viewer.bandChoice);
    chart.series = buildSeries(specs, chart.readings, hooks.nodata());
    const [lo, hi] = chartRange(chart.series);
    const n = store.times.length;
    const xOf = (t) => xFromTime(t, n, CHART.left, CHART.right);
    const yOf = (value) => CHART.bottom - ((value - lo) / (hi - lo)) * (CHART.bottom - CHART.top);
    const fmt = (value) => (Math.abs(hi - lo) >= 2 ? value.toFixed(1) : value.toFixed(2));
    const grid = [hi, (lo + hi) / 2, lo]
      .map((value) => `<line x1="${CHART.left}" x2="${CHART.right}" y1="${yOf(value)}" y2="${yOf(value)}" class="chart-grid"/><text x="${CHART.left - 4}" y="${yOf(value) + 3}" text-anchor="end" class="chart-axis">${fmt(value)}</text>`)
      .join('');
    const lines = chart.series.map((s) => `<path d="${seriesPath(s.values, xOf, yOf)}" fill="none" stroke="${s.color}" stroke-width="1.5" stroke-linejoin="round"/>`).join('');
    const gaps = chart.series
      .flatMap((s) => gapFilledTimes(s.values, chart.coverage).map((t) => `<circle cx="${xOf(t).toFixed(1)}" cy="${yOf(s.values[t]).toFixed(1)}" r="2.6" fill="var(--surface)" stroke="${s.color}" stroke-width="1.3"/>`))
      .join('');
    const anyGap = chart.coverage?.some((c) => c === 0) ?? false;
    const formatTime = (t) => viewer.timeLabel(t);
    target.innerHTML = `
      <svg class="chart-svg" viewBox="0 0 ${CHART.width} ${CHART.height}" role="img" aria-label="${escapeHtml(chart.series.map((s) => s.label).join(', '))} over time">
        ${grid}${lines}${gaps}
        <line id="chart-marker" y1="${CHART.top}" y2="${CHART.bottom}" class="chart-marker"/>
        <line id="chart-hover" y1="${CHART.top}" y2="${CHART.bottom}" class="chart-hover" visibility="hidden"/>
        <text x="${CHART.left}" y="${CHART.height - 4}" class="chart-axis">${formatTime(0)}</text>
        <text x="${CHART.right}" y="${CHART.height - 4}" text-anchor="end" class="chart-axis">${formatTime(n - 1)}</text>
      </svg>`;
    $('chart-legend').innerHTML =
      chart.series.map((s) => `<span style="color:${s.color}">${escapeHtml(s.label)}</span>`).join('') +
      (anyGap ? '<span class="chart-gap-key" title="No scene observed this pixel this month; its value is carried over from another month"><i></i>gap-filled</span>' : '');
    this.updateMarker(viewer);
    this.#updateStatus(viewer);
  }

  updateMarker(viewer) {
    const marker = $('chart-marker');
    if (!marker || !this.#chart || !viewer.store) return;
    const x = xFromTime(viewer.t, viewer.store.times.length, CHART.left, CHART.right);
    marker.setAttribute('x1', x);
    marker.setAttribute('x2', x);
  }

  #updateStatus(viewer) {
    const chart = this.#chart;
    const status = $('chart-status');
    if (!chart || !status) return;
    const n = chart.readings.length;
    if (chart.hover !== null) {
      const t = chart.hover;
      const values = chart.series.map((s) => (typeof s.values[t] === 'number' ? formatValue(s.values[t]) : s.values[t] === null ? 'no data' : '…'));
      const gap = chart.coverage?.[t] === 0 ? ' · gap-filled' : '';
      status.textContent = `${viewer.timeLabel(t)} · ${values.join(' · ')}${gap}`;
      return;
    }
    const loaded = chart.readings.filter(Boolean).length;
    const failed = chart.failed > 0 ? ` · ${chart.failed} failed` : '';
    const gapCount = chart.coverage?.filter((c) => c === 0).length ?? 0;
    const gapNote = gapCount > 0 ? ` · ${gapCount} gap-filled` : '';
    status.textContent = chart.done ? `${loaded} of ${n} timesteps${failed}${gapNote} · click to jump` : `loading ${loaded} of ${n} timesteps…`;
  }

  bind(viewer) {
    const content = $('sidebar-content');
    const timeAt = (e) => {
      const svg = e.target.closest('.chart-svg');
      if (!svg || !this.#chart || !viewer.store) return null;
      const rect = svg.getBoundingClientRect();
      return timeFromX(((e.clientX - rect.left) * CHART.width) / rect.width, viewer.store.times.length, CHART.left, CHART.right);
    };
    content.addEventListener('click', (e) => {
      const t = timeAt(e);
      if (t !== null) viewer.goToTime(t);
    });
    content.addEventListener('pointermove', (e) => {
      const chart = this.#chart;
      const t = timeAt(e);
      if (!chart) return;
      if (t === null) {
        if (chart.hover !== null) {
          chart.hover = null;
          $('chart-hover')?.setAttribute('visibility', 'hidden');
          this.#updateStatus(viewer);
        }
        return;
      }
      chart.hover = t;
      const x = xFromTime(t, viewer.store.times.length, CHART.left, CHART.right);
      const line = $('chart-hover');
      line.setAttribute('x1', x);
      line.setAttribute('x2', x);
      line.setAttribute('visibility', 'visible');
      this.#updateStatus(viewer);
    });
    content.addEventListener('pointerleave', () => {
      if (!this.#chart) return;
      this.#chart.hover = null;
      $('chart-hover')?.setAttribute('visibility', 'hidden');
      this.#updateStatus(viewer);
    });
  }
}
