import { afterEach, expect, test } from 'bun:test';
import type { ChildProcess } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AutomaticMeetingWatchService } from '../src/automatic-meeting-watch.ts';
import {
  CALL_MICROPHONE_HOLD_MS, CALL_MICROPHONE_SETTLE_MS, CallMicrophoneFollower, readCallMicrophone, startingCallMicrophone,
  type CallMicrophoneChoice,
} from '../src/call-microphone.ts';
import { CaptureHealthTracker, readCaptureHealth } from '../src/capture-health.ts';
import { CaptureSessionStore } from '../src/capture-session.ts';
import { startDurableLiveCapture, type DurableLiveCaptureHandle } from '../src/durable-live-capture.ts';
import type { StartMicrophoneOptions } from '../src/live-microphone.ts';
import { pcmS16leToWav, type StartSystemAudioOptions } from '../src/live-system-audio.ts';
import { parseMeetingSignalSnapshot, type AudioInputProcess, type MeetingCandidate, type MeetingSignalSnapshot } from '../src/meeting-automation.ts';
import { createTranscriptRecord } from '../src/transcript-record.ts';

// Made-up devices, shaped like Core Audio's UIDs.
const BUILT_IN = 'BuiltInMicrophoneDevice';
const DESK_MIC = 'AppleUSBAudioEngine:Made Up Audio:Desk Mic:0001:1';
const HEADSET = 'A1-B2-C3-D4-E5-F6:input';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const meet = (bundleId = 'com.apple.Safari'): MeetingCandidate => Object.freeze({
  id: 'meet:safari:abc-defg-hij', appName: 'Google Meet', bundleId, pid: 880, kind: 'browser', title: 'Made-up sync',
  evidence: ['joined-meet' as const], requiresConsent: false,
});
const snapshot = (processes: AudioInputProcess[], extra: Partial<MeetingSignalSnapshot> = {}): MeetingSignalSnapshot => ({
  schemaVersion: 1, capturedAtUnixMs: 1, supported: true, defaultInputDeviceUid: BUILT_IN, inputProcesses: processes, ...extra,
});
const safari = (inputDeviceUids?: string[]): AudioInputProcess => ({ pid: 880, bundleId: 'com.apple.WebKit.GPU', name: 'Safari Graphics and Media',
  ...(inputDeviceUids ? { inputDeviceUids } : {}) });

test('the call\'s microphone is the one device its app records from, in its own process family, when that is not the default', () => {
  // Safari's call records in its GPU process; another app on another device is not the call.
  const zoomElsewhere = { pid: 9, bundleId: 'us.zoom.xos', name: 'Zoom', inputDeviceUids: [HEADSET] };
  expect(readCallMicrophone(meet(), snapshot([safari([DESK_MIC]), zoomElsewhere]))).toEqual({ deviceUid: DESK_MIC, reason: 'call-device' });
  expect(readCallMicrophone(meet(), snapshot([safari([BUILT_IN])]))).toEqual({ reason: 'call-uses-default' });
  // Chrome records in its helper.
  const chrome = { pid: 77, bundleId: 'com.google.Chrome.helper', name: 'Google Chrome Helper', inputDeviceUids: [HEADSET] };
  expect(readCallMicrophone(meet('com.google.Chrome'), snapshot([chrome]))).toEqual({ deviceUid: HEADSET, reason: 'call-device' });
  // With the default unread, the call's own device is still known for sure.
  expect(readCallMicrophone(meet(), snapshot([safari([DESK_MIC])], { defaultInputDeviceUid: undefined })))
    .toEqual({ deviceUid: DESK_MIC, reason: 'call-device' });
});

