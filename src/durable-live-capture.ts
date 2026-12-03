import { randomUUID } from 'crypto';
import { unlinkSync } from 'fs';
import { startMeetSpeakerReader, type MeetBrowserMode, type MeetProbe, type MeetSpeaker } from './meet-speakers.ts';
import type { TranscriptSegment } from './transcript-types.ts';
import {
  CaptureSessionStore,
  type CaptureSessionManifest,
  type CommittedCaptureChunk,
} from './capture-session.ts';
import { CaptureHealthTracker, CaptureHealthWriter, type CaptureHealthSnapshot } from './capture-health.ts';
import type { CallMicrophoneChoice } from './call-microphone.ts';
import {
  startMicrophoneCapture,
  type MicrophoneCaptureHandle,
} from './live-microphone.ts';
import {
  LIVE_CAPTURE_SAMPLE_RATE,
  startSystemAudioCapture,
  type PcmSignalLevel,
  type SystemAudioCaptureHandle,
  type SystemAudioCaptureState,
} from './live-system-audio.ts';
import { screenFilmedNotice, startVideoTrack, type VideoCaptureRequest, type VideoState, type VideoTrackHandle } from './video-capture.ts';
import { signalProcessGroup } from './process-lifecycle.ts';

/**
 * The longest a stop waits for its sources. Each settles before this on its
 * own (a helper is killed by AUDIO_HELPER_STOP_LIMIT_MS); past it, whatever still
 * holds on is killed and the meeting is saved with the audio that arrived, so
 * no helper can keep a recording, or the watcher behind it, open forever.
 */
export const CAPTURE_STOP_DEADLINE_MS = 20_000;

export interface DurableLiveCaptureStatus {
  readonly microphone: SystemAudioCaptureState;
  readonly systemAudio: SystemAudioCaptureState;
  readonly microphoneLevel?: PcmSignalLevel;
  readonly systemAudioLevel?: PcmSignalLevel;
  readonly durableChunks: number;
  readonly health?: CaptureHealthSnapshot;
  readonly audioSavedThroughMs?: number;
  /** Only when video was asked for. */
  readonly video?: VideoState;
}

export interface DurableLiveCaptureHandle {
  readonly sessionId: string;
  readonly manifestPath: string;
  readonly store: CaptureSessionStore;
  readonly health?: CaptureHealthSnapshot;
  readonly speakerFor?: (segment: TranscriptSegment) => MeetSpeaker | undefined;
  /**
   * Let go of the microphone and keep everything else recording: the call app
   * released its own, and holding it would keep a Bluetooth headset in call
   * mode. The session stays open, on the same clock.
   */
  releaseMicrophone?(): void;
  /** Open the microphone again after releaseMicrophone, when the call comes back. */
  reopenMicrophone?(): void;
  /**
   * Record another input, to follow the call's (call-microphone.ts). The new
   * microphone opens beside the old, which records on until the new one's
   * first samples arrive, so nothing is lost to the change; if it cannot open,
   * the old one carries on. False when no change was started.
   */
  switchMicrophone?(choice: CallMicrophoneChoice): boolean;
  /**
   * Hold the recording for a possible resume. The helpers keep running, so
   * the tap, the aggregate device and the microphone stay open, and nothing
   * is rebuilt when the call comes back; but nothing they hear is kept. The
   * session clock runs on, so the pause is a gap in one timeline. The Meet
   * reader and any video stop meanwhile: neither may watch a call that ended.
   */
  pause?(reason?: string): void;
  /** Keep what the helpers hear again, from now, in the same processes. */
  resume?(): void;
  stop(reason?: string): Promise<CaptureSessionManifest>;
}

export interface StartDurableLiveCaptureOptions {
  readonly speakerBrowser?: MeetBrowserMode | 'off';
  readonly onMeetStatus?: (status: MeetProbe) => void;
  readonly libraryDir: string;
  readonly sessionId?: string;
  readonly startedAt?: Date;
  readonly microphone?: boolean;
  /** Which input the microphone records, and why; the default input when absent (call-microphone.ts). */
  readonly microphoneChoice?: CallMicrophoneChoice;
  readonly systemAudio?: boolean;
  readonly chunkMilliseconds?: number;
  readonly onStatus?: (status: DurableLiveCaptureStatus) => void;
  readonly onCommittedChunk?: (chunk: CommittedCaptureChunk) => void;
  readonly onError?: (error: Error) => void;
  readonly microphoneStarter?: typeof startMicrophoneCapture;
  readonly systemAudioStarter?: typeof startSystemAudioCapture;
  /** Also record the call's window or a display. Video never holds up or fails audio: its problems are warnings. */
  readonly video?: VideoCaptureRequest;
  readonly videoStarter?: typeof startVideoTrack;
  /** Tests only: CAPTURE_STOP_DEADLINE_MS. */
  readonly stopDeadlineMs?: number;
}

