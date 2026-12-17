import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { createMeetingArtifact, loadMeetingArtifact, saveMeetingArtifact } from '../src/meeting-artifact.ts';
import { meetingEvidence } from '../src/meeting-evidence.ts';
import {
  applyScreenSuggestions, botName, MAX_FRAMES, REREAD_SPACING_SECONDS, meetingPeople, movieTimeAt, nameSpeakersFromScreen, parseScreenReadings, pickScreenMoments,
  renderScreenNames, screenSpeakersRequest, soloStretches, tileName, voiceMoments, voteScreenNames,
  type ScreenFrame, type ScreenMoment, type ScreenNamesOptions, type ScreenReading,
} from '../src/screen-speakers.ts';
import { findTranscriptRecord, renameTranscriptSpeaker, saveTranscriptRecord } from '../src/transcript-library.ts';
import { createTranscriptRecord } from '../src/transcript-record.ts';
import type { Speaker, TranscriptSegment } from '../src/transcript-types.ts';

// Made-up people and a made-up call. Nothing here is anyone's real meeting.
let root = '';
let library = '';
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'seashell-screen-names-'));
  library = join(root, 'Transcripts');
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const line = (start: number, end: number, speaker: string, text = 'A made-up line.'): TranscriptSegment => ({ start, end, speaker, text });

/** Turns of `seconds` each, `gap` apart, taken in this order for `rounds` rounds. */
function turns(order: readonly string[], rounds: number, seconds = 20, gap = 2): TranscriptSegment[] {
  const lines: TranscriptSegment[] = [];
  let at = 0;
  for (let round = 0; round < rounds; round += 1) {
    for (const speaker of order) {
      lines.push(line(at, at + seconds, speaker, `${speaker} says something made up, turn ${round + 1}.`));
      at += seconds + gap;
    }
  }
  return lines;
}

const movie = (startOffsetSeconds: number, durationSeconds?: number, file = '/videos/call.mov') =>
  ({ segments: [{ file, startOffsetSeconds, ...(durationSeconds === undefined ? {} : { durationSeconds }) }] });

test('a voice is read only where it talked alone: no other remote voice within a second and a half, your mic aside', () => {
  const transcript = [
    line(0, 12, 'REMOTE_SPEAKER_00'),
    line(12.5, 14, 'LOCAL', 'Mm.'),
    line(16, 30, 'REMOTE_SPEAKER_00'),
    line(31, 40, 'REMOTE_SPEAKER_01'),
    line(50, 53, 'REMOTE_SPEAKER_00'),
    // A breath between two lines is still one stretch.
    line(60, 63, 'REMOTE_SPEAKER_00'),
    line(63.5, 66, 'REMOTE_SPEAKER_00'),
  ];
  expect(soloStretches(transcript, 'REMOTE_SPEAKER_00')).toEqual([
    // You said "Mm." at 12.5: your mic also hears them through your speakers, so it does not end a stretch.
    { start: 0, end: 12 },
    // Speaker 2 starts at 31: it ends 1.5 s before that.
    { start: 16, end: 29.5 },
    // 50–53 is too short to read.
    { start: 60, end: 66 },
  ]);
});

test('movie time is transcript time plus the offset, so a movie that started 16 s in is 16 s behind', () => {
  expect(movieTimeAt(movie(-16), 100)).toEqual({ file: '/videos/call.mov', atSeconds: 84 });
  // Before the picture started there is nothing to see.
  expect(movieTimeAt(movie(-16), 10)).toBeUndefined();
  expect(movieTimeAt(movie(-16), 16)).toEqual({ file: '/videos/call.mov', atSeconds: 0 });
});

test('a resumed call has a movie per stretch, each with its own clock, and nothing between them', () => {
  const video = { segments: [
    { file: '/videos/first.mov', startOffsetSeconds: -10, durationSeconds: 100 },
    { file: '/videos/second.mov', startOffsetSeconds: -300 },
  ] };
  expect(movieTimeAt(video, 5)).toBeUndefined();
  expect(movieTimeAt(video, 50)).toEqual({ file: '/videos/first.mov', atSeconds: 40 });
  // The first movie ends at 110 on the transcript's clock, a moment never at its very last frame.
  expect(movieTimeAt(video, 109.4)).toEqual({ file: '/videos/first.mov', atSeconds: 99.4 });
  expect(movieTimeAt(video, 109.6)).toBeUndefined();
  expect(movieTimeAt(video, 200)).toBeUndefined();
  expect(movieTimeAt(video, 400)).toEqual({ file: '/videos/second.mov', atSeconds: 100 });
});

