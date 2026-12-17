import { spawn, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { existsSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import {
  computerAudioConfirmed, countSilentOwnStart, forgetAudioCheck, readAudioChecks, rememberInheritedComputerAudio,
  resetSilentOwnStarts, type AudioChecks,
} from './audio-checks.ts';
import { onChildSettled, stopAudioHelper } from './process-lifecycle.ts';
import { StallClock } from './stall-clock.ts';
import {
  helperProtocolAtLeast,
  prepareRuntimeHelper,
  SYSTEM_AUDIO_RUNTIME_HELPER,
  systemAudioRuntimeHelperPath,
  type RuntimeHostOptions,
} from './runtime-host.ts';

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const SYSTEM_AUDIO_HELPER = join(
  PROJECT_ROOT,
  'native',
  'bin',
  'seashell-system-audio',
);

let preparedHelper: string | undefined;

/**
 * The helper every launcher runs: the background recorder, the guided setup's
 * test and `seashell doctor`. It answers for its own System Audio Recording
 * permission, so the stable copy keeps that permission across updates, and a
 * test from a terminal checks exactly what the recorder will use.
 */
export function defaultSystemAudioHelper(options: { bundled?: string; runtimeHost?: RuntimeHostOptions } = {}): string {
  const bundled = options.bundled ?? SYSTEM_AUDIO_HELPER;
  if (process.platform !== 'darwin' || !existsSync(bundled)) return bundled;
  const shared = options.bundled === undefined && options.runtimeHost === undefined;
  if (shared && preparedHelper && existsSync(preparedHelper)) return preparedHelper;
  let path: string;
  // The packaged copy still answers for itself; it only lacks a stable path.
  try { path = prepareRuntimeHelper(bundled, SYSTEM_AUDIO_RUNTIME_HELPER, options.runtimeHost); } catch { path = bundled; }
  if (shared) preparedHelper = path;
  return path;
}

/**
 * From this protocol, Seashell System Audio pauses and resumes without tearing
 * down its tap and private aggregate (native/macos-system-audio.swift).
 */
export const SYSTEM_AUDIO_PAUSE_PROTOCOL = 2;
/**
 * Sent to the helper's process group, process.kill(-child.pid, signal), after
 * its start event. Each is answered by a paused or resumed event carrying the
 * stream's length; wait for the answer before sending the next. After a resume
 * a first-buffer event says where in the stream the new audio starts
 * (outputFrames) with new clock evidence. A paused helper sends no PCM.
 */
export const SYSTEM_AUDIO_PAUSE_SIGNALS = { pause: 'SIGUSR1', resume: 'SIGUSR2' } as const satisfies Record<string, NodeJS.Signals>;

/** An older helper, and its proxy, die of either signal: send them only to one that speaks the protocol. */
export function systemAudioHelperCanPause(helperPath: string): boolean {
  return helperProtocolAtLeast(helperPath, SYSTEM_AUDIO_RUNTIME_HELPER, SYSTEM_AUDIO_PAUSE_PROTOCOL);
}

/**
 * Whose macOS permission computer audio records under. "own" is the helper's,
 * Seashell System Audio. "inherited" is whatever launched it: for the
 * background recorder, Seashell Background, which already has permission.
 */
export type SystemAudioIdentity = 'own' | 'inherited';

/**
 * The recorder switches to the helper's own identity only once a check at the
 * Mac heard it work (src/audio-checks.ts), made with the copy installed now.
 * Switching sooner would make the first call after an update wait on a
 * permission prompt that nobody may be there to answer, and lose the other
 * side of that call.
 */
export function systemAudioIdentity(helperPath: string, options: { checks?: AudioChecks; runtimeHelper?: string } = {}): SystemAudioIdentity {
  const runtimeHelper = options.runtimeHelper ?? systemAudioRuntimeHelperPath();
  // Only the stable copy keeps the permission a check confirmed.
  if (resolve(helperPath) !== resolve(runtimeHelper)) return 'inherited';
  let installedAt: number;
  try { installedAt = statSync(runtimeHelper).mtimeMs; } catch { return 'inherited'; }
  return computerAudioConfirmed(options.checks ?? readAudioChecks(), installedAt) ? 'own' : 'inherited';
}

/** Inherited asks the helper not to answer for its own permission. */
export function systemAudioIdentityArguments(identity: SystemAudioIdentity): string[] {
  return identity === 'inherited' ? ['--no-disclaim'] : [];
}

const BACK_TO_INHERITED = 'Computer audio is recording with the background recorder\'s permission';
/** Said once in a recording that leaves its own identity. Silence alone is never said: a quiet lobby sounds the same. */
export const OWN_IDENTITY_WARNINGS = {
  refused: `${BACK_TO_INHERITED}: macOS refused Seashell System Audio. Check computer audio in Settings (,) to switch again.`,
  failed: `${BACK_TO_INHERITED}: Seashell System Audio could not start.`,
} as const;

/**
 * macOS rarely says it refused a process tap: a refused identity records
 * silence. So the own identity hearing only silence from the start for this
 * long hands over to the inherited one…
 */
export const OWN_SILENCE_MS = 60_000;
/** …or for this long once the inherited identity is known to record, when handing over costs a moment, not the call. */
export const OWN_SILENCE_KNOWN_GOOD_MS = 20_000;
/** The inherited attempt that took over hearing sound this soon shows macOS refused the own identity. */
export const INHERITED_VERDICT_MS = 10_000;
/** Recordings in a row silent through both identities before the own one is set aside: a refusal and a lobby look alike. */
export const SILENT_OWN_STARTS_LIMIT = 2;

/** What recordings learn about computer audio's two identities, kept between them. */
export interface SystemAudioIdentityHistory {
  /** A recording run by this same program, as installed now, has heard sound through the inherited identity. */
  readonly inheritedHeard: boolean;
  noteInheritedHeard(): void;
  /** The own identity heard sound: the silent starts before it were quiet ones. */
  noteOwnHeard(): void;
  /** The own identity heard only silence, and so did the inherited one that took over. Returns how many recordings in a row. */
  noteOwnSilent(): number;
}

/**
 * Whose permission "inherited" is: the program running Seashell, as installed
 * now. The background recorder's Seashell Background and a terminal's Bun hold
 * different permissions, and a replaced copy may hold none, so sound heard
 * through one says nothing about another.
 */
function inheritedPermissionHolder(): string {
  try {
    const path = realpathSync(process.execPath);
    const installed = statSync(path);
    return `${path}:${installed.ino}:${installed.mtimeMs}`;
  } catch { return process.execPath; }
}

/** Kept in audio-checks.json beside Seashell's settings. Nothing here may stop the audio. */
function savedIdentityHistory(): SystemAudioIdentityHistory {
  const holder = inheritedPermissionHolder();
  const checks = readAudioChecks();
  return {
    inheritedHeard: checks.computerInherited !== undefined && checks.computerInheritedBy === holder,
    noteInheritedHeard: () => { try { rememberInheritedComputerAudio(holder); } catch {} },
    noteOwnHeard: () => { try { resetSilentOwnStarts(); } catch {} },
    noteOwnSilent: () => { try { return countSilentOwnStart(); } catch { return 1; } },
  };
}

export const LIVE_CAPTURE_SAMPLE_RATE = 16_000;
export const LIVE_CAPTURE_CHUNK_MILLISECONDS = 10_000;

export type SystemAudioCaptureState = 'starting' | 'ready' | 'active' | 'unavailable' | 'stopped';

export interface LiveCaptureClock {
  readonly kind: 'device-sample-clock' | 'process-start-estimate';
  readonly originUnixMs: number;
  readonly sampleRate: 16_000;
  readonly uncertaintyMs: number;
  readonly hostTime?: string;
  readonly sampleTime?: number;
}

export interface LiveCaptureDiscontinuity {
  readonly atFrame: number;
  readonly durationFrames: number;
  readonly reason: 'capture-overrun' | 'device-reset' | 'clock-reset';
}

/** What a capture helper can say about the device it opened. */
export type AudioSourceDetail = 'deviceId' | 'transport' | 'sampleRate' | 'bufferFrames';

/**
 * A capture source opened: when a recording starts, when its output route
 * changes, or after a restart. Kept with the meeting, so a recording that
 * lost audio can be read against the device it ran on.
 */
export interface AudioSourceOpened {
  readonly reason: 'start' | 'route-change' | 'restart';
  /** The device's own rate, before conversion to 16 kHz. */
  readonly sampleRate?: number;
  /** Frames in its first IO buffer: the device's buffer size. */
  readonly bufferFrames?: number;
  /** What the helper does not report, so it reads as not seen rather than not logged. */
  readonly missing: readonly AudioSourceDetail[];
}

export interface SystemAudioChunk {
  readonly path: string;
  readonly startSeconds: number;
  readonly endSeconds: number;
  readonly sequence: number;
  readonly source: 'system-audio';
  readonly audible: boolean;
  readonly level: PcmSignalLevel;
  readonly clock: LiveCaptureClock;
}

export interface SystemAudioStateUpdate {
  readonly state: SystemAudioCaptureState;
  readonly message?: string;
  readonly code?: string;
}

export type NativeSystemAudioEvent =
  | {
      readonly type: 'start';
      readonly sampleRate: number;
      readonly channels: number;
      readonly bitsPerChannel: number;
    }
  | {
      readonly type: 'first-buffer';
      readonly capturedAtUnixMs: number;
      readonly bufferStartUnixMs?: number;
      readonly sourceSampleRate?: number;
      readonly hostTime?: string;
      readonly sampleTime?: number;
      readonly bufferFrames?: number;
      /** Where in the stream this buffer's audio starts: 0, or where a resume picks up. */
      readonly outputFrames?: number;
    }
  | {
      readonly type: 'discontinuity';
      readonly droppedFrames: number;
      readonly outputFrames: number;
      readonly reason: 'capture-overrun';
      /** Who fell behind: the helper's consumer ("capture") or stdout's reader ("output"). Either way the stream holds silence there. */
      readonly stage?: 'capture' | 'output';
    }
  /** Answers to SYSTEM_AUDIO_PAUSE_SIGNALS: every frame before outputFrames was captured before the pause. */
  | { readonly type: 'paused'; readonly outputFrames: number }
  | { readonly type: 'resumed'; readonly outputFrames: number }
  | {
      readonly type: 'error';
      readonly code: string;
      readonly message: string;
      readonly operation?: string;
      readonly status?: number;
    }
  | { readonly type: 'warning'; readonly code: string; readonly message: string }
  | { readonly type: 'stop' };

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function integer(value: unknown, label: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum) {
    throw new Error(`${label} must be an integer of at least ${minimum}`);
  }
  return Number(value);
}

function finiteNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`);
  }
  return value;
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} is missing`);
  return value.trim();
}