test('any doubt about the call\'s microphone means the default input, and a reading that cannot say says nothing', () => {
  expect(readCallMicrophone(meet(), snapshot([safari([DESK_MIC, HEADSET])]))).toEqual({ reason: 'call-device-unclear' });
  expect(readCallMicrophone(meet(), snapshot([safari([])]))).toEqual({ reason: 'call-device-unclear' });
  // Core Audio would not name one of its devices.
  expect(readCallMicrophone(meet(), snapshot([safari()]))).toEqual({ reason: 'call-device-unclear' });
  // Two of its processes on two devices.
  expect(readCallMicrophone(meet(), snapshot([safari([DESK_MIC]), { ...safari([HEADSET]), pid: 881 }]))).toEqual({ reason: 'call-device-unclear' });
  // Cannot say: a half-answered reading, a call holding no microphone, a detector from before rc37, a recording by hand.
  expect(readCallMicrophone(meet(), snapshot([safari([DESK_MIC])], { complete: false }))).toBeUndefined();
  expect(readCallMicrophone(meet(), snapshot([{ pid: 9, bundleId: 'us.zoom.xos', name: 'Zoom', inputDeviceUids: [DESK_MIC] }]))).toBeUndefined();
  expect(readCallMicrophone(meet(), snapshot([safari()], { defaultInputDeviceUid: undefined }))).toBeUndefined();
  expect(readCallMicrophone(meet(), snapshot([safari([DESK_MIC])], { supported: false }))).toBeUndefined();
  expect(readCallMicrophone({ ...meet(), kind: 'manual' }, snapshot([safari([DESK_MIC])]))).toBeUndefined();
  expect(readCallMicrophone(undefined, snapshot([safari([DESK_MIC])]))).toBeUndefined();
  // At the start, each of those is the default input, and says why.
  expect(startingCallMicrophone(meet(), snapshot([safari([DESK_MIC])], { complete: false }), true)).toEqual({ reason: 'call-device-unknown' });
  expect(startingCallMicrophone(meet(), undefined, true)).toEqual({ reason: 'call-device-unknown' });
  expect(startingCallMicrophone({ ...meet(), kind: 'manual' }, snapshot([safari([DESK_MIC])]), true)).toEqual({ reason: 'no-call-app' });
  expect(startingCallMicrophone(meet(), snapshot([safari([DESK_MIC])]), false)).toEqual({ reason: 'setting-off' });
  expect(startingCallMicrophone(meet(), snapshot([safari([DESK_MIC])]), true)).toEqual({ deviceUid: DESK_MIC, reason: 'call-device' });
});

test('the detector\'s device names are read when well formed, and a malformed one costs only itself', () => {
  const read = parseMeetingSignalSnapshot({ schemaVersion: 1, capturedAtUnixMs: 5, supported: true, defaultInputDeviceUid: BUILT_IN,
    inputProcesses: [{ pid: 880, bundleId: 'com.apple.WebKit.GPU', name: 'Safari', inputDeviceUids: [DESK_MIC] },
      { pid: 77, bundleId: 'com.google.Chrome.helper', name: 'Chrome', inputDeviceUids: [7] },
      { pid: 78, bundleId: 'us.zoom.xos', name: 'Zoom', inputDeviceUids: ['bad\u0000uid'] }] });
  expect(read.defaultInputDeviceUid).toBe(BUILT_IN);
  expect(read.inputProcesses.map((process) => process.inputDeviceUids)).toEqual([[DESK_MIC], undefined, undefined]);
  // A detector from before rc37 reads as before.
  const older = parseMeetingSignalSnapshot({ schemaVersion: 1, capturedAtUnixMs: 5, supported: true,
    inputProcesses: [{ pid: 880, bundleId: 'com.apple.WebKit.GPU', name: 'Safari' }] });
  expect(older).toEqual({ schemaVersion: 1, capturedAtUnixMs: 5, supported: true, inputProcesses: [{ pid: 880, bundleId: 'com.apple.WebKit.GPU', name: 'Safari' }] });
  expect(parseMeetingSignalSnapshot({ ...older, defaultInputDeviceUid: '' }).defaultInputDeviceUid).toBeUndefined();
});