test('a moment comes at least two seconds into a stretch alone, inside the video', () => {
  const transcript = [line(0, 12, 'REMOTE_SPEAKER_00'), line(12.5, 14, 'LOCAL'), line(16, 30, 'REMOTE_SPEAKER_00'),
    line(31, 40, 'REMOTE_SPEAKER_01'), line(60, 63, 'REMOTE_SPEAKER_00'), line(63.5, 66, 'REMOTE_SPEAKER_00')];
  const moments = voiceMoments(transcript, 'REMOTE_SPEAKER_00', movie(-16));
  // 0–11 is before the movie; 16–29.5 is read 3 s in; 60–66, 6 s long, halfway in.
  expect(moments.map((moment) => [moment.atSeconds, moment.movie.atSeconds])).toEqual([[19, 3], [63, 47]]);
  for (const moment of moments) expect(moment.speakerId).toBe('REMOTE_SPEAKER_00');
});

test("a long monologue gives one moment from each sixth of the call, and moments are never 20 s apart or closer", () => {
  expect(voiceMoments([line(0, 400, 'REMOTE_SPEAKER_00')], 'REMOTE_SPEAKER_00', movie(0)).map((moment) => moment.atSeconds))
    .toEqual([3, 83, 143, 203, 283, 343]);
  // Two stretches 17 s apart are one reading, not two.
  const close = [line(10, 20, 'REMOTE_SPEAKER_00'), line(21.5, 25.5, 'REMOTE_SPEAKER_01'), line(27, 37, 'REMOTE_SPEAKER_00')];
  expect(voiceMoments(close, 'REMOTE_SPEAKER_00', movie(0)).map((moment) => moment.atSeconds)).toEqual([13]);
});

test('only unnamed separated voices that said enough are read, never you, computer audio or the unknown speaker', () => {
  const transcript = [
    ...turns(['LOCAL', 'REMOTE_SPEAKER_00', 'REMOTE_SPEAKER_01', 'REMOTE_SPEAKER_02', 'SYSTEM', 'REMOTE_UNKNOWN'], 4),
    line(600, 615, 'REMOTE_SPEAKER_03'),
  ];
  const speakers: Speaker[] = [
    { id: 'LOCAL', label: 'Microphone' },
    { id: 'REMOTE_SPEAKER_00', label: 'Remote speaker 1' },
    // Named by you: never read.
    { id: 'REMOTE_SPEAKER_01', label: 'Priya' },
    // Suggested from a known voice already.
    { id: 'REMOTE_SPEAKER_02', label: 'Sam Okafor', suggestion: { source: 'voice', previous: 'Remote speaker 3', similarity: 0.82 } },
    // Fifteen seconds is too little to find alone on the screen.
    { id: 'REMOTE_SPEAKER_03', label: 'Remote speaker 4' },
    { id: 'SYSTEM', label: 'System audio' },
    { id: 'REMOTE_UNKNOWN', label: 'Unknown remote speaker' },
  ];
  const moments = pickScreenMoments({ transcript, speakers }, movie(0));
  expect(new Set(moments.map((moment) => moment.speakerId))).toEqual(new Set(['REMOTE_SPEAKER_00']));
  expect(moments).toHaveLength(4);
  // In time order, as the frames are named.
  expect(moments.map((moment) => moment.atSeconds)).toEqual(moments.map((moment) => moment.atSeconds).toSorted((a, b) => a - b));
});

test('one request carries at most 24 frames, six each for the most talkative voices', () => {
  const voices = Array.from({ length: 10 }, (_, index) => `REMOTE_SPEAKER_${String(index).padStart(2, '0')}`);
  // The last voice says least.
  const transcript = turns(voices, 6).filter((segment) => segment.speaker !== voices[9] || segment.start < 1_000);
  const speakers = voices.map((id, index) => ({ id, label: `Remote speaker ${index + 1}` }));
  const moments = pickScreenMoments({ transcript, speakers }, movie(0));
  expect(moments).toHaveLength(MAX_FRAMES);
  const per = new Map<string, number>();
  for (const moment of moments) per.set(moment.speakerId, (per.get(moment.speakerId) ?? 0) + 1);
  expect([...per.values()].every((count) => count === 6)).toBe(true);
  expect(per.size).toBe(4);
  expect(per.has(voices[9]!)).toBe(false);
});

const frame = (id: string, speakerId: string) => ({ id, moment: { speakerId } });
const reading = (id: string, speaking: string | null, extra: Partial<ScreenReading> = {}): ScreenReading =>
  ({ id, callVisible: true, speaking, participants: [], confidence: 'high', ...extra });
/** Frames f1…fn of one voice, read as these names. */
function readAs(speakerId: string, names: Array<string | null | Partial<ScreenReading>>, prefix = speakerId) {
  const frames = names.map((_, index) => frame(`${prefix}-${index}`, speakerId));
  const readings = names.map((name, index) => name === null || typeof name === 'string' ? reading(`${prefix}-${index}`, name)
    : reading(`${prefix}-${index}`, 'Dana', name));
  return { frames, readings };
}
const vote = (...voices: Array<ReturnType<typeof readAs>>) => voteScreenNames(voices.flatMap((voice) => voice.frames),
  voices.flatMap((voice) => voice.readings), { owner: ['Alex Example'] });

