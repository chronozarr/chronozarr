import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GIFEncoder, applyPalette, quantize } from '../vendor/gifenc.esm.js';
import { canExport, exportFilename, exportLoop, exportPanelView, flipRows, gifDelayMs, paletteSampleTimes, pickVideoMimeType, subsamplePixels, videoBitrate } from '../demo/export.js';

test('gifDelayMs rounds to whole centiseconds and never goes below 20 ms', () => {
  assert.equal(gifDelayMs(1), 1000);
  assert.equal(gifDelayMs(4), 250);
  assert.equal(gifDelayMs(10), 100);
  assert.equal(gifDelayMs(30), 30);
  assert.equal(gifDelayMs(50), 20);
  assert.equal(gifDelayMs(60), 20);
});

test('pickVideoMimeType prefers VP9, then VP8, then plain WebM, and returns null when none is supported', () => {
  assert.equal(pickVideoMimeType('webm', () => true), 'video/webm;codecs=vp9');
  assert.equal(pickVideoMimeType('webm', (type) => type !== 'video/webm;codecs=vp9'), 'video/webm;codecs=vp8');
  assert.equal(pickVideoMimeType('webm', (type) => type === 'video/webm'), 'video/webm');
  assert.equal(pickVideoMimeType('webm', () => false), null);
});

test('pickVideoMimeType asks for H.264 in MP4, then any MP4, and never offers a WebM type for MP4', () => {
  assert.equal(pickVideoMimeType('mp4', () => true), 'video/mp4;codecs=avc1');
  assert.equal(pickVideoMimeType('mp4', (type) => type === 'video/mp4'), 'video/mp4');
  assert.equal(pickVideoMimeType('mp4', (type) => type.startsWith('video/webm')), null);
});

test('canExport: GIF always; a video format only where MediaRecorder records it', () => {
  const firefox = { isTypeSupported: (type) => type.startsWith('video/webm') };
  assert.equal(canExport('gif', undefined), true);
  assert.equal(canExport('mp4', firefox), false);
  assert.equal(canExport('webm', firefox), true);
  assert.equal(canExport('mp4', undefined), false);
  assert.equal(canExport('webm', {}), false);
});

test('videoBitrate scales with pixels and rate, within 2 and 24 Mbit/s', () => {
  assert.equal(videoBitrate(100, 100, 4), 2e6);
  assert.equal(videoBitrate(1600, 900, 10), 2160000);
  assert.equal(videoBitrate(4000, 3000, 60), 24e6);
  assert.ok(videoBitrate(1600, 900, 10) > videoBitrate(800, 450, 10));
});

test('paletteSampleTimes spreads distinct timesteps over the range, ends included', () => {
  assert.deepEqual(paletteSampleTimes(0, 116), [0, 23, 46, 70, 93, 116]);
  assert.deepEqual(paletteSampleTimes(5, 5), [5]);
  assert.deepEqual(paletteSampleTimes(3, 5), [3, 4, 5]);
  for (const t of paletteSampleTimes(10, 40)) assert.ok(t >= 10 && t <= 40);
});

test('flipRows reverses the row order and keeps the pixels in each row', () => {
  const rgba = Uint8Array.from([1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 6, 6, 6, 6]);
  assert.deepEqual([...flipRows(rgba, 2, 3)], [5, 5, 5, 5, 6, 6, 6, 6, 3, 3, 3, 3, 4, 4, 4, 4, 1, 1, 1, 1, 2, 2, 2, 2]);
  assert.deepEqual([...flipRows(flipRows(rgba, 2, 3), 2, 3)], [...rgba]);
});

test('subsamplePixels keeps every stride-th pixel and its whole RGBA quad', () => {
  const rgba = Uint8Array.from({ length: 7 * 4 }, (_, i) => Math.floor(i / 4));
  assert.deepEqual([...subsamplePixels(rgba, 3)], [0, 0, 0, 0, 3, 3, 3, 3, 6, 6, 6, 6]);
  assert.deepEqual([...subsamplePixels(rgba, 1)], [...rgba]);
});

