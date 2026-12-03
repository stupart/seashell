import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CaptureHealthTracker, CaptureHealthWriter, captureCoverage, FAINT_WINDOW_MS, MICROPHONE_FAINT_MESSAGE, MICROPHONE_SILENT_MESSAGE,
  microphoneProblemNotifier, parseCaptureHealth, readCaptureHealth, readMeetingCoverage, SILENT_AFTER_SOUND_MS, SILENT_FROM_START_MS,
  yourSideNotice, type CoverageChunk,
} from '../src/capture-health.ts';
import { CaptureSessionStore } from '../src/capture-session.ts';
import { pcmS16leSignalLevel } from '../src/live-system-audio.ts';

const roots: string[] = [];
const root = () => { const path = mkdtempSync(join(tmpdir(), 'seashell-health-')); roots.push(path); return path; };
afterEach(() => { for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true }); });
const silent = { peak: 1, rms: 1, rmsDbfs: -90 };
const signal = { peak: 1000, rms: 100, rmsDbfs: -45 };

/**
 * Half a second of made-up 16 kHz PCM whose loudest sample is `loudest`, measured as the recorder
 * measures it. A quiet room through a low-gain microphone peaks at about 12; digital silence at 0.
 */
function pcmLevel(loudest: number) {
  const pcm = Buffer.alloc(16_000);
  let seed = 7;
  for (let offset = 0; offset < pcm.length; offset += 2) {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    pcm.writeInt16LE(Math.round(((seed / 2 ** 31) * 2 - 1) * loudest / 3), offset);
  }
  pcm.writeInt16LE(loudest, 4_000);
  return pcmS16leSignalLevel(pcm);
}
const room = pcmLevel(12), zero = pcmLevel(0), faint = pcmLevel(5), voice = pcmLevel(300);
/** Feeds a level twice a second, as the microphone recorder does, from `from` to `to`. */
const feed = (health: CaptureHealthTracker, level: ReturnType<typeof pcmLevel>, from: number, to: number, source: 'microphone' | 'systemAudio' = 'microphone') => {
  for (let time = from; time <= to; time += 500) health.pcm(source, level, undefined, time);
};
const micProblem = (health: CaptureHealthTracker) => health.snapshot.microphone.warnings.find(warning => warning.kind === 'quiet');

test('listening is never a warning: a quiet room while the others talk, for ten minutes, on either side', () => {
  const health = new CaptureHealthTracker({ nowUnixMs: 0 });
  for (let time = 500; time <= 600_000; time += 500) {
    health.pcm('microphone', room, undefined, time);
    // The others talk, then nobody does: the other side's silence is no warning either.
    health.pcm('systemAudio', time < 300_000 ? signal : zero, undefined, time);
  }
  expect(health.snapshot.microphone).toMatchObject({ state: 'receiving', lastPcmAtUnixMs: 600_000, warnings: [] });
  expect(health.snapshot.microphone.lastSignalAtUnixMs).toBeUndefined();
  expect(health.snapshot.systemAudio).toMatchObject({ state: 'receiving', warnings: [] });
  // A call nobody on the other side has joined yet: its computer audio is digital silence, and that is no warning.
  const lobby = new CaptureHealthTracker({ nowUnixMs: 0, microphone: false });
  feed(lobby, zero, 500, 600_000, 'systemAudio');
  expect(lobby.snapshot.systemAudio).toMatchObject({ state: 'receiving', warnings: [] });
});

test('digital silence from the start is said within 15 s, plainly, and ends once the microphone is heard clearly', () => {
  const health = new CaptureHealthTracker({ nowUnixMs: 0 });
  feed(health, zero, 500, 500 + SILENT_FROM_START_MS - 500);
  expect(micProblem(health)).toBeUndefined();
  health.pcm('microphone', zero, undefined, 500 + SILENT_FROM_START_MS);
  expect(health.snapshot.microphone.state).toBe('quiet');
  expect(micProblem(health)).toMatchObject({ message: MICROPHONE_SILENT_MESSAGE, code: 'microphone_silent', firstAtUnixMs: 500 });
  expect(MICROPHONE_SILENT_MESSAGE).toContain('not even room noise');
  expect(MICROPHONE_SILENT_MESSAGE).not.toMatch(/permission|are you muted/iu);
  // A stray sample a little above zero is not the microphone back.
  health.pcm('microphone', pcmLevel(6), undefined, 20_000);
  expect(micProblem(health)?.resolvedAtUnixMs).toBeUndefined();
  health.pcm('microphone', voice, undefined, 21_000);
  expect(health.snapshot.microphone.state).toBe('receiving');
  expect(micProblem(health)?.resolvedAtUnixMs).toBe(21_000);
  expect(parseCaptureHealth(JSON.parse(JSON.stringify(health.snapshot)))).toEqual(health.snapshot);
});