test('a name needs two agreeing frames that are two thirds of the frames that showed someone', () => {
  const [three] = vote(readAs('REMOTE_SPEAKER_00', ['Dana', 'Dana', 'Priya', 'Dana']));
  expect(three).toMatchObject({ name: 'Dana', read: 4, names: [{ name: 'Dana', frames: 3 }, { name: 'Priya', frames: 1 }] });
  expect(vote(readAs('REMOTE_SPEAKER_00', ['Dana', 'Priya', 'Dana']))[0]!.name).toBe('Dana');
  expect(vote(readAs('REMOTE_SPEAKER_00', ['Dana', 'Dana']))[0]!.name).toBe('Dana');
  const half = vote(readAs('REMOTE_SPEAKER_00', ['Dana', 'Priya', 'Dana', 'Sam']))[0]!;
  expect(half.name).toBeUndefined();
  expect(half.why).toBe('Dana in 2 of 4 frames, under two thirds');
  const once = vote(readAs('REMOTE_SPEAKER_00', ['Dana']))[0]!;
  expect(once.name).toBeUndefined();
  expect(once.why).toBe('only one frame showed Dana');
  expect(vote(readAs('REMOTE_SPEAKER_00', [null, null]))[0]).toMatchObject({ why: 'no frame showed anyone else speaking', read: 0 });
});

test('frames with no call, nobody speaking, you, a notetaker or an unsure reading are set aside, not counted against', () => {
  const [voice] = vote(readAs('REMOTE_SPEAKER_00', [
    { callVisible: false }, null, 'Alex Example', 'You', "Dana's Fireflies Notetaker", { confidence: 'low' }, 'Dana', 'Dana',
  ]));
  expect(voice).toMatchObject({ name: 'Dana', read: 2, setAside: { noCall: 1, nobody: 1, you: 2, bot: 1, unsure: 1 } });
  // You, however the screen writes you: your first name alone is you too.
  expect(vote(readAs('REMOTE_SPEAKER_00', ['Alex', 'alex example', 'Alex Example (Presenting)']))[0]).toMatchObject({ read: 0, setAside: { you: 3 } });
});

test('notetakers and bots are known by whole words, never inside a name', () => {
  for (const name of ['Otter.ai', 'Fireflies.ai Notetaker', 'Fathom Notetaker', "Dana's Read.ai meeting notes", 'tl;dv Recorder', 'Granola',
    'Meeting Bot', 'Zoom AI Companion']) expect(botName(name)).toBe(true);
  for (const name of ['Dana Botha', 'Abbott Lee', 'Otterbein Ruiz', 'Priya Raman']) expect(botName(name)).toBe(false);
});

test('one person is one voice: the clearly stronger voice keeps the name, and a tie names neither', () => {
  const [kept, lost] = vote(readAs('REMOTE_SPEAKER_00', ['Dana', 'Dana', 'Dana']), readAs('REMOTE_SPEAKER_01', ['Dana', 'Dana', 'Priya']));
  expect(kept!.name).toBe('Dana');
  expect(lost).toMatchObject({ why: 'Dana was read more surely for another voice' });
  expect(lost!.name).toBeUndefined();
  for (const [first, second] of [
    [['Dana', 'Dana'], ['Dana', 'Dana']],
    // More frames, but a smaller share: neither is clearly stronger.
    [['Dana', 'Dana', 'Dana', 'Priya'], ['Dana', 'Dana']],
  ] as const) {
    const both = vote(readAs('REMOTE_SPEAKER_00', [...first]), readAs('REMOTE_SPEAKER_01', [...second]));
    expect(both.map((voice) => voice.name)).toEqual([undefined, undefined]);
    expect(both.map((voice) => voice.why)).toEqual(['Dana was read for another voice as surely', 'Dana was read for another voice as surely']);
  }
  // "Dana" and "Dana Whitfield" are one person.
  expect(vote(readAs('REMOTE_SPEAKER_00', ['Dana', 'Dana']), readAs('REMOTE_SPEAKER_01', ['Dana Whitfield', 'Dana Whitfield']))
    .map((voice) => voice.name)).toEqual([undefined, undefined]);
  // Different people both keep their names.
  expect(vote(readAs('REMOTE_SPEAKER_00', ['Dana', 'Dana']), readAs('REMOTE_SPEAKER_01', ['Priya', 'Priya']))
    .map((voice) => voice.name)).toEqual(['Dana', 'Priya']);
});

test('a name another speaker here already has is never given again', () => {
  const { frames, readings } = readAs('REMOTE_SPEAKER_00', ['Priya Raman', 'Priya Raman', 'Priya Raman']);
  expect(voteScreenNames(frames, readings, { taken: ['Priya'] })[0]).toMatchObject({ why: 'another speaker here is already Priya Raman' });
});