test('mid-call, the microphone moves only once the call clearly has, and never flaps', () => {
  const follower = new CallMicrophoneFollower();
  const desk: CallMicrophoneChoice = { deviceUid: DESK_MIC, reason: 'call-device' };
  // Three readings over ten seconds, through readings that could not say.
  expect(follower.observe(desk, undefined, 0)).toBeUndefined();
  expect(follower.observe(undefined, undefined, 3_000)).toBeUndefined();
  expect(follower.observe(desk, undefined, 6_000)).toBeUndefined();
  expect(follower.observe(desk, undefined, CALL_MICROPHONE_SETTLE_MS - 1)).toBeUndefined();
  expect(follower.observe(desk, undefined, CALL_MICROPHONE_SETTLE_MS)).toEqual(desk);
  // Back where it records: nothing to do.
  expect(follower.observe(desk, DESK_MIC, 12_000)).toBeUndefined();
  // A call app that keeps switching never moves it: each change starts the count again.
  for (let time = 15_000; time < 200_000; time += 3_000) {
    const reading = Math.floor(time / 6_000) % 2 ? { deviceUid: HEADSET, reason: 'call-device' as const } : { reason: 'call-device-unclear' as const };
    expect(follower.observe(reading, DESK_MIC, time)).toBeUndefined();
  }
  // Two readings ten seconds apart are not three.
  const sparse = new CallMicrophoneFollower();
  expect(sparse.observe(desk, undefined, 0)).toBeUndefined();
  expect(sparse.observe(desk, undefined, CALL_MICROPHONE_SETTLE_MS)).toBeUndefined();
  expect(sparse.observe(desk, undefined, CALL_MICROPHONE_SETTLE_MS + 3_000)).toEqual(desk);
  // Settled on the headset, it follows, but not within a minute of the last change.
  const second = new CallMicrophoneFollower();
  expect(second.observe(desk, undefined, 0)).toBeUndefined();
  second.observe(desk, undefined, 5_000);
  expect(second.observe(desk, undefined, 10_000)).toEqual(desk);
  const headset = { deviceUid: HEADSET, reason: 'call-device' as const };
  for (let time = 13_000; time < 10_000 + CALL_MICROPHONE_HOLD_MS; time += 3_000) expect(second.observe(headset, DESK_MIC, time)).toBeUndefined();
  expect(second.observe(headset, DESK_MIC, 10_000 + CALL_MICROPHONE_HOLD_MS)).toEqual(headset);
});

const level = { rms: 300, peak: 1_000, rmsDbfs: -40 };
const clock = (originUnixMs: number) => ({ kind: 'process-start-estimate' as const, originUnixMs, sampleRate: 16_000 as const, uncertaintyMs: 2 });

/** Fake microphones: each remembers its options, sends its first samples when told, and saves a last chunk when stopped. */
function fakeMicrophones(libraryDir: string) {
  const microphones: Array<{ options: StartMicrophoneOptions; opened: boolean; stopped: boolean; open: () => void; fail: () => void }> = [];
  const starter = (options: StartMicrophoneOptions) => {
    let finish = () => {};
    const done = new Promise<void>((resolve) => { finish = resolve; });
    const entry = {
      options, opened: false, stopped: false,
      open: () => { entry.opened = true; options.onState({ state: 'active', message: 'Microphone input connected' }); },
      fail: () => options.onState({ state: 'starting', code: 'microphone_no_audio', message: 'No microphone samples arrived.' }),
    };
    microphones.push(entry);
    options.onState({ state: 'starting', message: 'Opening microphone…' });
    return { process: undefined as unknown as ChildProcess, done, stop() {
      if (entry.stopped) return;
      entry.stopped = true;
      if (!entry.opened) { options.onState({ state: 'stopped' }); finish(); return; }
      const path = join(libraryDir, `mic-${microphones.indexOf(entry)}.wav`);
      writeFileSync(path, pcmS16leToWav(Buffer.alloc(32_000, 1)));
      options.onChunk({ path, startSeconds: microphones.indexOf(entry), endSeconds: microphones.indexOf(entry) + 1, sequence: 1,
        source: 'microphone', audible: true, level, clock: clock(options.sessionStartedAtUnixMs) });
      options.onState({ state: 'stopped' });
      finish();
    } };
  };
  return { microphones, starter };
}
const systemAudioStarter = (options: StartSystemAudioOptions) => {
  let finish = () => {};
  const done = new Promise<void>((resolve) => { finish = resolve; });
  options.onState({ state: 'active', message: 'Computer audio connected' });
  return { process: undefined as unknown as ChildProcess, done, stop() { finish(); } };
};
const journal = (handle: DurableLiveCaptureHandle) => readFileSync(join(handle.store.root, 'events.jsonl'), 'utf8').trim().split('\n')
  .map((line) => JSON.parse(line)).filter((event) => event.type === 'microphone.input')
  .map(({ deviceUid, reason, outcome }) => ({ ...(deviceUid ? { deviceUid } : {}), reason, outcome }));

