import { spawn, type ChildProcess } from 'child_process';
import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { HEARD_CLEARLY_PEAK } from './capture-health.ts';
import { MicrophoneGain, VOICE_ABOVE_ROOM_DB } from './microphone-gain.ts';
import { onChildSettled, stopAudioHelper } from './process-lifecycle.ts';
import { StallClock } from './stall-clock.ts';
import { helperProtocolAtLeast, MICROPHONE_RUNTIME_HELPER, prepareMicrophoneRuntimeHelper } from './runtime-host.ts';
import {
  hasAudiblePcmSignal,
  LIVE_CAPTURE_CHUNK_MILLISECONDS,
  LIVE_CAPTURE_SAMPLE_RATE,
  PcmArrivals,
  PcmS16leChunker,
  pcmS16leSignalLevel,
  writeLivePcmChunk,
  type PcmSignalLevel,
  type LiveCaptureClock,
  type AudioSourceOpened,
  type SystemAudioCaptureState,
  type SystemAudioStateUpdate,
} from './live-system-audio.ts';

export interface MicrophoneChunk {
  readonly path: string;
  readonly startSeconds: number;
  readonly endSeconds: number;
  readonly sequence: number;
  readonly source: 'microphone';
  /**
   * Worth live text, and counted as your side: judged on what the microphone sent, never on
   * the raised audio, whose room would pass any fixed level. Its sound passed the audible check
   * as sent, as before the recorder raised anything, or a voice stood out from its room (voiced).
   */
  readonly audible: boolean;
  /** What the microphone sent, before any raising: its health is judged by this (capture-health.ts). */
  readonly level: PcmSignalLevel;
  /** The most the saved audio was raised, in dB; absent when it is as the microphone sent it. */
  readonly gainDb?: number;
  readonly clock: LiveCaptureClock;
}

export interface MicrophoneAttemptDiagnostic {
  readonly attempt: number;
  readonly pid?: number;
  readonly reason: 'startup-timeout' | 'stalled' | 'spawn-error' | 'chunk-error' | 'process-exit' | 'permission';
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr?: string;
}

export interface MicrophoneStateUpdate extends SystemAudioStateUpdate {
  readonly diagnostic?: MicrophoneAttemptDiagnostic;
}

export interface StartMicrophoneOptions {
  readonly sessionStartedAtUnixMs: number;
  readonly chunkMilliseconds?: number;
  readonly minimumChunkMilliseconds?: number;
  readonly onChunk: (chunk: MicrophoneChunk) => void;
  readonly onState: (update: MicrophoneStateUpdate) => void;
  /** About twice a second: the loudest sample and energy of everything heard since the last, so
   * nothing between two levels goes unseen (capture-health.ts judges the microphone by them), as
   * sent, and whether a voice stood out from the room in it (voiced). */
  readonly onLevel?: (level: PcmSignalLevel) => void;
  /** Each attempt's input, once its first samples arrive. */
  readonly onOpened?: (opened: AudioSourceOpened) => void;
  /** Record this input device (its Core Audio UID) instead of the default, and the default while it is
   * disconnected. Only helpers from MICROPHONE_DEVICE_UID_PROTOCOL know it; older ones record the default.
   * An attempt on it that fails is retried on the default input (onDeviceFallback). */
  readonly deviceUid?: string;
  /** An attempt on deviceUid failed: every attempt after it records the default input. */
  readonly onDeviceFallback?: () => void;
  /** Test/development override; production uses defaultMicrophoneRecorder(). */
  readonly command?: string;
  readonly commandArgs?: readonly string[];
  /** Deadline for releasing startup and terminating an attempt with no PCM. */
  readonly startupTimeoutMs?: number;
  readonly stalledTimeoutMs?: number;
  /** Defaults to unlimited: a meeting keeps trying to recover its microphone. */
  readonly maxRestarts?: number;
  /** First retry delay; later retries back off to restartDelayMaxMs. */
  readonly restartDelayMs?: number;
  readonly restartDelayMaxMs?: number;
  /** MICROPHONE_PERMISSION_RECHECK_MS. */
  readonly permissionRecheckMs?: number;
}

/**
 * While macOS has not allowed the microphone, check again this often, for the
 * whole recording. Permission can be granted mid-call (a protocol bump resets
 * it, and a prompt dismissed by accident denies it), and your side should be
 * recorded from that moment, not lost for the rest of the call.
 */
export const MICROPHONE_PERMISSION_RECHECK_MS = 10_000;

