import { FAINT_PEAK, FAINT_WINDOW_MS, HEARD_CLEARLY_PEAK } from './capture-health.ts';
import { LIVE_CAPTURE_SAMPLE_RATE } from './live-system-audio.ts';

/**
 * A quiet microphone is raised before anything hears it: the files Whisper
 * reads and live text get the raised audio. Nothing is judged by how loud the
 * raised audio is, since raising makes room noise loud too: its health by what
 * it sent (capture-health.ts), so raising never makes a dead microphone look
 * alive; and whether a chunk is worth live text, or counts as your side, by
 * what it sent as well, or by a voice standing out from its room (voiced), so
 * a raised room is never a reason to transcribe.
 *
 * Why: in a call, the call app's voice processing switches a Mac's built-in
 * microphone into the mode that sends its raw capsules (Core Audio logs the
 * microphone's client description changing to "Mode: 1", and its one processed
 * channel becomes three), and Seashell records what it sends. The raw capsules
 * carry none of the processing's gain: a voice at a normal distance peaks at a
 * few hundred of 32,768 over a room near -80 dBFS, tens of dB under the same
 * microphone outside a call. Before rc32 the three channels came out as digital
 * silence; since, at that level. A microphone already at a good level, as a
 * headset's is, is left as it is.
 *
 * How, for each microphone as it opens:
 * - room sound is raised to at most ROOM_CEILING_DBFS, the loud parts of a
 *   voice to VOICE_PEAK, and nothing by more than MAX_GAIN_DB. Nothing is lowered.
 * - the room and the voice are long estimates that only sound moves, so the gain
 *   holds through pauses and listening: the room never swells between words.
 * - each chunk is weighed whole before it is raised, so a voice is raised from
 *   its first word.
 * - a sample that would pass CEILING is brought under it by a short, smooth dip.
 *   Nothing clips.
 * - a microphone is raised only once heard clearly (HEARD_CLEARLY_PEAK), and no
 *   longer once it has sent nothing louder than FAINT_PEAK for FAINT_WINDOW_MS:
 *   what the health rules call silent or faint stays as it was sent.
 */
export class MicrophoneGain {
  readonly #rate: number;
  /** The level of each window, over the last ROOM_WINDOWS. */
  readonly #room: number[] = [];
  /** The loudest sample of each window with a voice in it, over the last VOICE_WINDOWS of them. */
  readonly #voice: number[] = [];
  /** Heard clearly, and not faint since. */
  #heard = false;
  /** Samples since one louder than FAINT_PEAK. */
  #faintSamples = 0;
  /** In dB at the end of the last chunk: the gain the estimates ask for, as it follows them, and the gain applied. */
  #following?: number;
  #applied?: number;

  constructor(sampleRate = LIVE_CAPTURE_SAMPLE_RATE) {
    this.#rate = sampleRate;
  }

  /** The room as measured so far: the energy of its quietest tenth, before any raising. Undefined before the first chunk. */
  get room(): number | undefined {
    return this.#room.length ? share(this.#room, ROOM_SHARE) : undefined;
  }