/** Strictly parse the JSONL control stream emitted on the native helper's stderr. */
export function parseNativeSystemAudioEvent(line: string): NativeSystemAudioEvent {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch (error) {
    throw new Error('System-audio helper emitted malformed JSON', { cause: error });
  }
  if (!record(value)) throw new Error('System-audio helper event must be an object');
  if (value.type === 'start') {
    return Object.freeze({
      type: 'start' as const,
      sampleRate: integer(value.sampleRate, 'System-audio sample rate', 1),
      channels: integer(value.channels, 'System-audio channel count', 1),
      bitsPerChannel: integer(value.bitsPerChannel, 'System-audio bit depth', 1),
    });
  }
  if (value.type === 'first-buffer') {
    return Object.freeze({
      type: 'first-buffer' as const,
      capturedAtUnixMs: integer(value.capturedAtUnixMs, 'System-audio first-buffer time'),
      ...(value.bufferStartUnixMs === undefined
        ? {}
        : { bufferStartUnixMs: integer(value.bufferStartUnixMs, 'System-audio buffer start time') }),
      ...(value.sourceSampleRate === undefined
        ? {}
        : { sourceSampleRate: integer(value.sourceSampleRate, 'System-audio source sample rate', 1) }),
      ...(value.hostTime === undefined ? {} : { hostTime: text(value.hostTime, 'System-audio host time') }),
      ...(value.sampleTime === undefined
        ? {}
        : { sampleTime: finiteNumber(value.sampleTime, 'System-audio sample time') }),
      ...(value.bufferFrames === undefined
        ? {}
        : { bufferFrames: integer(value.bufferFrames, 'System-audio first-buffer frame count', 1) }),
      ...(value.outputFrames === undefined
        ? {}
        : { outputFrames: integer(value.outputFrames, 'System-audio first-buffer output frame', 0) }),
    });
  }
  if (value.type === 'discontinuity') {
    if (value.reason !== 'capture-overrun') {
      throw new Error('System-audio discontinuity reason is invalid');
    }
    if (value.stage !== undefined && value.stage !== 'capture' && value.stage !== 'output') {
      throw new Error('System-audio discontinuity stage is invalid');
    }
    return Object.freeze({
      type: 'discontinuity' as const,
      droppedFrames: integer(value.droppedFrames, 'System-audio dropped frame count', 1),
      outputFrames: integer(value.outputFrames, 'System-audio discontinuity output frame', 0),
      reason: 'capture-overrun' as const,
      ...(value.stage === undefined ? {} : { stage: value.stage }),
    });
  }
  if (value.type === 'paused' || value.type === 'resumed') {
    return Object.freeze({
      type: value.type,
      outputFrames: integer(value.outputFrames, `System-audio ${value.type} output frame`, 0),
    });
  }
  if (value.type === 'error') {
    return Object.freeze({
      type: 'error' as const,
      code: text(value.code, 'System-audio error code'),
      message: text(value.message, 'System-audio error message'),
      ...(value.operation === undefined
        ? {}
        : { operation: text(value.operation, 'System-audio error operation') }),
      ...(value.status === undefined
        ? {}
        : { status: integer(value.status, 'System-audio error status', Number.MIN_SAFE_INTEGER) }),
    });
  }
  if (value.type === 'warning') return Object.freeze({
    type: 'warning', code: text(value.code, 'System-audio warning code'),
    message: text(value.message, 'System-audio warning message'),
  });
  if (value.type === 'stop') return Object.freeze({ type: 'stop' as const });
  throw new Error(`Unknown system-audio event type: ${String(value.type)}`);
}

