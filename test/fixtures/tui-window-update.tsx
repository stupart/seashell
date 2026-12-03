import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import React from 'react';
import { render } from 'ink';
import { PassThrough, Writable } from 'stream';
import { stripVTControlCharacters } from 'util';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// A pretend Homebrew with a newer Seashell, and a made-up library. Nothing is opened: the window only leaves its place.
const root = mkdtempSync(join(tmpdir(), 'seashell-window-update-'));
const library = join(root, 'library');
process.env.SEASHELL_CONFIG = join(root, 'config.json');
process.env.SEASHELL_LIBRARY_DIR = library;
process.env.SEASHELL_MEETING_COMMAND_PATH = join(root, 'meeting-command.json');
process.env.SEASHELL_TEMPLATES_DIR = join(root, 'Templates');
process.env.SEASHELL_VOICES_DIR = join(root, 'Voices');
process.env.SEASHELL_DISABLE_SYSTEM_AUDIO = '1';
writeFileSync(process.env.SEASHELL_CONFIG, JSON.stringify({ meeting: { speakerBrowser: 'auto', backend: 'claude-code', model: 'sonnet' } }));
const columns = 100;
Object.defineProperty(process.stdout, 'columns', { value: columns });
Object.defineProperty(process.stdout, 'rows', { value: 30 });
const keg = join(root, 'Cellar', 'seashell', '9.9.9');
mkdirSync(join(keg, 'libexec'), { recursive: true });
mkdirSync(join(keg, 'bin'));
writeFileSync(join(keg, 'libexec', 'package.json'), JSON.stringify({ version: '9.9.9' }));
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
// Looked for often, and nobody waits two minutes for a key: everything else about idle is the app's own.
const update = { ...await import('../../src/window-update.ts') };
mock.module('../../src/window-update.ts', () => ({ ...update, UPDATE_CHECK_MS: 150,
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

const first = open();
try {
  await until(() => screen().includes('1 Notes'), 'the meeting opens');
  await first.type('2');
  // On a loaded Mac the tab can land after the next key, so wait for it.
  await until(() => screen().includes('Line 1 of a made-up call.'), 'the transcript tab is open');
  await first.type('/', 'p', 'i');
  await until(() => screen().includes('Search: pi'), 'a search is typed');
  // Homebrew finishes installing the newer Seashell, its own launcher last.
  writeFileSync(join(keg, 'bin', 'seashell'), '#!/bin/bash\n', { mode: 0o755 });
  await Bun.sleep(1_500);
  assert(!first.closed() && screen().includes('Search: pi'), `nothing being typed is lost to an update\n${screen()}`);
  await first.type('\x1b');
  // Idle now: the window leaves its place for the launcher and steps aside with 75.
  await until(first.closed, 'idle, the window steps aside');
  assert.equal(process.exitCode, 75);
  process.exitCode = 0;
  const place = JSON.parse(readFileSync(process.env.SEASHELL_RESUME_FILE!, 'utf8'));
  assert.deepEqual({ meetingId: place.meetingId, tab: place.tab, from: place.from }, { meetingId: 'acme-call', tab: 'transcript', from: '1.1.0' });
} finally { first.close(); }

// The launcher opens the newer Seashell with that place; it reopens there and says it was updated.
process.env.SEASHELL_RESUME = readFileSync(process.env.SEASHELL_RESUME_FILE!, 'utf8');
delete process.env.SEASHELL_RESUME_FILE;
rendered = '';
const second = open();
try {
  await until(() => screen().includes('Updated to 1.1.0.') && screen().includes('Line 1 of a made-up call.'), 'the newer window reopens on the transcript');
  assert.equal(process.env.SEASHELL_RESUME, undefined, 'the place is taken once, and nothing the window starts sees it');
  assert(existsSync(join(keg, 'bin', 'seashell')));
  console.log(JSON.stringify({ passed: true }));
} finally { second.close(); rmSync(root, { recursive: true, force: true }); }