test('a microphone that goes silent mid-call is given 45 s: a headset changing mode drops out for twenty', () => {
  const health = new CaptureHealthTracker({ nowUnixMs: 0 });
  feed(health, room, 500, 60_000);
  feed(health, zero, 60_500, 60_000 + 22_000);
  feed(health, room, 82_500, 90_000);
  expect(micProblem(health)).toBeUndefined();
  feed(health, zero, 90_500, 90_000 + SILENT_AFTER_SOUND_MS);
  expect(micProblem(health)).toBeUndefined();
  health.pcm('microphone', zero, undefined, 90_500 + SILENT_AFTER_SOUND_MS);
  expect(micProblem(health)).toMatchObject({ code: 'microphone_silent', firstAtUnixMs: 90_500 });
});

test('a level too low for a voice is said after two minutes, once, however it hovers', () => {
  const health = new CaptureHealthTracker({ nowUnixMs: 0 });
  feed(health, faint, 500, FAINT_WINDOW_MS - 500);
  expect(micProblem(health)).toBeUndefined();
  feed(health, faint, FAINT_WINDOW_MS, FAINT_WINDOW_MS + 500);
  expect(micProblem(health)).toMatchObject({ message: MICROPHONE_FAINT_MESSAGE, code: 'microphone_faint' });
  // Just above the line, now and then: still too low, and still one warning.
  for (let time = FAINT_WINDOW_MS + 1_000; time <= 400_000; time += 500) health.pcm('microphone', time % 30_000 ? faint : pcmLevel(20), undefined, time);
  expect(health.snapshot.microphone.warnings.filter(warning => warning.kind === 'quiet')).toHaveLength(1);
  expect(micProblem(health)?.resolvedAtUnixMs).toBeUndefined();
  // Gone quite silent, it is said as that instead.
  feed(health, zero, 400_500, 400_500 + SILENT_AFTER_SOUND_MS);
  expect(micProblem(health)?.message).toBe(MICROPHONE_SILENT_MESSAGE);
  expect(micProblem(health)?.resolvedAtUnixMs).toBeUndefined();
  health.pcm('microphone', voice, undefined, 500_000);
  expect(micProblem(health)?.resolvedAtUnixMs).toBe(500_000);
});

test('a microphone heard in a whole chunk is not silent, whatever its last half second was', () => {
  const health = new CaptureHealthTracker({ nowUnixMs: 0 });
  feed(health, zero, 500, 10_000);
  // The ten-second chunk the recorder saved heard the room.
  health.pcm('microphone', room, false, 10_000);
  feed(health, zero, 10_500, 24_000);
  expect(micProblem(health)).toBeUndefined();
});

test('reconnecting and unavailable history survives stop while disabled sources stay distinct', () => {
  const health = new CaptureHealthTracker({ nowUnixMs: 0, systemAudio: false });
  health.state('microphone', { state: 'starting', code: 'microphone_reconnecting', message: 'Attempt 1 reconnecting' }, 1000);
  health.state('microphone', { state: 'starting', message: 'Opening input' }, 1100);
  expect(health.snapshot.microphone.state).toBe('reconnecting');
  health.state('microphone', { state: 'unavailable', code: 'microphone_stopped', message: 'Attempt 3 exited 1' }, 2000);
  health.stop(3000);
  expect(health.snapshot.microphone.state).toBe('stopped');
  expect(health.snapshot.microphone.warnings.map(w => w.kind)).toEqual(['reconnecting', 'unavailable']);
  expect(health.snapshot.microphone.warnings.at(-1)).toMatchObject({ message: 'Attempt 3 exited 1' });
  expect(health.snapshot.microphone.warnings.at(-1)?.resolvedAtUnixMs).toBeUndefined();
  expect(health.snapshot.systemAudio.state).toBe('disabled');
  health.pcm('microphone', signal, true, 4000);
  expect(health.snapshot.microphone.state).toBe('stopped');
});