test('a short name on a tile is the invite\'s one person by that name, or the fuller name on the call', () => {
  const { frames, readings } = readAs('REMOTE_SPEAKER_00', ['Dana', 'Dana']);
  expect(voteScreenNames(frames, readings, { candidates: ['Dana Whitfield', 'Priya Raman'] })[0]!.name).toBe('Dana Whitfield');
  // Two Danas on the invite: the tile's own words stand.
  expect(voteScreenNames(frames, readings, { candidates: ['Dana Whitfield', 'Dana Lee'] })[0]!.name).toBe('Dana');
  const sam = readAs('REMOTE_SPEAKER_00', [{ speaking: 'Sam', participants: ['Sam Okafor', 'Dana Whitfield'] }, { speaking: 'Sam Okafor' }]);
  expect(voteScreenNames(sam.frames, sam.readings)[0]!.name).toBe('Sam Okafor');
  const priya = readAs('REMOTE_SPEAKER_00', ['Priya', 'Priya Raman', 'Priya Raman']);
  expect(voteScreenNames(priya.frames, priya.readings)[0]).toMatchObject({ name: 'Priya Raman', names: [{ name: 'Priya Raman', frames: 3 }] });
});

test('names are tidied as tiles write them', () => {
  expect(tileName('  Dana   Whitfield (Presenting) ')).toBe('Dana Whitfield');
  expect(tileName('dana.whitfield@acme.example')).toBe('Dana Whitfield');
  expect(tileName('Priya\u0000 Raman')).toBe('Priya Raman');
  expect(tileName('(You)')).toBeUndefined();
  expect(tileName('  ')).toBeUndefined();
});

test('suggestions go only on unnamed separated voices: never you, computer audio, the unknown speaker or a name you gave', () => {
  const speakers: Speaker[] = [
    { id: 'LOCAL', label: 'Microphone' }, { id: 'SYSTEM', label: 'System audio' }, { id: 'REMOTE_UNKNOWN', label: 'Unknown remote speaker' },
    { id: 'REMOTE_SPEAKER_00', label: 'Remote speaker 1' }, { id: 'REMOTE_SPEAKER_01', label: 'Priya' },
    { id: 'REMOTE_SPEAKER_02', label: 'Sam Okafor', suggestion: { source: 'voice', previous: 'Remote speaker 3', similarity: 0.8 } },
  ];
  const dana = { name: 'Dana Whitfield', frames: 3, of: 4 };
  const named = applyScreenSuggestions({ speakers }, new Map(speakers.map((speaker) => [speaker.id, dana])));
  expect(named.speakers).toEqual([
    ...speakers.slice(0, 3),
    { id: 'REMOTE_SPEAKER_00', label: 'Dana Whitfield', suggestion: { source: 'screen', previous: 'Remote speaker 1', frames: 3, of: 4 } },
    ...speakers.slice(4),
  ]);
});

test("Humain's readings must be in the shape asked for, for frames it was sent", () => {
  const sent = new Set(['f01', 'f02']);
  const good = [reading('f01', 'Dana', { participants: ['Dana', 'Priya'] }), reading('f02', null, { callVisible: false, confidence: 'low' })];
  expect(parseScreenReadings({ frames: good }, sent)).toEqual(good);
  expect(parseScreenReadings(good, sent)).toEqual(good);
  expect(() => parseScreenReadings({ readings: good }, sent)).toThrow('has no frames');
  for (const bad of [
    [reading('f03', 'Dana')],
    [reading('f01', 'Dana'), reading('f01', 'Dana')],
    [{ ...reading('f01', 'Dana'), confidence: 0.9 }],
    [{ id: 'f01', callVisible: true, speaker: 'Dana', participants: [], confidence: 'high' }],
    [{ ...reading('f01', 'Dana'), participants: 'Dana' }],
  ]) expect(() => parseScreenReadings({ frames: bad }, sent)).toThrow('is invalid');
});

const ROUTE = { backend: 'claude-code' as const, model: 'sonnet', effort: 'low' as const };

test('the request Humain is sent: frames, you, the invite\'s people and the backend alone, every field in one place', () => {
  const moment: ScreenMoment = { speakerId: 'REMOTE_SPEAKER_00', atSeconds: 123.456, movie: { file: '/videos/call.mov', atSeconds: 107.456 }, stretchSeconds: 20 };
  const frames: ScreenFrame[] = [{ id: 'f01', path: '/tmp/seashell-screen-x/f01.jpg', moment }];
  expect(screenSpeakersRequest({ meetingId: 'kickoff', route: ROUTE, frames, owner: 'Alex Example', candidates: ['Dana Whitfield'], idempotencyKey: 'k' }))
    .toEqual({
      // Not the notes' model or effort: Humain reads frames on the backend's cheapest vision model.
      action: 'screen-speakers', meetingId: 'kickoff', backend: 'claude-code',
      frames: [{ id: 'f01', path: '/tmp/seashell-screen-x/f01.jpg', atSeconds: 123.5 }],
      owner: { name: 'Alex Example' }, candidates: ['Dana Whitfield'], idempotencyKey: 'k',
    });
  // Not knowing your name, it says nothing about you.
  expect(screenSpeakersRequest({ meetingId: 'kickoff', route: ROUTE, frames, candidates: [], idempotencyKey: 'k' })).not.toHaveProperty('owner');
});

