import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import React from 'react';
import { render } from 'ink';
import { PassThrough, Writable } from 'stream';
import { stripVTControlCharacters } from 'util';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// A made-up call from a calendar invite, in a temporary library and voice library. Nothing records.
const root = mkdtempSync(join(tmpdir(), 'seashell-name-voices-'));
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
// Speakers 1 and 2 talk for minutes; Speaker 3 says one line; a fourth was named from an invite's address once.
const who = ['LOCAL', 'REMOTE_00', 'REMOTE_01', 'REMOTE_00', 'REMOTE_01', 'REMOTE_03'];
const transcript = [...Array.from({ length: 24 }, (_, index) => ({ start: index * 12, end: index * 12 + 11,
  speaker: who[index % who.length]!, text: `Line ${index + 1} of a made-up kickoff.` })),
{ start: 300, end: 304, speaker: 'REMOTE_02', text: 'Just a quick hello from me.' }];
const record = createTranscriptRecord({ transcript, speakers: [
  { id: 'LOCAL', label: 'Microphone' }, { id: 'REMOTE_00', label: 'Remote speaker 1' }, { id: 'REMOTE_01', label: 'Remote speaker 2' },
  { id: 'REMOTE_02', label: 'Remote speaker 3' }, { id: 'REMOTE_03', label: 'aj.abarca@acme.example' },
] }, { id: 'kickoff', title: 'Acme kickoff', now: new Date(Date.now() - 3_600_000) });
saveTranscriptRecord(library, record);
// Invited: you, Dana by address only, Priya, AJ (already here), Sam who said no, and a room.
const attendees = [{ name: 'You', email: 'you@example.com' }, { name: 'dana.whitfield@acme.example', email: 'dana.whitfield@acme.example' },
  { name: 'Priya Raman', email: 'priya@acme.example' }, { name: 'AJ Abarca', email: 'aj.abarca@acme.example' },
  { name: 'Sam Okafor', email: 'sam@acme.example', response: 'declined' }, { name: 'Room 4', email: 'c_4@resource.calendar.google.com' }];
saveMeetingArtifact(library, createMeetingArtifact(record, { calendar: { provider: 'macos-eventkit', eventId: 'kickoff', title: 'Acme kickoff',
  startAt: record.createdAt, endAt: record.createdAt, calendar: 'you@example.com', attendees } }));
// The voices separated from the call, kept for naming.
const voice = (main: number) => ({ embedding: Array.from({ length: 8 }, (_, index) => index === main ? 1 : 0), seconds: 40, spans: [[0, 320]] as Array<[number, number]> });
saveMeetingVoices('kickoff', new Map([['REMOTE_00', voice(0)], ['REMOTE_01', voice(1)]]));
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
const keyBar = () => screen().trimEnd().split('\n').at(-1)!.trim();
const type = async (...keys: string[]) => { for (const key of keys) { input.write(key); await Bun.sleep(120); } };
const until = async (condition: () => boolean, message: string) => {
  const deadline = Date.now() + 10_000;
  while (!condition() && Date.now() < deadline) await Bun.sleep(50);
  assert(condition(), `${message}\n${screen()}`);
};
const labels = () => Object.fromEntries(findTranscriptRecord(library, 'kickoff').record.speakers.map((speaker) => [speaker.id, speaker.label]));
try {
  await until(() => screen().includes('1 Notes'), 'the meeting opens');
  await type('2');
  // One quiet line over the transcript: the two who spoke at length, not the one who said hello.
  await until(() => screen().includes('2 voices unnamed · r to name them'), 'the transcript says which voices are still unnamed');
  // With room for it, that naming them teaches Seashell their voices.
  if (columns >= 72) {
    if (screen().includes('Meetings')) await type('h');
    await until(() => screen().includes('2 voices unnamed · r to name them — Seashell will know them next time'), 'and why it is worth it');
  }
  // A voice once named from the invite's address reads as the person; its saved label stays the address.
  await until(() => screen().includes('AJ Abarca') && !screen().includes('aj.abarca@'), 'an address label reads as a name');
  assert.equal(labels().REMOTE_03, 'aj.abarca@acme.example');
  await type('1');
  await until(() => !screen().includes('voices unnamed'), 'the notes do not repeat it');

  await type('2', 'r');
  await until(() => screen().includes('Name a speaker') && screen().includes('From the invite'), 'the picker offers the invite\'s people');
  // By the name they go by; never you, someone who said no, a room, or a name a voice here already has.
  assert(screen().includes('1 Dana Whitfield') && screen().includes('2 Priya Raman'), `Dana and Priya are offered\n${screen()}`);
  for (const left of ['You', 'Sam Okafor', 'Room 4', '3 AJ']) assert(!screen().split('From the invite')[1]!.includes(left), `${left} is not offered\n${screen()}`);
  await until(() => keyBar().startsWith('1–2 from the invite'), 'the key bar says the numbers name the chosen voice');
  // It opens on the first voice still unnamed.
  await type('1');
  await until(() => labels().REMOTE_00 === 'Dana Whitfield', '1 names Speaker 1 Dana Whitfield');
  await until(() => screen().includes('Speaker 1 is now Dana Whitfield.'), 'and says so');
  await until(() => screen().includes('1 Priya Raman') && !screen().includes('2 Priya Raman'), 'Dana is no longer offered');
  await type('\x1b[B', '1');
  await until(() => labels().REMOTE_01 === 'Priya Raman', '1 names Speaker 2 Priya Raman');
  await until(() => !screen().includes('From the invite'), 'with everyone named, the invite has no one left to offer');
  // Naming them taught Seashell their voices.
  assert.deepEqual(listVoiceprints().map((person) => person.name).sort(), ['Dana Whitfield', 'Priya Raman']);
  await type('\x1b');
  await until(() => screen().includes('Dana Whitfield') && !screen().includes('unnamed'), 'once named, the line is gone');

  for (const row of screen().split('\n')) assert.ok(Bun.stringWidth(row) <= columns, `fits ${columns} columns: ${row}`);
  console.log(JSON.stringify({ passed: true }));
} finally { app.unmount(); input.destroy(); output.destroy(); rmSync(root, { recursive: true, force: true }); }
