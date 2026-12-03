import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { assembleCaptureTrack } from '../src/capture-finalizer.ts';
import { CaptureSessionStore } from '../src/capture-session.ts';
import { normalizeQuietCaptureWav, pcmS16leSignalLevel, pcmS16leToWav, quietAudioGain } from '../src/live-system-audio.ts';
import { MicrophoneGain, ROOM_CEILING_DBFS } from '../src/microphone-gain.ts';
import { dropPhantomUnits, readMonoPcm, type SpeechRegion } from '../src/speech-gate.ts';
import { packSpeech } from '../src/speech-packing.ts';

// The final pass on a quiet microphone, recorded as sent (before the recorder raised it) and raised.
// Made-up audio only: room noise, and a "voice" of noise in syllables where speech is.

const RATE = 16_000;
const directories: string[] = [];
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }); });
const directory = () => { const path = mkdtempSync(join(tmpdir(), 'seashell-raised-final-')); directories.push(path); return path; };
const dbfs = (rms: number) => 20 * Math.log10(rms / 32_768);

/** Speech at 5-10 s, 25-30 s and 45-50 s of a minute. */
const SPOKEN: readonly SpeechRegion[] = [{ start: 5, end: 10 }, { start: 25, end: 30 }, { start: 45, end: 50 }];

function microphone(voicePeak: number, roomRms: number): Int16Array {
  let state = 17;
  const noise = () => {
    const uniform = () => { state = (state * 1_103_515_245 + 12_345) % 2 ** 31; return state / 2 ** 31; };
    return (uniform() + uniform() - 1) * Math.sqrt(6);
  };
  const samples = new Int16Array(60 * RATE);
  for (let index = 0; index < samples.length; index++) {
    const at = index / RATE;
    const talking = SPOKEN.some((region) => at >= region.start && at < region.end);
    const syllable = talking ? Math.sin(Math.PI * ((at * 4) % 1)) ** 2 : 0;
    samples[index] = Math.round(syllable * noise() * voicePeak / 2.45 + noise() * roomRms);
  }
  return samples;
}

/** The track the final pass transcribes: saved in 10 s chunks, as sent or raised, then assembled with its quiet boost. */
function finalTrack(samples: Int16Array, raised: boolean): Int16Array {
  const root = directory();
  const store = new CaptureSessionStore({ libraryDir: root, sessionId: raised ? 'raised' : 'as-sent', startedAtUnixMs: 1 });
  const gain = new MicrophoneGain();
  for (let index = 0; index < 6; index++) {
    const sent = Buffer.from(samples.buffer, index * 10 * RATE * 2, 10 * RATE * 2);
    const chunk = raised ? gain.raise(sent) : { pcm: sent, gainDb: 0 };
    const source = join(root, `${index}.wav`);
    writeFileSync(source, pcmS16leToWav(chunk.pcm));
    store.commitChunk({ sourcePath: source, trackId: 'microphone', startSeconds: index * 10, endSeconds: index * 10 + 10,
      audible: true, ...(chunk.gainDb > 0 ? { gainDb: chunk.gainDb } : {}) });
  }
  const track = assembleCaptureTrack(store.manifestPath, store.manifest, 'microphone', join(root, 'track.wav'), { normalizeQuiet: true })!;
  return readMonoPcm(readFileSync(track))!;
}

const roomDbfs = (track: Int16Array) => dbfs(pcmS16leSignalLevel(new Uint8Array(track.buffer, 15 * RATE * 2, RATE * 2)).rms);

for (const [name, voicePeak, roomRms] of [
  ['a built-in microphone in a call (voice peaks 250, room -82 dBFS)', 250, 2.6],
  ['a noisier raw room with a soft voice, the recorder\'s gain held down by the room (voice 200, room -70 dBFS)', 200, 10],
] as const) {
  test(`final pass, ${name}: raised audio is never louder than the quiet boost made it, phantoms are still gated, and silence still packs`, async () => {
    const samples = microphone(voicePeak, roomRms);
    const before = finalTrack(samples, false), after = finalTrack(samples, true);
    // The room the phantom check judges: no louder than the quiet boost always made it, and under the line the check calls quiet.
    expect(roomDbfs(after)).toBeLessThanOrEqual(roomDbfs(before) + 0.5);
    expect(roomDbfs(after)).toBeLessThan(-38);
    if (roomRms < 5) expect(roomDbfs(after)).toBeLessThanOrEqual(ROOM_CEILING_DBFS);

    // Whisper's "Thank you" over the room, and real words: one Silero found, one it missed.
    const units = [
      { start: 15.2, end: 15.9, text: 'Thank you.' }, { start: 35.1, end: 35.6, text: 'Okay.' },
      { start: 6.1, end: 6.6, text: 'Monday' }, { start: 46.2, end: 46.7, text: 'Tuesday' },
    ];
    const found = SPOKEN.slice(0, 2);
    for (const track of [before, after]) {
      const path = join(directory(), 'track.wav');
      writeFileSync(path, pcmS16leToWav(new Uint8Array(track.buffer)));
      const kept = await dropPhantomUnits(units, path, async () => found);
      expect(kept.map((unit) => unit.text)).toEqual(['Monday', 'Tuesday']);
      // Silence packs as before: the three spoken stretches and their padding, a third of the track.
      const packing = packSpeech(path, SPOKEN, join(directory(), 'packed.wav'))!;
      expect(packing.spans.map((span) => span.duration)).toEqual([5.8, 5.8, 5.8]);
    }
  }, 30_000);
}

test('the quiet boost adds only what the recorder left of its 32×, live and final', () => {
  expect(quietAudioGain(100)).toBe(32);
  expect(quietAudioGain(100, 20)).toBeCloseTo(3.2, 1);
  expect(quietAudioGain(3_000, 30)).toBeCloseTo(1, 1);
  expect(quietAudioGain(3_000, 40)).toBe(1);
  expect(quietAudioGain(5_000, 0)).toBe(1);
  // A live chunk raised by 30 dB, its voice peaking at 2,000, is not boosted again to -12 dBFS.
  const pcm = Buffer.alloc(32_000);
  for (let offset = 0; offset < pcm.length; offset += 2) pcm.writeInt16LE(Math.round(2_000 * Math.sin(offset / 20)), offset);
  const wav = pcmS16leToWav(pcm);
  expect(pcmS16leSignalLevel(normalizeQuietCaptureWav(wav).subarray(44)).peak).toBeGreaterThan(8_000);
  expect(pcmS16leSignalLevel(normalizeQuietCaptureWav(wav, 30).subarray(44)).peak).toBeLessThan(2_050);
});