export interface PcmChunk {
  readonly sequence: number;
  readonly startFrame: number;
  readonly endFrame: number;
  readonly pcm: Buffer;
}

/** Split a raw signed-16-bit mono stream without losing bytes across process chunks. */
export class PcmS16leChunker {
  private pending = Buffer.alloc(0);
  /** Frames before pending: emitted in chunks, or dropped (dropUntil). */
  private emittedFrames = 0;
  /** Frames before this are dropped, those still to arrive too. */
  private keepFrom = 0;
  private sequence = 0;
  private readonly bytesPerChunk: number;

  constructor(
    readonly sampleRate: number,
    readonly chunkMilliseconds: number,
  ) {
    integer(sampleRate, 'PCM sample rate', 1);
    integer(chunkMilliseconds, 'PCM chunk duration', 1);
    const frames = Math.round(sampleRate * chunkMilliseconds / 1_000);
    this.bytesPerChunk = frames * 2;
  }

  append(data: Uint8Array): readonly PcmChunk[] {
    if (data.byteLength === 0) return [];
    this.pending = Buffer.concat([this.pending, Buffer.from(data)]);
    this.drop();
    const chunks: PcmChunk[] = [];
    while (this.pending.length >= this.bytesPerChunk) {
      const pcm = Buffer.from(this.pending.subarray(0, this.bytesPerChunk));
      this.pending = Buffer.from(this.pending.subarray(this.bytesPerChunk));
      chunks.push(this.chunk(pcm));
    }
    return chunks;
  }

  flush(): PcmChunk | undefined {
    const evenBytes = this.pending.length - (this.pending.length % 2);
    if (evenBytes === 0) return undefined;
    const pcm = Buffer.from(this.pending.subarray(0, evenBytes));
    // A sample split between two reads keeps its first byte for the second, or every sample after it is misread.
    this.pending = Buffer.from(this.pending.subarray(evenBytes));
    return this.chunk(pcm);
  }

  /**
   * Drop every frame before `frame`, at sample precision: those waiting here
   * now and those still to arrive. The count runs on through them, so the next
   * chunk starts at `frame`, at its true time.
   */
  dropUntil(frame: number): void {
    this.keepFrom = Math.max(this.keepFrom, frame);
    this.drop();
  }

  /** How many of the bytes still to arrive dropUntil drops. */
  get bytesToDrop(): number {
    return Math.max(0, (this.keepFrom - this.emittedFrames) * 2 - this.pending.length);
  }

  private drop(): void {
    const bytes = Math.min((this.keepFrom - this.emittedFrames) * 2, this.pending.length - this.pending.length % 2);
    if (bytes <= 0) return;
    this.pending = Buffer.from(this.pending.subarray(bytes));
    this.emittedFrames += bytes / 2;
  }

  private chunk(pcm: Buffer): PcmChunk {
    const startFrame = this.emittedFrames;
    const frames = pcm.length / 2;
    this.emittedFrames += frames;
    this.sequence += 1;
    return Object.freeze({
      sequence: this.sequence,
      startFrame,
      endFrame: this.emittedFrames,
      pcm,
    });
  }
}

/** How far back PcmArrivals looks for the read that came soonest after its audio was heard. */
export const ARRIVAL_EVIDENCE_MS = 5_000;

/**
 * Which frames of a live stream were heard before a moment, judged by when its
 * reads arrived. A read's last frame was heard before the read arrived, and
 * both helpers keep their streams on the clock, padding any gap with silence,
 * so the frames after it follow at the sample rate: of a read that brought the
 * stream to n frames at a, every frame before n + (t − a) × rate was heard
 * before t. That holds for a read before t or after it, and each read is such
 * a bound; the best of the last few seconds is the estimate.
 *
 * Its error runs one way. It falls short of the true frame by however long that
 * best read's last frame took to reach this process: the helper's own
 * buffering and this event loop's delay, tens of milliseconds if the loop was
 * free at any moment in those seconds, never the backlog a busy loop leaves in
 * the pipe. That much heard just before t can be kept. It runs past the true
 * frame only if the stream ran slower than its rate since that read, which the
 * padding rules out but for the device's own clock: 100 ppm slow over the five
 * seconds is half a millisecond. Times are Date.now()'s, to the millisecond.
 */
export class PcmArrivals {
  private bytes = 0;
  /** Recent reads that may still be the best, best first: each one's frames less the frames due by its arrival. */
  private readonly best: { readonly atUnixMs: number; readonly leadFrames: number }[] = [];

  constructor(readonly sampleRate: number) {}