test('exportFilename names the store, range and format, with only safe characters', () => {
  const labels = (t) => ['2015-01', '2015-02', '2024-09'][t];
  assert.equal(exportFilename('ucayali_santa_maria chronozarr-2', 'webm', 0, 2, labels), 'chronozarr-ucayali-santa-maria-chronozarr-2-2015-01-to-2024-09.webm');
  assert.equal(exportFilename('Stress 48', 'gif', 1, 1, labels), 'chronozarr-stress-48-2015-02-to-2015-02.gif');
  assert.equal(exportFilename('Stress 48', 'mp4', 0, 1, labels), 'chronozarr-stress-48-2015-01-to-2015-02.mp4');
});

test('the vendored GIF encoder writes a looping GIF89a with the frames, palette and delay we give it', () => {
  const width = 8;
  const height = 4;
  const frame = (r, g, b) => Uint8Array.from({ length: width * height * 4 }, (_, i) => [r, g, b, 255][i % 4]);
  const frames = [frame(255, 0, 0), frame(0, 255, 0), frame(0, 0, 255)];
  const sample = new Uint8Array(frames.flatMap((f) => [...f]));
  const palette = quantize(sample, 4);
  const gif = GIFEncoder();
  frames.forEach((rgba, i) => gif.writeFrame(applyPalette(rgba, palette), width, height, i === 0 ? { palette, delay: 100, repeat: 0 } : { delay: 100 }));
  gif.finish();
  const bytes = gif.bytes();
  assert.equal(String.fromCharCode(...bytes.slice(0, 6)), 'GIF89a');
  assert.equal(bytes[6] | (bytes[7] << 8), width);
  assert.equal(bytes[8] | (bytes[9] << 8), height);
  assert.equal(bytes[bytes.length - 1], 0x3b, 'trailer');
  const text = String.fromCharCode(...bytes);
  assert.ok(text.includes('NETSCAPE2.0'), 'loop extension');
  assert.equal(text.split('\x21\xf9\x04').length - 1, frames.length, 'one graphic control extension per frame');
  assert.ok(bytes.length < 400, `tiny flat frames compress to ${bytes.length} bytes`);
});

test('a running export that has reported no progress shows Cancel, hides Start and Download, and says it is preparing', () => {
  const view = exportPanelView('running', { stage: 'preparing', done: 0, total: 0, format: 'gif' });
  assert.deepEqual(view, { startHidden: true, cancelHidden: false, download: null, status: 'Preparing…', fraction: 0 });
});

test('a running export shows the text of its stage and the fraction done', () => {
  const running = (stage, format) => exportPanelView('running', { stage, done: 3, total: 12, format });
  assert.deepEqual(running('loading', 'mp4'), { startHidden: true, cancelHidden: false, download: null, status: 'Loading: 3 of 12', fraction: 0.25 });
  assert.equal(running('recording', 'webm').status, 'Recording: 3 of 12');
  assert.equal(running('encoding', 'gif').status, 'Encoding GIF: 3 of 12');
  assert.equal(running('recording', 'webm').fraction, 0.25);
});

test('a finished export offers the download with its file name and says how it went', () => {
  const view = exportPanelView('done', {
    text: 'Done in 2.1 s · 1.4 MB · 800×600 · 4 frames',
    href: 'blob:http://localhost/abc',
    filename: 'chronozarr-a-b-2015-01-to-2015-04.gif',
  });
  assert.deepEqual(view, {
    startHidden: false,
    cancelHidden: true,
    download: { href: 'blob:http://localhost/abc', filename: 'chronozarr-a-b-2015-01-to-2015-04.gif', text: 'Download chronozarr-a-b-2015-01-to-2015-04.gif' },
    status: 'Done in 2.1 s · 1.4 MB · 800×600 · 4 frames',
    fraction: 1,
  });
});

test('a cancelled or failed export shows Start again, no download and an empty bar', () => {
  assert.deepEqual(exportPanelView('cancelled', {}), { startHidden: false, cancelHidden: true, download: null, status: 'Cancelled.', fraction: 0 });
  assert.deepEqual(exportPanelView('failed', { message: 'Error: boom' }), { startHidden: false, cancelHidden: true, download: null, status: 'Export failed: Error: boom', fraction: 0 });
});

