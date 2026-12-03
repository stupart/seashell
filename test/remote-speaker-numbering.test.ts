import { expect, test } from 'bun:test';
import { numberRemoteSpeakers, numberSpeakers } from '../src/speaker-labeling.ts';
import type { TranscriptSegment } from '../src/transcript-types.ts';

const line = (speaker: string, start: number, seconds: number, text = 'Made-up words.'): TranscriptSegment =>
  ({ start, end: start + seconds, speaker, text });
const labels = (transcript: TranscriptSegment[]) =>
  numberRemoteSpeakers(transcript).speakers.map(({ id, label }) => `${id}=${label}`);

test('remote voices are numbered 1, 2, 3 in the order they first speak; the unknown speaker takes no number', () => {
  expect(labels([
    line('LOCAL', 0, 5),
    line('REMOTE_SPEAKER_01', 6, 20),
    line('REMOTE_UNKNOWN', 27, 4),
    line('REMOTE_SPEAKER_00', 32, 30),
    line('MEET_aaaaaaaaaaaaaaaaaaaa', 63, 5),
    line('REMOTE_SPEAKER_02', 70, 12),
    line('SYSTEM', 83, 2),
  ])).toEqual([
    'REMOTE_SPEAKER_01=Remote speaker 1',
    'REMOTE_UNKNOWN=Unknown remote speaker',
    'REMOTE_SPEAKER_00=Remote speaker 2',
    'REMOTE_SPEAKER_02=Remote speaker 3',
  ]);
});

test('first speech is by time, even in a transcript out of order', () => {
  expect(labels([line('REMOTE_SPEAKER_00', 40, 20), line('REMOTE_SPEAKER_01', 10, 20)]))
    .toEqual(['REMOTE_SPEAKER_01=Remote speaker 1', 'REMOTE_SPEAKER_00=Remote speaker 2']);
});

test('a stray voice beside real ones keeps its words and loses only who said them', () => {
  const transcript = [
    line('REMOTE_SPEAKER_00', 0, 40),
    line('REMOTE_SPEAKER_01', 41, 0.4, 'Mm-hm.'),
    line('REMOTE_SPEAKER_02', 42, 30),
  ];
  const numbered = numberRemoteSpeakers(transcript);
  expect(numbered.folded).toEqual(new Set(['REMOTE_SPEAKER_01']));
  expect(numbered.transcript[1]).toEqual({ start: 41, end: 41.4, speaker: 'REMOTE_UNKNOWN', text: 'Mm-hm.' });
  expect(numbered.speakers.map(({ id, label }) => `${id}=${label}`)).toEqual([
    'REMOTE_SPEAKER_00=Remote speaker 1',
    'REMOTE_UNKNOWN=Unknown remote speaker',
    'REMOTE_SPEAKER_02=Remote speaker 2',
  ]);
  // The transcript it was given is not changed.
  expect(transcript[1]!.speaker).toBe('REMOTE_SPEAKER_01');
});

test.each([
  ['one line under 3 s', true, [line('REMOTE_X', 50, 2.9)]],
  ['two lines under 3 s together', true, [line('REMOTE_X', 50, 1.2), line('REMOTE_X', 60, 1.2)]],
  ['one line of 3 s', false, [line('REMOTE_X', 50, 3)]],
  ['three short lines', false, [line('REMOTE_X', 50, 0.5), line('REMOTE_X', 60, 0.5), line('REMOTE_X', 70, 0.5)]],
  ['a line of 4 s', false, [line('REMOTE_X', 50, 4)]],
] as const)('a voice with %s is a stray: %p', (_kind, folded, stray) => {
  const numbered = numberRemoteSpeakers([line('REMOTE_SPEAKER_00', 0, 40), ...stray]);
  expect(numbered.folded.has('REMOTE_X')).toBe(folded);
  expect(numbered.transcript.filter((segment) => segment.speaker === 'REMOTE_X').length).toBe(folded ? 0 : stray.length);
  expect(numbered.speakers.some((speaker) => speaker.id === 'REMOTE_UNKNOWN')).toBe(folded);
});

test("a call's only voices are never strays, however little they said", () => {
  expect(numberRemoteSpeakers([line('REMOTE_SPEAKER_00', 0, 1)]).folded.size).toBe(0);
  const numbered = numberRemoteSpeakers([line('REMOTE_SPEAKER_00', 0, 1), line('REMOTE_SPEAKER_01', 2, 1), line('REMOTE_UNKNOWN', 4, 20)]);
  expect(numbered.folded.size).toBe(0);
  expect(numbered.speakers.map(({ label }) => label)).toEqual(['Remote speaker 1', 'Remote speaker 2', 'Unknown remote speaker']);
});

test('an imported file numbers its voices by first speech, and a voice with no words takes no number', () => {
  const speakers = [
    { id: 'SPEAKER_00', label: 'SPEAKER_00' },
    { id: 'SPEAKER_01', label: 'SPEAKER_01' },
    { id: 'SPEAKER_02', label: 'SPEAKER_02' },
    { id: 'SPEAKER_03', label: 'Host' },
  ];
  // SPEAKER_01's turns all fell between words.
  expect(numberSpeakers(speakers, [
    line('SPEAKER_02', 3, 4),
    line('LOCAL', 8, 2),
    line('SPEAKER_00', 11, 5),
    line('SPEAKER_03', 17, 2),
    line('SPEAKER_02', 20, 3),
  ])).toEqual([
    { id: 'SPEAKER_02', label: 'Speaker 1' },
    { id: 'SPEAKER_00', label: 'Speaker 2' },
    { id: 'SPEAKER_03', label: 'Host' },
  ]);
});