test('warnings remain bounded across repeated outages and recover only on observed PCM', () => {
  const health = new CaptureHealthTracker({ nowUnixMs: 0 });
  for (let index = 1; index <= 100; index++) health.state('microphone', {
    state: 'starting', code: 'microphone_no_audio', message: 'No samples\n' + 'x'.repeat(1000),
  }, index);
  expect(health.snapshot.microphone.warnings).toHaveLength(1);
  expect(health.snapshot.microphone.warnings[0]).toMatchObject({ firstAtUnixMs: 1, lastAtUnixMs: 100 });
  expect(health.snapshot.microphone.warnings[0]?.message.length).toBeLessThanOrEqual(600);
  health.state('microphone', { state: 'active' }, 101);
  expect(health.snapshot.microphone.warnings[0]?.resolvedAtUnixMs).toBeUndefined();
  health.pcm('microphone', silent, undefined, 102);
  expect(health.snapshot.microphone.warnings[0]?.resolvedAtUnixMs).toBe(102);
  expect(health.snapshot.microphone.lastSignalAtUnixMs).toBeUndefined();
});

test('durable projection throttles repeated meters but immediately writes state changes and final stop', () => {
  const directory = root();
  const writer = new CaptureHealthWriter(directory);
  const health = new CaptureHealthTracker({ nowUnixMs: 0 });
  expect(writer.write(health.snapshot)).toBe(true);
  let writes = 0;
  for (let time = 10; time <= 1000; time += 10) if (writer.write(health.pcm('systemAudio', silent, undefined, time))) writes++;
  expect(writes).toBe(1); // First receiving transition; remaining observations are throttled.
  expect(writer.write(health.pcm('systemAudio', silent, undefined, 1010))).toBe(true);
  expect(writer.write(health.state('microphone', { state: 'unavailable', message: 'Input failed' }, 1011))).toBe(true);
  expect(writer.write(health.stop(1012), true)).toBe(true);
  expect(readCaptureHealth(directory)).toEqual(health.snapshot);
  expect(statSync(join(directory, 'capture-health.json')).mode & 0o777).toBe(0o600);
  expect(readdirSync(directory)).toEqual(['capture-health.json']);
});

test('corrupt optional health is ignored without accepting unbounded metadata', () => {
  const directory = root();
  writeFileSync(join(directory, 'capture-health.json'), '{broken');
  expect(readCaptureHealth(directory)).toBeUndefined();
  const snapshot = new CaptureHealthTracker({ nowUnixMs: 0 }).snapshot;
  expect(parseCaptureHealth({ ...snapshot, microphone: { ...snapshot.microphone, state: 'speech-verified' } })).toBeUndefined();
  expect(parseCaptureHealth({ ...snapshot, microphone: { ...snapshot.microphone, warnings: Array(100).fill({}) } })).toBeUndefined();
  writeFileSync(join(directory, 'capture-health.json'), ' '.repeat(20_000));
  expect(readCaptureHealth(directory)).toBeUndefined();
  expect(readFileSync(join(directory, 'capture-health.json'), 'utf8')).toHaveLength(20_000);
});

test('a reopened input is judged afresh, but what was said stays until the microphone is heard', () => {
  const health = new CaptureHealthTracker({ nowUnixMs: 0 });
  feed(health, room, 500, 30_000);
  // The recorder opened the input again (a restart): its first 15 s are its own.
  health.state('microphone', { state: 'starting', message: 'Opening microphone…' }, 30_100);
  health.state('microphone', { state: 'active' }, 30_200);
  feed(health, zero, 30_500, 44_500);
  expect(micProblem(health)).toBeUndefined();
  feed(health, zero, 45_000, 46_000);
  expect(micProblem(health)?.code).toBe('microphone_silent');
  health.state('microphone', { state: 'starting', message: 'Opening microphone…' }, 47_000);
  feed(health, zero, 47_500, 48_000);
  expect(micProblem(health)?.resolvedAtUnixMs).toBeUndefined();
  health.pcm('microphone', voice, undefined, 48_500);
  expect(micProblem(health)?.resolvedAtUnixMs).toBe(48_500);
});