export const MICROPHONE_HELPER = join(dirname(fileURLToPath(import.meta.url)), '..', 'native', 'bin', 'seashell-microphone');
/** The native helper's exit status when macOS Microphone access is off. */
export const MICROPHONE_PERMISSION_EXIT_CODE = 77;

const SOX_ARGUMENTS = Object.freeze([
  '-q',
  '-d',
  '-t', 'raw',
  '-r', String(LIVE_CAPTURE_SAMPLE_RATE),
  '-c', '1',
  '-b', '16',
  '-e', 'signed-integer',
  '-',
]);

/** From this protocol, Seashell Microphone takes --device-uid (native/macos-microphone.swift). */
export const MICROPHONE_DEVICE_UID_PROTOCOL = 4;

/** An older helper rejects --device-uid and records nothing: pass it only to one that knows it. */
export function microphoneHelperSupportsDeviceUid(command: string): boolean {
  return helperProtocolAtLeast(command, MICROPHONE_RUNTIME_HELPER, MICROPHONE_DEVICE_UID_PROTOCOL);
}

let preparedHelper: string | undefined;

/**
 * Prefer the native helper on macOS. SoX inherits the Microphone permission of
 * whatever launched it; under the background watcher that is a hardened Bun
 * without audio-input entitlement, so macOS silently hands it zeros. SoX's
 * CoreAudio driver also exits on buffer overruns. SEASHELL_MICROPHONE_RECORDER=sox
 * restores the old recorder for diagnosis.
 */
export function defaultMicrophoneRecorder(options: { readonly deviceUid?: string } = {}): { readonly command: string; readonly args: readonly string[] } {
  if (process.platform === 'darwin' && process.env.SEASHELL_MICROPHONE_RECORDER !== 'sox' && existsSync(MICROPHONE_HELPER)) {
    if (!preparedHelper || !existsSync(preparedHelper)) {
      try { preparedHelper = prepareMicrophoneRuntimeHelper(MICROPHONE_HELPER); }
      catch { preparedHelper = MICROPHONE_HELPER; }
    }
    return { command: preparedHelper, args: ['--sample-rate', String(LIVE_CAPTURE_SAMPLE_RATE),
      ...(options.deviceUid && microphoneHelperSupportsDeviceUid(preparedHelper) ? ['--device-uid', options.deviceUid] : [])] };
  }
  return { command: 'sox', args: SOX_ARGUMENTS };
}

export interface MicrophoneCaptureHandle {
  readonly process: ChildProcess;
  readonly done: Promise<void>;
  /** Settles when the input opens or fails, so CoreAudio sources open in order. */
  readonly startup?: Promise<void>;
  /**
   * Keep the helper and its input open, but keep nothing it hears, until
   * resume: the audio up to now is saved, and the sample clock runs on, so
   * what follows lands at its true time. A restart meanwhile starts paused.
   */
  pause?(): void;
  /** Keep what it hears again, from now. */
  resume?(): void;
  stop(): void;
}

/**
 * Capture one continuous microphone PCM stream. Chunk boundaries derive from
 * the sample count, not transcription completion or wall-clock polling.
 */
