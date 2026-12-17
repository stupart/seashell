import { expect, test } from 'bun:test';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  ARRIVAL_EVIDENCE_MS,
  parseNativeSystemAudioEvent,
  PcmArrivals,
  PcmS16leChunker,
  pcmS16leToWav,
  pcmS16leSignalLevel,
  hasAudiblePcmSignal,
  normalizeQuietCaptureWav,
  startSystemAudioCapture,
  type PcmSignalLevel,
  type SystemAudioChunk,
} from '../src/live-system-audio.ts';

test('native system-audio events are strict and preserve first-buffer clock evidence', () => {
  expect(parseNativeSystemAudioEvent(JSON.stringify({
    type: 'start', sampleRate: 16000, channels: 1, bitsPerChannel: 16,
  }))).toEqual({ type: 'start', sampleRate: 16000, channels: 1, bitsPerChannel: 16 });
  expect(parseNativeSystemAudioEvent(JSON.stringify({
    type: 'first-buffer', capturedAtUnixMs: 1_786_400_000_000,
    bufferStartUnixMs: 1_786_399_999_990, sourceSampleRate: 48000,
    hostTime: '19351966390170', sampleTime: 0, bufferFrames: 480,
  }))).toEqual({
    type: 'first-buffer', capturedAtUnixMs: 1_786_400_000_000,
    bufferStartUnixMs: 1_786_399_999_990, sourceSampleRate: 48000,
    hostTime: '19351966390170', sampleTime: 0, bufferFrames: 480,
  });
  expect(parseNativeSystemAudioEvent(JSON.stringify({
    type: 'discontinuity', reason: 'capture-overrun', droppedFrames: 320, outputFrames: 640,
  }))).toEqual({
    type: 'discontinuity', reason: 'capture-overrun', droppedFrames: 320, outputFrames: 640,
  });
  // Protocol 2: who fell behind, where a resume picks up, and the answers to pause and resume.
  expect(parseNativeSystemAudioEvent(JSON.stringify({
    type: 'discontinuity', reason: 'capture-overrun', stage: 'output', droppedFrames: 1600, outputFrames: 32000,
  }))).toEqual({
    type: 'discontinuity', reason: 'capture-overrun', stage: 'output', droppedFrames: 1600, outputFrames: 32000,
  });
  expect(() => parseNativeSystemAudioEvent(JSON.stringify({
    type: 'discontinuity', reason: 'capture-overrun', stage: 'somewhere', droppedFrames: 1, outputFrames: 0,
  }))).toThrow('stage');
  expect(parseNativeSystemAudioEvent(JSON.stringify({ type: 'first-buffer', capturedAtUnixMs: 1, outputFrames: 48000 })))
    .toEqual({ type: 'first-buffer', capturedAtUnixMs: 1, outputFrames: 48000 });
  expect(parseNativeSystemAudioEvent('{"type":"paused","outputFrames":48000}')).toEqual({ type: 'paused', outputFrames: 48000 });
  expect(parseNativeSystemAudioEvent('{"type":"resumed","outputFrames":48000}')).toEqual({ type: 'resumed', outputFrames: 48000 });
  expect(() => parseNativeSystemAudioEvent('{"type":"paused"}')).toThrow('output frame');
  expect(() => parseNativeSystemAudioEvent('{bad')).toThrow('malformed JSON');
  expect(() => parseNativeSystemAudioEvent('{"type":"mystery"}')).toThrow('Unknown');
  expect(() => parseNativeSystemAudioEvent(JSON.stringify({
    type: 'first-buffer', capturedAtUnixMs: 1, sampleTime: '0',
  }))).toThrow('finite number');
});

test('short quiet speech survives ten-second silence; clicks and low noise do not', () => {
  const pcm = Buffer.alloc(320_000);
  for (let offset = 160_000; offset < 163_200; offset += 2) {
    pcm.writeInt16LE(Math.round(100 * Math.sin(offset / 8)), offset);
  }
  expect(pcmS16leSignalLevel(pcm).rmsDbfs).toBeLessThan(-55);
  expect(hasAudiblePcmSignal(pcm)).toBe(true);
  const click = Buffer.alloc(pcm.length);
  click.writeInt16LE(20000, 160000);
  expect(hasAudiblePcmSignal(click)).toBe(false);
  const noise = Buffer.alloc(pcm.length);
  for (let offset = 0; offset < noise.length; offset += 2) noise.writeInt16LE(offset % 4 ? 17 : -17, offset);
  expect(hasAudiblePcmSignal(noise)).toBe(false);
  const original = pcmS16leToWav(pcm);
  const normalized = normalizeQuietCaptureWav(original);
  expect(normalized.length).toBe(original.length);
  expect(pcmS16leSignalLevel(normalized.subarray(44)).peak).toBe(3200);
  expect(pcmS16leSignalLevel(original.subarray(44)).peak).toBe(100);
  expect(normalizeQuietCaptureWav(pcmS16leToWav(Buffer.alloc(3200))).subarray(44)).toEqual(Buffer.alloc(3200));
});

