import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadCaptureSession, type CaptureChunk } from './capture-session.ts';
import type { CallMicrophoneReason } from './call-microphone.ts';
import type { PcmSignalLevel, SystemAudioStateUpdate } from './live-system-audio.ts';

export type CaptureHealthSource = 'microphone' | 'systemAudio';
/** `released`: Seashell let go of the source on purpose, as when the call app released its microphone. Not a failure. */
export type CaptureHealthState = 'starting' | 'receiving' | 'quiet' | 'reconnecting' | 'unavailable' | 'stopped' | 'disabled' | 'released';
/**
 * quiet: the microphone sends no sound at all, or too little to hold a voice (MICROPHONE_SILENT_CODE, MICROPHONE_FAINT_CODE).
 * one-sided: no longer raised; meetings recorded before rc37 may still carry it. dropped: the Mac was too busy to keep some of it.
 */
export type CaptureHealthWarningKind = 'quiet' | 'reconnecting' | 'unavailable' | 'no-audio' | 'one-sided' | 'dropped';
export interface CaptureHealthWarning {
  readonly kind: CaptureHealthWarningKind;
  readonly message: string;
  readonly code?: string;
  readonly firstAtUnixMs: number;
  readonly lastAtUnixMs: number;
  readonly resolvedAtUnixMs?: number;
}
/** Which input the microphone records, and why (call-microphone.ts). */
export interface CaptureMicrophoneDevice {
  /** Its Core Audio UID; absent for the Mac's default input. */
  readonly uid?: string;
  readonly reason: CallMicrophoneReason;
  readonly sinceUnixMs: number;
}
export interface CaptureSourceHealth {
  readonly state: CaptureHealthState;
  readonly updatedAtUnixMs: number;
  /** PCM arrived. This does not establish audibility or successful recognition. */
  readonly lastPcmAtUnixMs?: number;
  /** Nonquiet signal observed; not a speech/identity verification. */
  readonly lastSignalAtUnixMs?: number;
  readonly code?: string;
  readonly message?: string;
  /**
   * Seconds of this source the Mac was too busy to keep, over the whole
   * meeting: the capture helper's ring filled before Seashell could drain it
   * (capture-overrun). Absent when none was lost.
   */
  readonly lostSeconds?: number;
  /** The microphone only: the input it records, from the recorder's choice, when one was made. */
  readonly device?: CaptureMicrophoneDevice;
  /** At most one entry per kind, retained through recovery and finalization. */
  readonly warnings: readonly CaptureHealthWarning[];
}
/** What your microphone captured compared with the other side, over a whole meeting. */
export interface CaptureCoverage {
  /** Seconds of saved microphone audio with sound in it. */
  readonly yourSideAudibleSeconds: number;
  /** Seconds of saved computer audio with sound in it: the others talking. */
  readonly otherSideAudibleSeconds: number;
  /** Your audible time over theirs. Absent until they have talked for a few minutes. */
  readonly yourSideAudibleShare?: number;
  /** They talked for minutes and your microphone heard almost nothing. */
  readonly yourSideMissing: boolean;
}
export type CaptureVideoState = 'starting' | 'recording' | 'waiting' | 'stopped' | 'unavailable';
/** The video track, when the recording has one: what it films, in words, never a window's title. */
export interface CaptureVideoHealth {
  readonly state: CaptureVideoState;
  /** "the Google Meet window", "display 1, the whole screen". */
  readonly filming?: string;
  /** A whole display was filmed in this recording; said for as long as the recording shows. */
  readonly screenFilmed?: boolean;
  /** That display is filmed because the person films their screen during calls: said calmly, never announced. */
  readonly screenChosen?: boolean;
}
export interface CaptureHealthSnapshot {
  readonly schemaVersion: 1;
  readonly updatedAtUnixMs: number;
  readonly microphone: CaptureSourceHealth;
  readonly systemAudio: CaptureSourceHealth;
  /** Set when capture stops, from the meeting's saved audio. */
  readonly coverage?: CaptureCoverage;
  readonly video?: CaptureVideoHealth;
}
export type CoverageChunk = Pick<CaptureChunk, 'trackId' | 'audible' | 'startMs' | 'endMs'>;

