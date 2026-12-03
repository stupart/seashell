import { expect, test } from 'bun:test';
import { captureCoverage, FAINT_WINDOW_MS, type CoverageChunk } from '../src/capture-health.ts';
import { hasAudiblePcmSignal, pcmS16leSignalLevel } from '../src/live-system-audio.ts';
import { CEILING, MAX_GAIN_DB, MicrophoneGain, ROOM_CEILING_DBFS, VOICE_PEAK } from '../src/microphone-gain.ts';

// Made-up audio only. 16 kHz mono, as the microphone recorder sends it.
const RATE = 16_000;
const CHUNK_SECONDS = 10;
const dbfs = (rms: number) => 20 * Math.log10(rms / 32_768);

function noise(seed: number) {
  let state = seed;
  const uniform = () => { state = (state * 1_103_515_245 + 12_345) % 2 ** 31; return state / 2 ** 31; };
  // Triangular, unit deviation.
  return () => (uniform() + uniform() - 1) * Math.sqrt(6);
}

/**
 * A Mac's built-in microphone in a call, as Seashell records it: three raw capsules
 * averaged to mono. Each hears the same voice and its own room noise. The voice is
 * noise in syllables, four a second, its loudest samples a few hundred; the room,
 * after averaging, about -82 dBFS.
 */
function capsules(seconds: number, options: { voicePeak?: number; roomRms?: number; talking?: (second: number) => boolean; seed?: number } = {}): Buffer {
  const { voicePeak = 250, roomRms = 2.6, talking = () => true, seed = 11 } = options;
  const voice = noise(seed), room = [noise(seed + 1), noise(seed + 2), noise(seed + 3)];
  const samples = new Int16Array(seconds * RATE);
  for (let index = 0; index < samples.length; index++) {
    const second = index / RATE;
    const syllable = talking(second) ? Math.sin(Math.PI * ((second * 4) % 1)) ** 2 : 0;
    const spoken = syllable * voice() * voicePeak / 2.45;
    // Uncorrelated noise averaged over three capsules falls by √3; each capsule carries that much more.
    let sum = 0;
    for (const capsule of room) sum += spoken + capsule() * roomRms * Math.sqrt(3);
    samples[index] = Math.max(-32_768, Math.min(32_767, Math.round(sum / 3)));
  }
  return Buffer.from(samples.buffer);
}

/** Chunks as the recorder publishes them. */
function chunks(pcm: Buffer, seconds = CHUNK_SECONDS): Buffer[] {
  const bytes = seconds * RATE * 2;
  return Array.from({ length: Math.ceil(pcm.length / bytes) }, (_, index) => pcm.subarray(index * bytes, (index + 1) * bytes));
}

const second = (pcm: Buffer, at: number) => pcm.subarray(at * RATE * 2, (at + 1) * RATE * 2);
const gainAt = (raised: Buffer, sent: Buffer) => {
  const raisedLevel = pcmS16leSignalLevel(raised), sentLevel = pcmS16leSignalLevel(sent);
  return 20 * Math.log10(raisedLevel.rms / sentLevel.rms);
};

test('a built-in microphone in a call is raised to a voice\'s level, from its first word, with its room under the ceiling', () => {
  // Five seconds of talking, five of listening, over and over.
  const sent = capsules(60, { talking: (at) => at % 10 < 5 });
  const gain = new MicrophoneGain();
  const raised = chunks(sent).map((chunk) => ({ sent: chunk, ...gain.raise(chunk) }));
  for (const chunk of raised) {
    expect(chunk.gainDb).toBe(MAX_GAIN_DB);
    // What made it borderline: the voice alone can pass the audible check, the room never does.
    expect(hasAudiblePcmSignal(second(chunk.sent, 7))).toBe(false);
    // Raised, the room is heard as a working microphone's is, and stays under the ceiling.
    expect(hasAudiblePcmSignal(second(chunk.pcm, 7))).toBe(true);
    expect(dbfs(pcmS16leSignalLevel(second(chunk.pcm, 7)).rms)).toBeLessThanOrEqual(ROOM_CEILING_DBFS);
    expect(dbfs(pcmS16leSignalLevel(second(chunk.pcm, 7)).rms)).toBeGreaterThan(ROOM_CEILING_DBFS - 4);
    // The voice lands near -12 dBFS, the level the final pass aims quiet audio at, and nothing near clipping.
    const voice = pcmS16leSignalLevel(chunk.pcm.subarray(0, 5 * RATE * 2)).peak;
    expect(voice).toBeGreaterThan(VOICE_PEAK / 2);
    expect(voice).toBeLessThanOrEqual(CEILING);
  }
  // The first chunk was weighed whole: its very first second is already raised in full.
  expect(gainAt(second(raised[0]!.pcm, 0), second(sent, 0))).toBeCloseTo(MAX_GAIN_DB, 0);
  // Gain only rides on the voice when the voice asks: a loud talker is raised less.
  const loud = new MicrophoneGain().raise(capsules(CHUNK_SECONDS, { voicePeak: 2_000, seed: 3 }));
  expect(loud.gainDb).toBeGreaterThan(10);
  expect(loud.gainDb).toBeLessThan(MAX_GAIN_DB - 6);
});

