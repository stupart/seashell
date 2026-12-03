#!/usr/bin/env bun
/**
 * Replays a saved meeting's microphone through the recorder's gain stage
 * (src/microphone-gain.ts): as it was sent, against as the recorder would now
 * save it. Prints numbers only, never a word of the meeting.
 *
 *   nice -n 15 bun scripts/replay-mic-gain.ts <meeting folder or its capture folder> [--whisper]
 *
 * Safe on a real library: it reads the capture's manifest and microphone
 * chunks and writes nothing beside them. Everything it makes goes in one
 * temporary folder, deleted at the end, or on Ctrl-C. It will not start while
 * the background recorder is recording a call, and if one starts meanwhile,
 * its speech detection and Whisper stop where they stand until the call ends.
 *
 * --whisper also runs the final pass's Whisper on the microphone track, both
 * ways, at background priority: minutes on a busy Mac. Without it, only speech
 * detection runs (seconds). With it, each pass also counts its final words
 * (after the phantom check) that no speech region of its own touches, padded by
 * OUTSIDE_SPEECH_PAD_SECONDS, and how many of those are words Whisper is known
 * to invent over silence (PHANTOM_WORDS): recovered speech, or phantoms let through.
 *
 * Tools: this checkout's whisper.cpp and models when built, else the installed
 * Seashell's (Homebrew). --speech-tool, --speech-model, --whisper-cli and
 * --whisper-model choose others.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordingStatePath } from '../src/background-watch-status.ts';
import { assembleCaptureTrack } from '../src/capture-finalizer.ts';
import { captureCoverage, type CoverageChunk } from '../src/capture-health.ts';
import { CaptureSessionStore, loadCaptureSession, readVerifiedCaptureChunk } from '../src/capture-session.ts';
import { heavyWork } from '../src/heavy-work.ts';
import { hasAudiblePcmSignal, pcmS16leToWav } from '../src/live-system-audio.ts';
import { MicrophoneGain } from '../src/microphone-gain.ts';
import { DEFAULT_VAD_MODEL_FILENAME, DEFAULT_WHISPER_MODEL_FILENAME } from '../src/model-config.ts';
import { beginManagedProcessSession, trackTempDirectory } from '../src/process-lifecycle.ts';
import { detectSpeechRegions, readMonoPcm, type SpeechRegion } from '../src/speech-gate.ts';
import { planSpeechPacking } from '../src/speech-packing.ts';
import { coalesceTranscriptSegments } from '../src/transcript-renderer.ts';
import { transcribeWithTimestamps } from '../src/whisper-timestamps.ts';

const RATE = 16_000;
/** A word this close to a speech region counts as inside it. */
const OUTSIDE_SPEECH_PAD_SECONDS = 0.3;
/** What Whisper invents over silence and quiet noise, word by word ("Thank you.", "Thanks for watching!", "Okay.", "Bye."). */
const PHANTOM_WORDS = new Set(['thank', 'thanks', 'you', 'okay', 'ok', 'bye', 'goodbye', 'for', 'watching', 'so', 'oh', 'yeah',
  'um', 'uh', 'hmm', 'mm']);
const args = process.argv.slice(2);
const flag = (name: string) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const target = args.find((arg, index) => !arg.startsWith('--') && !args[index - 1]?.match(/^--(speech|whisper)-/u));
if (!target) {
  console.error('Usage: nice -n 15 bun scripts/replay-mic-gain.ts <meeting folder or its capture folder> [--whisper]');
  process.exit(2);
}

/** This checkout's build, else the installed Seashell's. */
const here = join(dirname(fileURLToPath(import.meta.url)), '..');
const installed = '/opt/homebrew/opt/seashell/libexec';
const tool = (given: string | undefined, ...relative: string[][]) =>
  given ?? relative.flatMap((parts) => [join(here, ...parts), join(installed, ...parts)]).find((path) => existsSync(path));
const speechTool = tool(flag('--speech-tool'), ['whisper.cpp', 'build', 'bin', 'whisper-vad-speech-segments']);
const speechModel = tool(flag('--speech-model'), ['whisper.cpp', 'models', DEFAULT_VAD_MODEL_FILENAME]);
const whisperCli = tool(flag('--whisper-cli'), ['whisper.cpp', 'build', 'bin', 'whisper-cli']);
const whisperModel = tool(flag('--whisper-model'), ['models', DEFAULT_WHISPER_MODEL_FILENAME]);

/** The recorder's phase: never compete with a call it records. */
const recording = () => {
  try { return JSON.parse(readFileSync(recordingStatePath(), 'utf8')).phase === 'recording'; } catch { return false; }
};
if (recording()) {
  console.error('The background recorder is recording a call. Run this once the call has ended.');
  process.exit(3);
}