export const YOUR_SIDE_MISSING_NOTICE = "Your side wasn't recorded. Your microphone picked up almost nothing while the others talked.";
export const MICROPHONE_SILENT_CODE = 'microphone_silent';
export const MICROPHONE_SILENT_MESSAGE = "Your microphone is sending no sound at all, not even room noise: your side isn't being recorded. Check it isn't muted on the device itself, and the input chosen in Sound → Input.";
export const MICROPHONE_FAINT_CODE = 'microphone_faint';
export const MICROPHONE_FAINT_MESSAGE = "Your microphone's level is too low to pick up your voice. Turn up its input level in Sound → Input, or choose another microphone.";
/**
 * Silence is never judged as such: listening while the others talk, a quiet
 * room, and a pause between talkers all sound the same, and Seashell records
 * the raw microphone, so muting in the call app does not silence it. What a
 * working microphone never does is go without its room: even at a low input
 * level it sends a noise floor of a few units from its first second (healthy
 * calls measured: no second quieter than a peak of 2, no 15 s below 12 of 32,768).
 * A dead or wrong input, a microphone muted on the device, or the rc32
 * three-channel fault sends digital silence: every sample within this of zero.
 */
const DIGITAL_SILENCE_PEAK = 2;
/** Digital silence from the moment an input opens for this long: it never worked. */
export const SILENT_FROM_START_MS = 15_000;
/** Digital silence for this long once an input has been heard. Healthy calls
 * had stretches of up to 22 s: a headset changing mode, a device muted for a moment. */
export const SILENT_AFTER_SOUND_MS = 45_000;
/** A microphone whose loudest sample stays at or below FAINT_PEAK for this
 * long is too low for a voice, even with the 30 dB Seashell raises a quiet
 * microphone by. Healthy calls' quietest two minutes peaked at 98 or more.
 * Judged on what the microphone sent, before that raising (microphone-gain.ts),
 * which never raises a microphone that is faint or silent by these rules. */
export const FAINT_WINDOW_MS = 120_000;
export const FAINT_PEAK = 8;
/** Either problem ends only once the microphone is heard this clearly, so a
 * level that hovers near the line is said once, not over and over. */
export const HEARD_CLEARLY_PEAK = 32;
/** The faint window is kept as the loudest sample of each of these. */
const FAINT_BUCKET_MS = 10_000;
/** "A few minutes" of the others talking before a meeting's coverage is judged. */
const JUDGE_AFTER_OTHERS_SECONDS = 180;
/** A working microphone hears room sound most of the time: healthy calls measured
 * two to four times the other side's audible time, broken ones 0 to 5 percent. */
const YOUR_SIDE_MISSING_SHARE = 0.1;

const sources = ['microphone', 'systemAudio'] as const;
const states: readonly CaptureHealthState[] = ['starting', 'receiving', 'quiet', 'reconnecting', 'unavailable', 'stopped', 'disabled', 'released'];
const kinds: readonly CaptureHealthWarningKind[] = ['quiet', 'reconnecting', 'unavailable', 'no-audio', 'one-sided', 'dropped'];
const videoStates: readonly CaptureVideoState[] = ['starting', 'recording', 'waiting', 'stopped', 'unavailable'];
/** Warnings that only sound, not just more PCM, resolves. */
const untilSignal: readonly CaptureHealthWarningKind[] = ['quiet', 'one-sided'];
const reasons: readonly CallMicrophoneReason[] = ['call-device', 'call-uses-default', 'call-device-unclear', 'call-device-unknown', 'no-call-app', 'setting-off',
  'call-device-failed'];
