import { afterEach, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { startDurableLiveCapture, type DurableLiveCaptureStatus } from '../src/durable-live-capture.ts';
import { readCaptureHealth } from '../src/capture-health.ts';
import { saveFinalizedCapture } from '../src/capture-finalizer.ts';
import { createTranscriptRecord } from '../src/transcript-record.ts';
import { listTranscriptRecords } from '../src/transcript-library.ts';
import { readVerifiedCaptureChunk, type CaptureChunk } from '../src/capture-session.ts';
import { startMicrophoneCapture, type StartMicrophoneOptions } from '../src/live-microphone.ts';
import {
  pcmS16leToWav,
  startSystemAudioCapture,
  type StartSystemAudioOptions,
} from '../src/live-system-audio.ts';
import { screenFilmedNotifier, startVideoCapture, startVideoTrack, type VideoCaptureRequest, type VideoCaptureResult } from '../src/video-capture.ts';
import { meetingVideoRequest } from '../src/video-recording.ts';
import type { MeetingCandidate } from '../src/meeting-automation.ts';
import { recordingSummary } from '../src/RecordingStatus.tsx';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(root: string, name: string): string {
  const path = join(root, name);
  writeFileSync(path, pcmS16leToWav(Buffer.alloc(32_000, 1)));
  return path;
}

test('a throwing optional audio starter preserves ownership of the microphone and its final chunk', async () => {
  const libraryDir = mkdtempSync(join(tmpdir(), 'seashell-start-fault-'));
  roots.push(libraryDir);
  const microphone = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
  const done = new Promise<void>((resolve) => microphone.once('close', () => resolve()));
  const warnings: string[] = [];
  let stops = 0;
  try {
    const handle = startDurableLiveCapture({
      libraryDir,
      sessionId: 'startup-fault',
      microphoneStarter: (options) => ({
        process: microphone,
        done,
        stop() {
          stops++;
          options.onChunk({
            path: fixture(libraryDir, 'last-mic.wav'), startSeconds: 0, endSeconds: 1,
            sequence: 1, source: 'microphone', audible: true,
            level: { rms: 0.1, peak: 0.2, rmsDbfs: -20 },
            clock: { kind: 'process-start-estimate', originUnixMs: Date.now(),
              sampleRate: 16_000, uncertaintyMs: 2 },
          });
          microphone.kill('SIGTERM');
        },
      }),
      systemAudioStarter: () => { throw new Error('helper launch failed'); },
      onError: (error) => warnings.push(error.message),
    });
    const manifest = await handle.stop();
    expect(stops).toBe(1);
    expect(microphone.signalCode).toBe('SIGTERM');
    expect(manifest.chunks).toHaveLength(1);
    expect(manifest.chunks[0]?.trackId).toBe('microphone');
    expect(manifest.status).toBe('captured');
    expect(warnings).toEqual(['helper launch failed']);
  } finally {
    if (microphone.exitCode === null && microphone.signalCode === null) microphone.kill('SIGKILL');
    await done;
  }
});

test('durably drains both capture tracks and clock discontinuities before stop resolves', async () => {
  const libraryDir = mkdtempSync(join(tmpdir(), 'seashell-durable-library-'));
  const sources = mkdtempSync(join(tmpdir(), 'seashell-durable-source-'));
  roots.push(libraryDir, sources);
  const startedAtUnixMs = 1_786_400_000_000;
  const handle = startDurableLiveCapture({
    libraryDir,
    sessionId: 'durable-both',
    startedAt: new Date(startedAtUnixMs),
    microphoneStarter: (options: StartMicrophoneOptions) => {
      options.onState({ state: 'active' });
      options.onChunk({
        path: fixture(sources, 'mic.wav'),
        startSeconds: 0,
        endSeconds: 1,
        sequence: 1,
        source: 'microphone',
        audible: true,
        level: { rms: 0.1, peak: 0.2, rmsDbfs: -20 },
        clock: {
          kind: 'process-start-estimate',
          originUnixMs: startedAtUnixMs,
          sampleRate: 16_000,
          uncertaintyMs: 3,
        },
      });
      return { process: {} as ChildProcess, done: Promise.resolve(), stop() {} };
    },
    systemAudioStarter: (options: StartSystemAudioOptions) => {
      options.onState({ state: 'active' });
      options.onDiscontinuity?.({
        atFrame: 8_000,
        durationFrames: 320,
        reason: 'capture-overrun',
      });
      options.onChunk({
        path: fixture(sources, 'system.wav'),
        startSeconds: 0.1,
        endSeconds: 1.1,
        sequence: 1,
        source: 'system-audio',
        audible: true,
        level: { rms: 0.1, peak: 0.2, rmsDbfs: -20 },
        clock: {
          kind: 'device-sample-clock',
          originUnixMs: startedAtUnixMs + 100,
          sampleRate: 16_000,
          uncertaintyMs: 2,
        },
      });
      return { done: Promise.resolve(), stop() {} };
    },
  });
  const manifest = await handle.stop();
  expect(manifest.status).toBe('captured');
  expect(manifest.chunks.map((chunk) => chunk.trackId).toSorted()).toEqual([
    'microphone',
    'system-audio',
  ]);
  expect(manifest.discontinuities).toEqual([
    expect.objectContaining({ atMs: 500, durationMs: 20, reason: 'capture-overrun' }),
  ]);
});

test('keeps a valid microphone capture when optional system audio is unavailable', async () => {
  const libraryDir = mkdtempSync(join(tmpdir(), 'seashell-durable-library-'));
  const sources = mkdtempSync(join(tmpdir(), 'seashell-durable-source-'));
  roots.push(libraryDir, sources);
  const warnings: string[] = [];
  const handle = startDurableLiveCapture({
    libraryDir,
    sessionId: 'durable-mic-only',
    microphoneStarter: (options: StartMicrophoneOptions) => {
      options.onChunk({
        path: fixture(sources, 'mic.wav'), startSeconds: 0, endSeconds: 1,
        sequence: 1, source: 'microphone', audible: true,
        level: { rms: 0.1, peak: 0.2, rmsDbfs: -20 },
        clock: {
          kind: 'process-start-estimate', originUnixMs: Date.now(),
          sampleRate: 16_000, uncertaintyMs: 2,
        },
      });
      return { process: {} as ChildProcess, done: Promise.resolve(), stop() {} };
    },
    systemAudioStarter: (options: StartSystemAudioOptions) => {
      options.onState({ state: 'unavailable', message: 'Permission missing' });
      return { done: Promise.resolve(), stop() {} };
    },
    onError: (error) => warnings.push(error.message),
  });
  const manifest = await handle.stop();
  expect(manifest.status).toBe('captured');
  expect(manifest.chunks).toHaveLength(1);
  expect(warnings).toEqual(['Permission missing']);
});

test('a failed microphone still preserves system capture, committed paths and saved source warnings', async () => {
  const libraryDir = mkdtempSync(join(tmpdir(), 'seashell-durable-health-'));
  roots.push(libraryDir);
  const statuses: DurableLiveCaptureStatus[] = [];
  const committed: string[] = [];
  const handle = startDurableLiveCapture({
    libraryDir, sessionId: 'failed-mic-with-system',
    microphoneStarter: () => { throw new Error('Input could not open'); },
    systemAudioStarter: options => {
      options.onState({ state: 'active' });
      options.onChunk({ path: fixture(libraryDir, 'remote.wav'), startSeconds: 2, endSeconds: 3,
        sequence: 1, source: 'system-audio', audible: true,
        level: { rms: 100, peak: 1000, rmsDbfs: -45 },
        clock: { kind: 'process-start-estimate', originUnixMs: Date.now(), sampleRate: 16_000, uncertaintyMs: 2 },
      });
      return { done: Promise.resolve(), stop() {} };
    },
    onStatus: status => statuses.push(status),
    onCommittedChunk: chunk => {
      committed.push(chunk.path);
      expect(readVerifiedCaptureChunk(handle.manifestPath, chunk).length).toBeGreaterThan(44);
      expect(chunk.path).not.toBe(join(libraryDir, 'remote.wav'));
    },
  });
  expect(statuses.every(status => status.audioSavedThroughMs === 0)).toBe(true);
  const manifest = await handle.stop();
  expect(manifest.status).toBe('captured');
  expect(committed).toHaveLength(1);
  expect(statuses.at(-1)?.audioSavedThroughMs).toBe(3000);
  expect(readCaptureHealth(handle.store.root)?.microphone).toMatchObject({ state: 'stopped',
    warnings: [expect.objectContaining({ kind: 'unavailable', message: 'Input could not open' })] });
  await saveFinalizedCapture(handle.store, libraryDir, 'test', { finalizedRecord: createTranscriptRecord({ transcript: [], speakers: [] }, { id: handle.sessionId }) });
  expect(listTranscriptRecords(libraryDir)[0]?.captureHealth?.microphone.warnings[0]?.message).toBe('Input could not open');
});

test('quiet/reconnecting cautions persist independently of legacy active/stopped state', async () => {
  const libraryDir = mkdtempSync(join(tmpdir(), 'seashell-durable-quiet-'));
  roots.push(libraryDir);
  const handle = startDurableLiveCapture({ libraryDir, systemAudio: false,
    microphoneStarter: options => {
      options.onState({ state: 'starting', code: 'microphone_reconnecting', message: 'Input reconnecting, attempt 1' });
      options.onState({ state: 'active', code: 'microphone_quiet', message: 'Input is quiet; check if speaking.' });
      return { process: {} as ChildProcess, done: Promise.resolve(), stop() {} };
    },
  });
  expect(handle.health?.microphone.state).toBe('quiet');
  await handle.stop();
  const health = readCaptureHealth(handle.store.root)!;
  expect(health.microphone.state).toBe('stopped');
  expect(health.systemAudio.state).toBe('disabled');
  expect(health.microphone.warnings.map(w => w.kind)).toEqual(['reconnecting', 'quiet']);
  expect(health.microphone.warnings.every(w => w.resolvedAtUnixMs === undefined)).toBe(true);
});

test('a resumed meeting reopens its capture bundle and continues on the original clock', async () => {
  const libraryDir = mkdtempSync(join(tmpdir(), 'seashell-resume-capture-'));
  roots.push(libraryDir);
  const startedAt = new Date(Date.now() - 60_000);
  const segment = async () => {
    const handle = startDurableLiveCapture({
      libraryDir, sessionId: 'resumed-call', startedAt, systemAudio: false, chunkMilliseconds: 500,
      microphoneStarter: (options) => startMicrophoneCapture({ ...options, maxRestarts: 0,
        command: process.execPath,
        commandArgs: ['-e', 'process.stdout.write(Buffer.alloc(16000, 1)); setInterval(() => {}, 1000)'] }),
    });
    const before = handle.store.manifest.chunks.length;
    const deadline = Date.now() + 5_000;
    while (handle.store.manifest.chunks.length <= before && Date.now() < deadline) {
      await Bun.sleep(10);
    }
    return handle.stop('signal-ended');
  };
  const first = await segment();
  // The fixture writes its half second at once; let wall time pass it, as a real call would.
  await Bun.sleep(700);
  const resumed = await segment();
  expect(resumed.sessionId).toBe(first.sessionId);
  expect(resumed.startedAtUnixMs).toBe(startedAt.getTime());
  expect(resumed.status).toBe('captured');
  const chunks = resumed.chunks.filter(chunk => chunk.trackId === 'microphone');
  expect(chunks.length).toBe(first.chunks.length * 2);
  expect(chunks.map(chunk => chunk.sequence)).toEqual(chunks.map((_, index) => index + 1));
  const firstEnd = Math.max(...first.chunks.map(chunk => chunk.endMs));
  const later = chunks.slice(first.chunks.length);
  // The pause stays a gap on one timeline: about a minute in, never restarting at zero.
  expect(first.chunks[0]!.startMs).toBeGreaterThanOrEqual(59_000);
  expect(later[0]!.startMs).toBeGreaterThanOrEqual(firstEnd);
  for (const chunk of chunks) readVerifiedCaptureChunk(join(libraryDir, '_Capture', 'resumed-call', 'manifest.json'), chunk);
});

/**
 * Made-up PCM shaped like a Mac's built-in microphone in a call, as Seashell receives it: its raw
 * capsules, a room within ±3 and a voice peaking at 200 for half of each second. Or, with no voice
 * and the room within ±2, digital silence: a dead input.
 */
function rawMicrophone(root: string, seconds: number, voice: boolean): string {
  const samples = new Int16Array(seconds * 16_000);
  for (let index = 0; index < samples.length; index++) {
    const room = (index * 7_919) % 7 - 3;
    const spoken = voice && index % 16_000 < 8_000 ? 200 * Math.sin(2 * Math.PI * 300 * index / 16_000) : 0;
    samples[index] = voice ? Math.round(room + spoken) : Math.max(-2, Math.min(2, room));
  }
  const path = join(root, `${voice ? 'quiet' : 'silent'}.pcm`);
  writeFileSync(path, Buffer.from(samples.buffer));
  return path;
}

test('a quiet microphone is saved raised and heard as your side; a dead one is saved as sent, and judged by what it sent', async () => {
  const libraryDir = mkdtempSync(join(tmpdir(), 'seashell-quiet-microphone-'));
  roots.push(libraryDir);
  for (const voice of [true, false]) {
    const sent = rawMicrophone(libraryDir, 3, voice);
    const handle = startDurableLiveCapture({
      libraryDir, sessionId: voice ? 'quiet-microphone' : 'dead-microphone', systemAudio: false, chunkMilliseconds: 1_000,
      microphoneStarter: (options) => startMicrophoneCapture({ ...options, maxRestarts: 0, command: process.execPath,
        commandArgs: ['-e', `process.stdout.write(require('fs').readFileSync(${JSON.stringify(sent)})); setInterval(() => {}, 1000)`] }),
    });
    const deadline = Date.now() + 5_000;
    while (handle.store.manifest.chunks.length < 3 && Date.now() < deadline) await Bun.sleep(10);
    const manifest = await handle.stop();
    const manifestPath = join(libraryDir, '_Capture', manifest.sessionId, 'manifest.json');
    const chunks = manifest.chunks.filter(chunk => chunk.trackId === 'microphone');
    expect(chunks).toHaveLength(3);
    const health = readCaptureHealth(join(libraryDir, '_Capture', manifest.sessionId));
    for (const chunk of chunks) {
      const saved = readVerifiedCaptureChunk(manifestPath, chunk).subarray(44);
      let peak = 0;
      for (let offset = 0; offset < saved.length; offset += 2) peak = Math.max(peak, Math.abs(saved.readInt16LE(offset)));
      if (voice) {
        // Raised by 30 dB: the voice saved near -14 dBFS, heard, and the raising kept with the chunk.
        expect(chunk.gainDb).toBe(30);
        expect(chunk.audible).toBe(true);
        expect(peak).toBeGreaterThan(200 * 30);
      } else {
        expect(chunk.gainDb).toBeUndefined();
        expect(chunk.audible).toBe(false);
        expect(peak).toBeLessThanOrEqual(2);
      }
    }
    // Health saw what the microphone sent: a quiet one is no problem, and is heard; a dead one is never heard.
    expect(health?.microphone.warnings.filter(warning => warning.kind === 'quiet')).toEqual([]);
    expect(health?.microphone.lastSignalAtUnixMs !== undefined).toBe(voice);
    expect(health?.coverage?.yourSideAudibleSeconds).toBe(voice ? 3 : 0);
  }
});

const videoRequest: VideoCaptureRequest = { target: { kind: 'window', bundleIds: ['us.zoom.xos'] }, fps: 2, quality: 'medium' };

function microphoneWithOneChunk(sources: string) {
  return (options: StartMicrophoneOptions) => {
    options.onChunk({
      path: fixture(sources, 'mic.wav'), startSeconds: 0, endSeconds: 1, sequence: 1, source: 'microphone', audible: true,
      level: { rms: 0.1, peak: 0.2, rmsDbfs: -20 },
      clock: { kind: 'process-start-estimate', originUnixMs: Date.now(), sampleRate: 16_000, uncertaintyMs: 2 },
    });
    return { process: {} as ChildProcess, done: Promise.resolve(), stop() {} };
  };
}

test('video records beside audio: listed at its first frame, final at stop, on the session clock', async () => {
  const libraryDir = mkdtempSync(join(tmpdir(), 'seashell-durable-video-'));
  roots.push(libraryDir);
  const startedAt = new Date(1_800_000_000_000);
  const statuses: DurableLiveCaptureStatus[] = [];
  const handle = startDurableLiveCapture({
    libraryDir, sessionId: 'with-video', startedAt, systemAudio: false,
    microphoneStarter: microphoneWithOneChunk(libraryDir),
    video: videoRequest,
    videoStarter: (options) => startVideoTrack({ ...options, starter: (run) => {
      writeFileSync(run.outputPath, Buffer.alloc(32, 1));
      run.onFirstFrame?.({ firstFrameUnixMs: startedAt.getTime() + 2_500, finished: false });
      let finish: (result: VideoCaptureResult) => void = () => {};
      return {
        done: new Promise((resolve) => { finish = resolve; }),
        stop: () => {
          finish({ saved: true, requestedStop: true, segment: { firstFrameUnixMs: startedAt.getTime() + 2_500,
            durationMs: 30_000, bytes: 32, codec: 'h264', finished: true } });
        },
      };
    } }),
    onStatus: (status) => statuses.push(status),
  });
  // Listed while still recording, so a crash of Seashell itself would find it.
  const deadline = Date.now() + 5_000;
  while (!handle.store.manifest.video && Date.now() < deadline) await Bun.sleep(10);
  expect(handle.store.manifest.video?.segments[0]).toMatchObject({ id: 'video.000001', firstFrameMs: 2_500, finished: false });
  const manifest = await handle.stop();
  expect(manifest.status).toBe('captured');
  expect(manifest.video?.segments).toEqual([expect.objectContaining({
    id: 'video.000001', relativePath: 'video/000001.mp4', firstFrameMs: 2_500, durationMs: 30_000,
    bytes: 32, codec: 'h264', fps: 2, quality: 'medium', finished: true,
  })]);
  expect(statuses.map((status) => status.video)).toContain('recording');
  expect(statuses.at(-1)?.video).toBe('stopped');
});

test('video that cannot start is only a warning: audio is captured and stop succeeds', async () => {
  const libraryDir = mkdtempSync(join(tmpdir(), 'seashell-durable-video-fail-'));
  roots.push(libraryDir);
  const warnings: string[] = [];
  const statuses: DurableLiveCaptureStatus[] = [];
  const thrown = startDurableLiveCapture({
    libraryDir, sessionId: 'video-throws', systemAudio: false,
    microphoneStarter: microphoneWithOneChunk(libraryDir),
    video: videoRequest,
    videoStarter: () => { throw new Error('helper missing'); },
    onError: (error) => warnings.push(error.message),
    onStatus: (status) => statuses.push(status),
  });
  expect((await thrown.stop()).status).toBe('captured');
  expect(warnings).toEqual(['Video was not recorded: helper missing']);
  expect(statuses.at(-1)?.video).toBe('unavailable');

  // No audio source either: the failure that surfaces is never the video's.
  const denied = startDurableLiveCapture({
    libraryDir, sessionId: 'video-denied', microphone: false, systemAudio: false,
    video: videoRequest,
    videoStarter: (options) => startVideoTrack({ ...options, starter: () => ({
      done: Promise.resolve({ saved: false, reason: 'permission', message: 'Screen Recording is off.', requestedStop: false }),
      stop() {},
    }) }),
    onError: (error) => warnings.push(error.message),
  });
  const manifest = await denied.stop();
  expect(manifest.status).toBe('captured');
  expect(manifest.video).toBeUndefined();
  expect(warnings.at(-1)).toBe('Screen Recording is off.');
});

test('without a video request no video starts', async () => {
  const libraryDir = mkdtempSync(join(tmpdir(), 'seashell-durable-no-video-'));
  roots.push(libraryDir);
  let started = false;
  const statuses: DurableLiveCaptureStatus[] = [];
  const handle = startDurableLiveCapture({ libraryDir, systemAudio: false, microphoneStarter: microphoneWithOneChunk(libraryDir),
    videoStarter: () => { started = true; throw new Error('unexpected'); }, onStatus: (status) => statuses.push(status) });
  await handle.stop();
  expect(started).toBe(false);
  expect(statuses.every((status) => status.video === undefined)).toBe(true);
});

test('what the video films is saved with the capture health, and a filmed screen is said as a notice once per meeting', async () => {
  const libraryDir = mkdtempSync(join(tmpdir(), 'seashell-durable-video-filming-'));
  roots.push(libraryDir);
  const warnings: string[] = [];
  const handle = startDurableLiveCapture({
    libraryDir, sessionId: 'screen', systemAudio: false,
    microphoneStarter: microphoneWithOneChunk(libraryDir),
    video: { target: { kind: 'display', display: 1 }, fps: 2, quality: 'medium' },
    videoStarter: (options) => startVideoTrack({ ...options, starter: (run) => {
      run.onTarget?.({ kind: 'display', name: 'display 1, the whole screen' });
      let finish: (result: VideoCaptureResult) => void = () => {};
      return { done: new Promise((resolve) => { finish = resolve; }),
        stop: () => finish({ saved: false, reason: 'no-frames', message: 'none', requestedStop: true }) };
    } }),
    onError: (error) => warnings.push(error.message),
  });
  expect(handle.health?.video).toEqual({ state: 'starting', filming: 'display 1, the whole screen', screenFilmed: true });
  expect(readCaptureHealth(handle.store.root)?.video?.screenFilmed).toBe(true);
  expect(warnings).toEqual(['Seashell is filming your whole screen (display 1) for this recording, as asked: everything on it is in the video.']);
  await handle.stop();

  const notices: string[] = [];
  const notify = screenFilmedNotifier((message) => notices.push(message));
  const event = { type: 'watch.warning', message: warnings[0] };
  for (const next of [{ type: 'meeting.started' }, event, event, { type: 'watch.warning', message: 'Microphone is quiet.' }, { type: 'meeting.started' }, event]) notify(next);
  expect(notices).toEqual([warnings[0]!, warnings[0]!]);
});

/**
 * A stand-in for seashell-screen-capture asked for a display, speaking its protocol: it keeps the arguments it was
 * given, names the display it films, writes a movie and its sidecar, and finishes on SIGINT. Nothing is recorded.
 */
const FAKE_DISPLAY_HELPER = `
const fs = require('fs');
const args = process.argv.slice(2);
const value = (name) => args[args.indexOf(name) + 1];
const output = value('--output'), sidecar = value('--sidecar'), display = Number(value('--display'));
const first = Number(value('--session-origin-unix-ms')) + 1000;
const emit = (event) => process.stderr.write(JSON.stringify(event) + '\\n');
const writeSidecar = (finished) => fs.writeFileSync(sidecar, JSON.stringify({ schemaVersion: 1, firstFrameUnixMs: first, frames: 2,
  codec: 'h264', width: 1920, height: 1080, target: { kind: 'display', display }, finished }));
process.on('SIGINT', () => { writeSidecar(true); process.exit(0); });
fs.writeFileSync(output + '.args', JSON.stringify(args));
emit({ type: 'target', kind: 'display', display, width: 1920, height: 1080, codec: 'h264', hardware: true });
setTimeout(() => { fs.writeFileSync(output, Buffer.alloc(1024, 1)); writeSidecar(false); emit({ type: 'first-frame', firstFrameUnixMs: first }); }, 20);
setInterval(() => {}, 1000);
`;

/** Record a call with the fake display helper, as the watcher starts one; returns what it said and what it gave the helper. */
async function recordDisplay(libraryDir: string, sessionId: string, video: VideoCaptureRequest) {
  const script = join(libraryDir, 'fake-display-helper.js');
  writeFileSync(script, FAKE_DISPLAY_HELPER);
  const helper = join(libraryDir, 'fake-display-helper');
  writeFileSync(helper, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(helper, 0o755);
  const warnings: string[] = [];
  const handle = startDurableLiveCapture({
    libraryDir, sessionId, systemAudio: false, microphoneStarter: microphoneWithOneChunk(libraryDir), video,
    videoStarter: (options) => startVideoTrack({ ...options, starter: (run) => startVideoCapture({ ...run, command: helper }) }),
    onError: (error) => warnings.push(error.message),
  });
  const end = Date.now() + 10_000;
  while (handle.health?.video?.state !== 'recording' && Date.now() < end) await Bun.sleep(10);
  const health = handle.health;
  const manifest = await handle.stop();
  const args = JSON.parse(readFileSync(join(handle.store.root, 'video', '000001.mp4.args'), 'utf8')) as string[];
  // What the background recorder tells someone at the Mac: its warnings, through the notifier.
  const notices: string[] = [];
  const notify = screenFilmedNotifier((message) => notices.push(message));
  notify({ type: 'meeting.started' });
  for (const message of warnings) notify({ type: 'watch.warning', message });
  return { health, manifest, args, warnings, notices, root: handle.store.root };
}

const zoomCall: MeetingCandidate = { id: 'audio:zoom', appName: 'Zoom', bundleId: 'us.zoom.xos', pid: 4242, kind: 'dedicated', title: 'Zoom meeting',
  evidence: ['audio-input-process'], requiresConsent: false };

test('with the whole screen chosen, a call films the main display with no notice, and the recording line says it calmly', async () => {
  const libraryDir = mkdtempSync(join(tmpdir(), 'seashell-durable-chosen-screen-'));
  roots.push(libraryDir);
  const request = meetingVideoRequest({ meeting: { video: { target: 'screen' } } }, zoomCall)!;
  const { health, manifest, args, warnings, notices, root } = await recordDisplay(libraryDir, 'chosen-screen', request);
  // The helper is asked for the main display, and for no window.
  expect(args[args.indexOf('--display') + 1]).toBe('1');
  expect(args.filter((arg) => ['--pid', '--bundle-id', '--app-name', '--call-window-only', '--browser-bundle-id'].includes(arg))).toEqual([]);
  expect(manifest.video?.segments[0]).toMatchObject({ target: { kind: 'display', display: 1 }, finished: true });
  // No notice and no notification: the person chose it.
  expect(warnings.filter((message) => message.includes('whole screen'))).toEqual([]);
  expect(notices).toEqual([]);
  expect(health?.video).toEqual({ state: 'recording', filming: 'your screen', screenFilmed: true, screenChosen: true });
  // Saved with the capture, so the window showing the recording says it the same way.
  expect(readCaptureHealth(root)?.video).toMatchObject({ filming: 'your screen', screenChosen: true });
  const summary = recordingSummary({ mode: 'recording', health, elapsedSeconds: 65, savedThroughSeconds: 60, nowUnixMs: Date.now() });
  expect(summary).toMatchObject({ label: '● Recording 1:05 · filming your screen', calm: ' · filming your screen', detail: 'Audio saved through 1:00' });
  expect(summary.alert).toBeUndefined();
});

test('a display one recording asked for is still announced, with a notification, even with the call window chosen', async () => {
  const libraryDir = mkdtempSync(join(tmpdir(), 'seashell-durable-asked-screen-'));
  roots.push(libraryDir);
  const manual = { ...zoomCall, id: 'manual:1', appName: 'Seashell', bundleId: '', pid: 0, kind: 'manual' as const };
  const request = meetingVideoRequest({}, manual, () => ({ display: 2 }))!;
  const { health, args, warnings, notices } = await recordDisplay(libraryDir, 'asked-screen', request);
  expect(args[args.indexOf('--display') + 1]).toBe('2');
  const notice = 'Seashell is filming your whole screen (display 2) for this recording, as asked: everything on it is in the video.';
  expect(warnings).toContain(notice);
  expect(notices).toEqual([notice]);
  expect(health?.video).toEqual({ state: 'recording', filming: 'display 2, the whole screen', screenFilmed: true });
  const summary = recordingSummary({ mode: 'recording', health, elapsedSeconds: 65, nowUnixMs: Date.now() });
  expect(summary.label).toBe('● Recording 1:05 · filming the whole screen');
  expect(summary.calm).toBeUndefined();
});

test('letting go of the microphone keeps the session recording, and reopening it continues on the same clock', async () => {
  const libraryDir = mkdtempSync(join(tmpdir(), 'seashell-release-mic-'));
  roots.push(libraryDir);
  const startedAtUnixMs = 1_786_400_000_000;
  const microphones: Array<{ options: StartMicrophoneOptions; stopped: boolean; finish: () => void }> = [];
  let systemStopped = false;
  let finishSystem = () => {};
  const level = { rms: 0.1, peak: 0.2, rmsDbfs: -20 };
  const clock = { kind: 'process-start-estimate' as const, originUnixMs: startedAtUnixMs, sampleRate: 16_000 as const, uncertaintyMs: 2 };
  const handle = startDurableLiveCapture({
    libraryDir, sessionId: 'release-mic', startedAt: new Date(startedAtUnixMs),
    microphoneStarter: (options) => {
      let finish = () => {};
      const done = new Promise<void>((resolve) => { finish = resolve; });
      const entry = { options, stopped: false, finish };
      microphones.push(entry);
      options.onState({ state: 'active', message: 'Microphone input connected' });
      return { process: undefined as unknown as ChildProcess, done, stop() {
        entry.stopped = true;
        // Its last chunk, from before it was let go of, still arrives.
        options.onChunk({ path: fixture(libraryDir, `mic-${microphones.length}.wav`), startSeconds: 0, endSeconds: 1, sequence: 1,
          source: 'microphone', audible: true, level, clock });
        options.onState({ state: 'stopped' });
        finish();
      } };
    },
    systemAudioStarter: (options: StartSystemAudioOptions) => {
      const done = new Promise<void>((resolve) => { finishSystem = resolve; });
      options.onState({ state: 'active', message: 'Computer audio connected' });
      return { process: undefined as unknown as ChildProcess, done, stop() { systemStopped = true; finishSystem(); } };
    },
  });
  handle.releaseMicrophone!();
  expect(microphones[0]!.stopped).toBe(true);
  expect(systemStopped).toBe(false);
  expect(handle.health?.microphone.state).toBe('released');
  expect(handle.health?.systemAudio.state).not.toBe('stopped');
  handle.releaseMicrophone!();
  expect(microphones).toHaveLength(1);
  handle.reopenMicrophone!();
  expect(microphones).toHaveLength(2);
  expect(microphones[1]!.options.sessionStartedAtUnixMs).toBe(startedAtUnixMs);
  expect(handle.health?.microphone.state).toBe('receiving');
  const manifest = await handle.stop();
  expect(microphones.every((microphone) => microphone.stopped)).toBe(true);
  expect(systemStopped).toBe(true);
  // Both microphones' last chunks are kept.
  expect(manifest.chunks.filter((chunk) => chunk.trackId === 'microphone')).toHaveLength(2);
});

test('a pause keeps both helpers running and keeps nothing they hear; resume carries on in the same processes, on the same clock', async () => {
  const root = mkdtempSync(join(tmpdir(), 'seashell-held-open-'));
  roots.push(root);
  const launches = join(root, 'launches');
  writeFileSync(launches, '');
  // Both helpers send sound in step with the clock, as the real ones keep theirs, 20 ms at a time, and note each
  // launch. Each counts from where its reader's clock starts, the microphone from its launch and computer audio
  // from the first buffer it announces, so a sample's place in the saved timeline is when it was heard.
  const inStep = (value: number) => `let sent = 0;
setInterval(() => {
  const due = Math.floor((Date.now() - origin) * 16);
  if (due > sent) process.stdout.write(Buffer.alloc((due - sent) * 2, ${value}));
  sent = Math.max(sent, due);
}, 20);`;
  const mic = join(root, 'mic.ts');
  writeFileSync(mic, `import { appendFileSync } from 'fs'; appendFileSync(${JSON.stringify(launches)}, 'm');
const origin = Number(process.argv[2]);
${inStep(7)}`);
  const computer = join(root, 'computer.ts');
  writeFileSync(computer, `import { appendFileSync } from 'fs'; appendFileSync(${JSON.stringify(launches)}, 's');
const origin = Date.now();
process.stderr.write(JSON.stringify({ type: 'first-buffer', capturedAtUnixMs: origin, bufferStartUnixMs: origin }) + '\\n');
${inStep(9)}`);
  const startedAt = Date.now();
  let micLaunchedAt = 0;
  const capture = startDurableLiveCapture({
    libraryDir: root, sessionId: 'held-open', startedAt: new Date(startedAt), chunkMilliseconds: 200,
    microphoneStarter: (options) => startMicrophoneCapture({ ...options, command: process.execPath,
      commandArgs: [mic, String(micLaunchedAt = Date.now())], minimumChunkMilliseconds: 20 }),
    systemAudioStarter: (options) => startSystemAudioCapture({ ...options, helperPath: process.execPath, helperArgs: [computer], minimumChunkMilliseconds: 20 }),
  });
  const chunks = (track: string) => capture.store.manifest.chunks.filter((chunk) => chunk.trackId === track);
  // When a saved moment was heard, in ms from the start: the microphone's reader starts its clock a moment after the launch.
  const heard = (chunk: CaptureChunk, ms: number) => ms - (chunk.trackId === 'microphone' ? chunk.clock!.originUnixMs - micLaunchedAt : 0);
  // This process does nothing else meanwhile: what the helpers send waits in the pipe, as on a busy Mac.
  const busy = (ms: number) => { const until = Date.now() + ms; while (Date.now() < until); };
  try {
    const deadline = Date.now() + 5_000;
    while ((chunks('microphone').length < 2 || chunks('system-audio').length < 2) && Date.now() < deadline) await Bun.sleep(20);
    capture.pause!('signal-ended');
    const pausedAt = Date.now() - startedAt;
    await capture.store.drainCommits();
    await Bun.sleep(0);
    expect(capture.store.manifest.status).toBe('paused');
    const kept = capture.store.manifest.chunks.length;
    await Bun.sleep(600);
    await capture.store.drainCommits();
    // Nothing heard while paused is kept.
    expect(capture.store.manifest.chunks.length).toBe(kept);
    // The pause's last 300 ms and the first 100 ms after it reach the readers together, once the resume is done.
    busy(300);
    const resumingAt = Date.now() - startedAt;
    capture.resume!();
    const resumedAt = Date.now() - startedAt;
    busy(100);
    while ((chunks('microphone').at(-1)!.endMs < resumedAt + 400 || chunks('system-audio').at(-1)!.endMs < resumedAt + 400) &&
      Date.now() < deadline + 5_000) await Bun.sleep(20);
    expect(capture.store.manifest.status).toBe('recording');
    for (const track of ['microphone', 'system-audio']) {
      const saved = chunks(track);
      const before = saved.filter((chunk) => chunk.startMs < pausedAt);
      const after = saved.filter((chunk) => chunk.startMs >= pausedAt);
      // Up to the pause, then from the resume: the pause is a gap at its true time.
      expect(heard(before.at(-1)!, before.at(-1)!.endMs)).toBeLessThanOrEqual(pausedAt + 5);
      // Nothing heard in the pause is kept, though 300 ms of it arrived after the resume: at most the few ms the
      // readers' estimate of the resume's place in each stream may fall short (PcmArrivals).
      expect(heard(after[0]!, after[0]!.startMs)).toBeGreaterThanOrEqual(resumingAt - 50);
      // Nothing heard after it is lost: the first chunk starts by the resume, to the sample, and the rest follow without a gap.
      expect(heard(after[0]!, after[0]!.startMs)).toBeLessThanOrEqual(resumedAt + 5);
      expect(after.slice(1).filter((chunk, index) => chunk.startMs !== after[index]!.endMs)).toEqual([]);
    }
    // The same two processes throughout: no tap, aggregate device or microphone was opened again.
    expect(readFileSync(launches, 'utf8').split('').sort().join('')).toBe('ms');
    expect(capture.store.manifest.discontinuities).toEqual([]);
  } finally {
    const manifest = await capture.stop();
    expect(manifest.status).toBe('captured');
  }
}, 20_000);
