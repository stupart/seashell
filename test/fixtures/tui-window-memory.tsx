import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import React from 'react';
import { render } from 'ink';
import { PassThrough, Writable } from 'stream';
import { stripVTControlCharacters } from 'util';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// A pretend Homebrew with the same Seashell as the one running, and a made-up library. The window's memory is
// made up too: nothing is opened, the window only leaves its place and says why.
const root = mkdtempSync(join(tmpdir(), 'seashell-window-memory-'));
const library = join(root, 'library');
process.env.SEASHELL_CONFIG = join(root, 'config.json');
process.env.SEASHELL_LIBRARY_DIR = library;
process.env.SEASHELL_MEETING_COMMAND_PATH = join(root, 'meeting-command.json');
process.env.SEASHELL_TEMPLATES_DIR = join(root, 'Templates');
process.env.SEASHELL_VOICES_DIR = join(root, 'Voices');
process.env.SEASHELL_WINDOW_LOG = join(root, 'Logs', 'window.jsonl');
process.env.SEASHELL_DISABLE_SYSTEM_AUDIO = '1';
writeFileSync(process.env.SEASHELL_CONFIG, JSON.stringify({ meeting: { speakerBrowser: 'auto', backend: 'claude-code', model: 'sonnet' } }));
const columns = 100;
Object.defineProperty(process.stdout, 'columns', { value: columns });
Object.defineProperty(process.stdout, 'rows', { value: 30 });
const keg = join(root, 'Cellar', 'seashell', '1.1.0');
mkdirSync(join(keg, 'libexec'), { recursive: true });
mkdirSync(join(keg, 'bin'));
writeFileSync(join(keg, 'libexec', 'package.json'), JSON.stringify({ version: '1.1.0' }));
writeFileSync(join(keg, 'bin', 'seashell'), '#!/bin/bash\n', { mode: 0o755 });
mkdirSync(join(root, 'opt'));
symlinkSync(keg, join(root, 'opt', 'seashell'));
process.env.SEASHELL_MANAGED_BY = 'homebrew';
process.env.SEASHELL_PACKAGE_ROOT = join(root, 'opt', 'seashell', 'libexec');
process.env.SEASHELL_RESUME_FILE = join(root, 'place.json');

const { createTranscriptRecord } = await import('../../src/transcript-record.ts');
const { saveTranscriptRecord } = await import('../../src/transcript-library.ts');
const { createMeetingArtifact, saveMeetingArtifact } = await import('../../src/meeting-artifact.ts');
const { writeBackgroundWatchStatus } = await import('../../src/background-watch-status.ts');
const record = createTranscriptRecord({ transcript: [{ start: 0, end: 4, speaker: 'LOCAL', text: 'Line 1 of a made-up call.' }],
  speakers: [{ id: 'LOCAL', label: 'Microphone' }] }, { id: 'acme-call', title: 'Acme call', now: new Date(Date.now() - 3_600_000) });
saveTranscriptRecord(library, record);
const artifact = createMeetingArtifact(record);
artifact.status = 'ready';
artifact.analysis = { final: true, runId: 'fixture', createdAt: record.createdAt, summary: 'A made-up summary.', claims: [] } as never;
saveMeetingArtifact(library, artifact);
writeBackgroundWatchStatus(library, { phase: 'watching' });

mock.module('../../src/watch-lock.ts', () => ({ acquireMeetingWatchLock: () => undefined }));
const features = { ...await import('../../src/feature-status.ts') };
mock.module('../../src/feature-status.ts', () => ({ ...features, readFeatureStatuses: async () => [] }));
// Weighed often, and nobody waits two minutes for a key: everything else about idle is the app's own.
let footprint = 120 * 1024 ** 2;
const update = { ...await import('../../src/window-update.ts') };
mock.module('../../src/window-update.ts', () => ({ ...update, MEMORY_CHECK_MS: 100, memoryFootprint: () => footprint,
  idleForUpdate: (activity: Parameters<typeof update.idleForUpdate>[0]) =>
    update.idleForUpdate({ ...activity, lastKeyUnixMs: activity.nowUnixMs - update.QUIET_BEFORE_UPDATE_MS }) }));