  /** A read of byteLength bytes arrived at atUnixMs. */
  note(byteLength: number, atUnixMs = Date.now()): void {
    this.bytes += byteLength;
    const leadFrames = Math.floor(this.bytes / 2) - atUnixMs * this.sampleRate / 1_000;
    // A later read that bounds as far makes an earlier one redundant: it stays in the window longer.
    while (this.best.length > 0 && this.best.at(-1)!.leadFrames <= leadFrames) this.best.pop();
    this.best.push({ atUnixMs, leadFrames });
    while (this.best.length > 1 && this.best[0]!.atUnixMs < atUnixMs - ARRIVAL_EVIDENCE_MS) this.best.shift();
  }

  /** How many of the stream's first frames were heard before atUnixMs. Asked after the last read, at least every frame read so far. */
  capturedBefore(atUnixMs: number): number {
    const best = this.best[0];
    return best ? Math.max(0, Math.floor(atUnixMs * this.sampleRate / 1_000 + best.leadFrames)) : 0;
  }
}

/** Wrap mono signed-16-bit PCM in an independently decodable WAV container. */
export function pcmS16leToWav(
  pcm: Uint8Array,
  sampleRate = LIVE_CAPTURE_SAMPLE_RATE,
  channels = 1,
): Buffer {
  integer(sampleRate, 'WAV sample rate', 1);
  integer(channels, 'WAV channel count', 1);
  if (pcm.byteLength % (channels * 2) !== 0) {
    throw new Error('PCM byte length does not contain complete signed-16-bit frames');
  }
  if (pcm.byteLength > 0xffff_ffff - 36) throw new Error('PCM chunk is too large for WAV');
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.byteLength, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.byteLength, 40);
  return Buffer.concat([header, Buffer.from(pcm)]);
}

export interface PcmSignalLevel {
  readonly peak: number;
  readonly rms: number;
  readonly rmsDbfs: number;
  /** The microphone only: a voice, or a sound as loud as one, stands out from its room (microphone-gain.ts). */
  readonly voiced?: boolean;
}

export function pcmS16leSignalLevel(pcm: Uint8Array): PcmSignalLevel {
  if (pcm.byteLength % 2 !== 0) throw new Error('PCM signal contains an incomplete sample');
  if (pcm.byteLength === 0) return { peak: 0, rms: 0, rmsDbfs: Number.NEGATIVE_INFINITY };
  const buffer = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let peak = 0;
  let squareSum = 0;
  const samples = pcm.byteLength / 2;
  for (let offset = 0; offset < pcm.byteLength; offset += 2) {
    const value = buffer.readInt16LE(offset);
    const magnitude = Math.abs(value);
    peak = Math.max(peak, magnitude);
    squareSum += value * value;
  }
  const rms = Math.sqrt(squareSum / samples);
  const rmsDbfs = rms === 0 ? Number.NEGATIVE_INFINITY : 20 * Math.log10(rms / 32_768);
  return Object.freeze({ peak, rms, rmsDbfs });
}

/** Candidate speech, not VAD: silence elsewhere in a chunk must not dilute a
 * short utterance. Require two adjacent 20 ms windows to reject single clicks. */
export function hasAudiblePcmSignal(pcm: Uint8Array): boolean {
  if (pcm.byteLength % 2 !== 0) throw new Error('PCM signal contains an incomplete sample');
  let consecutive = 0;
  for (let offset = 0; offset + 640 <= pcm.byteLength; offset += 640) {
    const level = pcmS16leSignalLevel(pcm.subarray(offset, offset + 640));
    consecutive = level.peak >= 64 && level.rmsDbfs >= -60 ? consecutive + 1 : 0;
    if (consecutive >= 2) return true;
  }
  return false;
}

/**
 * Modest gain for quiet ASR copies: up to 32× in all, counting `raisedDb`, how
 * far the recorder already raised a quiet microphone as it saved it
 * (microphone-gain.ts). So raised audio is never raised past what quiet audio
 * always was, and its room never louder.
 */
export function quietAudioGain(peak: number, raisedDb = 0): number {
  return peak > 0 && peak < 4096 ? Math.max(1, Math.min(32 / 10 ** (raisedDb / 20), 8192 / peak)) : 1;
}

export function amplifyPcm(pcm: Buffer, gain: number): Buffer {
  if (gain === 1) return pcm;
  const output = Buffer.alloc(pcm.length);
  for (let offset = 0; offset < pcm.length; offset += 2) {
    output.writeInt16LE(Math.max(-32768, Math.min(32767,
      Math.round(pcm.readInt16LE(offset) * gain))), offset);
  }
  return output;
}

/** Live chunks use our fixed mono, 16-bit WAV header. Leave other formats alone. `raisedDb`: see quietAudioGain. */
export function normalizeQuietCaptureWav(wav: Buffer, raisedDb = 0): Buffer {
  if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF' ||
      wav.toString('ascii', 8, 12) !== 'WAVE' || wav.toString('ascii', 12, 16) !== 'fmt ' ||
      wav.readUInt32LE(16) !== 16 || wav.readUInt16LE(20) !== 1 ||
      wav.readUInt16LE(22) !== 1 || wav.readUInt16LE(34) !== 16 ||
      wav.toString('ascii', 36, 40) !== 'data' || wav.readUInt32LE(40) !== wav.length - 44 ||
      wav.length % 2 !== 0) return wav;
  const pcm = wav.subarray(44);
  const gain = quietAudioGain(pcmS16leSignalLevel(pcm).peak, raisedDb);
  return gain === 1 ? wav : Buffer.concat([wav.subarray(0, 44), amplifyPcm(pcm, gain)]);
}

export function writeLivePcmChunk(chunk: PcmChunk, source: string): string {
  const safeSource = source.replace(/[^a-z0-9-]+/giu, '-').replace(/^-|-$/gu, '') || 'audio';
  const filename = `seashell-${safeSource}-${process.pid}-${randomUUID()}-${chunk.sequence}.wav`;
  const destination = join(tmpdir(), filename);
  const temporary = join(tmpdir(), `.${filename}.partial`);
  try {
    writeFileSync(temporary, pcmS16leToWav(chunk.pcm), { flag: 'wx', mode: 0o600 });
    renameSync(temporary, destination);
    return destination;
  } catch (error) {
    try { unlinkSync(temporary); } catch {}
    throw error;
  }
}

