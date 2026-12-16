import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import React from 'react';
import { render } from 'ink';
import { PassThrough, Writable } from 'stream';
import { stripVTControlCharacters } from 'util';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// A made-up call whose video named two of its voices, in a temporary library and voice library. Nothing records or is sent.
const root = mkdtempSync(join(tmpdir(), 'seashell-screen-names-ui-'));
const library = join(root, 'library');
process.env.SEASHELL_CONFIG = join(root, 'config.json');
process.env.SEASHELL_LIBRARY_DIR = library;
process.env.SEASHELL_MEETING_COMMAND_PATH = join(root, 'meeting-command.json');
process.env.SEASHELL_TEMPLATES_DIR = join(root, 'Templates');
process.env.SEASHELL_VOICES_DIR = join(root, 'Voices');
process.env.SEASHELL_DISABLE_SYSTEM_AUDIO = '1';
writeFileSync(process.env.SEASHELL_CONFIG, JSON.stringify({ meeting: { speakerBrowser: 'auto', backend: 'claude-code', model: 'sonnet' } }));
const columns = process.argv[2] === 'narrow' ? 56 : 100;
Object.defineProperty(process.stdout, 'columns', { value: columns });
Object.defineProperty(process.stdout, 'rows', { value: 30 });

const { createTranscriptRecord } = await import('../../src/transcript-record.ts');
const { findTranscriptRecord, saveTranscriptRecord } = await import('../../src/transcript-library.ts');
const { createMeetingArtifact, saveMeetingArtifact } = await import('../../src/meeting-artifact.ts');
const { writeBackgroundWatchStatus } = await import('../../src/background-watch-status.ts');
const { listVoiceprints, saveMeetingVoices } = await import('../../src/voiceprints.ts');
// Dana and Priya were read off the screen; Speaker 3 talked too, with nobody on screen to name.
const who = ['LOCAL', 'REMOTE_00', 'REMOTE_01', 'REMOTE_02'];
const transcript = Array.from({ length: 24 }, (_, index) => ({ start: index * 12, end: index * 12 + 11,
  speaker: who[index % who.length]!, text: `Line ${index + 1} of a made-up planning call.` }));
const screen = (previous: string, frames: number, of: number) => ({ source: 'screen' as const, previous, frames, of });
const record = createTranscriptRecord({ transcript, speakers: [
  { id: 'LOCAL', label: 'Microphone' },
  { id: 'REMOTE_00', label: 'Dana Whitfield', suggestion: screen('Remote speaker 1', 4, 4) },
  { id: 'REMOTE_01', label: 'Priya Raman', suggestion: screen('Remote speaker 2', 3, 4) },
  { id: 'REMOTE_02', label: 'Remote speaker 3' },
] }, { id: 'planning', title: 'Planning call', now: new Date(Date.now() - 3_600_000) });
saveTranscriptRecord(library, record);
saveMeetingArtifact(library, createMeetingArtifact(record));
const voice = (main: number) => ({ embedding: Array.from({ length: 8 }, (_, index) => index === main ? 1 : 0), seconds: 40, spans: [[0, 300]] as Array<[number, number]> });
saveMeetingVoices('planning', new Map([['REMOTE_00', voice(0)], ['REMOTE_01', voice(1)], ['REMOTE_02', voice(2)]]));
writeBackgroundWatchStatus(library, { phase: 'watching' });

mock.module('../../src/watch-lock.ts', () => ({ acquireMeetingWatchLock: () => undefined }));
const features = { ...await import('../../src/feature-status.ts') };
// Settings lists only Who said what, the row that opens Speaker setup.
mock.module('../../src/feature-status.ts', () => ({ ...features, readFeatureStatuses: async () => [{ id: 'speaker-separation', label: 'Who said what',
  optional: true, state: 'ok', summary: 'Ready', detail: 'Separates the other voices.', action: 'open-speakers' }] }));
const meet = { ...await import('../../src/meet-speakers.ts') };
mock.module('../../src/meet-speakers.ts', () => ({ ...meet, async checkMeetConnection() { return { state: 'idle', detail: 'Join a Meet call.' }; } }));