const { default: App } = await import('../../src/app.tsx');
let rendered = '';
const screen = () => stripVTControlCharacters(rendered.slice(rendered.lastIndexOf('🐚')));
const until = async (condition: () => boolean, message: string) => {
  const deadline = Date.now() + 10_000;
  while (!condition() && Date.now() < deadline) await Bun.sleep(50);
  assert(condition(), `${message}\n${screen()}`);
};
const open = () => {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const output = Object.assign(new Writable({ write(chunk, _enc, cb) { rendered += chunk.toString(); cb(); } }), { columns, rows: 30 });
  const app = render(<App />, { stdin: input as any, stdout: output as any, stderr: output as any, debug: true, patchConsole: false, exitOnCtrlC: false });
  let closed = false;
  void app.waitUntilExit().then(() => { closed = true; });
  const type = async (...keys: string[]) => { for (const key of keys) { input.write(key); await Bun.sleep(120); } };
  return { app, type, closed: () => closed, close: () => { app.unmount(); input.destroy(); output.destroy(); } };
};
const log = () => existsSync(process.env.SEASHELL_WINDOW_LOG!)
  ? readFileSync(process.env.SEASHELL_WINDOW_LOG!, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];

const first = open();
try {
  await until(() => screen().includes('1 Notes'), 'the meeting opens');
  await first.type('2');
  await until(() => screen().includes('Line 1 of a made-up call.'), 'the transcript tab is open');
  // An ordinary window, weighed again and again, stays.
  await Bun.sleep(800);
  assert(!first.closed(), 'a window with ordinary memory stays open');
  await first.type('/', 'p', 'i');
  await until(() => screen().includes('Search: pi'), 'a search is typed');
  // Something in the window grows past the limit while someone types: it waits for them.
  footprint = Math.round(1.7 * 1024 ** 3);
  await Bun.sleep(1_000);
  assert(!first.closed() && screen().includes('Search: pi'), `nothing being typed is lost to it\n${screen()}`);
  assert.equal(log().length, 0, 'nothing is noted before the window steps aside');
  await first.type('\x1b');
  // Idle now: the window leaves its place for the launcher and steps aside with 75, and notes why.
  await until(first.closed, 'idle, the window steps aside');
  assert.equal(process.exitCode, 75);
  process.exitCode = 0;
  const place = JSON.parse(readFileSync(process.env.SEASHELL_RESUME_FILE!, 'utf8'));
  assert.deepEqual(place, { meetingId: 'acme-call', tab: 'transcript', history: true, from: '1.1.0', memory: footprint });
  const [noted, ...more] = log();
  assert.equal(more.length, 0);
  assert.deepEqual({ event: noted.event, footprintBytes: noted.footprintBytes, limitBytes: noted.limitBytes, version: noted.version },
    { event: 'reopened-to-free-memory', footprintBytes: footprint, limitBytes: update.MEMORY_LIMIT_BYTES, version: '1.1.0' });
  assert(Number.isInteger(noted.openSeconds) && noted.pid === process.pid, 'the note says which window and how long it was open');
} finally { first.close(); }

// The launcher opens Seashell again with that place, which reopens there and says why, quietly; the same version is no update.
footprint = 120 * 1024 ** 2;
process.env.SEASHELL_RESUME = readFileSync(process.env.SEASHELL_RESUME_FILE!, 'utf8');
rendered = '';
const second = open();
try {
  await until(() => screen().includes('Reopened to free memory: the window had grown to 1.7 GB.') && screen().includes('Line 1 of a made-up call.'),
    'the window reopens on the transcript and says why');
  assert(!screen().includes('Updated to'), 'the same version is not an update');
} finally { second.close(); }

// A window its launcher will not reopen never steps aside, whatever it holds: it would only close.
delete process.env.SEASHELL_RESUME_FILE;
footprint = 4 * 1024 ** 3;
rendered = '';
const third = open();
try {
  await until(() => screen().includes('1 Notes'), 'the meeting opens');
  await Bun.sleep(1_000);
  assert(!third.closed(), 'a window nothing will reopen stays open');
  assert.equal(log().length, 1);
  console.log(JSON.stringify({ passed: true }));
} finally { third.close(); rmSync(root, { recursive: true, force: true }); }