/** A microphone opening on another input, beside the one recording, until it opens or fails. */
interface IncomingMicrophone {
  readonly token: object;
  readonly choice: CallMicrophoneChoice;
  handle?: MicrophoneCaptureHandle;
  outcome?: 'opened' | 'failed';
}

function sessionId(now: Date): string {
  return `meeting-${now.toISOString().replace(/\D/gu, '').slice(0, 14)}-${randomUUID().slice(0, 8)}`;
}

/** Capture both sources durably without starting any inference process. */
export function startDurableLiveCapture(
  options: StartDurableLiveCaptureOptions,
): DurableLiveCaptureHandle {
  const startedAt = options.startedAt ?? new Date();
  const store = new CaptureSessionStore({
    libraryDir: options.libraryDir,
    sessionId: options.sessionId ?? sessionId(startedAt),
    startedAtUnixMs: startedAt.getTime(),
    createdAt: startedAt.toISOString(),
  });
  let microphoneState: SystemAudioCaptureState = options.microphone === false ? 'unavailable' : 'starting';
  let systemAudioState: SystemAudioCaptureState = options.systemAudio === false ? 'unavailable' : 'starting';
  let microphoneLevel: PcmSignalLevel | undefined;
  let systemAudioLevel: PcmSignalLevel | undefined;
  let microphone: MicrophoneCaptureHandle | undefined;
  /** Microphones let go of with releaseMicrophone; stop waits for them to close too. */
  const releasedMicrophones: MicrophoneCaptureHandle[] = [];
  /** Only the current microphone's callbacks speak for its health; a released one's last chunk is still saved. */
  let microphoneToken: object | undefined;
  let microphoneReleased = false;
  /** The input the microphone records now; a reopened microphone takes it too. */
  let microphoneChoice = options.microphoneChoice;
  /** A microphone opening on another input, until its first samples arrive or it fails (switchMicrophone). */
  let incoming: IncomingMicrophone | undefined;
  /** Inputs that could not be opened beside the recording one: not tried again in this capture. */
  const unopenable = new Set<string>();
  let systemAudio: SystemAudioCaptureHandle | undefined;
  let video: VideoTrackHandle | undefined;
  /** Videos stopped by a pause; stop waits for them to close too. */
  const pausedVideos: VideoTrackHandle[] = [];
  let paused = false;
  let videoState: VideoState | undefined = options.video ? 'starting' : undefined;
  let stopping: Promise<CaptureSessionManifest> | undefined;
  let captureFailure: Error | undefined;
  let audioSavedThroughMs = 0;
  const health = new CaptureHealthTracker({ microphone: options.microphone, systemAudio: options.systemAudio });
  if (microphoneChoice && options.microphone !== false) health.microphoneDevice(microphoneChoice);
  if (videoState) health.video(videoState);
  const healthWriter = new CaptureHealthWriter(store.root);
  let healthWriteFailed = false;

  const status = (force = false) => {
    try { healthWriter.write(health.snapshot, force); }
    catch {
      if (!healthWriteFailed) options.onError?.(new Error('Capture continues, but its source-health status could not be saved.'));
      healthWriteFailed = true;
    }
    options.onStatus?.(Object.freeze({
      microphone: microphoneState,
      systemAudio: systemAudioState,
      ...(microphoneLevel === undefined ? {} : { microphoneLevel }),
      ...(systemAudioLevel === undefined ? {} : { systemAudioLevel }),
      durableChunks: store.manifest.chunks.length,
      audioSavedThroughMs,
      health: health.snapshot,
      ...(videoState === undefined ? {} : { video: videoState }),
    }));
  };
  const fail = (error: unknown) => {
    const normalized = error instanceof Error ? error : new Error(String(error));
    captureFailure ??= normalized;
    options.onError?.(normalized);
  };
  const commit = (chunk: Parameters<CaptureSessionStore['commitChunkAsync']>[0]) => {
    void store.commitChunkAsync(chunk).then(committed => {
      audioSavedThroughMs = Math.max(audioSavedThroughMs, committed.endMs);
      status();
      try { options.onCommittedChunk?.(committed); }
      catch (error) { options.onError?.(error instanceof Error ? error : new Error(String(error))); }
    }).catch((error: unknown) => {
      try { unlinkSync(chunk.sourcePath); } catch {}
      fail(error);
    });
  };

  /** Each input the microphone is set to record is kept in the capture's journal, with why. Diagnostics: never allowed to stop the audio. */
  const noteMicrophone = (choice: CallMicrophoneChoice, outcome: 'chosen' | 'could-not-open') => {
    void store.recordMicrophoneInputAsync(choice, outcome).catch(() => {});
  };
  /** Let go of a microphone still opening on another input: the recording is pausing, letting go, or stopping. */
  const abandonIncoming = () => {
    const next = incoming;
    incoming = undefined;
    if (!next?.handle) return;
    releasedMicrophones.push(next.handle);
    next.handle.stop();
  };
  /** The microphone that was opening on another input opened or failed: it takes over, or goes. */
  const settleIncoming = () => {
    const next = incoming;
    if (!next?.handle || !next.outcome) return;
    if (next.outcome === 'failed' || stopping || paused || microphoneReleased || !microphone) {
      abandonIncoming();
      if (next.outcome === 'failed') {
        if (next.choice.deviceUid) unopenable.add(next.choice.deviceUid);
        noteMicrophone(next.choice, 'could-not-open');
      }
      return;
    }
    incoming = undefined;
    const outgoing = microphone;
    microphone = next.handle;
    microphoneToken = next.token;
    microphoneChoice = next.choice;
    releasedMicrophones.push(outgoing);
    outgoing.stop();
    microphoneState = 'active';
    health.microphoneDevice(next.choice);
    noteMicrophone(next.choice, 'chosen');
    status(true);
  };
  const startMicrophone = (token: object, deviceUid: string | undefined) => {
    const current = () => microphoneToken === token;
    return (options.microphoneStarter ?? startMicrophoneCapture)({
      sessionStartedAtUnixMs: startedAt.getTime(),
      ...(options.chunkMilliseconds === undefined ? {} : { chunkMilliseconds: options.chunkMilliseconds }),
      ...(deviceUid ? { deviceUid } : {}),
      onChunk: (chunk) => {
        if (current()) health.pcm('microphone', chunk.level, chunk.audible);
        commit({
          sourcePath: chunk.path,
          trackId: 'microphone',
          startSeconds: chunk.startSeconds,
          endSeconds: chunk.endSeconds,
          audible: chunk.audible,
          ...(chunk.gainDb === undefined ? {} : { gainDb: chunk.gainDb }),
          clock: chunk.clock,
        });
      },
      onLevel: (level) => {
        if (!current()) return;
        microphoneLevel = level; health.pcm('microphone', level); status();
      },
      // Diagnostics: never allowed to stop the audio.
      onOpened: (opened) => { void store.recordSourceOpenedAsync('microphone', opened).catch(() => {}); },
      // The input it was asked for failed; it records the default input from now on.
      onDeviceFallback: () => {
        if (!current() || !microphoneChoice?.deviceUid) return;
        noteMicrophone(microphoneChoice, 'could-not-open');
        microphoneChoice = { reason: 'call-device-failed' };
        health.microphoneDevice(microphoneChoice);
        noteMicrophone(microphoneChoice, 'chosen');
        status(true);
      },
      onState: (update) => {
        if (incoming?.token === token) {
          // Its first samples, or a failure before them, settle it; nothing it says speaks for the recording.
          const failed = update.state === 'unavailable' || update.state === 'stopped' || update.code !== undefined;
          if (update.state !== 'active' && !failed) return;
          incoming.outcome ??= update.state === 'active' && !failed ? 'opened' : 'failed';
          settleIncoming();
          return;
        }
        if (!current()) return;
        microphoneState = update.state;
        health.state('microphone', update);
        if (update.state === 'unavailable') fail(new Error(update.message ?? 'Microphone unavailable'));
        status();
      },
    });
  };
  const openMicrophone = () => {
    const token = {};
    microphoneToken = token;
    try {
      microphone = startMicrophone(token, microphoneChoice?.deviceUid);
      if (paused) microphone.pause?.();
    } catch (error) {
      microphoneState = 'unavailable';
      const normalized = error instanceof Error ? error : new Error(String(error));
      health.state('microphone', { state: 'unavailable', code: 'microphone_start_failed', message: normalized.message });
      fail(normalized);
    }
  };
  if (options.microphone !== false) {
    openMicrophone();
    if (microphoneChoice) noteMicrophone(microphoneChoice, 'chosen');
  }
  if (options.systemAudio !== false) {
    try {
      systemAudio = (options.systemAudioStarter ?? startSystemAudioCapture)({
        startAfter: microphone?.startup,
        sessionStartedAtUnixMs: startedAt.getTime(),
        ...(options.chunkMilliseconds === undefined ? {} : { chunkMilliseconds: options.chunkMilliseconds }),
        onChunk: (chunk) => {
          health.pcm('systemAudio', chunk.level, chunk.audible);
          commit({
            sourcePath: chunk.path,
            trackId: 'system-audio',
            startSeconds: chunk.startSeconds,
            endSeconds: chunk.endSeconds,
            audible: chunk.audible,
            clock: chunk.clock,
          });
        },
        onDiscontinuity: (event) => {
          if (event.reason === 'capture-overrun') {
            health.dropped('systemAudio', event.durationFrames / LIVE_CAPTURE_SAMPLE_RATE);
            status();
          }
          void store.recordDiscontinuityAsync({
            trackId: 'system-audio',
            atSeconds: event.atFrame / LIVE_CAPTURE_SAMPLE_RATE,
            durationSeconds: event.durationFrames / LIVE_CAPTURE_SAMPLE_RATE,
            reason: event.reason,
          }).catch(fail);
        },
        onLevel: (level) => { systemAudioLevel = level; health.pcm('systemAudio', level); status(); },
        onOpened: (opened) => { void store.recordSourceOpenedAsync('system-audio', opened).catch(() => {}); },
        // Said, never fatal: the audio carries on under the other permission.
        onWarning: (message) => options.onError?.(new Error(message)),
        onState: (update) => {
          systemAudioState = update.state;
          health.state('systemAudio', update);
          // A surviving source remains useful; fail stop only when no chunks exist.
          if (update.state === 'unavailable') fail(new Error(update.message ?? 'Computer audio unavailable'));
          status();
        },
      });
    } catch (error) {
      // System audio is optional; keep the microphone handle reachable so it
      // can flush its final chunk and stop normally after a startup failure.
      systemAudioState = 'unavailable';
      health.state('systemAudio', { state: 'unavailable', code: 'system_audio_start_failed',
        message: error instanceof Error ? error.message : String(error) });
      fail(error);
    }
  }
  const openVideo = () => {
    if (!options.video) return;
    // A warning, not fail(): a missing video must never mark the audio as failed.
    const warn = (message: string) => options.onError?.(new Error(message));
    try {
      video = (options.videoStarter ?? startVideoTrack)({
        request: options.video,
        sessionStartedAtUnixMs: store.manifest.startedAtUnixMs,
        nextSegment: () => store.nextVideoSegment(),
        onSegment: (segment) => store.recordVideoSegmentAsync(segment),
        onState: (state) => { videoState = state; health.video(state); status(); },
        onWarning: warn,
        // What is filmed shows with the recording. A whole display one recording asked for is also said aloud,
        // as a notice; one the person films during every call is their choice, and the recording line says it calmly.
        onTarget: (filming) => {
          health.video(videoState ?? 'starting', filming);
          if (filming.kind === 'display' && !filming.chosen) warn(screenFilmedNotice(filming));
          status();
        },
      });
    } catch (error) {
      videoState = 'unavailable';
      health.video('unavailable');
      warn(`Video was not recorded: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  openVideo();
  status();

  const readsMeet = options.systemAudio !== false && options.speakerBrowser !== undefined && options.speakerBrowser !== 'off';
  const startMeet = () => readsMeet
    ? startMeetSpeakerReader({ browser: options.speakerBrowser as MeetBrowserMode, store, onStatus: options.onMeetStatus }) : undefined;
  let meetReader = startMeet();

  return Object.freeze({
    sessionId: store.manifest.sessionId,
    manifestPath: store.manifestPath,
    store,
    get health() { return health.snapshot; },
    ...(readsMeet ? { speakerFor: (segment: TranscriptSegment) => meetReader?.speakerFor(segment) } : {}),
    releaseMicrophone() {
      if (stopping || microphoneReleased || !microphone) return;
      abandonIncoming();
      microphoneReleased = true;
      const released = microphone;
      microphoneToken = undefined;
      microphone = undefined;
      releasedMicrophones.push(released);
      released.stop();
      microphoneState = 'stopped';
      microphoneLevel = undefined;
      health.release('microphone');
      status(true);
    },
    reopenMicrophone() {
      if (stopping || !microphoneReleased) return;
      microphoneReleased = false;
      openMicrophone();
      status(true);
    },
    switchMicrophone(choice: CallMicrophoneChoice) {
      if (stopping || paused || microphoneReleased || !microphone || incoming || choice.deviceUid === microphoneChoice?.deviceUid ||
        (choice.deviceUid !== undefined && unopenable.has(choice.deviceUid))) return false;
      const next: IncomingMicrophone = { token: {}, choice };
      incoming = next;
      try { next.handle = startMicrophone(next.token, choice.deviceUid); }
      catch {
        incoming = undefined;
        noteMicrophone(choice, 'could-not-open');
        return false;
      }
      // A starter may answer before it returns.
      settleIncoming();
      return true;
    },
    pause(reason = 'meeting-paused') {
      if (stopping || paused) return;
      paused = true;
      meetReader?.stop();
      meetReader = undefined;
      if (video) { pausedVideos.push(video); video.stop(); video = undefined; }
      abandonIncoming();
      microphone?.pause?.();
      systemAudio?.pause?.();
      microphoneLevel = undefined;
      systemAudioLevel = undefined;
      // After the audio up to the pause is saved: each saved chunk marks the session recording.
      void store.drainCommits().then(() => {
        if (paused && !stopping) store.setStatus('paused', reason);
      }).catch((error: unknown) => options.onError?.(error instanceof Error ? error : new Error(String(error))));
      status(true);
    },
    resume() {
      if (stopping || !paused) return;
      paused = false;
      health.resume();
      microphone?.resume?.();
      systemAudio?.resume?.();
      meetReader = startMeet();
      openVideo();
      try { store.setStatus('recording', 'resumed'); }
      catch (error) { options.onError?.(error instanceof Error ? error : new Error(String(error))); }
      status(true);
    },
    stop(reason = 'meeting-signal-ended') {
      if (stopping) return stopping;
      meetReader?.stop();
      abandonIncoming();
      microphone?.stop();
      systemAudio?.stop();
      video?.stop();
      // Video settles on its own deadline and never rejects.
      let deadline: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<'late'>((resolve) => {
        deadline = setTimeout(() => resolve('late'), options.stopDeadlineMs ?? CAPTURE_STOP_DEADLINE_MS);
      });
      const microphones = [...releasedMicrophones, ...(microphone ? [microphone] : [])];
      const videos = [...pausedVideos, ...(video ? [video] : [])];
      stopping = Promise.race([Promise.all([...microphones.map((handle) => handle.done), systemAudio?.done,
        ...videos.map((handle) => handle.done)]), late]).then(async (outcome) => {
        clearTimeout(deadline);
        if (outcome === 'late') {
          for (const handle of [...microphones, systemAudio]) if (handle?.process) signalProcessGroup(handle.process, 'SIGKILL');
          options.onError?.(new Error('Capture did not stop in time. The audio saved so far is kept.'));
        }
        await store.drainCommits();
        if (captureFailure && store.manifest.chunks.length === 0) {
          store.setStatus('interrupted', 'capture-source-failed');
          throw captureFailure;
        }
        return store.setStatus('captured', reason);
      }).finally(() => {
        // The whole meeting's chunks, including any part before a pause.
        health.stop(Date.now(), store.manifest.chunks);
        status(true);
      });
      return stopping;
    },
  });
}