test("you are the invitee on the event's own calendar and this Mac's name; the rest of the invite are candidates", () => {
  const people = meetingPeople(library, { attendees: [], calendar: { provider: 'macos-eventkit', eventId: 'e', title: 'Kickoff',
    startAt: '2026-12-01T15:00:00Z', endAt: '2026-12-01T15:30:00Z', calendar: 'alex@example.com', attendees: [
      { name: 'Alex Example', email: 'alex@example.com' }, { name: 'dana.whitfield@acme.example', email: 'dana.whitfield@acme.example' },
      { name: 'Priya Raman', email: 'priya@acme.example' }, { name: 'Sam Okafor', email: 'sam@acme.example', response: 'declined' },
      { name: 'Room 4', email: 'c_4@resource.calendar.google.com' }, { name: 'Priya Raman', email: 'priya.raman@acme.example' },
    ] } }, { macName: () => 'Alex Q. Example' });
  expect(people).toEqual({ owner: ['Alex Example', 'Alex Q. Example'], candidates: ['Dana Whitfield', 'Priya Raman'] });
  // An event proven to be some other call lends nobody: only what the caller passes.
  expect(meetingPeople(library, undefined, { attendees: [], macName: () => undefined })).toEqual({ owner: [], candidates: [] });
});

/** A saved made-up call with notes and a pretend movie: two unnamed voices, you, and a quiet third voice. */
function savedCall(options: { speakers?: Speaker[]; private?: boolean } = {}) {
  const transcript = turns(['LOCAL', 'REMOTE_SPEAKER_00', 'REMOTE_SPEAKER_01'], 8);
  const record = createTranscriptRecord({ transcript, speakers: options.speakers ?? [
    { id: 'LOCAL', label: 'Microphone' }, { id: 'REMOTE_SPEAKER_00', label: 'Remote speaker 1' }, { id: 'REMOTE_SPEAKER_01', label: 'Remote speaker 2' },
  ] }, { id: 'kickoff', title: 'Acme kickoff', now: new Date('2026-12-01T15:00:00Z') });
  const { directory } = saveTranscriptRecord(library, record);
  saveMeetingArtifact(library, { ...createMeetingArtifact(record, { calendar: { provider: 'macos-eventkit', eventId: 'kickoff', title: 'Acme kickoff',
    startAt: record.createdAt, endAt: record.createdAt, calendar: 'alex@example.com', attendees: [
      { name: 'Alex Example', email: 'alex@example.com' }, { name: 'Dana Whitfield', email: 'dana@acme.example' },
      { name: 'Priya Raman', email: 'priya@acme.example' }] } }),
  status: 'ready', ...(options.private ? { ai: { off: true } } : {}), analysis: {
    final: true, runId: 'notes', createdAt: record.createdAt, summary: 'Speaker 1 will send the deck; Remote speaker 2 owns the pilot.',
    claims: [{ id: 'c1', type: 'action_item', text: 'Speaker 1 sends the deck.', person: 'Speaker 1', evidenceSegmentIds: ['s000002'], confidence: 0.9 }],
  } });
  // The movie started 16 s into the call.
  const file = join(directory, 'capture', 'video', 'segment-1.mov');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '');
  writeFileSync(join(directory, 'video.json'), JSON.stringify({ file, startOffsetSeconds: -16, segments: [{ file, startOffsetSeconds: -16 }] }));
  return { record: findTranscriptRecord(library, 'kickoff').record, directory };
}

