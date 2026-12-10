import { mock } from 'bun:test';
import { gcAndSweep, heapStats } from 'bun:jsc';
import React from 'react';
import { render } from 'ink';
import { PassThrough, Writable } from 'stream';
import { stripVTControlCharacters } from 'util';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// A window left open for days beside the background recorder, in seconds: a made-up library, a call recorded
// elsewhere with its clock ticking, a long meeting open. Time runs fast: every interval the window sets fires
// SPEED times sooner and its clock moves on as far, so each tick is a second of the window's life.
const SPEED = 25;
const root = mkdtempSync(join(tmpdir(), 'seashell-memory-soak-'));
const library = join(root, 'library');
process.env.SEASHELL_CONFIG = join(root, 'config.json');
process.env.SEASHELL_LIBRARY_DIR = library;
process.env.SEASHELL_MEETING_COMMAND_PATH = join(root, 'meeting-command.json');
process.env.SEASHELL_TEMPLATES_DIR = join(root, 'Templates');
process.env.SEASHELL_VOICES_DIR = join(root, 'Voices');
delete process.env.SEASHELL_DISABLE_LISTENER;
writeFileSync(process.env.SEASHELL_CONFIG, JSON.stringify({ meeting: { automation: { enabled: true } } }));
const columns = 110, rows = 32;
Object.defineProperty(process.stdout, 'columns', { value: columns });
Object.defineProperty(process.stdout, 'rows', { value: rows });

// The recorder owns the watch; nothing here opens a device or probes the Mac.
mock.module('../../src/watch-lock.ts', () => ({ acquireMeetingWatchLock: () => undefined }));
const features = { ...await import('../../src/feature-status.ts') };
mock.module('../../src/feature-status.ts', () => ({ ...features, readFeatureStatuses: async () => [] }));
const refuse = () => { throw new Error('The soak must not open a device'); };
const microphone = { ...await import('../../src/live-microphone.ts') };
mock.module('../../src/live-microphone.ts', () => ({ ...microphone, startMicrophoneCapture: refuse }));
const system = { ...await import('../../src/live-system-audio.ts') };
mock.module('../../src/live-system-audio.ts', () => ({ ...system, startSystemAudioCapture: refuse }));

const { createTranscriptRecord } = await import('../../src/transcript-record.ts');
const { saveTranscriptRecord } = await import('../../src/transcript-library.ts');
const { createMeetingArtifact, saveMeetingArtifact } = await import('../../src/meeting-artifact.ts');
const { writeBackgroundMeetingState } = await import('../../src/background-meeting-status.ts');
const { writeBackgroundWatchStatus } = await import('../../src/background-watch-status.ts');
const { CaptureHealthTracker } = await import('../../src/capture-health.ts');

const WORDS = 'pilot rollout budget timeline security review onboarding pricing contract renewal roadmap launch feedback support'.split(' ');
let seed = 7;
const word = () => { seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff; return WORDS[seed % WORDS.length]!; };
const line = (index: number, speaker: string) => ({ id: `s${String(index + 1).padStart(6, '0')}`, start: index * 7, end: index * 7 + 6, speaker,
  text: Array.from({ length: 12 }, word).join(' ') + '.' });
for (let index = 0; index < 12; index += 1) {
  const lines = index < 4 ? 600 : 120;
  const speakers = [{ id: 'LOCAL', label: 'Microphone' }, { id: 'REMOTE_00', label: index % 3 ? 'Dana Whitfield' : 'Remote speaker 1' }];
  const record = createTranscriptRecord({ transcript: Array.from({ length: lines }, (_, at) => line(at, at % 2 ? 'LOCAL' : 'REMOTE_00')), speakers },
    { id: `soak-${index}`, title: `Made-up meeting ${index + 1}`, now: new Date(Date.now() - (index + 1) * 86_400_000) });
  saveTranscriptRecord(library, record);
  saveMeetingArtifact(library, { ...createMeetingArtifact(record), status: 'ready', analysis: { final: true, runId: `r${index}`,
    createdAt: record.createdAt, summary: 'A made-up summary.', claims: [{ id: 'c1', type: 'action_item', text: 'Send the made-up summary.',
      person: 'You', due: 'Fri', evidenceSegmentIds: ['s000003'], confidence: 0.9 }] } });
}

