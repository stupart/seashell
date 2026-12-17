import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { HeavyWorkGate } from '../src/heavy-work.ts';
import { createMeetingArtifact, saveMeetingArtifact } from '../src/meeting-artifact.ts';
import { extractScreenFrames, nameSpeakersFromScreen, type ScreenMoment, type ScreenNamesOptions } from '../src/screen-speakers.ts';
import { findTranscriptRecord, saveTranscriptRecord } from '../src/transcript-library.ts';
import { createTranscriptRecord } from '../src/transcript-record.ts';

// Frames from a movie ffmpeg makes here, of its own test pattern: no real call is ever read.
const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
const scratch = () => {
  const directory = mkdtempSync(join(tmpdir(), 'seashell-screen-media-'));
  directories.push(directory);
  return directory;
};

const hasFfmpeg = Boolean(Bun.which('ffmpeg') && Bun.which('ffprobe'));
if (!hasFfmpeg && process.env.SEASHELL_REQUIRE_MEDIA_TESTS === '1') {
  throw new Error('Screen frame tests require ffmpeg and ffprobe on PATH');
}

/** A movie of ffmpeg's test pattern, 2 frames a second, as the recorder films calls. */
function patternMovie(path: string, size: string, seconds: number): string {
  const made = spawnSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc=size=${size}:rate=2:duration=${seconds}`, '-c:v', 'mpeg4', '-pix_fmt', 'yuv420p', path], { encoding: 'utf8' });
  expect(made.status).toBe(0);
  return path;
}

function dimensions(path: string): string {
  return spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', path],
    { encoding: 'utf8' }).stdout.trim();
}

const moment = (file: string, at: number): ScreenMoment => ({ speakerId: 'REMOTE_SPEAKER_00', atSeconds: at + 16, movie: { file, atSeconds: at }, stretchSeconds: 20 });

test.skipIf(!hasFfmpeg)('frames are JPEGs at the movie time asked for, no wider than 1600 px', async () => {
  const directory = scratch();
  const wide = patternMovie(join(directory, 'wide call.mov'), '2000x1000', 6);
  const small = patternMovie(join(directory, 'small.mov'), '640x360', 6);
  const out = join(directory, 'frames');
  mkdirSync(out);
  const frames = await extractScreenFrames([moment(wide, 1), moment(wide, 3.5), moment(small, 2)], out);
  expect(frames.map((frame) => frame.id)).toEqual(['f01', 'f02', 'f03']);
  for (const frame of frames) expect(readFileSync(frame.path).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
  expect(dimensions(frames[0]!.path)).toBe('1600,800');
  expect(dimensions(frames[2]!.path)).toBe('640,360');
  // Two times in one movie are two different pictures.
  expect(readFileSync(frames[0]!.path).equals(readFileSync(frames[1]!.path))).toBe(false);
}, 30_000);

test.skipIf(!hasFfmpeg)('a moment past the movie is left out, and none at all is an error', async () => {
  const directory = scratch();
  const movie = patternMovie(join(directory, 'call.mov'), '320x240', 3);
  const frames = await extractScreenFrames([moment(movie, 1), moment(movie, 30)], directory);
  expect(frames.map((frame) => [frame.id, frame.moment.movie.atSeconds])).toEqual([['f01', 1]]);
  await expect(extractScreenFrames([moment(movie, 30)], directory)).rejects.toThrow();
  await expect(extractScreenFrames([moment(join(directory, 'missing.mov'), 1)], directory)).rejects.toThrow('ffmpeg failed');
}, 30_000);

test.skipIf(!hasFfmpeg)('no frame is taken while the gate is held for a call', async () => {
  const directory = scratch();
  const movie = patternMovie(join(directory, 'call.mov'), '320x240', 3);
  const gate = new HeavyWorkGate();
  gate.hold();
  let done = false;
  const taking = extractScreenFrames([moment(movie, 1)], directory, { gate }).then((frames) => { done = true; return frames; });
  await Bun.sleep(400);
  expect(done).toBe(false);
  expect(existsSync(join(directory, 'f01.jpg'))).toBe(false);
  gate.release();
  expect(await taking).toHaveLength(1);
}, 30_000);

test.skipIf(!hasFfmpeg)('a saved meeting with video sends real frames, then deletes them', async () => {
  const home = scratch();
  const library = join(home, 'Transcripts');
  const lines = Array.from({ length: 6 }, (_, index) => ({ start: index * 22, end: index * 22 + 20,
    speaker: index % 2 ? 'REMOTE_SPEAKER_00' : 'LOCAL', text: `Made-up line ${index + 1}.` }));
  const record = createTranscriptRecord({ transcript: lines, speakers: [{ id: 'LOCAL', label: 'Microphone' }, { id: 'REMOTE_SPEAKER_00', label: 'Remote speaker 1' }] },
    { id: 'pattern-call', title: 'Pattern call', now: new Date('2026-12-01T15:00:00Z') });
  const { directory } = saveTranscriptRecord(library, record);
  saveMeetingArtifact(library, createMeetingArtifact(record));
  // The movie started 2 s into the call.
  const file = patternMovie(join(directory, 'call.mov'), '1280x720', 140);
  writeFileSync(join(directory, 'video.json'), JSON.stringify({ file, startOffsetSeconds: -2, segments: [{ file, startOffsetSeconds: -2 }] }));
  const sent: Array<{ path: string; jpeg: boolean }> = [];
  const runner: ScreenNamesOptions['runner'] = async (_action, request: any) => {
    for (const frame of request.frames) sent.push({ path: frame.path, jpeg: readFileSync(frame.path).subarray(0, 2).equals(Buffer.from([0xff, 0xd8])) });
    return { runId: 'r', compiledRunId: 'r', status: 'succeeded', receipt: {},
      output: { frames: request.frames.map((frame: { id: string }) => ({ id: frame.id, callVisible: true, speaking: 'Dana Whitfield', participants: [], confidence: 'high' })) } };
  };
  const result = await nameSpeakersFromScreen(library, 'pattern-call', { config: { meeting: { routes: { reconciliation: { backend: 'claude-code', model: 'sonnet' } } } },
    owner: ['Alex Example'], runner, gate: new HeavyWorkGate() });
  expect(sent.length).toBe(3);
  expect(sent.every((frame) => frame.jpeg)).toBe(true);
  for (const frame of sent) expect(existsSync(frame.path)).toBe(false);
  expect(result.named).toEqual([{ speakerId: 'REMOTE_SPEAKER_00', from: 'Remote speaker 1', to: 'Dana Whitfield' }]);
  expect(findTranscriptRecord(library, 'pattern-call').record.speakers[1]).toMatchObject({ label: 'Dana Whitfield', suggestion: { source: 'screen', frames: 3, of: 3 } });
}, 60_000);