  /** The next stretch of signed 16-bit mono PCM, raised. Unchanged, the same buffer, when nothing needs raising. */
  raise(pcm: Buffer): RaisedPcm {
    if (pcm.length % 2 !== 0) throw new Error('PCM contains an incomplete sample');
    const samples = new Int16Array(pcm.length / 2);
    for (let index = 0; index < samples.length; index++) samples[index] = pcm.readInt16LE(index * 2);
    if (samples.length === 0) return { pcm, gainDb: 0, voiced: false };
    const target = this.#target(samples);
    // Against the room with this chunk in it: weighed whole, as it is raised.
    const voiced = hasVoiceAboveRoom(samples, this.room ?? 0, this.#rate);
    const gains = this.#gains(samples, target);
    const most = Math.max(...gains);
    if (most <= 0) return { pcm, gainDb: 0, voiced };
    const output = Buffer.alloc(pcm.length);
    const step = this.#samples(STEP_MS);
    for (let index = 0; index + 1 < gains.length; index++) {
      // From one 10 ms mark to the next, the gain moves in a straight line: no steps, no clicks.
      const from = 10 ** (gains[index]! / 20), to = 10 ** (gains[index + 1]! / 20);
      const start = index * step, end = Math.min(samples.length, start + step);
      for (let at = start; at < end; at++) {
        const factor = from + (to - from) * (at - start) / (end - start);
        output.writeInt16LE(Math.max(-32_768, Math.min(32_767, Math.round(samples[at]! * factor))), at * 2);
      }
    }
    return { pcm: output, gainDb: Math.round(most * 10) / 10, voiced };
  }

  #samples(milliseconds: number): number {
    return Math.max(1, Math.round(this.#rate * milliseconds / 1_000));
  }

  /** What this chunk, with everything before it, asks to be raised by, in dB. */
  #target(samples: Int16Array): number {
    const faint = this.#samples(FAINT_WINDOW_MS);
    for (const sample of samples) {
      const magnitude = Math.abs(sample);
      if (magnitude >= HEARD_CLEARLY_PEAK) this.#heard = true;
      if (magnitude > FAINT_PEAK) this.#faintSamples = 0;
      else if (++this.#faintSamples >= faint) this.#heard = false;
    }
    keep(this.#room, levels(samples, this.#samples(ROOM_WINDOW_MS)).map(window => window.rms), ROOM_WINDOWS);
    const room = share(this.#room, ROOM_SHARE);
    const voiceRms = room * 10 ** (VOICE_ABOVE_ROOM_DB / 20);
    keep(this.#voice, levels(samples, this.#samples(VOICE_WINDOW_MS))
      .filter(window => window.peak >= HEARD_CLEARLY_PEAK && window.rms >= voiceRms).map(window => window.peak), VOICE_WINDOWS);
    if (!this.#heard) return 0;
    // Digital silence for a room: no limit from it.
    const limits = [MAX_GAIN_DB, room > 0 ? ROOM_CEILING_DBFS - 20 * Math.log10(room / 32_768) : Number.POSITIVE_INFINITY];
    if (this.#voice.length) limits.push(20 * Math.log10(VOICE_PEAK / share(this.#voice, VOICE_SHARE)));
    return Math.max(0, Math.min(...limits));
  }

  /**
   * The gain in dB at every STEP_MS mark of this chunk, its first mark where the
   * last chunk's ended. It follows the target at FOLLOW_DB_PER_SECOND, and dips
   * under CEILING around any sample that would pass it: each mark's gain keeps
   * both steps beside it under CEILING, so the line between two marks does too.
   */
  #gains(samples: Int16Array, target: number): number[] {
    const step = this.#samples(STEP_MS);
    const steps = Math.ceil(samples.length / step);
    const safe: number[] = [];
    for (let index = 0; index < steps; index++) {
      let peak = 0;
      for (let at = index * step; at < Math.min(samples.length, (index + 1) * step); at++) peak = Math.max(peak, Math.abs(samples[at]!));
      safe.push(peak > 0 ? 20 * Math.log10(CEILING / peak) : Number.POSITIVE_INFINITY);
    }
    const perStep = (dbPerSecond: number) => dbPerSecond * STEP_MS / 1_000;
    const follow = perStep(FOLLOW_DB_PER_SECOND), dip = perStep(DIP_DB_PER_SECOND), recover = perStep(RECOVER_DB_PER_SECOND);
    let following = this.#following ?? target;
    const gains: number[] = [];
    for (let mark = 0; mark <= steps; mark++) {
      if (mark > 0) following += Math.max(-follow, Math.min(follow, target - following));
      gains.push(Math.min(following, safe[mark - 1] ?? Number.POSITIVE_INFINITY, safe[mark] ?? Number.POSITIVE_INFINITY));
    }
    // A dip still under way at the end of the last chunk recovers from where it was.
    if (this.#applied !== undefined) gains[0] = Math.min(gains[0]!, this.#applied);
    // Dips start before the sample that needs them, and recover gradually after it.
    for (let mark = steps - 1; mark >= 0; mark--) gains[mark] = Math.min(gains[mark]!, gains[mark + 1]! + dip);
    for (let mark = 1; mark <= steps; mark++) gains[mark] = Math.min(gains[mark]!, gains[mark - 1]! + recover);
    for (let mark = 0; mark <= steps; mark++) gains[mark] = Math.max(0, gains[mark]!);
    this.#following = following;
    this.#applied = gains[steps];
    return gains;
  }
}

export interface RaisedPcm {
  readonly pcm: Buffer;
  /** The most any of it was raised, in dB: 0 when it is as the microphone sent it. */
  readonly gainDb: number;
  /** A voice, or a sound as loud as one, stands out from the room in it (hasVoiceAboveRoom), judged on what was sent. */
  readonly voiced: boolean;
}

/**
 * Whether a voice stands out from the room: two 20 ms windows in a row at
 * least VOICE_ABOVE_ROOM_DB over the room's energy, each with a sample heard
 * clearly (HEARD_CLEARLY_PEAK). Judged on what the microphone sent against its
 * room, so it is the same at any gain: a raised room never passes, and a quiet
 * voice over a quieter room does. `room` is the room's energy (RMS) at the
 * same gain as `samples`, and `gain` how far `samples` were raised.
 */
export function hasVoiceAboveRoom(samples: Int16Array, room: number, sampleRate = LIVE_CAPTURE_SAMPLE_RATE, gain = 1): boolean {
  const floor = room * 10 ** (VOICE_ABOVE_ROOM_DB / 20);
  let inRow = 0;
  for (const window of levels(samples, Math.max(1, Math.round(sampleRate * ROOM_WINDOW_MS / 1_000)))) {
    inRow = window.rms >= floor && window.peak >= HEARD_CLEARLY_PEAK * gain ? inRow + 1 : 0;
    if (inRow >= 2) return true;
  }
  return false;
}

/** Never raised by more than this: what the final pass adds to quiet audio at most (quietAudioGain). */
export const MAX_GAIN_DB = 30;
/** Room sound is never raised above this. WebRTC's gain control holds noise to the same level. */
export const ROOM_CEILING_DBFS = -50;
/** The loud parts of a voice are raised to this: -12 dBFS, the final pass's target for quiet audio. */
export const VOICE_PEAK = 8_192;
/** No sample is raised past -1 dBFS. */
export const CEILING = 29_204;
/** The room is the quietest tenth of the last 30 s, in windows short enough to fall between syllables. */
const ROOM_WINDOW_MS = 20;
const ROOM_WINDOWS = 1_500;
const ROOM_SHARE = 0.1;
/** A window this long, this far above the room and heard clearly, has a voice in it, or a sound as loud as one. */
const VOICE_WINDOW_MS = 100;
export const VOICE_ABOVE_ROOM_DB = 12;
/** The voice is the loudest tenth of the last 30 s of it, however long ago that was: a few knocks do not move it. */
const VOICE_WINDOWS = 300;
const VOICE_SHARE = 0.9;
/** The gain is set every this often, and moves in a straight line between. */
const STEP_MS = 10;
/** The gain moves to what new estimates ask at this rate. */
const FOLLOW_DB_PER_SECOND = 20;
/** A dip under CEILING starts this fast, ahead of the sample that needs it. */
const DIP_DB_PER_SECOND = 600;
/** And recovers this fast after it. */
const RECOVER_DB_PER_SECOND = 50;

/** The energy and loudest sample of each window of `length` samples. */
function levels(samples: Int16Array, length: number): Array<{ readonly rms: number; readonly peak: number }> {
  const windows: Array<{ readonly rms: number; readonly peak: number }> = [];
  for (let start = 0; start < samples.length; start += length) {
    const end = Math.min(samples.length, start + length);
    let peak = 0, squares = 0;
    for (let at = start; at < end; at++) {
      const sample = samples[at]!;
      peak = Math.max(peak, Math.abs(sample));
      squares += sample * sample;
    }
    windows.push({ rms: Math.sqrt(squares / (end - start)), peak });
  }
  return windows;
}

/** Appends values, keeping only the last `limit`. */
function keep(values: number[], added: readonly number[], limit: number): void {
  for (const value of added) values.push(value);
  if (values.length > limit) values.splice(0, values.length - limit);
}

/** The value `fraction` of the way up the sorted values. */
function share(values: readonly number[], fraction: number): number {
  const sorted = values.toSorted((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))] ?? 0;
}