const { default: App } = await import('../../src/app.tsx');
const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
let rendered = '';
const output = Object.assign(new Writable({ write(chunk, _enc, cb) { rendered += chunk.toString(); cb(); } }), { columns, rows: 30 });
const app = render(<App />, { stdin: input as any, stdout: output as any, stderr: output as any, debug: true, patchConsole: false, exitOnCtrlC: false });
const frame = () => stripVTControlCharacters(rendered.slice(rendered.lastIndexOf('🐚')));
const keyBar = () => frame().trimEnd().split('\n').at(-1)!.trim();
const type = async (...keys: string[]) => { for (const key of keys) { input.write(key); await Bun.sleep(120); } };
const until = async (condition: () => boolean, message: string) => {
  const deadline = Date.now() + 10_000;
  while (!condition() && Date.now() < deadline) await Bun.sleep(50);
  assert(condition(), `${message}\n${frame()}`);
};
const speakers = () => findTranscriptRecord(library, 'planning').record.speakers;
try {
  await until(() => frame().includes('1 Notes'), 'the meeting opens');
  await type('2');
  // The transcript reads the names; only the voice nobody named counts as unnamed.
  await until(() => frame().includes('Dana Whitfield') && frame().includes('Priya Raman'), 'the transcript shows the names from the screen');
  await until(() => frame().includes('1 voice unnamed · r to name it'), 'a name from the screen is not an unnamed voice');

  await type('r');
  await until(() => frame().includes('Name a speaker'), 'the picker opens');
  assert(frame().includes('Dana Whitfield · from the screen') && frame().includes('Priya Raman · from the screen'), `says where the names came from\n${frame()}`);
  assert(frame().replace(/\s+/gu, ' ').includes("Suggested names come from the call's video."), `and says it once under the list\n${frame()}`);
  // It opens on the first name still to check, a key from kept.
  await until(() => keyBar().startsWith('y keep') && keyBar().includes('n not Dana Whitfield'), 'y keeps, n says it is not them');
  await type('y');
  await until(() => speakers()[1]!.suggestion === undefined && speakers()[1]!.label === 'Dana Whitfield', 'y keeps Dana');
  await until(() => frame().includes('Kept Dana Whitfield.'), 'and says so');
  // Keeping it teaches Seashell her voice, for calls without video.
  assert.deepEqual(listVoiceprints().map((person) => person.name), ['Dana Whitfield']);
  await type('\x1b[B');
  await until(() => keyBar().includes('n not Priya Raman'), 'Priya is next');
  await type('n');
  await until(() => speakers()[2]!.label === 'Remote speaker 2' && speakers()[2]!.suggestion === undefined, 'n puts her number back');
  await until(() => frame().includes('Priya Raman is Speaker 2 again.'), 'and says so');
  await type('\x1b');
  await until(() => frame().includes('2 voices unnamed · r to name them'), 'a name undone is unnamed again');

  // Speaker setup has the switch, and says what it sends.
  await type(',');
  await until(() => frame().includes('Who said what'), 'Settings opens');
  await type('\x1b[A', '\x1b[B');
  await type('\r'); if (columns < 72) await type('\r');
  await until(() => frame().includes('Speaker setup') && frame().includes('Names from the screen'), 'Speaker setup lists names from the screen');
  await type('\x1b[B');
  await until(() => frame().replace(/\s+/gu, ' ').includes('Frames from your screen recording are sent to your meeting AI to read names.'), 'one honest line');
  await until(() => keyBar().startsWith('Enter turn off'), 'on by default');
  await type('\r');
  await until(() => JSON.parse(readFileSync(process.env.SEASHELL_CONFIG!, 'utf8')).speakers?.fromScreen === 'off', 'Enter turns it off');
  await until(() => frame().includes('Names from the screen off. No frames are sent.'), 'and says so');
  await type('\r');
  await until(() => JSON.parse(readFileSync(process.env.SEASHELL_CONFIG!, 'utf8')).speakers?.fromScreen === 'ai', 'and on again');
  // The meeting's own settings stay as they were.
  assert.equal(JSON.parse(readFileSync(process.env.SEASHELL_CONFIG!, 'utf8')).meeting.speakerBrowser, 'auto');

  for (const row of frame().split('\n')) assert.ok(Bun.stringWidth(row) <= columns, `fits ${columns} columns: ${row}`);
  console.log(JSON.stringify({ passed: true }));
} finally { app.unmount(); input.destroy(); output.destroy(); rmSync(root, { recursive: true, force: true }); }