test('the input a recording takes is kept with its health and read back; a malformed one is refused', () => {
  const health = new CaptureHealthTracker({ nowUnixMs: 0 });
  health.microphoneDevice({ deviceUid: 'AppleUSBAudioEngine:Made Up:Desk Mic:1234:1', reason: 'call-device' }, 100);
  expect(health.snapshot.microphone.device).toEqual({ uid: 'AppleUSBAudioEngine:Made Up:Desk Mic:1234:1', reason: 'call-device', sinceUnixMs: 100 });
  health.microphoneDevice({ reason: 'call-uses-default' }, 200);
  expect(health.snapshot.microphone.device).toEqual({ reason: 'call-uses-default', sinceUnixMs: 200 });
  const saved = JSON.parse(JSON.stringify(health.snapshot));
  expect(parseCaptureHealth(saved)).toEqual(health.snapshot);
  expect(parseCaptureHealth({ ...saved, microphone: { ...saved.microphone, device: { reason: 'guessed', sinceUnixMs: 1 } } })).toBeUndefined();
  expect(parseCaptureHealth({ ...saved, systemAudio: { ...saved.systemAudio, device: saved.microphone.device } })).toBeUndefined();
  // Health written before rc37 has no device, and reads as before.
  const { device: _device, ...older } = saved.microphone;
  expect(parseCaptureHealth({ ...saved, microphone: older })?.microphone.device).toBeUndefined();
});

const chunks = (track: CoverageChunk['trackId'], audible: number, total: number, startMs = 0): CoverageChunk[] =>
  Array.from({ length: total }, (_, index) => ({ trackId: track, audible: index < audible, startMs: startMs + index * 10_000, endMs: startMs + (index + 1) * 10_000 }));

test('coverage judges your side by its share of the call, not by any audible moment', () => {
  // Shaped like the 85-minute call that lost its microphone: 2 audible chunks of 681.
  const broken = captureCoverage([...chunks('microphone', 2, 681), ...chunks('system-audio', 425, 680)]);
  expect(broken).toEqual({ yourSideAudibleSeconds: 20, otherSideAudibleSeconds: 4250, yourSideAudibleShare: 0.005, yourSideMissing: true });
  expect(yourSideNotice(broken)).toContain("Your side wasn't recorded");
  // 4.5% of the others' time still means a broken microphone.
  expect(captureCoverage([...chunks('microphone', 3, 78), ...chunks('system-audio', 56, 78)]).yourSideMissing).toBe(true);
  // A working microphone hears the room most of the time, even when you mostly listen.
  const healthy = captureCoverage([...chunks('microphone', 50, 62), ...chunks('system-audio', 40, 62)]);
  expect(healthy).toMatchObject({ yourSideAudibleShare: 1.25, yourSideMissing: false });
  expect(yourSideNotice(healthy)).toBeUndefined();
  // The others barely talked: too little to judge.
  expect(captureCoverage([...chunks('microphone', 0, 18), ...chunks('system-audio', 17, 18)]))
    .toEqual({ yourSideAudibleSeconds: 0, otherSideAudibleSeconds: 170, yourSideMissing: false });
  // A microphone turned off on purpose is never missing.
  expect(captureCoverage(chunks('system-audio', 100, 100), { microphone: false }).yourSideMissing).toBe(false);
});

test('stopping keeps the whole meeting\'s coverage with its health, and older meetings fall back to their saved audio', async () => {
  const health = new CaptureHealthTracker({ nowUnixMs: 0 });
  health.stop(1000, [...chunks('microphone', 3, 111), ...chunks('system-audio', 104, 111)]);
  expect(health.snapshot.coverage).toMatchObject({ yourSideMissing: true, yourSideAudibleShare: 0.029 });
  const library = root();
  const directory = join(library, 'meeting');
  const store = new CaptureSessionStore({ libraryDir: library, sessionId: 'coverage-fallback', startedAtUnixMs: 0 });
  const wav = (name: string) => { const path = join(library, name); writeFileSync(path, Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(40)])); return path; };
  for (const [index, chunk] of [...chunks('microphone', 0, 20), ...chunks('system-audio', 19, 20)].entries()) {
    await store.commitChunkAsync({ sourcePath: wav(`chunk-${index}.wav`), trackId: chunk.trackId, startSeconds: chunk.startMs / 1000,
      endSeconds: chunk.endMs / 1000, audible: chunk.audible });
  }
  store.setStatus('captured', 'test');
  store.attachTo(directory);
  expect(readMeetingCoverage(directory)).toEqual({ yourSideAudibleSeconds: 0, otherSideAudibleSeconds: 190, yourSideAudibleShare: 0, yourSideMissing: true });
  new CaptureHealthWriter(join(directory, 'capture')).write(health.snapshot, true);
  expect(readMeetingCoverage(directory)).toEqual(health.snapshot.coverage!);
  expect(readMeetingCoverage(join(library, 'nothing-here'))).toBeUndefined();
  expect(parseCaptureHealth({ ...health.snapshot, coverage: { yourSideMissing: 'yes' } })).toBeUndefined();
});

