import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import React from 'react';
import { render } from 'ink';
import { PassThrough, Writable } from 'stream';
import { stripVTControlCharacters } from 'util';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// A made-up meeting in a temporary library, read with the background recorder running. Nothing records.
const root = mkdtempSync(join(tmpdir(), 'seashell-tabs-recording-'));
const library = join(root, 'library');
process.env.SEASHELL_CONFIG = join(root, 'config.json');
process.env.SEASHELL_LIBRARY_DIR = library;
process.env.SEASHELL_MEETING_COMMAND_PATH = join(root, 'meeting-command.json');
process.env.SEASHELL_TEMPLATES_DIR = join(root, 'Templates');
process.env.SEASHELL_VOICES_DIR = join(root, 'Voices');
process.env.SEASHELL_DISABLE_SYSTEM_AUDIO = '1';
writeFileSync(process.env.SEASHELL_CONFIG, JSON.stringify({ meeting: { mode: 'post-session', routes: {
  reconciliation: { backend: 'claude-code', model: 'sonnet' }, chat: { backend: 'claude-code', model: 'sonnet' } } } }));
const columns = process.argv[2] === 'narrow' ? 56 : 100;
Object.defineProperty(process.stdout, 'columns', { value: columns });
Object.defineProperty(process.stdout, 'rows', { value: 30 });

const { createTranscriptRecord } = await import('../../src/transcript-record.ts');
const { saveTranscriptRecord } = await import('../../src/transcript-library.ts');
const { createMeetingArtifact, loadMeetingArtifact, saveMeetingArtifact } = await import('../../src/meeting-artifact.ts');
const { writeBackgroundWatchStatus } = await import('../../src/background-watch-status.ts');
const { writeBackgroundMeetingState } = await import('../../src/background-meeting-status.ts');
const record = createTranscriptRecord({ transcript: Array.from({ length: 12 }, (_, index) => ({ start: index * 10, end: index * 10 + 8,
  speaker: index % 2 ? 'REMOTE_00' : 'LOCAL', text: `Line ${index + 1} of a made-up call.` })),
speakers: [{ id: 'LOCAL', label: 'Microphone' }, { id: 'REMOTE_00', label: 'Dana' }] }, { id: 'acme-call', title: 'Acme call', now: new Date(Date.now() - 3_600_000) });
saveTranscriptRecord(library, record);
const artifact = createMeetingArtifact(record);
artifact.status = 'ready';
artifact.analysis = { final: true, runId: 'fixture', createdAt: record.createdAt, summary: 'A made-up summary of the call.', claims: [] } as never;
saveMeetingArtifact(library, artifact);
writeBackgroundWatchStatus(library, { phase: 'watching' });

mock.module('../../src/watch-lock.ts', () => ({ acquireMeetingWatchLock: () => undefined }));
const features = { ...await import('../../src/feature-status.ts') };
mock.module('../../src/feature-status.ts', () => ({ ...features, readFeatureStatuses: async () => [] }));

const { default: App } = await import('../../src/app.tsx');
const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
let rendered = '';
const output = Object.assign(new Writable({ write(chunk, _enc, cb) { rendered += chunk.toString(); cb(); } }), { columns, rows: 30 });
const app = render(<App />, { stdin: input as any, stdout: output as any, stderr: output as any, debug: true, patchConsole: false, exitOnCtrlC: false });
const screen = () => stripVTControlCharacters(rendered.slice(rendered.lastIndexOf('🐚')));
const titleLine = () => screen().split('\n')[0]!.trimEnd();
const keyBar = () => screen().trimEnd().split('\n').at(-1)!.trim();
const type = async (...keys: string[]) => { for (const key of keys) { input.write(key); await Bun.sleep(120); } };
const until = async (condition: () => boolean, message: string) => {
  const deadline = Date.now() + 10_000;
  while (!condition() && Date.now() < deadline) await Bun.sleep(50);
  assert(condition(), `${message}\n${screen()}`);
};
const command = () => existsSync(process.env.SEASHELL_MEETING_COMMAND_PATH!)
  ? JSON.parse(readFileSync(process.env.SEASHELL_MEETING_COMMAND_PATH!, 'utf8')) as { command: string; sessionId?: string } : undefined;