test('raising is exact scaling: each sample times the gain, rounded; and a microphone that needs none is passed on untouched', () => {
  const gain = new MicrophoneGain();
  const [first, next] = chunks(capsules(20, { talking: (at) => at % 10 < 5, seed: 5 }));
  gain.raise(first!);
  const raised = gain.raise(next!);
  const factor = 10 ** (MAX_GAIN_DB / 20);
  for (let index = 0; index < next!.length; index += 2) {
    expect(raised.pcm.readInt16LE(index)).toBe(Math.round(next!.readInt16LE(index) * factor));
  }
  // A headset's processed microphone: a voice near full scale, a room at -60 dBFS.
  const headset = new MicrophoneGain();
  for (const chunk of chunks(capsules(30, { voicePeak: 20_000, roomRms: 33, seed: 9 }))) {
    const result = headset.raise(chunk);
    expect(result.gainDb).toBe(0);
    expect(result.pcm).toBe(chunk);
  }
});

test('the gain holds through listening: the room never swells between words, on a quiet microphone or a loud one', () => {
  // One minute of talking, then three of listening.
  for (const [voicePeak, roomRms, expected] of [[250, 2.6, MAX_GAIN_DB], [20_000, 6, 0]] as const) {
    const sent = capsules(240, { voicePeak, roomRms, talking: (at) => at < 60, seed: 21 });
    const gain = new MicrophoneGain();
    const raised = Buffer.concat(chunks(sent).map((chunk) => gain.raise(chunk).pcm));
    const room: number[] = [];
    for (let at = 62; at < 240; at++) room.push(gainAt(second(raised, at), second(sent, at)));
    expect(Math.max(...room) - Math.min(...room)).toBeLessThan(0.5);
    expect(room[room.length - 1]!).toBeCloseTo(expected, 0);
  }
}, 60_000);

test('nothing clips: a knock in quiet speech dips under the ceiling and recovers, and a sample already at full scale is left as it was', () => {
  const sent = capsules(20, { talking: (at) => at % 10 < 5, seed: 31 });
  // A knock on the desk at 12.5 s: 30 ms, far louder than the voice.
  for (let index = 0; index < 480; index++) sent.writeInt16LE(index % 2 ? -6_000 : 6_000, (12.5 * RATE + index) * 2);
  // And one sample at full scale at 15 s.
  sent.writeInt16LE(32_767, 15 * RATE * 2);
  const gain = new MicrophoneGain();
  const raised = Buffer.concat(chunks(sent).map((chunk) => gain.raise(chunk).pcm));
  let loudest = 0;
  for (let index = 0; index < raised.length; index += 2) {
    if (index !== 15 * RATE * 2) loudest = Math.max(loudest, Math.abs(raised.readInt16LE(index)));
  }
  expect(loudest).toBeLessThanOrEqual(CEILING);
  expect(raised.readInt16LE(15 * RATE * 2)).toBe(32_767);
  // The knock is 34 dB under full scale: it keeps only what fits under the ceiling...
  expect(Math.abs(raised.readInt16LE(12.5 * RATE * 2))).toBeGreaterThan(CEILING * 0.9);
  // ...and a second later the voice is raised in full again.
  expect(gainAt(second(raised, 14), second(sent, 14))).toBeCloseTo(MAX_GAIN_DB, 0);
});

test('what the health rules call silent or faint is never raised, so a dead microphone never looks alive', () => {
  const gain = new MicrophoneGain();
  // Digital silence with a flicker of ±2, then a floor that never passes 8: neither is ever heard clearly.
  const flicker = noise(41), floor = noise(43);
  const silent = Buffer.alloc(60 * RATE * 2), faint = Buffer.alloc(60 * RATE * 2);
  for (let index = 0; index < 60 * RATE; index++) {
    silent.writeInt16LE(Math.max(-2, Math.min(2, Math.round(flicker()))), index * 2);
    faint.writeInt16LE(Math.max(-8, Math.min(8, Math.round(floor() * 3))), index * 2);
  }
  for (const chunk of [...chunks(silent), ...chunks(faint)]) {
    const result = gain.raise(chunk);
    expect(result.gainDb).toBe(0);
    expect(result.pcm).toBe(chunk);
    expect(hasAudiblePcmSignal(result.pcm)).toBe(false);
  }
  // Heard clearly, it is raised; faint for FAINT_WINDOW_MS after, it goes back to as it was sent.
  expect(gain.raise(capsules(CHUNK_SECONDS)).gainDb).toBe(MAX_GAIN_DB);
  const faintChunks = chunks(Buffer.concat(Array.from({ length: Math.ceil(FAINT_WINDOW_MS / 60_000) + 1 }, () => faint)));
  const after = faintChunks.map((chunk) => gain.raise(chunk).gainDb);
  expect(after.at(-1)).toBe(0);
  // Until then, it held.
  expect(after.slice(0, FAINT_WINDOW_MS / (CHUNK_SECONDS * 1_000) - 1).every((gainDb) => gainDb === MAX_GAIN_DB)).toBe(true);
});

test('a meeting\'s coverage counts a quiet built-in microphone as your side once raised', () => {
  // Five minutes: you speak a fifth of the time, the others the rest.
  const sent = capsules(300, { talking: (at) => at % 50 < 10, seed: 51 });
  const gain = new MicrophoneGain();
  const yours: CoverageChunk[] = chunks(sent).map((chunk, index) => ({
    trackId: 'microphone', audible: hasAudiblePcmSignal(gain.raise(chunk).pcm),
    startMs: index * CHUNK_SECONDS * 1_000, endMs: (index + 1) * CHUNK_SECONDS * 1_000,
  }));
  const theirs: CoverageChunk[] = yours.map((chunk) => ({ ...chunk, trackId: 'system-audio', audible: true }));
  const coverage = captureCoverage([...yours, ...theirs]);
  expect(coverage.yourSideMissing).toBe(false);
  expect(coverage.yourSideAudibleShare).toBeGreaterThanOrEqual(0.9);
}, 60_000);