/** A pretend frame taker and Humain: frames are files while Humain runs, and each voice's tile says who it is. */
function fakes(names: Record<string, Array<string | null>> = { REMOTE_SPEAKER_00: ['Dana'], REMOTE_SPEAKER_01: ['Priya Raman'] }) {
  const calls: Array<{ request: any; files: boolean[]; storeDir: string }> = [];
  let scratch = '';
  let taken = 0;
  const extract: ScreenNamesOptions['extract'] = async (moments, directory) => {
    scratch = directory;
    taken += 1;
    return moments.map((moment, index) => {
      const id = `f${String(index + 1).padStart(2, '0')}`;
      writeFileSync(join(directory, `${id}.jpg`), 'jpeg');
      return { id, path: join(directory, `${id}.jpg`), moment };
    });
  };
  const seen = new Map<string, number>();
  const runner: ScreenNamesOptions['runner'] = async (action, request: any, options) => {
    expect(action).toBe('screen-speakers');
    calls.push({ request, files: request.frames.map((sent: { path: string }) => existsSync(sent.path)), storeDir: options.storeDir });
    const record = findTranscriptRecord(library, 'kickoff').record;
    const frames = request.frames.map((sent: { id: string; atSeconds: number }) => {
      const speaker = record.transcript.find((segment) => segment.start <= sent.atSeconds && sent.atSeconds <= segment.end)!.speaker!;
      const said = names[speaker] ?? [null];
      const index = seen.get(speaker) ?? 0;
      seen.set(speaker, index + 1);
      return { id: sent.id, callVisible: true, speaking: said[index % said.length] ?? null, participants: ['Dana Whitfield', 'Priya Raman', 'Alex Example'], confidence: 'high' };
    });
    return { runId: 'screen', compiledRunId: 'screen', status: 'succeeded', output: { frames }, receipt: {} };
  };
  return { calls, extract, runner, scratch: () => scratch, taken: () => taken };
}

const CONFIG = { meeting: { routes: { reconciliation: ROUTE } } };
const run = (options: Partial<ScreenNamesOptions>, fake = fakes()) =>
  nameSpeakersFromScreen(library, 'kickoff', { config: CONFIG, owner: ['Alex Example'], extract: fake.extract, runner: fake.runner, ...options });

test('names from the screen go on as suggestions, and the notes, their evidence and every line stay as they were', async () => {
  const { record: before, directory } = savedCall();
  const fake = fakes();
  const result = await run({}, fake);
  expect(result.sent).toBe(true);
  expect(result.named).toEqual([
    { speakerId: 'REMOTE_SPEAKER_00', from: 'Remote speaker 1', to: 'Dana Whitfield' },
    { speakerId: 'REMOTE_SPEAKER_01', from: 'Remote speaker 2', to: 'Priya Raman' },
  ]);
  // One request: every frame a file while it ran, you, the invite's people but you, and the notes' route.
  expect(fake.calls).toHaveLength(1);
  const [call] = fake.calls;
  expect(call!.files.every(Boolean)).toBe(true);
  expect(call!.storeDir).toBe(join(directory, '.humain'));
  expect(call!.request).toMatchObject({ action: 'screen-speakers', meetingId: 'kickoff', backend: 'claude-code',
    owner: { name: 'Alex Example' }, candidates: ['Dana Whitfield', 'Priya Raman'] });
  expect(call!.request.frames).toHaveLength(12);
  expect(Object.keys(call!.request).sort()).toEqual(['action', 'backend', 'candidates', 'frames', 'idempotencyKey', 'meetingId', 'owner']);
  // The frames are gone.
  expect(existsSync(fake.scratch())).toBe(false);

  const after = findTranscriptRecord(library, 'kickoff').record;
  expect(after.speakers).toEqual([
    { id: 'LOCAL', label: 'Microphone' },
    { id: 'REMOTE_SPEAKER_00', label: 'Dana Whitfield', suggestion: { source: 'screen', previous: 'Remote speaker 1', frames: 6, of: 6 } },
    { id: 'REMOTE_SPEAKER_01', label: 'Priya Raman', suggestion: { source: 'screen', previous: 'Remote speaker 2', frames: 6, of: 6 } },
  ]);
  // Not a word or a time changes.
  const lines = (segments: TranscriptSegment[]) => segments.map(({ id, start, end, text, speaker }) => ({ id, start, end, text, speaker }));
  expect(lines(after.transcript)).toEqual(lines(before.transcript));
  // The notes stand, their placeholders take the names, and they match the transcript as it is now.
  const artifact = loadMeetingArtifact(library, 'kickoff')!;
  expect(artifact.analysis).toMatchObject({ final: true, summary: 'Dana Whitfield will send the deck; Priya Raman owns the pilot.' });
  expect(artifact.analysis!.claims[0]).toMatchObject({ text: 'Dana Whitfield sends the deck.', person: 'Dana Whitfield' });
  expect(artifact.notesOutdated).toBeUndefined();
  expect(artifact.transcriptEvidence).toEqual(meetingEvidence(after));
  expect(existsSync(join(directory, 'history'))).toBe(false);
  expect(readFileSync(join(directory, 'transcript.txt'), 'utf8')).toContain('Dana Whitfield');
});