const folder = resolve(target);
const manifestPath = [join(folder, 'manifest.json'), join(folder, 'capture', 'manifest.json')].find((path) => existsSync(path));
if (!manifestPath) {
  console.error(`No capture manifest in ${folder} or ${join(folder, 'capture')}.`);
  process.exit(2);
}
const manifest = loadCaptureSession(manifestPath);
if (manifest.status === 'recording') {
  console.error('This capture is still recording.');
  process.exit(3);
}
const microphone = manifest.chunks.filter((chunk) => chunk.trackId === 'microphone')
  .toSorted((left, right) => left.startMs - right.startMs || left.sequence - right.sequence);
if (!microphone.length) {
  console.error('This capture has no microphone track.');
  process.exit(2);
}
if (microphone.some((chunk) => chunk.gainDb !== undefined)) {
  console.error('This capture was saved already raised by the recorder: there is nothing as sent to replay.');
  process.exit(2);
}

const scratch = mkdtempSync(join(tmpdir(), 'seashell-replay-mic-gain-'));
const endSession = beginManagedProcessSession();
const untrack = trackTempDirectory(scratch);
// A call that starts meanwhile: speech detection and Whisper stop where they stand until it ends (heavy-work.ts).
const callWatch = setInterval(() => { if (recording()) heavyWork.hold(); else heavyWork.release(); }, 2_000);

const dbfs = (rms: number) => rms > 0 ? Math.round(20 * Math.log10(rms / 32_768) * 10) / 10 : null;
const percentile = (values: readonly number[], fraction: number) => {
  const sorted = values.toSorted((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))] ?? 0;
};
const rmsOf = (samples: Int16Array, start = 0, end = samples.length) => {
  let squares = 0;
  for (let index = start; index < end; index++) squares += samples[index]! * samples[index]!;
  return end > start ? Math.sqrt(squares / (end - start)) : 0;
};
const seconds = (chunks: readonly CoverageChunk[]) =>
  Math.round(chunks.reduce((total, chunk) => total + (chunk.audible ? (chunk.endMs - chunk.startMs) / 1_000 : 0), 0));