const RIGHT = '\x1b[C', LEFT = '\x1b[D', ESC = '\x1b';
const onNotes = () => screen().includes('A made-up summary of the call.');
const onTranscript = () => screen().includes('Line 1 of a made-up call.');
const onChat = () => !onNotes() && !onTranscript() && screen().includes('3 Chat');
try {
  await until(() => screen().includes('1 Notes') && onNotes(), 'the newest meeting opens on its notes');
  // Idle, the title line's end says what Space does, and the key bar leaves it out.
  await until(() => titleLine().endsWith('space record'), 'the title says Space records');
  assert(!keyBar().includes('space'), `the key bar does not say it twice\n${keyBar()}`);
  if (columns >= 72) assert(screen().includes('3 Chat   ← →'), `the tabs show ←→ beside them\n${screen()}`);

  // ←→ step through the tabs, stopping at either end.
  await type(LEFT);
  assert(onNotes(), `← at the first tab stays there\n${screen()}`);
  await type(RIGHT);
  await until(onTranscript, '→ opens the transcript');
  await type(RIGHT);
  await until(onChat, '→ again opens the chat');
  await type(RIGHT);
  assert(onChat(), `→ at the last tab stays there\n${screen()}`);
  await type(LEFT, LEFT);
  await until(onNotes, '← ← come back to the notes');

  // Typing keeps its own arrows: they move nothing while a question is typed.
  await type(RIGHT, RIGHT, 'a');
  await until(() => screen().includes('Ask:'), 'a asks a question');
  await type('W', 'h', 'y', LEFT, LEFT);
  assert(screen().includes('Ask: Why') && onChat(), `the tabs stay put while typing\n${screen()}`);
  await type(ESC);
  // So does a sheet: in notes setup ←→ choose its template.
  await type('1', 'g');
  await until(() => screen().includes('Notes setup'), 'g opens notes setup');
  await type(RIGHT);
  await until(() => loadMeetingArtifact(library, 'acme-call')?.ai?.template !== undefined, '→ chooses a template there');
  await type(ESC);
  await until(() => onNotes(), 'and the meeting is still on its notes');

  // Space starts a recording from a meeting's notes, through the background recorder.
  await type(' ');
  await until(() => command()?.command === 'start', 'Space asks the recorder to start');
  await until(() => screen().includes('Starting a recording…'), 'and says so');

  // The recorder starts it; the window, on the meeting it opened with, follows the call.
  const live = createTranscriptRecord({ transcript: [{ start: 0, end: 4, speaker: 'LOCAL', text: 'Live words of the new call.' }],
    speakers: [{ id: 'LOCAL', label: 'Microphone' }] }, { id: 'new-call', title: 'New call', now: new Date(Date.now() - 65_000) });
  const { directory } = saveTranscriptRecord(library, live);
  writeBackgroundMeetingState(directory, 'recording');
  writeBackgroundWatchStatus(library, { phase: 'recording', sessionId: live.id });
  await until(() => screen().includes('Live words of the new call.'), 'the new call opens');
  // On screen, the title says the recording; its end says only the key.
  await until(() => titleLine().endsWith('space stop') && !titleLine().endsWith('· space stop'), 'the title\'s end says Space stops it');

  // Back on the earlier meeting, the recording elsewhere is said with its clock, and Space still stops it.
  await type('h');
  await until(() => screen().includes('Acme call'), 'the list shows the earlier meeting');
  await type('\x1b[B', '\r');
  await until(() => onNotes() || onTranscript(), 'the earlier meeting opens');
  await until(() => /● 1:0\d( · space stop)?$/u.test(titleLine()), 'the title\'s end says the recording and its clock');
  if (columns >= 72) assert(titleLine().endsWith('· space stop'), `wide, with its key\n${titleLine()}`);
  assert(keyBar().startsWith('l go to the call'), `l goes to the call\n${keyBar()}`);
  await type(' ');
  await until(() => screen().includes('Stop recording "New call"?'), 'Space asks before it stops anything');
  // While it asks, Space answers nothing: the title says the recording, not the key.
  assert(/● 1:0\d$/u.test(titleLine()), `asking, only the recording is said\n${titleLine()}`);
  await type('y');
  await until(() => command()?.command === 'stop' && command()?.sessionId === 'new-call', 'y stops that recording, by its id');

  for (const line of screen().split('\n')) assert.ok(Bun.stringWidth(line) <= columns, `fits ${columns} columns: ${line}`);
  console.log(JSON.stringify({ passed: true }));
} finally { app.unmount(); input.destroy(); output.destroy(); rmSync(root, { recursive: true, force: true }); }