test('PCM chunking is byte-lossless and carries a monotonic sample clock', () => {
  const chunker = new PcmS16leChunker(1_000, 100);
  const first = chunker.append(Buffer.alloc(50, 1));
  expect(first).toEqual([]);
  const chunks = chunker.append(Buffer.alloc(370, 2));
  expect(chunks).toHaveLength(2);
  expect(chunks[0]).toMatchObject({ sequence: 1, startFrame: 0, endFrame: 100 });
  expect(chunks[1]).toMatchObject({ sequence: 2, startFrame: 100, endFrame: 200 });
  expect(chunks[0]!.pcm).toHaveLength(200);
  expect(chunks[0]!.pcm.subarray(0, 50)).toEqual(Buffer.alloc(50, 1));
  expect(chunks[0]!.pcm.subarray(50)).toEqual(Buffer.alloc(150, 2));
  const final = chunker.flush();
  expect(final).toMatchObject({ sequence: 3, startFrame: 200, endFrame: 210 });
  expect(final!.pcm).toHaveLength(20);
});

test('a chunker drops up to a frame at sample precision, what waits and what is still to arrive, and its count runs on', () => {
  // Each sample is its frame's number, so a chunk's samples show where in the stream they lie.
  const stream = Buffer.alloc(400);
  for (let frame = 0; frame < 200; frame++) stream.writeInt16LE(frame, frame * 2);
  const chunker = new PcmS16leChunker(1_000, 50);
  // Frames 0 to 29, and half of frame 30.
  expect(chunker.append(stream.subarray(0, 61))).toEqual([]);
  chunker.dropUntil(40);
  // The thirty waiting are gone; the rest of frame 30 and frames 31 to 39 are still to come.
  expect(chunker.bytesToDrop).toBe(19);
  expect(chunker.append(stream.subarray(61, 71))).toEqual([]);
  expect(chunker.bytesToDrop).toBe(9);
  const chunks = chunker.append(stream.subarray(71, 301));
  expect(chunker.bytesToDrop).toBe(0);
  expect(chunks.map((chunk) => [chunk.sequence, chunk.startFrame, chunk.endFrame])).toEqual([[1, 40, 90], [2, 90, 140]]);
  expect(chunks[0]!.pcm.readInt16LE(0)).toBe(40);
  expect(chunks[1]!.pcm.readInt16LE(98)).toBe(139);
  // Kept audio is never dropped after all.
  chunker.dropUntil(10);
  expect(chunker.bytesToDrop).toBe(0);
  // A flush leaves the first byte of a split sample for the rest of it: what follows is read true.
  expect(chunker.flush()).toMatchObject({ startFrame: 140, endFrame: 150 });
  const next = chunker.append(stream.subarray(301));
  expect(next.map((chunk) => [chunk.startFrame, chunk.endFrame])).toEqual([[150, 200]]);
  expect(next[0]!.pcm.readInt16LE(0)).toBe(150);
});

test('what was heard before a resume is judged by when each read arrived: never past it, and short only by the soonest read\'s delay', () => {
  const arrivals = new PcmArrivals(16_000);
  expect(arrivals.capturedBefore(10_400)).toBe(0);
  // Heard from 10 000 ms on, 16 frames a millisecond. A read 2 ms after its last sample, then one a busy loop held up 150 ms.
  arrivals.note(3_200, 10_102);
  arrivals.note(3_200, 10_350);
  // By 10 400, 6 400 frames were heard: the prompt read says 6 368, 2 ms short. The late one alone would say 4 000.
  expect(arrivals.capturedBefore(10_400)).toBe(6_368);
  // Asked after the last read, at least everything read.
  expect(arrivals.capturedBefore(10_350)).toBeGreaterThanOrEqual(3_200);
  // A read after the moment bounds it too: 8 000 frames heard by 10 500, read at 10 501.
  arrivals.note(9_600, 10_501);
  expect(arrivals.capturedBefore(10_400)).toBe(6_384);
  // Reads more than ARRIVAL_EVIDENCE_MS older than the last give way, however prompt: a device clock drifts.
  arrivals.note(3_200, 10_501 + ARRIVAL_EVIDENCE_MS + 1);
  expect(arrivals.capturedBefore(10_501 + ARRIVAL_EVIDENCE_MS + 1)).toBe(9_600);
});