test('frames are deleted whatever happens, and a failed read changes nothing', async () => {
  const { record: before } = savedCall();
  const fake = fakes();
  await expect(run({ runner: async () => { throw new Error('Provider unavailable'); } }, fake)).rejects.toThrow('Provider unavailable');
  expect(fake.taken()).toBe(1);
  expect(existsSync(fake.scratch())).toBe(false);
  expect(findTranscriptRecord(library, 'kickoff').record.speakers).toEqual(before.speakers);
  await expect(run({ runner: async () => ({ runId: 'x', compiledRunId: 'x', status: 'succeeded', output: { frames: [{ id: 'f01' }] }, receipt: {} }) }, fake))
    .rejects.toThrow('is invalid');
  expect(existsSync(fake.scratch())).toBe(false);
});

test('a name you gave is never overwritten, even one given while the frames were read', async () => {
  savedCall({ speakers: [{ id: 'LOCAL', label: 'Microphone' }, { id: 'REMOTE_SPEAKER_00', label: 'Remote speaker 1' },
    { id: 'REMOTE_SPEAKER_01', label: 'Priya' }] });
  const fake = fakes({ REMOTE_SPEAKER_00: ['Dana'], REMOTE_SPEAKER_01: ['Sam Okafor'] });
  const runner: ScreenNamesOptions['runner'] = async (action, request, options) => {
    const answer = await fake.runner!(action, request, options);
    renameTranscriptSpeaker(library, 'kickoff', 'REMOTE_SPEAKER_00', 'Dana W.', { learnVoice: false });
    return answer;
  };
  const result = await run({ runner }, fake);
  // Priya was named, so her voice was never read.
  expect(new Set(fake.calls[0]!.request.frames.map((sent: { atSeconds: number }) => result.frames.find((listed) => listed.atSeconds === sent.atSeconds)!.speakerId)))
    .toEqual(new Set(['REMOTE_SPEAKER_00']));
  expect(result.named).toEqual([]);
  expect(findTranscriptRecord(library, 'kickoff').record.speakers).toEqual([
    { id: 'LOCAL', label: 'Microphone' }, { id: 'REMOTE_SPEAKER_00', label: 'Dana W.' }, { id: 'REMOTE_SPEAKER_01', label: 'Priya' },
  ]);
});

test('a private meeting never takes or sends a frame, even one made private while frames were taken', async () => {
  savedCall({ private: true });
  const fake = fakes();
  expect(await run({}, fake)).toMatchObject({ skipped: 'AI is off for this meeting', sent: false });
  expect(fake.taken()).toBe(0);
  expect(fake.calls).toHaveLength(0);

  rmSync(root, { recursive: true, force: true });
  savedCall();
  const later = fakes();
  const extract: ScreenNamesOptions['extract'] = async (moments, directory, options) => {
    const artifact = loadMeetingArtifact(library, 'kickoff')!;
    saveMeetingArtifact(library, { ...artifact, ai: { off: true } });
    return later.extract!(moments, directory, options);
  };
  expect(await run({ extract }, later)).toMatchObject({ skipped: 'AI is off for this meeting', sent: false });
  expect(later.calls).toHaveLength(0);
  expect(existsSync(later.scratch())).toBe(false);
});

test('with names from the screen off, nothing is taken or sent', async () => {
  const { record: before } = savedCall();
  const fake = fakes();
  expect(await run({ config: { ...CONFIG, speakers: { fromScreen: 'off' } } }, fake)).toMatchObject({ skipped: 'names from the screen are off' });
  expect(fake.taken()).toBe(0);
  expect(fake.calls).toHaveLength(0);
  expect(findTranscriptRecord(library, 'kickoff').record.speakers).toEqual(before.speakers);
});

test('a voice its first frames left unnamed is read again between them, and every frame votes together', async () => {
  savedCall();
  // Speaker 1's first six frames catch the call out of sight; the second read sees Dana.
  const fake = fakes({ REMOTE_SPEAKER_00: [null, null, null, null, null, null, 'Dana', 'Dana', 'Dana', 'Dana', 'Dana', 'Dana'],
    REMOTE_SPEAKER_01: ['Priya Raman'] });
  const result = await run({ dryRun: true }, fake);
  expect(fake.calls).toHaveLength(2);
  const first = new Set(fake.calls[0]!.request.frames.map((frame: { atSeconds: number }) => frame.atSeconds));
  const again = fake.calls[1]!.request.frames as Array<{ id: string; atSeconds: number }>;
  // Only the voice still unnamed is read again, at moments clear of its first ones, under ids of their own.
  expect(again.length).toBeGreaterThanOrEqual(2);
  expect(again.every((frame) => frame.id.startsWith('g') && !first.has(frame.atSeconds))).toBe(true);
  for (const frame of again) for (const earlier of first) expect(Math.abs(frame.atSeconds - (earlier as number))).toBeGreaterThanOrEqual(REREAD_SPACING_SECONDS);
  expect(result.named.map((entry) => [entry.from, entry.to])).toEqual([['Remote speaker 1', 'Dana Whitfield'], ['Remote speaker 2', 'Priya Raman']]);
  // A voice named by its first frames is not read again.
  const named = fakes();
  await run({ dryRun: true }, named);
  expect(named.calls).toHaveLength(1);
});

