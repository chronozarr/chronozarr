// Playback controller, scrub speed/LOD selection, and demand buffer/probe pumps.

import { extraOverviewLod } from './coarse.js';
import { formatMovieDetail } from './chrome.js';
import {
  BUFFER_BATCH,
  DEFAULT_STEPS_PER_SECOND,
  Playback,
  SPEEDS,
  START_BUFFER_SECONDS,
  bufferBatch,
  chooseMovieLevel,
  describeReason,
  linkAllows,
  linkSteps,
  roundSteps,
  snapSpeed,
} from './playback.js';
import {
  PROBE_MAX_NEED,
  SCRUB_PREVIEW_STRIDE,
  SCRUB_WINDOW_MS,
  ScrubSpeed,
  chooseScrub,
  framesInSequence,
  nextPumpSteps,
  readyRun,
  savesData,
  scrubPreviewDate,
  scrubPreviewSteps,
  scrubPumpRequests,
  stepsAhead,
} from './scrub.js';

export { SCRUB_PREVIEW_STRIDE, scrubPreviewDate };

const SPEED_KEY = 'chronozarr.stepsPerSecond';
const LINK_WINDOW_SECONDS = 8;
const LINK_STEPS_REFRESH_MS = 500;
export const LINK_PREFETCH_SECONDS = 2 * START_BUFFER_SECONDS;
export { BUFFER_BATCH };

const $ = (id) => document.getElementById(id);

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

export class TimelinePumps {
  playback = null;
  speed = loadSpeed();
  movie = { baseLod: 0, lod: 0, reason: null, detail: null };
  scrubMemo = null;
  #movieMemo = null;
  #wasPlaying = false;
  #playEpoch = 0;
  #linkVerdict = null;
  #scrub = new ScrubSpeed();
  #scrubTimer = 0;
  #bufferPump = null;
  #probePump = null;
  #retiringPumps = [];

  get playing() {
    return this.playback?.playing ?? false;
  }

  get scrubbing() {
    return this.#scrubTimer !== 0;
  }

  get scrubCoarser() {
    return !this.playing && this.scrubMemo !== null && this.scrubMemo.lod > this.scrubMemo.baseLod;
  }

  get hasRetiringPumps() {
    return this.#retiringPumps.length > 0;
  }

  get phase() {
    return this.playback?.phase ?? 'paused';
  }

  get frameMs() {
    return this.playback?.frameMs ?? 1000 / 60;
  }

  framesInSequence(sinceCameraMoveMs) {
    return framesInSequence({
      scrubbing: this.scrubbing,
      playing: this.playing,
      buffering: this.playback?.buffering ?? false,
      sinceCameraMoveMs,
    });
  }

  createForStore(viewer, hooks) {
    this.#movieMemo = null;
    this.#linkVerdict = null;
    this.playback = new Playback({
      count: viewer.store.times.length,
      stepsPerSecond: this.speed,
      getIndex: () => viewer.t,
      goTo: (index, direction) => viewer.goToTime(index, { playing: true, direction }),
      isReady: (index) => viewer.isTimestepReady(index),
      linkSteps: () => this.#linkStepsAhead(viewer, hooks),
      prepare: (indices) => this.#fillBuffer(viewer, indices, {}, hooks),
      maxAhead: () => this.playbackCapacity(viewer, hooks.targetLod(), hooks),
      onChange: () => this.updatePlayUi(viewer, hooks),
    });
  }

  /** Detach active and retiring buffer pump controllers without aborting them yet. */
  takeBufferPumps() {
    const controllers = [
      this.#bufferPump?.controller,
      this.#probePump?.controller,
      ...this.#retiringPumps.splice(0),
    ].filter(Boolean);
    this.#bufferPump = null;
    this.#probePump = null;
    return controllers;
  }

  /** Detach outgoing pump controllers without aborting yet so session teardown aborts all controllers last. */
  detach() {
    const controllers = this.takeBufferPumps();
    this.#linkVerdict = null;
    this.#movieMemo = null;
    return controllers;
  }