test('a recording takes the call\'s microphone, and changes to another by opening it before letting the old one go', async () => {
  const libraryDir = mkdtempSync(join(tmpdir(), 'seashell-call-microphone-'));
  roots.push(libraryDir);
  const { microphones, starter } = fakeMicrophones(libraryDir);
  const handle = startDurableLiveCapture({ libraryDir, sessionId: 'call-microphone', microphoneStarter: starter, systemAudioStarter,
    microphoneChoice: { deviceUid: DESK_MIC, reason: 'call-device' } });
  microphones[0]!.open();
  expect(microphones[0]!.options.deviceUid).toBe(DESK_MIC);
  expect(handle.health?.microphone.device).toMatchObject({ uid: DESK_MIC, reason: 'call-device' });
  // The call moved to the headset.
  expect(handle.switchMicrophone!({ deviceUid: HEADSET, reason: 'call-device' })).toBe(true);
  expect(microphones).toHaveLength(2);
  expect(microphones[1]!.options.deviceUid).toBe(HEADSET);
  // Until the headset sends its first samples, the desk microphone records on, and speaks for the recording.
  expect(microphones[0]!.stopped).toBe(false);
  expect(handle.switchMicrophone!({ reason: 'call-uses-default' })).toBe(false);
  microphones[0]!.options.onLevel?.(level);
  expect(handle.health?.microphone.lastPcmAtUnixMs).toBeDefined();
  microphones[1]!.open();
  expect(microphones[0]!.stopped).toBe(true);
  expect(handle.health?.microphone).toMatchObject({ state: 'receiving', device: { uid: HEADSET, reason: 'call-device' } });
  // Then the call went back to the Mac's default; that microphone cannot open, so the headset carries on.
  expect(handle.switchMicrophone!({ reason: 'call-uses-default' })).toBe(true);
  expect(microphones[2]!.options.deviceUid).toBeUndefined();
  microphones[2]!.fail();
  expect(microphones[2]!.stopped).toBe(true);
  expect(microphones[1]!.stopped).toBe(false);
  expect(handle.health?.microphone.device).toMatchObject({ uid: HEADSET });
  const manifest = await handle.stop();
  expect(microphones.every((microphone) => microphone.stopped)).toBe(true);
  // The desk microphone's last chunk, from before the change, is kept with the headset's.
  expect(manifest.chunks.filter((chunk) => chunk.trackId === 'microphone').length).toBe(2);
  expect(journal(handle)).toEqual([
    { deviceUid: DESK_MIC, reason: 'call-device', outcome: 'chosen' },
    { deviceUid: HEADSET, reason: 'call-device', outcome: 'chosen' },
    { reason: 'call-uses-default', outcome: 'could-not-open' },
  ]);
  expect(readCaptureHealth(handle.store.root)?.microphone.device).toMatchObject({ uid: HEADSET, reason: 'call-device' });
});

test('a pause, a released microphone or a stop lets go of a microphone still opening, and the one recording is kept', async () => {
  const libraryDir = mkdtempSync(join(tmpdir(), 'seashell-call-microphone-pause-'));
  roots.push(libraryDir);
  const { microphones, starter } = fakeMicrophones(libraryDir);
  const handle = startDurableLiveCapture({ libraryDir, sessionId: 'call-microphone-pause', microphoneStarter: starter, systemAudioStarter });
  microphones[0]!.open();
  expect(handle.health?.microphone.device).toBeUndefined();
  handle.switchMicrophone!({ deviceUid: HEADSET, reason: 'call-device' });
  handle.pause!();
  expect(microphones[1]!.stopped).toBe(true);
  expect(microphones[0]!.stopped).toBe(false);
  // Late first samples from the one let go of change nothing.
  microphones[1]!.open();
  expect(handle.health?.microphone.device).toBeUndefined();
  expect(handle.switchMicrophone!({ deviceUid: HEADSET, reason: 'call-device' })).toBe(false);
  handle.resume!();
  handle.switchMicrophone!({ deviceUid: HEADSET, reason: 'call-device' });
  await handle.stop();
  expect(microphones.every((microphone) => microphone.stopped)).toBe(true);
});