test('in a call with one other voice, the only other person on screen is that voice, though Meet marks nobody', () => {
  const frames = ['f1', 'f2', 'f3', 'f4'].map((id) => frame(id, 'REMOTE_SPEAKER_00'));
  const shown = (id: string, participants: string[], extra: Partial<ScreenReading> = {}): ScreenReading =>
    ({ id, callVisible: true, speaking: null, participants, confidence: 'high', ...extra });
  const owner = ['Alex Example'];
  const oneOnOne = [shown('f1', ['Dana Whitfield', 'You']), shown('f2', ['Dana Whitfield', 'Alex Example', "Dana's Fireflies Notetaker"]),
    shown('f3', ['You']), shown('f4', [], { callVisible: false })];
  expect(voteScreenNames(frames, oneOnOne, { owner })).toEqual([expect.objectContaining({ speakerId: 'REMOTE_SPEAKER_00', name: 'Dana Whitfield', alone: true })]);
  // Once is not enough.
  expect(voteScreenNames(frames, oneOnOne.slice(1), { owner })[0]!.name).toBeUndefined();
  // A frame with anyone else on screen means it is no call of two.
  expect(voteScreenNames(frames, [...oneOnOne.slice(0, 3), shown('f4', ['Dana Whitfield', 'Priya Raman'])], { owner })[0]!.name).toBeUndefined();
  // Nor when two voices are heard.
  const two = [...frames.slice(0, 2), frame('f3', 'REMOTE_SPEAKER_01'), frame('f4', 'REMOTE_SPEAKER_01')];
  expect(voteScreenNames(two, oneOnOne, { owner }).every((vote) => !vote.name)).toBe(true);
});

test('a dry run says what it would suggest and changes nothing; with no AI it only lists the frames', async () => {
  const { record: before } = savedCall();
  const fake = fakes({ REMOTE_SPEAKER_00: ['Dana', 'Dana', 'Dana', 'Priya Raman'], REMOTE_SPEAKER_01: ['Priya Raman', null, 'Dana', 'Sam'] });
  const dry = await run({ dryRun: true }, fake);
  expect(dry.named).toEqual([{ speakerId: 'REMOTE_SPEAKER_00', from: 'Remote speaker 1', to: 'Dana Whitfield' }]);
  expect(dry.voices.map((voice) => [voice.label, voice.name, voice.why])).toEqual([
    ['Remote speaker 1', 'Dana Whitfield', undefined],
    // Read twice, its frames still split.
    ['Remote speaker 2', undefined, 'Dana Whitfield in 3 of 9 frames, under two thirds'],
  ]);
  expect(findTranscriptRecord(library, 'kickoff').record.speakers).toEqual(before.speakers);
  const said = renderScreenNames([dry], { dryRun: true });
  expect(said).toContain('Speaker 1 → Dana Whitfield (read as Dana Whitfield 5, Priya Raman 1)');
  expect(said).toContain('Speaker 2 · no name, Dana Whitfield in 3 of 9 frames, under two thirds');
  expect(said).toContain('Dry run: nothing changed. 1 name would be suggested.');

  const listing = fakes();
  const listed = await run({ dryRun: true, noAi: true, config: {} }, listing);
  expect(listing.taken()).toBe(0);
  expect(listing.calls).toHaveLength(0);
  expect(listed.frames).toHaveLength(12);
  expect(listed.frames[0]).toEqual({ speakerId: 'REMOTE_SPEAKER_00', atSeconds: 25,
    movie: { file: expect.stringContaining('segment-1.mov'), atSeconds: 9 } });
  expect(renderScreenNames([listed], { dryRun: true, noAi: true })).toContain('Nothing was taken or sent.');
});

test('an engine or a meeting AI that cannot read the screen, a meeting with no video, or no AI chosen takes no frame', async () => {
  const { directory } = savedCall();
  const fake = fakes();
  expect(await run({ engine: async () => new Set(['observe', 'reconcile', 'chat']) }, fake))
    .toMatchObject({ skipped: 'this AI engine cannot read names from the screen yet' });
  expect(await run({ config: {} }, fake)).toMatchObject({ skipped: 'no AI chosen for notes' });
  // A meeting AI that cannot take a picture is not asked to read one.
  const openrouter = { meeting: { routes: { reconciliation: { backend: 'openrouter' as const, model: 'some/model' } } } };
  expect(await run({ config: openrouter }, fake)).toMatchObject({ skipped: 'openrouter cannot read the screen; Claude Code or Codex can' });
  rmSync(join(directory, 'video.json'));
  expect(await run({}, fake)).toMatchObject({ skipped: 'no video' });
  expect(fake.taken()).toBe(0);
  expect(fake.calls).toHaveLength(0);
});