/** Warnings about audio already lost: nothing that arrives later resolves them. */
const lasting: readonly CaptureHealthWarningKind[] = ['dropped'];
/** More than this many seconds of a source lost to a busy Mac is said. A few dropped buffers are not. */
export const DROPPED_WARNING_SECONDS = 5;
/** "Your Mac was too busy: 12 s of the other side was not recorded." */
export function droppedMessage(source: CaptureHealthSource, seconds: number): string {
  return `Your Mac was too busy: ${Math.round(seconds)} s of ${source === 'microphone' ? 'your side' : 'the other side'} was not recorded.`;
}
const timestamp = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const clean = (text: string | undefined, limit = 600): string | undefined => text?.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, limit) || undefined;
const label = (source: CaptureHealthSource) => source === 'microphone' ? 'Microphone' : 'Computer audio';

/** What the microphone as last opened has sent, for judging it (microphoneProblem). */
interface MicrophoneInput {
  /** Its first PCM. */
  readonly openedAt: number;
  /** It has sent something above digital silence. */
  heard: boolean;
  /** Since when it has sent only digital silence. */
  silentSince?: number;
  /** Its loudest sample in each FAINT_BUCKET_MS, over the last FAINT_WINDOW_MS. */
  readonly loudest: Array<{ readonly at: number; peak: number }>;
}
type MicrophoneProblem = 'silent' | 'faint';