// The window's clock and intervals, sped up. The recorder below keeps the real clock, which is the pace it writes at in the
// window's time: its status every 2.5 s, a line every 3.75 s.
const realNow = Date.now.bind(Date);
const realSetInterval = globalThis.setInterval;
const base = realNow();
Date.now = () => base + (realNow() - base) * SPEED;
let ticks = 0;
globalThis.setInterval = ((handler: (...args: unknown[]) => void, ms = 0, ...rest: unknown[]) =>
  realSetInterval((...args: unknown[]) => { if (ms === 1000) ticks += 1; handler(...args); }, Math.max(1, ms / SPEED), ...rest)) as typeof setInterval;

// A call the recorder records: its status, a line of it now and then, the levels it hears.
const health = new CaptureHealthTracker();
health.state('microphone', { state: 'active' });
health.state('systemAudio', { state: 'active' });
let call = createTranscriptRecord({ transcript: [], speakers: [{ id: 'LOCAL', label: 'Microphone' }, { id: 'REMOTE_00', label: 'Remote speaker 1' }] },
  { id: 'soak-call', title: 'Standup with Northwind' });
const callDirectory = saveTranscriptRecord(library, call, { provisional: true }).directory;
saveMeetingArtifact(library, createMeetingArtifact(call));
const recorder = () => {
  writeBackgroundWatchStatus(library, { phase: 'recording', sessionId: call.id });
  health.pcm('microphone', { peak: 4000, rms: 900, rmsDbfs: -31 });
  writeBackgroundMeetingState(callDirectory, 'recording', { captureHealth: health.snapshot, audioSavedThroughMs: Date.now() - Date.parse(call.createdAt),
    draftStatus: { stage: 'live', detail: 'Live draft', queueDepth: 0 } });
};
const said = () => {
  call = { ...call, transcript: [...call.transcript, line(call.transcript.length, call.transcript.length % 2 ? 'LOCAL' : 'REMOTE_00')] };
  saveTranscriptRecord(library, call, { provisional: true });
};
recorder();
const timers = [realSetInterval(recorder, 100), realSetInterval(said, 150)];

const { default: App } = await import('../../src/app.tsx');
const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
let frame = '';
const output = Object.assign(new Writable({ write(chunk, _encoding, callback) {
  const text = chunk.toString();
  if (text.includes('🐚')) frame = text;
  callback();
} }), { columns, rows });
// As cli.tsx renders it, not in debug mode, which also means not under CI (the test runs it without CI set).
const app = render(<App />, { stdin: input as any, stdout: output as any, stderr: output as any, patchConsole: false, exitOnCtrlC: false });
const screen = () => stripVTControlCharacters(frame.slice(frame.lastIndexOf('🐚')));
const until = async (check: () => boolean, what: string) => {
  // Generous: the full suite runs beside it on a loaded Mac.
  const deadline = realNow() + 30_000;
  while (!check() && realNow() < deadline) await Bun.sleep(50);
  if (!check()) throw new Error(`The window never showed ${what}:\n${screen()}`);
};
const type = async (key: string) => { input.write(key); await Bun.sleep(250); };
const listOpen = () => /Made-up meeting 1\s/u.test(screen()) && screen().includes('│');
/** What the window keeps, after a full collection, as of `ticks` seconds of its life. */
const weigh = async () => {
  await Bun.sleep(100);
  gcAndSweep();
  const stats = heapStats();
  return { ticks, objects: stats.objectCount, heapBytes: stats.heapSize, measures: performance.getEntriesByType('measure').length };
};
const live = async (seconds: number) => { const until = ticks + seconds; while (ticks < until) await Bun.sleep(50); };
try {
  // The window opens the recorder's call; then another meeting, a long one, from the list.
  await until(() => screen().includes('● Recording'), 'the call');
  if (!listOpen()) { await type('h'); await until(listOpen, 'the list'); }
  await type('\x1b[B'); await type('\x1b[B'); await type('\x1b[B');
  await type('\r');
  await type('2');
  await until(() => screen().includes('Another call is recording') && /Made-up meeting [1-4] /u.test(screen()), 'a long meeting beside the call');
  await live(150);
  const samples = [await weigh()];
  for (let half = 0; half < 2; half += 1) {
    await live(250);
    samples.push(await weigh());
  }
  process.stdout.write(`${JSON.stringify({ samples, screen: screen().split('\n')[0] })}\n`);
} finally {
  for (const timer of timers) clearInterval(timer);
  app.unmount();
  input.destroy();
  output.destroy();
  rmSync(root, { recursive: true, force: true });
}
process.exit(0);