test('before any export the panel shows Start and nothing else', () => {
  assert.deepEqual(exportPanelView('idle', {}), { startHidden: false, cancelHidden: true, download: null, status: '', fraction: 0 });
});

test('a refusal notice replaces the status text and leaves the controls of the state as they are', () => {
  const view = exportPanelView('idle', { notice: 'No dataset is open.' });
  assert.deepEqual(view, { startHidden: false, cancelHidden: true, download: null, status: 'No dataset is open.', fraction: 0 });
  const done = exportPanelView('done', { text: 'Done in 1.0 s', href: 'blob:x', filename: 'f.gif', notice: 'The dataset changed. Check the range and start again.' });
  assert.equal(done.status, 'The dataset changed. Check the range and start again.');
  assert.equal(done.download.href, 'blob:x');
  assert.equal(done.startHidden, false);
});

function fakeRecorderEnvironment({ onStop }) {
  const calls = { rendered: [], read: [], requested: [], recorderStops: 0, trackStops: 0, closed: 0 };
  class FakeMediaRecorder {
    static isTypeSupported(type) {
      return type === 'video/webm';
    }

    state = 'inactive';
    mimeType = 'video/webm';

    start() {
      this.state = 'recording';
    }

    stop() {
      this.state = 'inactive';
      calls.recorderStops++;
      onStop();
      queueMicrotask(() => this.onstop());
    }
  }
  const track = {
    requestFrame() { calls.requested.push(calls.rendered.at(-1)); },
    stop() { calls.trackStops++; },
  };
  const stream = { getVideoTracks: () => [track], getTracks: () => [track] };
  const session = {
    canvas: { width: 16, height: 16, captureStream: () => stream },
    fits: () => false,
    isReady: () => true,
    prepare: async () => {},
    render(t) {
      calls.rendered.push(t);
      return true;
    },
    readPixels() {
      const t = calls.rendered.at(-1);
      calls.read.push(t);
      return Uint8Array.from({ length: 16 * 16 * 4 }, (_, i) => i % 4 === 3 ? 255 : (t + 1) * 50);
    },
    close() { calls.closed++; },
  };
  const viewer = {
    store: { url: 'http://localhost/stores/a/b', times: [0, 1, 2] },
    timeLabel: (t) => `t${t}`,
    pause() {},
    prepareExportSession: async () => session,
  };
  return { FakeMediaRecorder, viewer, session, calls };
}

async function withBrowserGlobals(FakeMediaRecorder, body) {
  const before = {
    MediaRecorder: globalThis.MediaRecorder,
    location: globalThis.location,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  };
  globalThis.MediaRecorder = FakeMediaRecorder;
  globalThis.location = { href: 'http://localhost/demo/index.html' };
  globalThis.requestAnimationFrame = (callback) => setTimeout(() => callback(performance.now()), 1);
  globalThis.cancelAnimationFrame = (handle) => clearTimeout(handle);
  try {
    return await body();
  } finally {
    globalThis.MediaRecorder = before.MediaRecorder;
    globalThis.location = before.location;
    globalThis.requestAnimationFrame = before.requestAnimationFrame;
    globalThis.cancelAnimationFrame = before.cancelAnimationFrame;
  }
}

test('video export stops captured tracks if the MediaRecorder constructor throws', async () => {
  const { FakeMediaRecorder, viewer, calls } = fakeRecorderEnvironment({ onStop() {} });
  const failure = new DOMException('Recorder construction failed', 'NotSupportedError');
  class RejectedRecorder extends FakeMediaRecorder {
    constructor(...args) {
      super(...args);
      throw failure;
    }
  }
  await withBrowserGlobals(RejectedRecorder, () => assert.rejects(
    exportLoop(viewer, { format: 'webm', from: 0, to: 0, stepsPerSecond: 1 }),
    (error) => error === failure,
  ));
  assert.equal(calls.trackStops, 1, 'release the stream captured before recorder construction');
  assert.equal(calls.closed, 1, 'release the export session after the original failure');
});