test('the microphone notice goes out once per meeting, pauses included, and only for a microphone that sends nothing usable', () => {
  const sent: string[] = [];
  const notify = microphoneProblemNotifier(message => sent.push(message));
  notify({ type: 'watch.warning', message: MICROPHONE_SILENT_MESSAGE });
  expect(sent).toHaveLength(0); // No meeting yet.
  notify({ type: 'meeting.started', sessionId: 'first' });
  notify({ type: 'watch.warning', message: 'Microphone stopped delivering audio. Check Sound → Input and reconnect your microphone.' });
  notify({ type: 'watch.warning', message: `Your Mac was too busy: 12 s of your side was not recorded. ${MICROPHONE_SILENT_MESSAGE}` });
  notify({ type: 'watch.warning', message: MICROPHONE_FAINT_MESSAGE });
  notify({ type: 'meeting.resumed', sessionId: 'first' });
  notify({ type: 'watch.warning', message: MICROPHONE_SILENT_MESSAGE });
  expect(sent).toEqual([MICROPHONE_SILENT_MESSAGE]);
  notify({ type: 'meeting.started', sessionId: 'second' });
  notify({ type: 'watch.warning', message: MICROPHONE_FAINT_MESSAGE });
  expect(sent).toEqual([MICROPHONE_SILENT_MESSAGE, MICROPHONE_FAINT_MESSAGE]);
});

test('a pause for resume is not silence: the microphone is judged afresh from the resume', () => {
  const tracker = new CaptureHealthTracker({ nowUnixMs: 0 });
  feed(tracker, room, 500, 30_000);
  feed(tracker, zero, 30_500, 40_000);
  // Paused for two minutes, then the call is back: the silence before the pause does not carry over.
  tracker.resume(160_000);
  feed(tracker, zero, 160_500, 160_000 + SILENT_FROM_START_MS);
  expect(micProblem(tracker)).toBeUndefined();
  // Silence after the resume still counts, from the resume's first audio.
  feed(tracker, zero, 160_500 + SILENT_FROM_START_MS, 160_500 + SILENT_FROM_START_MS);
  expect(tracker.snapshot.microphone.state).toBe('quiet');
});

test('seconds a busy Mac lost are counted over the meeting and said past five, with the running total', () => {
  const tracker = new CaptureHealthTracker({ nowUnixMs: 0 });
  tracker.pcm('systemAudio', undefined, true, 1_000);
  // A few dropped buffers are not said.
  for (let gap = 0; gap < 4; gap += 1) tracker.dropped('systemAudio', 1.2, 2_000 + gap);
  expect(tracker.snapshot.systemAudio.lostSeconds).toBe(4.8);
  expect(tracker.snapshot.systemAudio.warnings).toEqual([]);
  tracker.dropped('systemAudio', 7.3, 3_000);
  const said = tracker.snapshot.systemAudio.warnings.find((warning) => warning.kind === 'dropped');
  expect(said?.message).toBe('Your Mac was too busy: 12 s of the other side was not recorded.');
  // Audio that arrives later does not bring the lost audio back.
  tracker.pcm('systemAudio', undefined, true, 4_000);
  const after = tracker.stop(5_000, []);
  expect(after.systemAudio.warnings.find((warning) => warning.kind === 'dropped')?.resolvedAtUnixMs).toBeUndefined();
  expect(after.systemAudio.lostSeconds).toBe(12.1);
  // Kept with the meeting, as written and read back.
  const read = parseCaptureHealth(JSON.parse(JSON.stringify(after)));
  expect(read?.systemAudio.lostSeconds).toBe(12.1);
  expect(read?.systemAudio.warnings.map((warning) => warning.kind)).toEqual(['dropped']);
  expect(parseCaptureHealth({ ...after, systemAudio: { ...after.systemAudio, lostSeconds: -1 } })).toBeUndefined();
});