export function startMicrophoneCapture(options: StartMicrophoneOptions): MicrophoneCaptureHandle {
  const maximumRestarts = options.maxRestarts ?? Number.POSITIVE_INFINITY;
  const firstDelay = options.restartDelayMs ?? 1000;
  const maximumDelay = Math.max(firstDelay, options.restartDelayMaxMs ?? 15_000);
  let restarts = 0;
  let stopped = false;
  let paused = false;
  /** The last attempt ended because macOS has not allowed the microphone. */
  let refused = false;
  /** That was said, and rechecks say nothing until the microphone opens or fails another way. */
  let awaitingPermission = false;
  let cancelDelay: (() => void) | undefined;
  /** The input asked for, until an attempt on it fails: a device the helper cannot open must never cost the recording its microphone. */
  let deviceUid = options.deviceUid;
  const retryLabel = () => Number.isFinite(maximumRestarts) ? `${restarts + 1}/${maximumRestarts}` : String(restarts + 1);
  const start = () => startMicrophoneAttempt({ ...options, deviceUid, onState(update) {
    refused = update.diagnostic?.reason === 'permission';
    if (refused) {
      if (!awaitingPermission && !stopped) options.onState(update);
      awaitingPermission = true;
      return;
    }
    // A recheck opening the helper again is not news; what it finds is.
    if (awaitingPermission && update.state === 'starting' && update.code === undefined) return;
    awaitingPermission = false;
    if (update.state === 'unavailable' && !stopped && restarts < maximumRestarts) {
      options.onState({ ...update, state: 'starting', code: 'microphone_reconnecting',
        message: `${update.message ?? 'Microphone capture failed.'} Retrying (${retryLabel()})…` });
    } else options.onState(update);
  } }, restarts + 1);
  const open = () => { const attempt = start(); if (paused) attempt.pause?.(); return attempt; };
  let current = open();
  const startup = current.startup;
  const done = (async () => {
    while (true) {
      const attemptStartedAt = Date.now();
      await current.done;
      if (stopped) return;
      let delay = options.permissionRecheckMs ?? MICROPHONE_PERMISSION_RECHECK_MS;
      // Permission is never given up on during a recording, whatever the restart limit.
      if (!refused) {
        // macOS allows the helper, not a device; any other failure may be the device's.
        if (deviceUid !== undefined) { deviceUid = undefined; options.onDeviceFallback?.(); }
        if (restarts >= maximumRestarts) return;
        // A recorder that ran for a while before failing is a fresh problem.
        if (Date.now() - attemptStartedAt >= 60_000) restarts = 0;
        delay = Math.min(maximumDelay, firstDelay * 2 ** Math.min(restarts, 10));
        restarts++;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => { cancelDelay = undefined; resolve(); }, delay);
        cancelDelay = () => { clearTimeout(timer); cancelDelay = undefined; resolve(); };
      });
      if (stopped) { options.onState({ state: 'stopped' }); return; }
      current = open();
    }
  })();
  return {
    get process() { return current.process; },
    startup, done,
    pause() { if (stopped || paused) return; paused = true; current.pause?.(); },
    resume() { if (stopped || !paused) return; paused = false; current.resume?.(); },
    stop() { stopped = true; cancelDelay?.(); current.stop(); },
  };
}