function permissionMessage(event: Extract<NativeSystemAudioEvent, { type: 'error' }>): string {
  if (event.code === 'permission_denied') {
    return 'Allow Sea Shell (or your terminal) in System Settings → Privacy & Security → Screen & System Audio Recording, then reopen Sea Shell.';
  }
  if (event.code === 'unsupported_os') return event.message;
  return `${event.message} (${event.code})`;
}

export interface StartSystemAudioOptions {
  /** Avoid concurrent CoreAudio device initialization with the microphone. */
  readonly startAfter?: Promise<void>;
  readonly startupWaitMs?: number;
  readonly sessionStartedAtUnixMs: number;
  readonly helperPath?: string;
  /** Prefix arguments for running a helper through an explicit interpreter. */
  readonly helperArgs?: readonly string[];
  readonly chunkMilliseconds?: number;
  readonly minimumChunkMilliseconds?: number;
  /** Defaults to unlimited: switching output devices is normal, many times a call. */
  readonly maxRestarts?: number;
  /** First retry delay; later retries back off to restartDelayMaxMs. */
  readonly restartDelayMs?: number;
  readonly restartDelayMaxMs?: number;
  /** A helper that sends no audio this long after it started sending is restarted. */
  readonly stalledTimeoutMs?: number;
  /** Whose permission to record under (systemAudioIdentity). Chosen by the gate when Seashell runs its own helper; inherited for any other. */
  readonly identity?: SystemAudioIdentity;
  /** Under its own identity, the helper sending only silence this long hands over to the inherited one.
   * OWN_SILENCE_MS, or OWN_SILENCE_KNOWN_GOOD_MS once the inherited identity is known to record. */
  readonly ownSilenceMs?: number;
  /** INHERITED_VERDICT_MS. */
  readonly inheritedVerdictMs?: number;
  /** What earlier recordings learned. Kept in audio-checks.json when the gate chooses the identity; none otherwise. */
  readonly identityHistory?: SystemAudioIdentityHistory;
  /** Something to tell the person that does not stop the audio. */
  readonly onWarning?: (message: string) => void;
  /** macOS refused the helper's own identity: later recordings should not start with it. */
  readonly onOwnIdentityRefused?: () => void;
  readonly onChunk: (chunk: SystemAudioChunk) => void;
  readonly onState: (update: SystemAudioStateUpdate) => void;
  readonly onLevel?: (level: PcmSignalLevel) => void;
  readonly onDiscontinuity?: (event: LiveCaptureDiscontinuity) => void;
  /** Each attempt's device, once its first buffer arrives. */
  readonly onOpened?: (opened: AudioSourceOpened) => void;
}

export interface SystemAudioCaptureHandle {
  readonly process?: ChildProcess;
  readonly done: Promise<void>;
  /**
   * Keep the helper, its tap and its aggregate device open, but keep nothing
   * they hear, until resume: the audio up to now is saved, and the sample
   * clock runs on, so what follows lands at its true time.
   */
  pause?(): void;
  /** Keep what it hears again, from now. */
  resume?(): void;
  stop(): void;
}