test('computer audio that opens during a pause keeps and hears nothing from before the resume, though its first sound arrives after it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'seashell-computer-resume-'));
  const go = join(root, 'go');
  // As the microphone's twin in live-microphone.test.ts: in step from its first buffer, silent until told, loud before then.
  const helper = join(root, 'computer.ts');
  writeFileSync(helper, `import { existsSync, readFileSync } from 'fs';
const origin = Date.now();
process.stderr.write(JSON.stringify({ type: 'first-buffer', capturedAtUnixMs: origin, bufferStartUnixMs: origin }) + '\\n');
let sent = 0;
setInterval(() => {
  if (!existsSync(${JSON.stringify(go)})) return;
  const quietFrom = Number(readFileSync(${JSON.stringify(go)}, 'utf8'));
  const due = Math.floor((Date.now() - origin) * 16);
  if (due <= sent) return;
  const pcm = Buffer.alloc((due - sent) * 2);
  for (let frame = sent; frame < due; frame++) pcm.writeInt16LE(origin + frame / 16 < quietFrom ? 20000 : 100, (frame - sent) * 2);
  process.stdout.write(pcm);
  sent = due;
}, 20);`);
  const startedAt = Date.now();
  const chunks: SystemAudioChunk[] = [];
  const levels: PcmSignalLevel[] = [];
  const handle = startSystemAudioCapture({
    sessionStartedAtUnixMs: startedAt, helperPath: process.execPath, helperArgs: [helper], maxRestarts: 0,
    chunkMilliseconds: 100, minimumChunkMilliseconds: 20,
    onState() {}, onChunk: (chunk) => chunks.push(chunk), onLevel: (level) => levels.push(level),
  });
  try {
    handle.pause!();
    await Bun.sleep(300);
    const resumingAt = Date.now();
    handle.resume!();
    const resumedAt = Date.now();
    writeFileSync(`${go}.partial`, String(resumingAt - 50));
    renameSync(`${go}.partial`, go);
    while (chunks.length < 4 && Date.now() < resumedAt + 5_000) await Bun.sleep(20);
    // Its clock starts at the first buffer it announced: a saved moment is when it was heard.
    expect(startedAt + chunks[0]!.startSeconds * 1_000).toBeGreaterThanOrEqual(resumingAt - 50);
    expect(chunks.filter((chunk) => chunk.level.peak >= 20_000)).toEqual([]);
    expect(levels.length).toBeGreaterThan(0);
    expect(levels.filter((level) => level.peak >= 20_000)).toEqual([]);
    expect(startedAt + chunks[0]!.startSeconds * 1_000).toBeLessThanOrEqual(resumedAt + 5);
    expect(chunks.slice(1).filter((chunk, index) => chunk.startSeconds !== chunks[index]!.endSeconds)).toEqual([]);
  } finally {
    handle.stop();
    await handle.done;
    for (const chunk of chunks) await Bun.file(chunk.path).delete();
    rmSync(root, { recursive: true, force: true });
  }
});

test('PCM chunks become valid independently decodable mono WAV files', () => {
  const pcm = Buffer.alloc(32_000, 0x2a);
  const wav = pcmS16leToWav(pcm, 16_000, 1);
  expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
  expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE');
  expect(wav.subarray(36, 40).toString('ascii')).toBe('data');
  expect(wav.readUInt32LE(24)).toBe(16_000);
  expect(wav.readUInt16LE(22)).toBe(1);
  expect(wav.readUInt16LE(34)).toBe(16);
  expect(wav.readUInt32LE(40)).toBe(pcm.length);
  expect(wav.subarray(44)).toEqual(pcm);
});

test('digital silence is skipped without discarding quiet but audible speech', () => {
  const silence = Buffer.alloc(32_000);
  expect(hasAudiblePcmSignal(silence)).toBe(false);
  expect(pcmS16leSignalLevel(silence).rmsDbfs).toBe(Number.NEGATIVE_INFINITY);

  const audible = Buffer.alloc(32_000);
  for (let offset = 0; offset < audible.length; offset += 2) {
    audible.writeInt16LE(offset % 4 === 0 ? 600 : -600, offset);
  }
  expect(hasAudiblePcmSignal(audible)).toBe(true);
  expect(pcmS16leSignalLevel(audible).peak).toBe(600);
});

test.skipIf(process.platform !== 'darwin' || !Bun.file(`${import.meta.dir}/../native/bin/seashell-system-audio`).size)(
  'computer audio never holds up the device: the IO thread only copies, and nothing downstream waits for anyone', () => {
    // Synthetic packets through the real ring, conversion and stdout; no device is opened.
    const result = Bun.spawnSync([`${import.meta.dir}/../native/bin/seashell-system-audio`, '--handoff-check'], { timeout: 60_000 });
    const report = JSON.parse(result.stdout.toString());
    expect(report.failures).toEqual([]);
    expect(report.ring.seconds).toBeGreaterThanOrEqual(4);
    expect(report.ring.droppedFrames).toBe(report.ring.countedDrops);
    expect(report.stdout.nonblocking).toBe(true);
    expect(report.pipeline.streamFrames).toBe(report.pipeline.expectedFrames);
    expect(result.exitCode).toBe(0);
  }, 90_000);