test('an export cancelled while the recorder finishes the file rejects with an AbortError instead of returning the file', async () => {
  const controller = new AbortController();
  const { FakeMediaRecorder, viewer } = fakeRecorderEnvironment({ onStop: () => controller.abort() });
  await withBrowserGlobals(FakeMediaRecorder, () =>
    assert.rejects(
      exportLoop(viewer, { format: 'webm', from: 1, to: 1, stepsPerSecond: 1000, signal: controller.signal }),
      (error) => error.name === 'AbortError',
    ),
  );
});

test('an export that is not cancelled returns its file when the recorder finishes', async () => {
  const { FakeMediaRecorder, viewer } = fakeRecorderEnvironment({ onStop() {} });
  const result = await withBrowserGlobals(FakeMediaRecorder, () => exportLoop(viewer, { format: 'webm', from: 1, to: 1, stepsPerSecond: 1000 }));
  assert.equal(result.frames, 1);
  assert.equal(result.filename, 'chronozarr-a-b-t1-to-t1.webm');
});

for (const [stage, failedCall, expectedReads] of [
  ['palette sampling', 2, [0]],
  ['frame encoding', 5, [0, 1, 2, 0]],
]) {
  test(`GIF export rejects an incomplete render during ${stage} and closes its session`, async () => {
    const { FakeMediaRecorder, viewer, session, calls } = fakeRecorderEnvironment({ onStop() {} });
    const render = session.render;
    session.render = (t) => {
      render(t);
      return calls.rendered.length !== failedCall;
    };
    await withBrowserGlobals(FakeMediaRecorder, () => assert.rejects(
      exportLoop(viewer, { format: 'gif', from: 0, to: 2, stepsPerSecond: 1000 }),
      /timestep 1 could not be rendered completely/i,
    ));
    assert.equal(calls.rendered.length, failedCall, 'stop at the first incomplete render');
    assert.deepEqual(calls.read, expectedReads, 'read only complete frames');
    assert.equal(calls.closed, 1, 'release the export session after the error');
  });
}

test('GIF export writes every complete frame and closes its session', async () => {
  const { FakeMediaRecorder, viewer, calls } = fakeRecorderEnvironment({ onStop() {} });
  const result = await withBrowserGlobals(FakeMediaRecorder, () => exportLoop(viewer, { format: 'gif', from: 0, to: 2, stepsPerSecond: 1000 }));
  const bytes = new Uint8Array(await result.blob.arrayBuffer());
  const text = String.fromCharCode(...bytes);
  assert.equal(text.slice(0, 6), 'GIF89a');
  assert.equal(text.split('\x21\xf9\x04').length - 1, 3, 'one encoded image per requested timestep');
  assert.equal(result.frames, 3);
  assert.deepEqual(calls.rendered, [0, 1, 2, 0, 1, 2]);
  assert.deepEqual(calls.read, calls.rendered);
  assert.equal(calls.closed, 1);
});

for (const failedTime of [0, 2]) {
  test(`video export rejects an incomplete render at timestep ${failedTime} and closes its recorder and session`, { timeout: 5000 }, async () => {
    const { FakeMediaRecorder, viewer, session, calls } = fakeRecorderEnvironment({ onStop() {} });
    const render = session.render;
    session.render = (t) => {
      render(t);
      return t !== failedTime;
    };
    await withBrowserGlobals(FakeMediaRecorder, () => assert.rejects(
      exportLoop(viewer, { format: 'webm', from: 0, to: 2, stepsPerSecond: 1000 }),
      new RegExp(`timestep ${failedTime} could not be rendered completely`, 'i'),
    ));
    assert.deepEqual(calls.rendered, failedTime === 0 ? [0] : [0, 1, 2]);
    assert.deepEqual(calls.requested, failedTime === 0 ? [] : [0, 1], 'do not record the incomplete frame');
    assert.equal(calls.recorderStops, 1);
    assert.equal(calls.trackStops, 1);
    assert.equal(calls.closed, 1);
  });
}