export function startSystemAudioCapture(
  options: StartSystemAudioOptions,
): SystemAudioCaptureHandle {
  if (options.startAfter) {
    let capture: SystemAudioCaptureHandle | undefined;
    let stopped = false;
    let paused = false;
    let settleWait = () => {};
    const wait = new Promise<void>((resolve) => { settleWait = resolve; });
    const timer = setTimeout(settleWait, options.startupWaitMs ?? 5_000);
    void options.startAfter.then(settleWait, settleWait);
    options.onState({ state: 'starting', message: 'Opening microphone before system audio…' });
    const done = wait.then(async () => {
      clearTimeout(timer);
      if (stopped) return;
      try {
        capture = startSystemAudioCapture({ ...options, startAfter: undefined });
        if (paused) capture.pause?.();
        await capture.done;
      } catch (error) {
        options.onState({ state: 'unavailable', code: 'spawn_failed',
          message: error instanceof Error ? error.message : String(error) });
      }
    });
    return {
      get process() { return capture?.process; },
      done,
      pause() { paused = true; capture?.pause?.(); },
      resume() { paused = false; capture?.resume?.(); },
      stop() {
        if (stopped) return;
        stopped = true;
        clearTimeout(timer);
        settleWait();
        if (capture) capture.stop();
        else options.onState({ state: 'stopped' });
      },
    };
  }
  // Each attempt gets its own sample clock/chunker. Reusing a previous clock
  // would close a device-switch gap and move later audio earlier in the meeting.
  const helperPath = options.helperPath ?? defaultSystemAudioHelper();
  const gated = options.identity === undefined && options.helperPath === undefined;
  let identity: SystemAudioIdentity = options.identity ?? (gated ? systemAudioIdentity(helperPath) : 'inherited');
  const ownRefused = options.onOwnIdentityRefused ?? (gated ? () => { try { forgetAudioCheck('computer'); } catch {} } : undefined);
  const history = options.identityHistory ?? (gated ? savedIdentityHistory() : undefined);
  const ownSilenceSeconds = (options.ownSilenceMs ??
    (history?.inheritedHeard ? OWN_SILENCE_KNOWN_GOOD_MS : OWN_SILENCE_MS)) / 1_000;
  const verdictSeconds = (options.inheritedVerdictMs ?? INHERITED_VERDICT_MS) / 1_000;
  /** Set once the own identity heard only silence: the inherited attempt that takes over tells a refusal from a lobby. */
  let verdict: { from?: number } | undefined;
  let ownHeard = false;
  let inheritedHeard = false;
  /** Set while an own-identity attempt ends so an inherited one can take over. */
  let switching = false;
  const maximumRestarts = options.maxRestarts ?? Number.POSITIVE_INFINITY;
  const firstDelay = options.restartDelayMs ?? 500;
  const maximumDelay = Math.max(firstDelay, options.restartDelayMaxMs ?? 15_000);
  let restarts = 0;
  let stopped = false;
  let heard = false;
  let retryEligible = false;
  let cancelDelay: (() => void) | undefined;
  let lastChunkEnd: number | undefined;
  let waitingForRestartChunk = false;
  let paused = false;
  /** Why the next attempt opens: the last one's failure says. */
  let opening: AudioSourceOpened['reason'] = 'start';
  /** The current attempt's silence so far, forgotten on resume: a pause is not the tap hearing nothing. */
  let forgetSilence = () => {};
  // The audio never waits on the helper's own identity: anything that looks
  // like macOS refusing it goes straight back to the inherited one, which works.
  const fallBack = (reason: keyof typeof OWN_IDENTITY_WARNINGS | 'silence', attempt: { stop(): void } | undefined) => {
    if (identity !== 'own' || stopped) return;
    identity = 'inherited';
    switching = true;
    if (reason === 'refused') ownRefused?.();
    options.onState({ state: 'starting', code: 'system_audio_reconnecting', message: 'Switching computer audio to the background recorder…' });
    // Silence may be a quiet lobby: what the inherited attempt hears decides whether anything is said.
    if (reason === 'silence') verdict = {};
    else options.onWarning?.(OWN_IDENTITY_WARNINGS[reason]);
    attempt?.stop();
  };
  /**
   * The inherited attempt after a silent own one. Sound within seconds means
   * the call was audible all along and macOS refused the own identity: forget
   * its check, so the next call starts inherited, and say so once. Silence
   * means a quiet start, or a refusal that cannot be told from one: nothing
   * is said, and the second recording in a row like it sets the own identity
   * aside too, so no call keeps losing its first minute to it.
   */
  const judge = (chunk: SystemAudioChunk) => {
    const from = verdict!.from ??= chunk.startSeconds;
    if (chunk.audible && chunk.startSeconds - from < verdictSeconds) {
      verdict = undefined;
      ownRefused?.();
      options.onWarning?.(OWN_IDENTITY_WARNINGS.refused);
    } else if (chunk.endSeconds - from >= verdictSeconds) {
      verdict = undefined;
      if ((history?.noteOwnSilent() ?? 0) >= SILENT_OWN_STARTS_LIMIT) ownRefused?.();
    }
  };
  const start = () => {
    retryEligible = false;
    const attemptIdentity = identity;
    let attemptActive = false;
    let audible = false;
    let silentFrom: number | undefined;
    forgetSilence = () => { silentFrom = undefined; if (verdict) verdict.from = undefined; };
    const attempt: SystemAudioCaptureHandle = startSystemAudioAttempt({ ...options, helperPath,
      helperArgs: [...(options.helperArgs ?? []), ...systemAudioIdentityArguments(attemptIdentity)], onChunk(chunk) {
      if (waitingForRestartChunk && lastChunkEnd !== undefined) {
        const durationFrames = Math.round((chunk.startSeconds - lastChunkEnd) * LIVE_CAPTURE_SAMPLE_RATE);
        if (durationFrames > 0) options.onDiscontinuity?.({
          atFrame: Math.round(lastChunkEnd * LIVE_CAPTURE_SAMPLE_RATE),
          durationFrames, reason: 'device-reset',
        });
      }
      waitingForRestartChunk = false;
      options.onChunk(chunk);
      lastChunkEnd = chunk.endSeconds;
      if (chunk.audible && attemptIdentity === 'own' && !ownHeard) { ownHeard = true; history?.noteOwnHeard(); }
      if (chunk.audible && attemptIdentity === 'inherited' && !inheritedHeard) { inheritedHeard = true; history?.noteInheritedHeard(); }
      // A refused identity can look like a working one that hears only silence.
      if (attemptIdentity === 'own' && !audible) {
        if (chunk.audible) audible = true;
        else if (chunk.endSeconds - (silentFrom ??= chunk.startSeconds) >= ownSilenceSeconds) fallBack('silence', attempt);
      } else if (attemptIdentity === 'inherited' && verdict) judge(chunk);
    }, onState(update) {
      // The attempt this switch ended: its stop is not the recording's.
      if (switching && !stopped && update.state === 'stopped') return;
      if (update.state === 'active') { heard = true; attemptActive = true; }
      if (attemptIdentity === 'own' && update.state === 'unavailable' &&
          update.code !== 'helper_missing' && update.code !== 'unsupported_os' &&
          (update.code === 'permission_denied' || !attemptActive || (!audible && update.code === 'system_audio_stalled'))) {
        fallBack(update.code === 'permission_denied' ? 'refused' : attemptActive ? 'silence' : 'failed', undefined);
        return;
      }
      if (update.state === 'unavailable') opening = update.code === 'device_changed' ? 'route-change' : 'restart';
      retryEligible = update.state === 'unavailable' && systemAudioCanRecover(update.code, heard);
      if (retryEligible && !stopped && restarts < maximumRestarts) {
        options.onState({ state: 'starting', code: 'system_audio_reconnecting',
          message: update.code === 'system_audio_stalled' ? 'Computer audio stopped arriving · reconnecting…'
            : update.code === 'device_changed' ? 'Computer audio device changed · reconnecting…'
            : 'Computer audio stopped · reconnecting…' });
      } else options.onState(update);
    } }, { expectAudio: heard, reason: opening });
    if (paused) attempt.pause?.();
    return attempt;
  };
  let current = start();
  const done = (async () => {
    while (true) {
      const attemptStartedAt = Date.now();
      await current.done;
      if (switching && !stopped) {
        switching = false;
        waitingForRestartChunk = true;
        current = start();
        continue;
      }
      if (stopped || !retryEligible || restarts >= maximumRestarts) return;
      // A device that worked for a while before changing is a fresh change.
      if (Date.now() - attemptStartedAt >= 60_000) restarts = 0;
      const delay = Math.min(maximumDelay, firstDelay * 2 ** Math.min(restarts, 10));
      restarts++;
      waitingForRestartChunk = true;
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { cancelDelay = undefined; resolve(); }, delay);
        cancelDelay = () => { clearTimeout(timer); cancelDelay = undefined; resolve(); };
      });
      if (stopped) { options.onState({ state: 'stopped' }); return; }
      current = start();
    }
  })();
  return {
    get process() { return current.process; }, done,
    pause() {
      if (stopped || paused) return;
      paused = true;
      current.pause?.();
    },
    resume() {
      if (stopped || !paused) return;
      paused = false;
      forgetSilence();
      // The pause is a gap on purpose. Only time lost after it, to a restart meanwhile, is a reset.
      if (lastChunkEnd !== undefined) {
        lastChunkEnd = Math.max(lastChunkEnd, (Date.now() - options.sessionStartedAtUnixMs) / 1_000);
      }
      current.resume?.();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      cancelDelay?.();
      current.stop();
    },
  };
}

