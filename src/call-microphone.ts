import { sameApplicationFamily, type MeetingCandidate, type MeetingSignalSnapshot } from './meeting-automation.ts';

/**
 * Seashell records the microphone the call records, so your side sounds as
 * the others hear it: when the call app takes its input from a device other
 * than the Mac's default (a headset chosen in Meet, a USB microphone chosen in
 * Zoom), the recorder takes that device too. The meeting signals helper names
 * each input process's devices from Core Audio, which needs no permission;
 * Safari's call records in com.apple.WebKit.GPU and Chrome's in its helper, so
 * the call's processes are its whole application family. On any doubt the
 * recorder takes the default input, as it always did.
 */
export type CallMicrophoneReason =
  /** The call's app records from this device, not the Mac's default input. */
  | 'call-device'
  /** The call's app records from the Mac's default input. */
  | 'call-uses-default'
  /** The call's app records from more than one device, or one Core Audio would not name. */
  | 'call-device-unclear'
  /** No reading could say: the call's app held no microphone, or the detector could not tell. */
  | 'call-device-unknown'
  /** Started by hand: there is no call app to follow. */
  | 'no-call-app'
  /** Turned off in settings (meeting.microphone.followCall). */
  | 'setting-off'
  /** The call's device was asked for and its recorder failed: the default input from then on. */
  | 'call-device-failed';

export interface CallMicrophoneChoice {
  /** The input to record, by Core Audio UID; absent for the Mac's default input. */
  readonly deviceUid?: string;
  readonly reason: CallMicrophoneReason;
}

/** Seashell's own helpers, which hold the microphone only to record it. */
const SEASHELL_BUNDLE_PREFIX = 'com.humain.seashell.';

/**
 * What one reading of the meeting signals says about the call's microphone,
 * or undefined when it cannot say: a reading Core Audio answered only in
 * part, a call app holding no microphone (muted, or let go of it), or a
 * detector from before rc37, which names no devices.
 */
export function readCallMicrophone(followed: MeetingCandidate | undefined, snapshot: MeetingSignalSnapshot): CallMicrophoneChoice | undefined {
  if (!followed || followed.kind === 'manual' || !snapshot.supported || snapshot.complete === false) return undefined;
  const call = snapshot.inputProcesses.filter((process) => !process.bundleId.startsWith(SEASHELL_BUNDLE_PREFIX) &&
    sameApplicationFamily(process.bundleId, followed.bundleId));
  if (call.length === 0) return undefined;
  const named = snapshot.defaultInputDeviceUid !== undefined || snapshot.inputProcesses.some((process) => process.inputDeviceUids !== undefined);
  if (!named) return undefined;
  if (call.some((process) => process.inputDeviceUids === undefined)) return { reason: 'call-device-unclear' };
  const devices = [...new Set(call.flatMap((process) => process.inputDeviceUids ?? []))];
  if (devices.length !== 1) return { reason: 'call-device-unclear' };
  return devices[0] === snapshot.defaultInputDeviceUid ? { reason: 'call-uses-default' } : { deviceUid: devices[0]!, reason: 'call-device' };
}

/** The microphone a recording starts with: the call's, from the reading the recording started on, or the default. */
export function startingCallMicrophone(followed: MeetingCandidate, snapshot: MeetingSignalSnapshot | undefined, enabled: boolean): CallMicrophoneChoice {
  if (!enabled) return { reason: 'setting-off' };
  if (followed.kind === 'manual') return { reason: 'no-call-app' };
  return (snapshot && readCallMicrophone(followed, snapshot)) ?? { reason: 'call-device-unknown' };
}

/** A call's other microphone is followed once every reading has said so for this long… */
export const CALL_MICROPHONE_SETTLE_MS = 10_000;
/** …over at least this many readings. */
const CALL_MICROPHONE_SETTLE_READINGS = 3;
/** And never sooner than this after the last change, so a call app that keeps switching cannot make the recording flap. */
export const CALL_MICROPHONE_HOLD_MS = 60_000;

/**
 * Follows the call's microphone through a call: a change is made only once
 * the call has clearly moved, the same other device (or a doubt, which means
 * the default input) in every reading for CALL_MICROPHONE_SETTLE_MS, and never
 * within CALL_MICROPHONE_HOLD_MS of the last. A reading that cannot say
 * neither counts nor starts over.
 */
export class CallMicrophoneFollower {
  #pending?: { readonly choice: CallMicrophoneChoice; readonly since: number; readings: number };
  #changedAt = Number.NEGATIVE_INFINITY;

  /** `recording`: the UID the recording takes now, or undefined for the default. Returns a change to make now. */
  observe(reading: CallMicrophoneChoice | undefined, recording: string | undefined, nowUnixMs: number): CallMicrophoneChoice | undefined {
    if (!reading) return undefined;
    if (reading.deviceUid === recording) {
      this.#pending = undefined;
      return undefined;
    }
    if (!this.#pending || this.#pending.choice.deviceUid !== reading.deviceUid) this.#pending = { choice: reading, since: nowUnixMs, readings: 0 };
    this.#pending.readings += 1;
    if (this.#pending.readings < CALL_MICROPHONE_SETTLE_READINGS || nowUnixMs - this.#pending.since < CALL_MICROPHONE_SETTLE_MS ||
        nowUnixMs - this.#changedAt < CALL_MICROPHONE_HOLD_MS) return undefined;
    this.#changedAt = nowUnixMs;
    this.#pending = undefined;
    return reading;
  }
}