test('a call device whose recorder fails is let go of for the default input, and one that cannot open is not tried again', async () => {
  const libraryDir = mkdtempSync(join(tmpdir(), 'seashell-call-microphone-fails-'));
  roots.push(libraryDir);
  const { microphones, starter } = fakeMicrophones(libraryDir);
  const handle = startDurableLiveCapture({ libraryDir, sessionId: 'call-microphone-fails', microphoneStarter: starter, systemAudioStarter,
    microphoneChoice: { deviceUid: DESK_MIC, reason: 'call-device' } });
  microphones[0]!.open();
  // Its recorder failed on the desk microphone, and records the default input now.
  microphones[0]!.options.onDeviceFallback?.();
  expect(handle.health?.microphone.device).toMatchObject({ reason: 'call-device-failed' });
  expect(handle.health?.microphone.device?.uid).toBeUndefined();
  // Following the call back to it is tried beside the default; it cannot open, and is not tried again.
  expect(handle.switchMicrophone!({ deviceUid: DESK_MIC, reason: 'call-device' })).toBe(true);
  microphones[1]!.fail();
  expect(microphones[0]!.stopped).toBe(false);
  expect(handle.switchMicrophone!({ deviceUid: DESK_MIC, reason: 'call-device' })).toBe(false);
  expect(microphones).toHaveLength(2);
  await handle.stop();
  expect(journal(handle)).toEqual([
    { deviceUid: DESK_MIC, reason: 'call-device', outcome: 'chosen' },
    { deviceUid: DESK_MIC, reason: 'call-device', outcome: 'could-not-open' },
    { reason: 'call-device-failed', outcome: 'chosen' },
    { deviceUid: DESK_MIC, reason: 'call-device', outcome: 'could-not-open' },
  ]);
});

test('the watcher starts a recording on the call\'s microphone, follows it once the call clearly moves, and keeps the default when told to', async () => {
  for (const followCall of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), 'seashell-watch-call-microphone-'));
    roots.push(root);
    let now = 1_000;
    let device = DESK_MIC;
    const chosen: Array<CallMicrophoneChoice | undefined> = [];
    const switched: CallMicrophoneChoice[] = [];
    const health = new CaptureHealthTracker({ nowUnixMs: 0 });
    const service = new AutomaticMeetingWatchService({ libraryDir: root,
      config: { meeting: { automation: { enabled: true, mode: 'automatic', confirmationPolls: 1 }, microphone: { followCall } } },
      dependencies: {
        now: () => new Date(now), consumeConsent: () => undefined,
        readSignals: () => ({ schemaVersion: 1, capturedAtUnixMs: now, supported: true, defaultInputDeviceUid: BUILT_IN,
          inputProcesses: [{ pid: 42, bundleId: 'us.zoom.xos', name: 'Zoom', inputDeviceUids: [device] }] }),
        startCapture: (options) => {
          chosen.push(options.microphoneChoice);
          if (options.microphoneChoice) health.microphoneDevice(options.microphoneChoice);
          const store = new CaptureSessionStore({ libraryDir: root, sessionId: `watch-call-microphone-${followCall}`, startedAtUnixMs: now });
          return { store, sessionId: store.manifest.sessionId, manifestPath: store.manifestPath, get health() { return health.snapshot; },
            switchMicrophone(choice: CallMicrophoneChoice) { switched.push(choice); health.microphoneDevice(choice); return true; },
            async stop() { health.stop(++now); return store.setStatus('captured', 'fixture'); } };
        },
        startLiveTranscript: () => ({ status: { stage: 'live', detail: 'Live', queueDepth: 0 }, enqueue() {}, async close() {} }),
        finalizeCapture: async () => createTranscriptRecord({ transcript: [], speakers: [] }, { id: `watch-call-microphone-${followCall}`, now: new Date(1000) }),
      },
    });
    try {
      await service.pollOnce();
      expect(chosen).toEqual([followCall ? { deviceUid: DESK_MIC, reason: 'call-device' } : { reason: 'setting-off' }]);
      // Zoom moves to the headset: one reading is not enough, ten seconds of them are.
      device = HEADSET;
      for (const step of [0, 3_000, 6_000]) { now = 2_000 + step; await service.pollOnce(); }
      expect(switched).toEqual([]);
      now = 2_000 + CALL_MICROPHONE_SETTLE_MS; await service.pollOnce();
      expect(switched).toEqual(followCall ? [{ deviceUid: HEADSET, reason: 'call-device' }] : []);
      now += 3_000; await service.pollOnce();
      expect(switched).toHaveLength(followCall ? 1 : 0);
    } finally { await service.shutdown(); }
  }
});