  setSpeed(viewer, stepsPerSecond, hooks) {
    this.speed = snapSpeed(stepsPerSecond);
    saveSpeed(this.speed);
    this.#linkVerdict = null;
    this.playback?.setSpeed(this.speed);
    this.updateSpeedUi();
    hooks.requestRender();
    hooks.hookStatus();
  }

  noteScrubStep(distance, onEndScrub) {
    this.#scrub.note(performance.now(), distance);
    clearTimeout(this.#scrubTimer);
    this.#scrubTimer = setTimeout(onEndScrub, SCRUB_WINDOW_MS);
  }

  clearScrub(hasQueuedRender) {
    clearTimeout(this.#scrubTimer);
    this.#scrubTimer = 0;
    this.#scrub.reset();
    const coarser = this.scrubCoarser;
    this.scrubMemo = null;
    if (!this.playing) {
      const handoff = coarser || hasQueuedRender || this.#retiringPumps.length > 0;
      this.stopBufferPumps({ handoff });
    }
    return coarser || this.#retiringPumps.length > 0;
  }

  stopBufferPumps({ handoff = false } = {}) {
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
    if (!handoff) this.abortRetiringPumps();
  }

  abortRetiringPumps() {
    for (const controller of this.#retiringPumps.splice(0)) controller.abort();
  }

  #stopProbe() {
    this.#probePump?.controller?.abort();
    this.#probePump = null;
  }

  targetLod(viewer, { asPlaying = this.playing, baseLod, deepestLod }, hooks) {
    let choice = { lod: baseLod, reason: null, detail: null };
    if (asPlaying) {
      const key = `${this.#playEpoch}|${baseLod}|${deepestLod}|${hooks.visibleCells(baseLod).length}|${this.speed}`;
      if (this.playing && this.#movieMemo?.key === key) choice = this.#movieMemo;
      else {
        const links = new Map();
        const { lod, reason } = chooseMovieLevel({
          baseLod,
          deepestLod,
          fits: (candidate) => viewer.store.loopFits(candidate, hooks.visibleCells(candidate).length),
          linkOk: (candidate) => {
            const link = this.#linkCheck(viewer, candidate, hooks);
            links.set(candidate, link);
            return link.ok;
          },
        });
        choice = { key, lod, reason, detail: formatMovieDetail(reason, links.get(baseLod)) };
        if (this.playing) this.#movieMemo = choice;
      }
    }
    this.movie = { baseLod, lod: choice.lod, reason: choice.reason, detail: choice.detail };
    return asPlaying ? choice.lod : this.#scrubLod(viewer, baseLod, deepestLod, hooks);
  }

  #scrubLod(viewer, baseLod, deepestLod, hooks) {
    const speed = this.#scrub.speed(performance.now());
    if (speed === 0) return baseLod;
    const saving = savesData(globalThis.navigator?.connection);
    const key = `${this.#scrub.latestAt}|${baseLod}|${deepestLod}|${hooks.visibleCells(baseLod).length}|${saving}`;
    if (this.scrubMemo?.key !== key) {
      const choice = chooseScrub({
        speed,
        t: viewer.t,
        direction: hooks.direction(),
        count: viewer.store.times.length,
        baseLod,
        deepestLod,
        cellCount: (lod) => hooks.visibleCells(lod).length,
        saving,
        held: this.scrubMemo?.lod,
        ready: (candidate, need) => this.#readyAhead(viewer, candidate, need, hooks),
      });
      const overview = extraOverviewLod(viewer.store.levels);
      const sampled = overview !== null && overview > choice.lod && overview <= deepestLod + 1
        && speed > PROBE_MAX_NEED && choice.need > 0 && choice.lod === choice.levels.at(-1)
        && this.#readyAhead(viewer, choice.lod, choice.need, hooks) < choice.need;
      this.scrubMemo = { key, baseLod, saving, ...choice, lod: sampled ? overview : choice.lod, sampled };
    }
    return this.scrubMemo.lod;
  }

  #readyAhead(viewer, lod, limit, hooks) {
    const steps = stepsAhead({ t: viewer.t, direction: hooks.direction(), count: viewer.store.times.length, limit });
    return readyRun(steps, (step) => hooks.frameReady(lod, step));
  }

  loadAheadOfScrub(viewer, hooks) {
    const { lod, levels, need, saving, sampled } = this.scrubMemo;
    const count = viewer.store.times.length;
    if (this.#bufferPump && this.#bufferPump.sampled !== sampled) this.stopBufferPumps({ handoff: true });
    if (sampled) {
      if (!this.#bufferPump) hooks.dropSpeculativeFetches({ coarseLoop: true });
      const steps = scrubPreviewSteps({ t: viewer.t, direction: hooks.direction(), count, need });
      this.#fillBuffer(viewer, steps, { sampled: true }, hooks);
      hooks.abortWave();
      return;
    }
    const requests = scrubPumpRequests({
      saving, t: viewer.t, direction: hooks.direction(), count, levels, lod, need,
      isReady: (candidate, step) => hooks.frameReady(candidate, step),
    });
    if (requests === null) return;
    this.#fillBuffer(viewer, requests.fill, {}, hooks);
    if (requests.probe) this.#fillBuffer(viewer, requests.probe.steps, { lod: requests.probe.lod }, hooks);
    else this.#stopProbe();
  }

  playbackCapacity(viewer, lod, hooks) {
    const cells = hooks.visibleCells(lod).length;
    let lo = 0;
    let hi = viewer.store.times.length;
    while (lo < hi) {
      const frames = Math.ceil((lo + hi) / 2);
      if (viewer.store.loopFits(lod, cells, frames)) lo = frames;
      else hi = frames - 1;
    }
    return lo >= viewer.store.times.length ? lo - 1 : Math.max(1, lo - 1 - BUFFER_BATCH);
  }

  #fillBuffer(viewer, indices, { lod = null, sampled = false } = {}, hooks) {
    const pump = lod === null
      ? (this.#bufferPump ??= { wanted: [], lod: null, running: false, controller: null })
      : (this.#probePump ??= { wanted: [], lod, running: false, controller: null });
    pump.wanted = indices;
    pump.lod = sampled ? this.scrubMemo.lod : lod;
    pump.sampled = sampled;
    if (pump.running || indices.length === 0) return;
    pump.running = true;
    pump.controller = new AbortController();
    this.#runBufferPump(viewer, pump, hooks);
  }

  async #runBufferPump(viewer, pump, hooks) {
    const { signal } = pump.controller;
    const { store } = viewer;
    let release = null;
    let failed = null;
    const loading = new Map();
    const unkept = new Set();
    let wanted = pump.wanted;
    try {
      while (!signal.aborted) {
        const lod = pump.lod ?? hooks.targetLod();
        if (pump.wanted !== wanted) {
          wanted = pump.wanted;
          unkept.clear();
        }
        const bytesPerStep = hooks.visibleCells(lod).length * store.chunkWireBytes(lod);
        const size = pump.sampled ? 1 : bufferBatch({ bytesPerStep, bandwidth: store.bandwidthEstimate(), max: BUFFER_BATCH });
        for (const t of nextPumpSteps({ wanted, isReady: (step) => hooks.frameReady(lod, step), loading, unkept, size })) {
          release ??= store.holdDemand();
          loading.set(
            t,
            hooks.loadTimestep(lod, t, signal).then(() => {
              loading.delete(t);
              if (!signal.aborted) {
                if (!hooks.frameReady(lod, t)) unkept.add(t);
                if (pump.sampled) hooks.recheckFrame();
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
    if (failed && this.playing) {
      console.error('playback: could not fill the buffer:', failed);
      this.playback?.pause();
      hooks.showError('Playback paused', `${failed.name}: ${failed.message}`, { toast: true, code: 'playback_failed' });
    } else if (failed) {
      console.error('scrub: could not load the timesteps ahead:', failed);
    }
  }

  #linkCheck(viewer, lod, hooks) {
    const { store } = viewer;
    const bandwidth = store.bandwidthEstimate();
    const cells = hooks.visibleCells(lod);
    const count = store.times.length;
    let cold = 0;
    for (const [row, col] of cells) for (let t = 0; t < count; t++) if (!store.hasCachedRaw(lod, row, col, t)) cold++;
    const bytesPerStep = cells.length * store.chunkWireBytes(lod);
    const stepsPerSecond = this.playback?.displayStepsPerSecond ?? this.speed;
    const coldFraction = cells.length === 0 ? 0 : cold / (cells.length * count);
    return { ok: linkAllows({ bytesPerStep, stepsPerSecond, coldFraction, bandwidth }), cells: cells.length, bytesPerStep, stepsPerSecond, coldFraction, bandwidth };
  }

  #linkStepsAhead(viewer, hooks) {
    if (!viewer.store || !this.playing) return Infinity;
    const now = performance.now();
    if (this.#linkVerdict !== null && now - this.#linkVerdict.at < LINK_STEPS_REFRESH_MS) return this.#linkVerdict.steps;
    const count = viewer.store.times.length;
    const lod = hooks.targetLod({ asPlaying: true });
    const cells = hooks.visibleCells(lod);
    const requested = this.playback?.displayStepsPerSecond ?? this.speed;
    const window = Math.min(count - 1, Math.max(1, Math.ceil(LINK_WINDOW_SECONDS * requested)));
    const coldAhead = [];
    for (let k = 1; k <= window; k++) if (!hooks.frameReady(lod, (viewer.t + k) % count)) coldAhead.push(k);
    const bytesPerStep = cells.length * viewer.store.chunkWireBytes(lod);
    const steps = cells.length === 0 ? Infinity : linkSteps({ bytesPerStep, coldAhead, bandwidth: viewer.store.bandwidthEstimate() });
    this.#linkVerdict = { at: now, steps };
    return steps;
  }

  updatePlayUi(viewer, hooks) {
    const playback = viewer.store ? this.playback : null;
    const playing = playback?.playing ?? false;
    if (playback && playing !== this.#wasPlaying) {
      if (playing) hooks.interruptIndexedChart();
      hooks.requestRender();
      hooks.scheduleUrlSync();
    }
    if (playing !== this.#wasPlaying) this.#playEpoch++;
    this.#wasPlaying = playing;
    const button = $('play-btn');
    button.classList.toggle('playing', playing);
    button.title = playing ? 'Pause (Space)' : 'Play (Space)';
    button.setAttribute('aria-label', button.title);
    button.disabled = !viewer.store;
    $('export-btn').disabled = !viewer.store;
    const buffering = playback?.buffering ?? false;
    button.classList.toggle('buffering', buffering);
    button.setAttribute('aria-busy', String(buffering));
    const hint = $('buffer-hint');
    const { ahead, needed } = playback?.buffered ?? { ahead: 0, needed: 0 };
    const text = buffering ? `buffering ${ahead} / ${needed}` : '';
    if (hint.textContent !== text) hint.textContent = text;
    if (buffering) {
      const wait = playback.phase === 'rebuffering' ? 'resumes' : 'starts';
      button.title = `Buffering: playback ${wait} when the next frames are loaded (Space to cancel)`;
    }
    if (!playing) this.stopBufferPumps();
    this.updateSpeedUi();
    if (playback) hooks.publishStatus();
  }

  updateSpeedUi() {
    $('speed').value = String(SPEEDS.indexOf(this.speed));
    const effective = this.playback?.playing ? roundSteps(this.playback.effectiveStepsPerSecond) : this.speed;
    $('speed-label').textContent = effective < this.speed ? `${this.speed} /s → ${effective}` : `${this.speed} /s`;
    this.updateResHint();
  }

  updateResHint() {
    const { baseLod, lod, reason, detail } = this.movie;
    const coarser = this.playing && lod > baseLod;
    const slowed = this.playing && this.playback.linkLimited;
    const parts = [];
    if (coarser) parts.push(`playing at 1/${2 ** (lod - baseLod)} res · ${describeReason(reason)}`);
    if (slowed) parts.push(`${roundSteps(this.playback.effectiveStepsPerSecond)} step/s: link too slow for ${this.speed}`);
    const text = parts.join(' · ');
    const title = [
      coarser ? detail : null,
      slowed ? `The measured link feeds about ${roundSteps(this.playback.linkStepsPerSecond)} frames per second of the ones not loaded yet; playback speeds up over frames that are.` : null,
    ].filter(Boolean).join(' ');
    const hint = $('res-hint');
    if (hint.textContent !== text) {
      hint.textContent = text;
      hint.title = title;
    }
  }
}