/** Failures that another attempt cannot fix. */
const permanentFailures = new Set(['permission_denied', 'unsupported_os', 'helper_missing', 'spawn_failed', 'protocol_error']);

/**
 * A device switch or a stall is always worth another attempt. Once computer
 * audio has worked in this meeting, so is any other failure: a new output
 * device can take a moment before a tap on it opens.
 */
export function systemAudioCanRecover(code: string | undefined, heard: boolean): boolean {
  if (code === 'device_changed' || code === 'system_audio_stalled') return true;
  return heard && !permanentFailures.has(code ?? '');
}

function startSystemAudioAttempt(options: StartSystemAudioOptions,
  attempt: { readonly expectAudio: boolean; readonly reason?: AudioSourceOpened['reason'] }): SystemAudioCaptureHandle {
  const helperPath = options.helperPath ?? defaultSystemAudioHelper();
  if (!existsSync(helperPath)) {
    options.onState({
      state: 'unavailable',
      code: 'helper_missing',
      message: `System-audio helper is missing. Run ./install.sh (${basename(helperPath)}).`,
    });
    return { done: Promise.resolve(), stop() {} };
  }
  const chunkMilliseconds = options.chunkMilliseconds ?? LIVE_CAPTURE_CHUNK_MILLISECONDS;
  const minimumChunkMilliseconds = options.minimumChunkMilliseconds ?? 500;
  const chunker = new PcmS16leChunker(LIVE_CAPTURE_SAMPLE_RATE, chunkMilliseconds);
  let firstBufferAtUnixMs: number | undefined;
  let helperReady = false;
  let clock: LiveCaptureClock | undefined;
  const pendingDiscontinuities: Extract<NativeSystemAudioEvent, { type: 'discontinuity' }>[] = [];
  let requestedStop = false;
  /** Held for a resume: samples are counted, so the clock runs on, but not kept. */
  let paused = false;
  /** When each read arrived: what a resume finds was heard before it. */
  const arrivals = new PcmArrivals(LIVE_CAPTURE_SAMPLE_RATE);
  /** From a resume until audio after it is kept: each read till then may show more was heard before it. */
  let resumedAtUnixMs: number | undefined;
  let nativeError: Extract<NativeSystemAudioEvent, { type: 'error' }> | undefined;
  let stderr = '';
  const waiting: PcmChunk[] = [];
  let lastLevelUpdate = 0;
  let lastOutputAt = Number.NEGATIVE_INFINITY;
  let stopSaid = false;
  /** Its stop is under way: it said `stop`, or its last audio is still arriving. Never killed then. */
  const finishing = () => stopSaid || Date.now() - lastOutputAt < 1_000;
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((resolve) => { resolveDone = resolve; });
  // The helper sends audio continuously, silence included. If it stops, its
  // device stopped without telling us; nothing else would notice, and the
  // rest of the meeting would be lost. A reconnect is watched from the start,
  // since its permission was already granted; a first start may be waiting
  // for the person to allow access.
  const stalledTimeoutMs = options.stalledTimeoutMs ?? 8_000;
  const watchdogTickMs = Math.max(10, Math.min(1_000, stalledTimeoutMs / 4));
  // A late tick is this process lagging, not the tap stalling (stall-clock.ts): rebuilding it can click.
  const stall = new StallClock(watchdogTickMs);
  let watching = attempt.expectAudio;
  const watchdog = setInterval(() => {
    const silent = stall.silentFor();
    if (requestedStop || !watching || silent < stalledTimeoutMs) return;
    watching = false;
    nativeError = { type: 'error', code: 'system_audio_stalled', message: 'Computer audio stopped arriving.' };
    void stopAudioHelper(child, finishing);
  }, watchdogTickMs);
  watchdog.unref();

  const publish = (chunk: PcmChunk) => {
    if (firstBufferAtUnixMs === undefined || clock === undefined) {
      waiting.push(chunk);
      return;
    }
    const durationMilliseconds = (chunk.endFrame - chunk.startFrame) * 1_000 /
      LIVE_CAPTURE_SAMPLE_RATE;
    if (durationMilliseconds < minimumChunkMilliseconds) return;
    const level = pcmS16leSignalLevel(chunk.pcm);
    const audible = hasAudiblePcmSignal(chunk.pcm);
    const originOffset = Math.max(0, firstBufferAtUnixMs - options.sessionStartedAtUnixMs);
    const startSeconds = (originOffset + chunk.startFrame * 1_000 / LIVE_CAPTURE_SAMPLE_RATE) / 1_000;
    const endSeconds = (originOffset + chunk.endFrame * 1_000 / LIVE_CAPTURE_SAMPLE_RATE) / 1_000;
    const path = writeLivePcmChunk(chunk, 'system');
    try {
      options.onChunk(Object.freeze({
        path,
        startSeconds,
        endSeconds,
        sequence: chunk.sequence,
        source: 'system-audio' as const,
        audible,
        level,
        clock,
      }));
    } catch (error) {
      try { unlinkSync(path); } catch {}
      throw error;
    }
  };

  options.onState({ state: 'starting', message: 'Requesting system-audio access…' });
  const child = spawn(helperPath, [
    ...(options.helperArgs ?? []),
    '--sample-rate', String(LIVE_CAPTURE_SAMPLE_RATE),
    '--chunk-ms', '100',
    // Its own process group: the helper relaunches itself, and only a group
    // signal reaches that copy once its proxy can no longer forward one.
  ], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });

  child.stdout?.on('data', (data: Buffer) => {
    lastOutputAt = Date.now();
    if (nativeError?.code !== 'system_audio_stalled') {
      if (!watching) stall.reset();
      watching = true;
      stall.data();
    }
    try {
      arrivals.note(data.byteLength, lastOutputAt);
      if (resumedAtUnixMs !== undefined && !paused) chunker.dropUntil(arrivals.capturedBefore(resumedAtUnixMs));
      // What goes with the pause is not heard either.
      const heard = data.subarray(Math.min(data.byteLength, chunker.bytesToDrop));
      const now = Date.now();
      if (options.onLevel && !paused && now - lastLevelUpdate >= 500 && heard.byteLength >= 2) {
        lastLevelUpdate = now;
        options.onLevel(pcmS16leSignalLevel(heard.subarray(0, heard.byteLength - heard.byteLength % 2)));
      }
      for (const chunk of chunker.append(data)) if (!paused) publish(chunk);
      if (!paused && chunker.bytesToDrop === 0) resumedAtUnixMs = undefined;
    } catch (error) {
      nativeError = {
        type: 'error',
        code: 'chunk_failed',
        message: error instanceof Error ? error.message : String(error),
      };
      void stopAudioHelper(child, finishing);
    }
  });

  const publishDiscontinuity = (
    event: Extract<NativeSystemAudioEvent, { type: 'discontinuity' }>,
  ) => {
    if (firstBufferAtUnixMs === undefined) {
      pendingDiscontinuities.push(event);
      return;
    }
    const originOffsetFrames = Math.max(
      0,
      Math.round((firstBufferAtUnixMs - options.sessionStartedAtUnixMs) *
        LIVE_CAPTURE_SAMPLE_RATE / 1_000),
    );
    options.onDiscontinuity?.({
      atFrame: originOffsetFrames + event.outputFrames,
      durationFrames: event.droppedFrames,
      reason: event.reason,
    });
  };

  const consumeEventLine = (line: string) => {
    if (!line.trim()) return;
    try {
      const event = parseNativeSystemAudioEvent(line);
      if (event.type === 'start') {
        // Opening the device succeeds before it necessarily supplies audio.
        // The first-buffer callback can race ahead of this startup event.
        if (!helperReady && firstBufferAtUnixMs === undefined && !requestedStop) {
          options.onState({ state: 'ready', message: 'Computer audio ready' });
        }
        helperReady = true;
      } else if (event.type === 'first-buffer') {
        const firstBufferDurationMs = (event.bufferFrames ?? 0) * 1_000 /
          (event.sourceSampleRate ?? LIVE_CAPTURE_SAMPLE_RATE);
        const precedingGapMs = pendingDiscontinuities.reduce(
          (total, gap) => total + gap.droppedFrames * 1_000 / LIVE_CAPTURE_SAMPLE_RATE,
          0,
        );
        firstBufferAtUnixMs = Math.max(
          options.sessionStartedAtUnixMs,
          Math.round(
            (event.bufferStartUnixMs ?? event.capturedAtUnixMs - firstBufferDurationMs) -
            precedingGapMs,
          ),
        );
        clock = Object.freeze({
          kind: 'device-sample-clock' as const,
          originUnixMs: firstBufferAtUnixMs,
          sampleRate: LIVE_CAPTURE_SAMPLE_RATE,
          uncertaintyMs: event.bufferStartUnixMs === undefined
            ? Math.max(1, firstBufferDurationMs)
            : 2,
          ...(event.hostTime === undefined ? {} : { hostTime: event.hostTime }),
          ...(event.sampleTime === undefined ? {} : { sampleTime: event.sampleTime }),
        });
        options.onState({ state: 'active', message: 'Receiving computer audio' });
        // The helper names no device and no transport; its tap's rate and first buffer are what it says.
        options.onOpened?.(Object.freeze({
          reason: attempt.reason ?? 'start',
          ...(event.sourceSampleRate === undefined ? {} : { sampleRate: event.sourceSampleRate }),
          ...(event.bufferFrames === undefined ? {} : { bufferFrames: event.bufferFrames }),
          missing: Object.freeze([
            'deviceId', 'transport',
            ...(event.sourceSampleRate === undefined ? ['sampleRate' as const] : []),
            ...(event.bufferFrames === undefined ? ['bufferFrames' as const] : []),
          ] as AudioSourceDetail[]),
        }));
        for (const gap of pendingDiscontinuities.splice(0)) publishDiscontinuity(gap);
        for (const chunk of waiting.splice(0)) publish(chunk);
      } else if (event.type === 'discontinuity') {
        // Audio lost while paused was not being kept anyway.
        if (!paused) publishDiscontinuity(event);
      } else if (event.type === 'error') {
        nativeError = event;
      } else if (event.type === 'stop') {
        stopSaid = true;
      } else if (event.type === 'warning') {
        options.onState({ state: firstBufferAtUnixMs !== undefined ? 'active' : helperReady ? 'ready' : 'starting',
          code: event.code, message: event.message });
      }
      // paused and resumed answer SYSTEM_AUDIO_PAUSE_SIGNALS; nothing here sends them yet. A helper paused
      // that way stops its stream, which PcmArrivals assumes runs on: its resume must drop up to the
      // paused event's outputFrames instead, and a second first-buffer must not move the clock's origin.
    } catch (error) {
      nativeError = {
        type: 'error',
        code: 'protocol_error',
        message: error instanceof Error ? error.message : String(error),
      };
    }
  };

  child.stderr?.on('data', (data: Buffer) => {
    lastOutputAt = Date.now();
    stderr += data.toString('utf8');
    const lines = stderr.split('\n');
    stderr = lines.pop() ?? '';
    for (const line of lines) consumeEventLine(line);
  });

  child.on('error', (error) => {
    nativeError = { type: 'error', code: 'spawn_failed', message: error.message };
  });
  onChildSettled(child, (code, signal) => {
    clearInterval(watchdog);
    if (stderr.trim()) consumeEventLine(stderr);
    const final = chunker.flush();
    if (final && !paused) {
      try { publish(final); } catch {}
    }
    if (requestedStop) {
      options.onState({ state: 'stopped' });
      resolveDone();
      return;
    }
    const failure = nativeError ?? {
      type: 'error' as const,
      code: 'capture_stopped',
      message: signal ? `System-audio capture stopped by ${signal}` : `System-audio capture exited ${code}`,
    };
    options.onState({
      state: 'unavailable',
      code: failure.code,
      message: permissionMessage(failure),
    });
    resolveDone();
  }, { group: true });

  return {
    process: child,
    done,
    pause() {
      if (requestedStop || paused) return;
      // Everything heard up to the pause is kept.
      const final = chunker.flush();
      if (final) { try { publish(final); } catch { /* Lost to a full disk; the tap stays open. */ } }
      paused = true;
    },
    resume() {
      if (requestedStop || !paused) return;
      paused = false;
      // Everything heard before now goes with the pause: what has arrived, and
      // what a busy loop has yet to read, at sample precision (PcmArrivals).
      resumedAtUnixMs = Date.now();
      chunker.dropUntil(arrivals.capturedBefore(resumedAtUnixMs));
    },
    stop() {
      if (requestedStop) return;
      requestedStop = true;
      void stopAudioHelper(child, finishing);
    },
  };
}