try {
  // Each chunk as sent, and as the recorder would now save it: raised, and judged audible as it now is.
  const gain = new MicrophoneGain();
  const raisedStore = new CaptureSessionStore({ libraryDir: scratch, sessionId: 'raised', startedAtUnixMs: manifest.startedAtUnixMs });
  const judged: Array<{ chunk: CoverageChunk; recorded: boolean; sentFloor: boolean; raisedFloor: boolean; voiced: boolean; audible: boolean;
    gainDb: number; sentRms: number; raisedRms: number }> = [];
  for (const chunk of microphone) {
    const sent = readMonoPcm(readVerifiedCaptureChunk(manifestPath, chunk));
    if (!sent) throw new Error(`Microphone chunk ${chunk.sequence} is not 16 kHz mono PCM.`);
    const bytes = Buffer.from(sent.buffer, sent.byteOffset, sent.byteLength);
    const raised = gain.raise(bytes);
    const raisedSamples = new Int16Array(raised.pcm.buffer, raised.pcm.byteOffset, raised.pcm.byteLength / 2);
    const sentFloor = hasAudiblePcmSignal(bytes);
    const audible = sentFloor || raised.voiced;
    judged.push({ chunk: { trackId: 'microphone', audible, startMs: chunk.startMs, endMs: chunk.endMs }, recorded: chunk.audible,
      sentFloor, raisedFloor: hasAudiblePcmSignal(raised.pcm), voiced: raised.voiced, audible, gainDb: raised.gainDb,
      sentRms: rmsOf(sent), raisedRms: rmsOf(raisedSamples) });
    const path = join(scratch, `raised-${chunk.sequence}.wav`);
    writeFileSync(path, pcmS16leToWav(raised.pcm));
    raisedStore.commitChunk({ sourcePath: path, trackId: 'microphone', startSeconds: chunk.startMs / 1_000, endSeconds: chunk.endMs / 1_000,
      audible, ...(raised.gainDb > 0 ? { gainDb: raised.gainDb } : {}) });
  }

  const share = (pick: (entry: typeof judged[number]) => boolean) =>
    Math.round(judged.filter(pick).length / judged.length * 1_000) / 1_000;
  const others = manifest.chunks.filter((chunk) => chunk.trackId === 'system-audio')
    .map((chunk): CoverageChunk => ({ trackId: 'system-audio', audible: chunk.audible, startMs: chunk.startMs, endMs: chunk.endMs }));
  const coverage = (mine: CoverageChunk[]) => {
    const result = captureCoverage([...mine, ...others]);
    return { yourSideAudibleSeconds: result.yourSideAudibleSeconds, otherSideAudibleSeconds: result.otherSideAudibleSeconds,
      yourSideAudibleShare: result.yourSideAudibleShare ?? null, yourSideMissing: result.yourSideMissing };
  };

  // The final pass's microphone track, both ways, through the real assembly and its quiet boost.
  const tracks = {
    before: assembleCaptureTrack(manifestPath, manifest, 'microphone', join(scratch, 'before.wav'), { normalizeQuiet: true })!,
    after: assembleCaptureTrack(raisedStore.manifestPath, raisedStore.manifest, 'microphone', join(scratch, 'after.wav'), { normalizeQuiet: true })!,
  };
  const final: Record<string, unknown> = {};
  for (const [name, path] of Object.entries(tracks)) {
    const pcm = readMonoPcm(readFileSync(path))!;
    const frames: number[] = [];
    for (let start = 0; start + 320 <= pcm.length; start += 320) frames.push(rmsOf(pcm, start, start + 320));
    const report: Record<string, unknown> = {
      trackSeconds: Math.round(pcm.length / RATE),
      roomDbfs: dbfs(percentile(frames, 0.1)),
      medianFrameDbfs: dbfs(percentile(frames, 0.5)),
      loudestPercentFrameDbfs: dbfs(percentile(frames, 0.99)),
      framesOverPhantomQuietLine: Math.round(frames.filter((frame) => frame >= 32_768 * 10 ** (-38 / 20)).length / frames.length * 1_000) / 1_000,
    };
    let regions: SpeechRegion[] | undefined;
    if (speechTool && speechModel) {
      regions = await detectSpeechRegions(path, speechTool, speechModel);
      if (regions) {
        const packing = planSpeechPacking(regions, pcm.length);
        report.speechRegions = regions.length;
        report.speechSeconds = Math.round(regions.reduce((total, region) => total + region.end - region.start, 0) * 10) / 10;
        report.packedSeconds = packing
          ? Math.round(packing.spans.reduce((total, span) => total + span.duration, 0) * 10) / 10
          : regions.length ? 'not packed: speech covers most of the track' : 'not packed: no speech found';
      } else report.speechDetection = 'failed';
    } else report.speechDetection = 'skipped: no speech detection tool found';
    if (args.includes('--whisper')) {
      if (!whisperCli || !whisperModel) report.whisper = 'skipped: whisper-cli or its model not found';
      else {
        let phantoms = 0;
        const units = await transcribeWithTimestamps(path, { whisperCli, modelPath: whisperModel,
          ...(regions ? { detectSpeech: async () => regions } : {}), onPhantoms: (removed) => { phantoms = removed; } });
        const lines = coalesceTranscriptSegments({ transcript: units.map((unit) => ({ start: unit.start, end: unit.end, text: unit.text, speaker: 'LOCAL' })), speakers: [] });
        report.words = units.length;
        report.lines = lines.length;
        report.phantomUnitsGated = phantoms;
        if (regions) {
          const speech = regions;
          // Each word as it was kept, judged by its own span; its text is read only to sort it, and never printed.
          const outside = units.filter((unit) => !speech.some((region) =>
            unit.start < region.end + OUTSIDE_SPEECH_PAD_SECONDS && Math.max(unit.end, unit.start) > region.start - OUTSIDE_SPEECH_PAD_SECONDS));
          const phantomLike = outside.filter((unit) => PHANTOM_WORDS.has(unit.text.toLowerCase().replace(/[^\p{L}\p{N}']+/gu, '')));
          report.wordsOutsideSpeech = { total: outside.length, phantomWords: phantomLike.length, other: outside.length - phantomLike.length };
        } else report.wordsOutsideSpeech = 'unknown: no speech regions';
      }
    }
    final[name] = report;
  }

  const gains = judged.map((entry) => entry.gainDb);
  console.log(JSON.stringify({
    microphoneChunks: judged.length,
    chunkSeconds: Math.round(percentile(judged.map((entry) => (entry.chunk.endMs - entry.chunk.startMs) / 1_000), 0.5)),
    gainDb: { min: Math.min(...gains), median: percentile(gains, 0.5), max: Math.max(...gains), raisedChunks: gains.filter((value) => value > 0).length },
    chunkRmsDbfs: {
      sentMedian: dbfs(percentile(judged.map((entry) => entry.sentRms), 0.5)),
      raisedMedian: dbfs(percentile(judged.map((entry) => entry.raisedRms), 0.5)),
    },
    audibleShare: {
      asRecorded: share((entry) => entry.recorded),
      sentFixedFloor: share((entry) => entry.sentFloor),
      raisedFixedFloor: share((entry) => entry.raisedFloor),
      voicedAboveRoom: share((entry) => entry.voiced),
      now: share((entry) => entry.audible),
      addedByVoice: share((entry) => entry.voiced && !entry.sentFloor),
    },
    liveTextChunks: { before: judged.filter((entry) => entry.recorded).length, now: judged.filter((entry) => entry.audible).length },
    coverage: {
      before: coverage(judged.map((entry) => ({ ...entry.chunk, audible: entry.recorded }))),
      now: coverage(judged.map((entry) => entry.chunk)),
    },
    otherSideAudibleSeconds: seconds(others),
    finalPass: final,
  }, null, 2));
} finally {
  clearInterval(callWatch);
  heavyWork.release();
  rmSync(scratch, { recursive: true, force: true });
  untrack();
  endSession();
}