/** Bounded in-memory projection. Silence is a caution, never a permission verdict. */
export class CaptureHealthTracker {
  #value: CaptureHealthSnapshot;
  readonly #startedAt: number;
  /** Undefined until the microphone as last opened sends PCM. */
  #input?: MicrophoneInput;
  /** What is wrong with the microphone's sound, said until it is heard clearly: kept across a reopened input. */
  #problem?: MicrophoneProblem;
  constructor(options: { microphone?: boolean; systemAudio?: boolean; nowUnixMs?: number } = {}) {
    this.#startedAt = options.nowUnixMs ?? Date.now();
    const initial = (enabled?: boolean): CaptureSourceHealth => ({ state: enabled === false ? 'disabled' : 'starting', updatedAtUnixMs: this.#startedAt, warnings: [] });
    this.#value = { schemaVersion: 1, updatedAtUnixMs: this.#startedAt, microphone: initial(options.microphone), systemAudio: initial(options.systemAudio) };
  }
  get snapshot(): CaptureHealthSnapshot { return this.#value; }
  private set(source: CaptureHealthSource, value: CaptureSourceHealth, now: number): CaptureHealthSnapshot {
    const { code, message, ...fields } = value;
    this.#value = { ...this.#value, updatedAtUnixMs: now, [source]: Object.freeze({ ...fields, updatedAtUnixMs: now,
      ...(code === undefined ? {} : { code }), ...(message === undefined ? {} : { message }),
      warnings: Object.freeze(value.warnings.map(warning => Object.freeze({ ...warning }))) }) };
    return this.#value;
  }
  /** `since`: when what is warned about began, for a warning that is new, or back after it was resolved. */
  private warn(value: CaptureSourceHealth, kind: CaptureHealthWarningKind, message: string, now: number, code?: string, since?: number): CaptureSourceHealth {
    const previous = value.warnings.find(warning => warning.kind === kind);
    const ongoing = previous && previous.resolvedAtUnixMs === undefined;
    const warning: CaptureHealthWarning = { kind, message: clean(message)!, ...(clean(code, 100) ? { code: clean(code, 100) } : {}),
      firstAtUnixMs: ongoing ? previous.firstAtUnixMs : Math.min(now, since ?? previous?.firstAtUnixMs ?? now), lastAtUnixMs: now };
    return { ...value, warnings: [...value.warnings.filter(item => item.kind !== kind), warning] };
  }
  state(source: CaptureHealthSource, update: SystemAudioStateUpdate, nowUnixMs = Date.now()): CaptureHealthSnapshot {
    const previous = this.#value[source];
    if (previous.state === 'disabled' || previous.state === 'stopped') return this.#value;
    const now = Math.max(this.#value.updatedAtUnixMs, nowUnixMs);
    const code = clean(update.code, 100), message = clean(update.message);
    const kind: CaptureHealthWarningKind | undefined = code?.endsWith('_quiet') ? 'quiet'
      : code?.endsWith('_reconnecting') ? 'reconnecting'
      : code?.endsWith('_no_audio') ? 'no-audio'
      : update.state === 'unavailable' ? 'unavailable' : undefined;
    const state: CaptureHealthState = kind === 'quiet' ? 'quiet' : kind === 'reconnecting' ? 'reconnecting'
      : update.state === 'active' ? 'receiving' : update.state === 'ready' ? 'starting'
      : update.state === 'starting' && previous.state === 'reconnecting' ? 'reconnecting' : update.state;
    let value: CaptureSourceHealth = { ...previous, state, code, message };
    if (kind) value = this.warn(value, kind, message ?? `${label(source)} ${kind === 'no-audio' ? 'has not supplied audio yet' : kind}.`, now, code);
    // Each attempt opens the input afresh, and is judged afresh.
    if (source === 'microphone' && update.state === 'starting') this.#input = undefined;
    return this.set(source, value, now);
  }
  /**
   * PCM arrived, with its level: the loudest sample and energy of what
   * arrived since the last call, or a whole chunk's. The microphone's sound is
   * judged for what a working microphone never does (microphoneProblem).
   * Computer audio is never: silence on the other side, between talkers or
   * before anyone joins, is normal, and its failures are said where they
   * happen (live-system-audio.ts).
   */
  pcm(source: CaptureHealthSource, level?: PcmSignalLevel, audible?: boolean, nowUnixMs = Date.now()): CaptureHealthSnapshot {
    const previous = this.#value[source];
    if (previous.state === 'disabled' || previous.state === 'stopped' || previous.state === 'released') return this.#value;
    const now = Math.max(this.#value.updatedAtUnixMs, nowUnixMs);
    // This mirrors only the capture meter's signal floor, not speech recognition; or, for the
    // microphone, a voice standing out from its room, however quiet the microphone.
    const signal = audible === true || (audible === undefined && Boolean(level && (level.voiced === true || (level.peak >= 64 && level.rmsDbfs >= -60))));
    const problem = source === 'microphone' ? this.microphoneProblem(level, audible, now) : undefined;
    const code = problem === 'silent' ? MICROPHONE_SILENT_CODE : problem === 'faint' ? MICROPHONE_FAINT_CODE : undefined;
    const message = problem === 'silent' ? MICROPHONE_SILENT_MESSAGE : problem === 'faint' ? MICROPHONE_FAINT_MESSAGE : undefined;
    // The microphone's own judgement ends its quiet warning; another source's ends with sound.
    const heard = source === 'microphone' ? !problem : signal;
    let value: CaptureSourceHealth = {
      ...previous, state: problem ? 'quiet' : 'receiving', lastPcmAtUnixMs: now,
      ...(signal ? { lastSignalAtUnixMs: now } : {}),
      code, message,
      warnings: previous.warnings.map(warning => warning.resolvedAtUnixMs === undefined && !lasting.includes(warning.kind) &&
        (!untilSignal.includes(warning.kind) || heard) ? { ...warning, resolvedAtUnixMs: now } : warning),
    };
    if (problem && !previous.warnings.some(warning => warning.kind === 'quiet' && warning.code === code && warning.resolvedAtUnixMs === undefined)) {
      const since = problem === 'silent' ? this.#input?.silentSince : Math.max(this.#input?.openedAt ?? now, now - FAINT_WINDOW_MS);
      value = this.warn(value, 'quiet', message!, now, code, since);
    }
    return this.set(source, value, now);
  }
  /**
   * What is wrong with the microphone's sound, if anything: digital silence
   * for SILENT_FROM_START_MS from the moment its input opens, or for
   * SILENT_AFTER_SOUND_MS once it has been heard; or nothing louder than
   * FAINT_PEAK for FAINT_WINDOW_MS. Either is said until a sample reaches
   * HEARD_CLEARLY_PEAK, and faint gives way to silent, never back.
   */
  private microphoneProblem(level: PcmSignalLevel | undefined, audible: boolean | undefined, now: number): MicrophoneProblem | undefined {
    const input = this.#input ??= { openedAt: now, heard: false, loudest: [] };
    const peak = level?.peak ?? (audible === true ? Number.POSITIVE_INFINITY : undefined);
    // A chunk with no level says nothing about how loud it was.
    if (peak === undefined) return this.#problem;
    if (peak > DIGITAL_SILENCE_PEAK) { input.heard = true; input.silentSince = undefined; }
    else input.silentSince ??= now;
    const bucket = input.loudest.at(-1);
    if (bucket && now - bucket.at < FAINT_BUCKET_MS) bucket.peak = Math.max(bucket.peak, peak);
    else input.loudest.push({ at: now, peak });
    while (input.loudest.length && now - input.loudest[0]!.at > FAINT_WINDOW_MS + FAINT_BUCKET_MS) input.loudest.shift();
    if (peak >= HEARD_CLEARLY_PEAK) this.#problem = undefined;
    const silentFor = input.silentSince === undefined ? 0 : now - input.silentSince;
    if (silentFor >= (input.heard ? SILENT_AFTER_SOUND_MS : SILENT_FROM_START_MS)) this.#problem = 'silent';
    else if (!this.#problem && now - input.openedAt >= FAINT_WINDOW_MS && input.loudest.every(bucket => bucket.peak <= FAINT_PEAK)) this.#problem = 'faint';
    return this.#problem;
  }
  /**
   * The input the microphone records, chosen at the start or changed to
   * follow the call's (call-microphone.ts). A new input is judged afresh.
   */
  microphoneDevice(device: { readonly deviceUid?: string; readonly reason: CallMicrophoneReason }, nowUnixMs = Date.now()): CaptureHealthSnapshot {
    const previous = this.#value.microphone;
    if (previous.state === 'disabled' || previous.state === 'stopped') return this.#value;
    const now = Math.max(this.#value.updatedAtUnixMs, nowUnixMs);
    this.#input = undefined;
    const uid = clean(device.deviceUid, 512);
    return this.set('microphone', { ...previous, device: Object.freeze({ ...(uid ? { uid } : {}), reason: device.reason, sinceUnixMs: now }) }, now);
  }
  /**
   * Audio the Mac was too busy to keep: the capture helper's ring filled
   * before Seashell drained it. Counted over the meeting, and said once it
   * passes DROPPED_WARNING_SECONDS, with the running total.
   */
  dropped(source: CaptureHealthSource, seconds: number, nowUnixMs = Date.now()): CaptureHealthSnapshot {
    const previous = this.#value[source];
    if (previous.state === 'disabled' || !Number.isFinite(seconds) || seconds <= 0) return this.#value;
    const now = Math.max(this.#value.updatedAtUnixMs, nowUnixMs);
    const lostSeconds = Math.round(((previous.lostSeconds ?? 0) + seconds) * 1_000) / 1_000;
    let value: CaptureSourceHealth = { ...previous, lostSeconds };
    const said = previous.warnings.find(warning => warning.kind === 'dropped')?.message;
    const message = droppedMessage(source, lostSeconds);
    if (lostSeconds > DROPPED_WARNING_SECONDS && said !== message) value = this.warn(value, 'dropped', message, now, `${source === 'microphone' ? 'microphone' : 'system_audio'}_dropped`);
    return this.set(source, value, now);
  }
  /**
   * The recording kept nothing while it waited for the call to resume, and
   * now keeps it again. The microphone's sound is judged from here, as for a
   * fresh start; warnings already raised stay with the meeting.
   */
  resume(_nowUnixMs = Date.now()): CaptureHealthSnapshot {
    this.#input = undefined;
    return this.#value;
  }
  /**
   * Seashell let go of the source on purpose: the call app released its
   * microphone, so a headset can leave call mode. Opening it again starts it afresh.
   */
  release(source: CaptureHealthSource, nowUnixMs = Date.now()): CaptureHealthSnapshot {
    const previous = this.#value[source];
    if (previous.state === 'disabled' || previous.state === 'stopped') return this.#value;
    return this.set(source, { ...previous, state: 'released', code: undefined,
      message: `${label(source)} released: the call let go of it.` }, Math.max(this.#value.updatedAtUnixMs, nowUnixMs));
  }
  /** What the video track is doing and filming. Once a display is filmed, that stays said, and how. */
  video(state: CaptureVideoState, filming?: { readonly kind: 'window' | 'display'; readonly name: string; readonly chosen?: boolean },
    nowUnixMs = Date.now()): CaptureHealthSnapshot {
    const previous = this.#value.video;
    const name = clean(filming?.name, 100) ?? previous?.filming;
    const screenFilmed = previous?.screenFilmed === true || filming?.kind === 'display';
    const screenChosen = previous?.screenChosen === true || (filming?.kind === 'display' && filming.chosen === true);
    this.#value = { ...this.#value, updatedAtUnixMs: Math.max(this.#value.updatedAtUnixMs, nowUnixMs),
      video: Object.freeze({ state, ...(name ? { filming: name } : {}), ...(screenFilmed ? { screenFilmed: true } : {}),
        ...(screenChosen ? { screenChosen: true } : {}) }) };
    return this.#value;
  }
  /** Pass the meeting's saved chunks to keep its coverage with the final health. */
  stop(nowUnixMs = Date.now(), chunks?: readonly CoverageChunk[]): CaptureHealthSnapshot {
    for (const source of sources) if (this.#value[source].state !== 'disabled') {
      this.set(source, { ...this.#value[source], state: 'stopped', code: undefined, message: undefined }, Math.max(this.#value.updatedAtUnixMs, nowUnixMs));
    }
    if (chunks) {
      const coverage = captureCoverage(chunks, { microphone: this.#value.microphone.state !== 'disabled' });
      this.#value = { ...this.#value, coverage: Object.freeze(coverage) };
    }
    return this.#value;
  }
}

/**
 * Judge a meeting by how much of the call your microphone heard compared with
 * the others, not by whether it heard anything at all: a broken microphone
 * still lets through a few seconds of an hour.
 */
export function captureCoverage(chunks: readonly CoverageChunk[], options: { readonly microphone?: boolean } = {}): CaptureCoverage {
  const audible = (track: CoverageChunk['trackId']) => chunks.reduce((total, chunk) =>
    chunk.trackId === track && chunk.audible ? total + Math.max(0, chunk.endMs - chunk.startMs) / 1_000 : total, 0);
  const yours = audible('microphone'), theirs = audible('system-audio');
  const judged = theirs >= JUDGE_AFTER_OTHERS_SECONDS;
  return {
    yourSideAudibleSeconds: Math.round(yours), otherSideAudibleSeconds: Math.round(theirs),
    ...(judged ? { yourSideAudibleShare: Math.round(yours / theirs * 1_000) / 1_000 } : {}),
    yourSideMissing: options.microphone !== false && judged && yours < theirs * YOUR_SIDE_MISSING_SHARE,
  };
}

/** A saved meeting's coverage: kept by the recorder when it stopped, or worked
 * out from the saved audio for meetings recorded before it kept one. Pass the
 * library entry's captureHealth when you have it. */
export function readMeetingCoverage(directory: string, health = readCaptureHealth(join(directory, 'capture'))): CaptureCoverage | undefined {
  if (health?.coverage) return health.coverage;
  try {
    return captureCoverage(loadCaptureSession(join(directory, 'capture', 'manifest.json')).chunks,
      { microphone: health?.microphone.state !== 'disabled' });
  } catch { return undefined; }
}

/** "Your side wasn't recorded", for the meeting view and MCP to show, or nothing. */
export function yourSideNotice(coverage: CaptureCoverage | undefined): string | undefined {
  return coverage?.yourSideMissing ? YOUR_SIDE_MISSING_NOTICE : undefined;
}

/** The watch events the notice follows. Structural, so health does not depend on the watcher. */
interface WatchEventLike { readonly type: string; readonly sessionId?: string; readonly message?: string }

/**
 * Tells you once per meeting that your microphone sends no sound at all, or
 * too little for your voice: your side is not being recorded. Never for
 * silence, which is only you listening. A meeting never gets a second notice,
 * even after a pause.
 */
export function microphoneProblemNotifier(notify: (message: string) => void): (event: WatchEventLike) => void {
  let meeting: string | undefined, notified: string | undefined;
  return (event) => {
    if (event.type === 'meeting.started' || event.type === 'meeting.resumed') meeting = event.sessionId;
    else if (event.type === 'watch.warning' && meeting !== undefined && notified !== meeting) {
      const message = [MICROPHONE_SILENT_MESSAGE, MICROPHONE_FAINT_MESSAGE].find(problem => event.message?.includes(problem));
      if (!message) return;
      notified = meeting;
      notify(message);
    }
  };
}

const seconds = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
function validCoverage(value: unknown): value is CaptureCoverage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const coverage = value as CaptureCoverage;
  return seconds(coverage.yourSideAudibleSeconds) && seconds(coverage.otherSideAudibleSeconds) &&
    (coverage.yourSideAudibleShare === undefined || seconds(coverage.yourSideAudibleShare)) && typeof coverage.yourSideMissing === 'boolean';
}

export function parseCaptureHealth(value: unknown): CaptureHealthSnapshot | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const raw = value as CaptureHealthSnapshot;
  if (raw.schemaVersion !== 1 || !timestamp(raw.updatedAtUnixMs)) return;
  if (raw.coverage !== undefined && !validCoverage(raw.coverage)) return;
  const video = raw.video as CaptureVideoHealth | undefined;
  if (video !== undefined && (!video || typeof video !== 'object' || !videoStates.includes(video.state) ||
      (video.filming !== undefined && (typeof video.filming !== 'string' || clean(video.filming, 100) !== video.filming)) ||
      (video.screenFilmed !== undefined && video.screenFilmed !== true) ||
      (video.screenChosen !== undefined && (video.screenChosen !== true || video.screenFilmed !== true)))) return;
  const optionalTime = (value: unknown) => value === undefined || timestamp(value);
  const optionalText = (value: unknown, limit: number) => value === undefined || (typeof value === 'string' && value.length <= limit && clean(value, limit) === value);
  for (const source of sources) {
    const item = raw[source];
    if (!item || !states.includes(item.state) || !timestamp(item.updatedAtUnixMs) || !optionalTime(item.lastPcmAtUnixMs) ||
        (item.lostSeconds !== undefined && !seconds(item.lostSeconds)) ||
        !optionalTime(item.lastSignalAtUnixMs) || !optionalText(item.code, 100) || !optionalText(item.message, 600) ||
        !Array.isArray(item.warnings) || item.warnings.length > kinds.length) return;
    const device = item.device;
    if (device !== undefined && (source !== 'microphone' || !device || typeof device !== 'object' || !reasons.includes(device.reason) ||
        !optionalText(device.uid, 512) || !timestamp(device.sinceUnixMs))) return;
    const seen = new Set<string>();
    for (const warning of item.warnings) {
      if (!warning || !kinds.includes(warning.kind) || seen.has(warning.kind) || typeof warning.message !== 'string' ||
          !optionalText(warning.message, 600) || !optionalText(warning.code, 100) || !timestamp(warning.firstAtUnixMs) ||
          !timestamp(warning.lastAtUnixMs) || warning.lastAtUnixMs < warning.firstAtUnixMs || !optionalTime(warning.resolvedAtUnixMs)) return;
      seen.add(warning.kind);
    }
  }
  // Copy only the supported fields; readers never expose arbitrary sidecar data.
  const copy = (item: CaptureSourceHealth): CaptureSourceHealth => ({
    state: item.state, updatedAtUnixMs: item.updatedAtUnixMs, warnings: item.warnings.map(w => ({ kind: w.kind, message: w.message,
      firstAtUnixMs: w.firstAtUnixMs, lastAtUnixMs: w.lastAtUnixMs, ...(w.code === undefined ? {} : { code: w.code }),
      ...(w.resolvedAtUnixMs === undefined ? {} : { resolvedAtUnixMs: w.resolvedAtUnixMs }) })),
    ...(item.lastPcmAtUnixMs === undefined ? {} : { lastPcmAtUnixMs: item.lastPcmAtUnixMs }),
    ...(item.lastSignalAtUnixMs === undefined ? {} : { lastSignalAtUnixMs: item.lastSignalAtUnixMs }),
    ...(item.code === undefined ? {} : { code: item.code }), ...(item.message === undefined ? {} : { message: item.message }),
    ...(item.lostSeconds === undefined ? {} : { lostSeconds: item.lostSeconds }),
    ...(item.device === undefined ? {} : { device: { ...(item.device.uid === undefined ? {} : { uid: item.device.uid }),
      reason: item.device.reason, sinceUnixMs: item.device.sinceUnixMs } }),
  });
  const coverage = raw.coverage && { yourSideAudibleSeconds: raw.coverage.yourSideAudibleSeconds, otherSideAudibleSeconds: raw.coverage.otherSideAudibleSeconds,
    ...(raw.coverage.yourSideAudibleShare === undefined ? {} : { yourSideAudibleShare: raw.coverage.yourSideAudibleShare }),
    yourSideMissing: raw.coverage.yourSideMissing };
  return { schemaVersion: 1, updatedAtUnixMs: raw.updatedAtUnixMs, microphone: copy(raw.microphone), systemAudio: copy(raw.systemAudio),
    ...(coverage ? { coverage } : {}),
    ...(video ? { video: { state: video.state, ...(video.filming ? { filming: video.filming } : {}), ...(video.screenFilmed ? { screenFilmed: true } : {}),
      ...(video.screenChosen ? { screenChosen: true } : {}) } } : {}) };
}

export function readCaptureHealth(directory: string): CaptureHealthSnapshot | undefined {
  try {
    const path = join(directory, 'capture-health.json');
    if (statSync(path).size > 16_384) return;
    return parseCaptureHealth(JSON.parse(readFileSync(path, 'utf8')));
  } catch { return undefined; }
}

/** Key excludes continuous PCM timestamps, which are persisted at most once/sec. */
export function captureHealthTransitionKey(health: CaptureHealthSnapshot): string {
  return JSON.stringify([...sources.map(source => {
    const { state, code, message, warnings, device } = health[source];
    return { state, code, message, device: device ?? null, signal: health[source].lastSignalAtUnixMs !== undefined,
      warnings: warnings.map(w => ({ kind: w.kind, code: w.code, message: w.message, resolved: w.resolvedAtUnixMs !== undefined })) };
  }), health.video ?? null]);
}

export class CaptureHealthWriter {
  #writtenAt = -Infinity;
  #key?: string;
  constructor(readonly directory: string) {}
  write(health: CaptureHealthSnapshot, force = false): boolean {
    const key = captureHealthTransitionKey(health);
    if (!force && key === this.#key && health.updatedAtUnixMs - this.#writtenAt < 1_000) return false;
    const path = join(this.directory, 'capture-health.json');
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, `${JSON.stringify(health)}\n`, { mode: 0o600, flag: 'wx' });
      renameSync(temporary, path);
      this.#key = key; this.#writtenAt = health.updatedAtUnixMs;
      return true;
    } finally { rmSync(temporary, { force: true }); }
  }
}