function startMicrophoneAttempt(options: StartMicrophoneOptions, attempt: number): MicrophoneCaptureHandle {
  const chunker = new PcmS16leChunker(
    LIVE_CAPTURE_SAMPLE_RATE,
    options.chunkMilliseconds ?? LIVE_CAPTURE_CHUNK_MILLISECONDS,
  );
  const minimumChunkMilliseconds = options.minimumChunkMilliseconds ?? 500;
  /** Each input is weighed afresh: a restart may be another device. */
  const gain = new MicrophoneGain(LIVE_CAPTURE_SAMPLE_RATE);
  const captureStartedAtUnixMs = Date.now();
  let clock: LiveCaptureClock | undefined;
  let requestedStop = false;
  /** Held for a resume: samples are counted, so the clock runs on, but not kept. */
  let paused = false;
  /** When each read arrived: what a resume finds was heard before it. */
  const arrivals = new PcmArrivals(LIVE_CAPTURE_SAMPLE_RATE);
  /** From a resume until audio after it is kept: each read till then may show more was heard before it. */
  let resumedAtUnixMs: number | undefined;
  let lastLevelUpdate = 0;
  /** What arrived since the last level: its loudest sample and energy. */
  let heardPeak = 0, heardSquares = 0, heardSamples = 0;
  /** Until the first chunk is weighed (roomKnown), the room is the quietest tenth of the 20 ms windows heard so far. */
  let roomKnown = false;
  const earlyRoom: number[] = [];
  let windowSquares = 0, windowSamples = 0;
  /** The first byte of a sample the last data ended part-way through; the next opens with its second. */
  let splitByte: number | undefined;
  const hear = (sample: number) => {
    heardPeak = Math.max(heardPeak, Math.abs(sample));
    heardSquares += sample * sample;
    heardSamples += 1;
    if (roomKnown) return;
    windowSquares += sample * sample;
    if (++windowSamples < LIVE_CAPTURE_SAMPLE_RATE / 50) return;
    earlyRoom.push(Math.sqrt(windowSquares / windowSamples));
    windowSquares = 0; windowSamples = 0;
  };
  let failure: string | undefined;
  let failureReason: MicrophoneAttemptDiagnostic['reason'] = 'process-exit';
  const startupTimeoutMs = options.startupTimeoutMs ?? 8_000;
  const watchdogTickMs = Math.max(10, Math.min(1000, startupTimeoutMs, options.stalledTimeoutMs ?? 8000));
  // A late tick is this process lagging, not the microphone stalling (stall-clock.ts).
  const stall = new StallClock(watchdogTickMs, captureStartedAtUnixMs);
  let endingForFailure = false;
  let lastOutputAt = Number.NEGATIVE_INFINITY;
  /** Its last audio is still arriving: a stop under way, never killed then. */
  const finishing = () => Date.now() - lastOutputAt < 1_000;
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((resolve) => { resolveDone = resolve; });
  let settleStartup = () => {};
  const startup = new Promise<void>((resolve) => { settleStartup = resolve; });
  // Both deadlines are judged on the same watchdog tick, by the stall clock:
  // a Mac too busy to run this process on time must not kill a helper whose
  // first samples are waiting in the pipe.
  const watchdog = setInterval(() => {
    const now = Date.now();
    const silent = stall.silentFor(now);
    if (requestedStop || endingForFailure) return;
    if (!clock) {
      if (silent < startupTimeoutMs) return;
      endingForFailure = true;
      failureReason = 'startup-timeout';
      failure = 'No microphone samples arrived before the startup deadline. Check the selected input and microphone access.';
      // Optional system audio must not wait forever for a microphone that never
      // opens. Release it before waiting for this child to terminate and retry.
      settleStartup();
      options.onState({ state: 'starting', code: 'microphone_no_audio',
        message: failure });
      void stopAudioHelper(child, finishing);
      return;
    }
    // Silence that keeps arriving is not a stall: what it says is judged from its level (capture-health.ts).
    if (silent >= (options.stalledTimeoutMs ?? 8000)) {
      endingForFailure = true;
      failureReason = 'stalled';
      failure = 'Microphone stopped delivering audio. Check Sound → Input and reconnect your microphone.';
      void stopAudioHelper(child, finishing);
    }
  }, watchdogTickMs);
  watchdog.unref();

  const publish = (chunk: ReturnType<PcmS16leChunker['flush']>) => {
    if (!chunk || clock === undefined) return;
    const durationMilliseconds = (chunk.endFrame - chunk.startFrame) * 1_000 /
      LIVE_CAPTURE_SAMPLE_RATE;
    if (durationMilliseconds < minimumChunkMilliseconds) return;
    const originOffset = Math.max(0, clock.originUnixMs - options.sessionStartedAtUnixMs);
    const startSeconds = (originOffset + chunk.startFrame * 1_000 / LIVE_CAPTURE_SAMPLE_RATE) / 1_000;
    const endSeconds = (originOffset + chunk.endFrame * 1_000 / LIVE_CAPTURE_SAMPLE_RATE) / 1_000;
    const level = pcmS16leSignalLevel(chunk.pcm);
    const raised = gain.raise(chunk.pcm);
    roomKnown = true;
    const audible = hasAudiblePcmSignal(chunk.pcm) || raised.voiced;
    const path = writeLivePcmChunk({ ...chunk, pcm: raised.pcm }, 'microphone');
    try {
      options.onChunk(Object.freeze({
        path,
        startSeconds,
        endSeconds,
        sequence: chunk.sequence,
        source: 'microphone' as const,
        audible,
        level,
        ...(raised.gainDb > 0 ? { gainDb: raised.gainDb } : {}),
        clock,
      }));
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
      failureReason = 'chunk-error';
      endingForFailure = true;
      void stopAudioHelper(child, finishing);
    }
  };

  options.onState({ state: 'starting', message: 'Opening microphone…' });
  const recorder = options.command
    ? { command: options.command, args: options.commandArgs ?? SOX_ARGUMENTS }
    : defaultMicrophoneRecorder(options.deviceUid ? { deviceUid: options.deviceUid } : {});
  const child = spawn(recorder.command, [...recorder.args], {
    // Its own process group: the helper relaunches itself, and only a group
    // signal reaches that copy once its proxy can no longer forward one.
    stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  });

  let stderr = '';
  child.stderr?.on('data', (data: Buffer) => {
    lastOutputAt = Date.now();
    stderr = (stderr + data.toString()).slice(-2_000);
  });
  child.stdout?.on('data', (data: Buffer) => {
    lastOutputAt = Date.now();
    if (endingForFailure) return;
    stall.data();
    if (clock === undefined) {
      settleStartup();
      const firstDataAtUnixMs = Date.now();
      clock = Object.freeze({
        kind: 'process-start-estimate' as const,
        originUnixMs: captureStartedAtUnixMs,
        sampleRate: LIVE_CAPTURE_SAMPLE_RATE,
        uncertaintyMs: Math.max(1, firstDataAtUnixMs - captureStartedAtUnixMs),
      });
      options.onState({ state: 'active', message: 'Microphone input connected' });
      // The helper sends samples and nothing about its input: no device, transport, rate or buffer.
      // Its own rebuilds on an input change are not seen here either.
      options.onOpened?.(Object.freeze({ reason: attempt === 1 ? 'start' as const : 'restart' as const,
        missing: Object.freeze(['deviceId', 'transport', 'sampleRate', 'bufferFrames'] as const) }));
    }
    arrivals.note(data.byteLength, lastOutputAt);
    if (resumedAtUnixMs !== undefined && !paused) chunker.dropUntil(arrivals.capturedBefore(resumedAtUnixMs));
    if (options.onLevel) {
      // Every sample counts toward the next level, so nothing between two levels goes unseen,
      // and nothing that goes with the pause is heard.
      const unheard = paused ? data.byteLength : Math.min(data.byteLength, chunker.bytesToDrop);
      let offset = 0;
      if (splitByte !== undefined && data.byteLength > 0) {
        if (unheard === 0) hear((((data[0]! << 8) | splitByte) << 16) >> 16);
        offset = 1;
      }
      if (unheard > offset) offset += (unheard - offset) & ~1;
      for (; offset + 1 < data.byteLength; offset += 2) hear(data.readInt16LE(offset));
      splitByte = offset < data.byteLength ? data[offset] : undefined;
      const now = Date.now();
      if (!paused && now - lastLevelUpdate >= 500 && heardSamples > 0) {
        lastLevelUpdate = now;
        const rms = Math.sqrt(heardSquares / heardSamples);
        const early = earlyRoom.toSorted((left, right) => left - right);
        const room = (roomKnown ? gain.room : undefined) ?? early[Math.floor(early.length / 10)] ?? 0;
        const voiced = heardPeak >= HEARD_CLEARLY_PEAK && rms >= room * 10 ** (VOICE_ABOVE_ROOM_DB / 20);
        options.onLevel(Object.freeze({ peak: heardPeak, rms, rmsDbfs: rms === 0 ? Number.NEGATIVE_INFINITY : 20 * Math.log10(rms / 32_768), voiced }));
        heardPeak = 0; heardSquares = 0; heardSamples = 0;
      }
    }
    for (const chunk of chunker.append(data)) if (!paused) publish(chunk);
    if (!paused && chunker.bytesToDrop === 0) resumedAtUnixMs = undefined;
  });
  child.on('error', (error) => { failure = error.message; failureReason = 'spawn-error'; });
  onChildSettled(child, (code, signal) => {
    clearInterval(watchdog);
    settleStartup();
    const last = chunker.flush();
    if (!paused) publish(last);
    const state: SystemAudioCaptureState = requestedStop ? 'stopped' : 'unavailable';
    const recordedStderr = stderr.trim();
    if (!requestedStop && code === MICROPHONE_PERMISSION_EXIT_CODE) {
      failureReason = 'permission';
      failure = recordedStderr || 'Microphone access is off for Seashell Microphone. Run seashell meeting microphone setup.';
    }
    const exitDescription = signal ? `signal ${signal}` : `exit ${code ?? 'unknown'}`;
    options.onState({
      state,
      ...(requestedStop
        ? {}
        : {
            code: failureReason === 'startup-timeout' ? 'microphone_no_audio'
              : failureReason === 'permission' ? 'microphone_permission' : 'microphone_stopped',
            message: failureReason === 'permission' ? failure!
              : `${failure ?? 'Microphone capture ended unexpectedly.'} Attempt ${attempt}: ${exitDescription}.${recordedStderr ? ` Recorder: ${recordedStderr}` : ''}`,
            diagnostic: Object.freeze({ attempt, ...(child.pid === undefined ? {} : { pid: child.pid }),
              reason: failureReason, exitCode: code, signal,
              ...(recordedStderr ? { stderr: recordedStderr } : {}),
            }),
          }),
    });
    resolveDone();
  }, { group: true });

  return {
    process: child,
    done,
    startup,
    pause() {
      if (requestedStop || paused) return;
      // Everything heard up to the pause is kept.
      try { publish(chunker.flush()); } catch { /* Lost to a full disk; the input stays open. */ }
      paused = true;
    },
    resume() {
      if (requestedStop || !paused) return;
      paused = false;
      // Everything heard before now goes with the pause: what has arrived, and
      // what a busy loop has yet to read, at sample precision (PcmArrivals).
      resumedAtUnixMs = Date.now();
      chunker.dropUntil(arrivals.capturedBefore(resumedAtUnixMs));
      heardPeak = 0; heardSquares = 0; heardSamples = 0;
    },
    stop() {
      if (requestedStop) return;
      requestedStop = true;
      clearInterval(watchdog);
      // SIGINT is the clean stop for the native helper and for SoX alike.
      void stopAudioHelper(child, finishing, 'SIGINT');
    },
  };
}
