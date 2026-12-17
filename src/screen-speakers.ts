import { spawn, spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join } from 'path';
import { attendeeDisplayName, isEmailAddress } from './attendee-names.ts';
import { readBackgroundMeetingState } from './background-meeting-status.ts';
import { resolveMeetingRoute, speakerNamesFromScreen, type SeashellConfig } from './config.ts';
import { heavyWork, type HeavyWorkGate } from './heavy-work.ts';
import { runHumainMeeting, type HumainMeetingRoute, type MeetingEngineCheck } from './humain-client.ts';
import { inferenceCommand } from './inference-priority.ts';
import { loadMeetingArtifact, meetingIsPrivateAt, type MeetingArtifact, type MeetingAttendee } from './meeting-artifact.ts';
import { engineCheck, retryableRun, runSafeId, stableKey } from './meeting-enrichment.ts';
import { profileName } from './meeting-templates.ts';
import { beginManagedProcessSession, trackChildProcess, trackTempDirectory } from './process-lifecycle.ts';
import { anonymousSpeakerLabel, namesAgree, UNKNOWN_REMOTE_SPEAKER } from './speaker-labeling.ts';
import { findTranscriptRecord, saveTranscriptRecord } from './transcript-library.ts';
import type { Speaker, TranscriptRecord, TranscriptSegment } from './transcript-types.ts';
import { sentenceClock, speakerDisplayName } from './tui-state.ts';
import { videoMapIn, type MeetingVideoMap } from './video-meeting.ts';

/**
 * Speaker names from the screen. Google Meet writes each person's name on
 * their tile and rings the tile of whoever is talking. A call recorded with
 * video has that on film, so while one separated voice talks alone, a frame
 * of the call says who it is.
 *
 * For each remote voice that said enough, a few moments when it alone was
 * heard become frames, taken from the meeting's own movie on this Mac. One
 * request takes them all to the meeting AI, which says for each frame who is
 * speaking. A name the frames agree on is suggested for the voice, as a name
 * matched from a known voice is: it shows at once, the speaker picker marks
 * it "from the screen", and keeping it teaches Seashell the voice, so calls
 * without video know them too.
 *
 * Frames are sent only when the meeting has AI on and the owner allows it
 * (speakers.fromScreen); a private meeting never sends one. They are written
 * to a private temporary folder and deleted whatever happens. Taking them is
 * heavy work, so none is taken during a call (heavy-work.ts).
 */

/** A voice heard for less than this says too little to find alone on the screen. */
export const SCREEN_VOICE_SECONDS = 20;
/** Moments read per voice: enough that a frame or two with the call out of sight, or nobody marked, still leaves a vote. */
export const MOMENTS_PER_VOICE = 6;
/** No other remote voice is heard this close before or after a moment: Meet's ring is never still on, or already on,
 * someone else. Your microphone does not count: it also hears them through your speakers, and so overlapped half of
 * their talking on a real call, leaving them no moment alone. A frame where your own tile is marked is set aside instead. */
export const SOLO_MARGIN_SECONDS = 1.5;
/** A voice's stretch alone is this long at least... */
export const SOLO_STRETCH_SECONDS = 5;
/** ...and its moment comes at least this far into it, once Meet's ring has moved to the voice. */
export const RING_SETTLE_SECONDS = 2;
/** A voice's moments are at least this far apart, so two frames are two readings, not one twice. */
export const MOMENT_SPACING_SECONDS = 20;
/** A second read, for a voice its first frames left unnamed, keeps this far from them: a frame with the call out of
 * sight, or nobody marked, says nothing about the frames either side of it. */
export const REREAD_SPACING_SECONDS = 8;
/** Frames in one request, whatever the call: six each for its four most talkative voices, three of Humain's calls. */
export const MAX_FRAMES = 24;
/** Frames are no wider than this: a tile's name still reads, and a frame stays small. */
export const FRAME_MAX_WIDTH = 1_600;
/** A name is suggested only when this many frames agree on it... */
export const MIN_AGREEING_FRAMES = 2;
/** ...and they are at least two thirds of the voice's frames that still count (voteScreenNames). */
export const AGREEING_SHARE = { numerator: 2, denominator: 3 } as const;
/** How sure the AI is of a reading, as Humain's contract says it; a 'low' reading is set aside. */
export const READING_CONFIDENCE = ['high', 'medium', 'low'] as const;
export type ReadingConfidence = typeof READING_CONFIDENCE[number];
/** Lines a breath apart are one stretch of talking. */
const JOIN_GAP_SECONDS = 1;
/** A moment stays this far inside its movie's end. */
const MOVIE_END_MARGIN_SECONDS = 0.5;
/** A little longer than Humain itself waits: up to three calls of eight frames, 180 s each. */
const SCREEN_TIMEOUT_MS = 10 * 60_000;
/** The meeting AIs that can read a picture through Humain; the others are not asked. */
export const SCREEN_BACKENDS: readonly string[] = ['claude-code', 'codex'];

/**
 * Names that are a notetaker or a bot, never a person: such a tile can be lit
 * by the audio it plays back. Matched as whole words.
 */
const BOT_WORDS = [
  'notetaker', 'note taker', 'note-taker', 'notes bot', 'fireflies', 'otter', 'otter.ai', 'fathom', 'read.ai', 'read ai',
  'tl;dv', 'tldv', 'granola', 'avoma', 'sembly', 'meetgeek', 'bluedot', 'tactiq', 'airgram', 'supernormal', 'circleback',
  'krisp', 'fellow.app', 'jamie.ai', 'gong.io', 'chorus.ai', 'ai companion', 'recorder', 'bot', 'assistant',
];
const BOT = new RegExp(`(?:^|[^\\p{L}\\p{N}])(?:${BOT_WORDS.map((word) => word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|')})(?=$|[^\\p{L}\\p{N}])`, 'iu');

/** Whether a name on a tile is a notetaker or other bot. */
export function botName(name: string): boolean {
  return BOT.test(name.normalize('NFKC'));
}

/** One moment a voice talked alone, on the transcript's clock and in the movie that filmed it. */
export interface ScreenMoment {
  speakerId: string;
  atSeconds: number;
  movie: { file: string; atSeconds: number };
  /** How long the stretch alone it falls in lasts. */
  stretchSeconds: number;
}

/** A remote voice diarization separated: never you, computer audio, or the unknown remote speaker. */
function separatedVoice(id: string | undefined): id is string {
  return Boolean(id?.startsWith('REMOTE_') && id !== UNKNOWN_REMOTE_SPEAKER);
}

const rounded = (value: number, places = 3) => Math.round(value * 10 ** places) / 10 ** places + 0;

/**
 * Where transcript time `t` is in the meeting's video, if anywhere. Movie time
 * is transcript time + startOffsetSeconds; a later movie takes over once it has
 * started, as the video page plays them, and a known length ends a movie.
 */
export function movieTimeAt(video: Pick<MeetingVideoMap, 'segments'>, t: number): { file: string; atSeconds: number } | undefined {
  let playing: MeetingVideoMap['segments'][number] | undefined;
  for (const segment of video.segments) if (t + segment.startOffsetSeconds >= 0) playing = segment;
  if (!playing) return undefined;
  const at = t + playing.startOffsetSeconds;
  if (playing.durationSeconds !== undefined && at > playing.durationSeconds - MOVIE_END_MARGIN_SECONDS) return undefined;
  return { file: playing.file, atSeconds: rounded(at) };
}

/** `spans` less every one of `cuts`. */
function without(spans: ReadonlyArray<{ start: number; end: number }>, cuts: ReadonlyArray<{ start: number; end: number }>) {
  return cuts.reduce((kept, cut) => kept.flatMap((span) => span.end <= cut.start || span.start >= cut.end ? [span]
    : [...(span.start < cut.start ? [{ start: span.start, end: cut.start }] : []), ...(span.end > cut.end ? [{ start: cut.end, end: span.end }] : [])]), [...spans]);
}

/**
 * When a voice talked alone: its lines, joined where only a breath falls
 * between them, less every moment within SOLO_MARGIN_SECONDS of anyone else's
 * line (you, computer audio, a line nobody was matched to). Only stretches of
 * SOLO_STRETCH_SECONDS or more.
 */
export function soloStretches(transcript: readonly TranscriptSegment[], speakerId: string): Array<{ start: number; end: number }> {
  const stretches: Array<{ start: number; end: number }> = [];
  for (const line of transcript.filter((segment) => segment.speaker === speakerId && segment.end > segment.start).toSorted((a, b) => a.start - b.start)) {
    const last = stretches.at(-1);
    if (last && line.start - last.end <= JOIN_GAP_SECONDS) last.end = Math.max(last.end, line.end);
    else stretches.push({ start: line.start, end: line.end });
  }
  const others = transcript.filter((segment) => segment.speaker !== speakerId && segment.speaker !== 'LOCAL')
    .map((segment) => ({ start: segment.start - SOLO_MARGIN_SECONDS, end: segment.end + SOLO_MARGIN_SECONDS }));
  return without(stretches, others).filter((stretch) => stretch.end - stretch.start >= SOLO_STRETCH_SECONDS);
}

/**
 * Up to MOMENTS_PER_VOICE moments for one voice, spread across the call. Each
 * stretch alone offers a moment 3 s into it (halfway into a shorter one, never
 * under RING_SETTLE_SECONDS), then one every MOMENT_SPACING_SECONDS while it
 * lasts, each with a picture in the video. One moment comes from each quarter
 * of the call where the voice has one, the one in its longest stretch, then
 * the rest, each as far as can be from those chosen; never two closer than
 * MOMENT_SPACING_SECONDS.
 */
export function voiceMoments(
  transcript: readonly TranscriptSegment[], speakerId: string, video: Pick<MeetingVideoMap, 'segments'>, limit = MOMENTS_PER_VOICE,
  read: readonly number[] = [],
): ScreenMoment[] {
  const offered: ScreenMoment[] = [];
  for (const stretch of soloStretches(transcript, speakerId)) {
    const length = stretch.end - stretch.start;
    for (let at = stretch.start + Math.max(RING_SETTLE_SECONDS, Math.min(3, length / 2)); at <= stretch.end - 1;
      at += read.length ? REREAD_SPACING_SECONDS : MOMENT_SPACING_SECONDS) {
      const movie = movieTimeAt(video, at);
      if (movie && read.every((earlier) => Math.abs(earlier - at) >= REREAD_SPACING_SECONDS)) {
        offered.push({ speakerId, atSeconds: rounded(at), movie, stretchSeconds: rounded(length) });
      }
    }
  }
  const end = Math.max(0, ...transcript.map((segment) => segment.end));
  const chosen: ScreenMoment[] = [];
  const spacing = read.length ? REREAD_SPACING_SECONDS : MOMENT_SPACING_SECONDS;
  const clear = (moment: ScreenMoment) => !chosen.includes(moment) &&
    chosen.every((other) => Math.abs(other.atSeconds - moment.atSeconds) >= spacing);
  for (let part = 0; part < limit; part += 1) {
    const [from, to] = [end * part / limit, end * (part + 1) / limit];
    const best = offered.filter((moment) => moment.atSeconds >= from && (moment.atSeconds < to || part === limit - 1) && clear(moment))
      .toSorted((a, b) => b.stretchSeconds - a.stretchSeconds || a.atSeconds - b.atSeconds)[0];
    if (best) chosen.push(best);
  }
  while (chosen.length < limit) {
    const distance = (moment: ScreenMoment) => Math.min(...chosen.map((other) => Math.abs(other.atSeconds - moment.atSeconds)));
    const next = offered.filter(clear).toSorted((a, b) => distance(b) - distance(a) || a.atSeconds - b.atSeconds)[0];
    if (!next) break;
    chosen.push(next);
  }
  return chosen.toSorted((a, b) => a.atSeconds - b.atSeconds);
}

/** How long each speaker talked, in seconds. */
function speakingSeconds(transcript: readonly TranscriptSegment[]): Map<string, number> {
  const spoke = new Map<string, number>();
  for (const segment of transcript) {
    if (segment.speaker) spoke.set(segment.speaker, (spoke.get(segment.speaker) ?? 0) + Math.max(0, segment.end - segment.start));
  }
  return spoke;
}

/** The voices whose names the screen may give: separated remote voices nobody named, with no name suggested yet. */
export function unnamedVoices(record: Pick<TranscriptRecord, 'speakers' | 'transcript'>): Array<{ speaker: Speaker; seconds: number }> {
  const spoke = speakingSeconds(record.transcript);
  return record.speakers.filter((speaker) => separatedVoice(speaker.id) && !speaker.suggestion && anonymousSpeakerLabel(speaker))
    .map((speaker) => ({ speaker, seconds: spoke.get(speaker.id) ?? 0 }))
    .toSorted((a, b) => b.seconds - a.seconds);
}

/**
 * The moments to read for a meeting: up to MOMENTS_PER_VOICE for each unnamed
 * voice heard for SCREEN_VOICE_SECONDS or more, the most talkative first, and
 * MAX_FRAMES in all. A voice with fewer than MIN_AGREEING_FRAMES moments could
 * never be named, so it sends none.
 */
export function pickScreenMoments(record: Pick<TranscriptRecord, 'speakers' | 'transcript'>, video: Pick<MeetingVideoMap, 'segments'>): ScreenMoment[] {
  const moments: ScreenMoment[] = [];
  for (const { speaker, seconds } of unnamedVoices(record)) {
    if (seconds < SCREEN_VOICE_SECONDS) continue;
    const found = voiceMoments(record.transcript, speaker.id, video, Math.min(MOMENTS_PER_VOICE, MAX_FRAMES - moments.length));
    if (found.length >= MIN_AGREEING_FRAMES) moments.push(...found);
  }
  return moments.toSorted((a, b) => a.atSeconds - b.atSeconds);
}

/** A frame taken at a moment, and the name it goes to Humain under. */
export interface ScreenFrame {
  id: string;
  path: string;
  moment: ScreenMoment;
}

/** One still at a movie time, no wider than FRAME_MAX_WIDTH, as a JPEG. Input seeking lands on the exact frame. */
export function frameArgs(movie: ScreenMoment['movie'], output: string): string[] {
  return [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
    '-ss', movie.atSeconds.toFixed(3), '-i', movie.file,
    '-frames:v', '1', '-an', '-sn',
    '-vf', `scale='min(${FRAME_MAX_WIDTH},iw)':-2`,
    '-q:v', '4', output,
  ];
}

/** ffmpeg at background priority: never started during a call, and stopped where it stands if one starts (heavy-work.ts). */
async function runFfmpeg(args: string[], gate: HeavyWorkGate): Promise<void> {
  await gate.ready();
  await new Promise<void>((resolve, reject) => {
    const run = inferenceCommand('ffmpeg', args, 'background');
    const child = spawn(run.command, run.args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const stopTracking = trackChildProcess(child);
    gate.follow(child);
    let stderr = '';
    let settled = false;
    child.stderr?.on('data', (data) => { stderr = (stderr + data.toString()).slice(-4_000); });
    child.once('error', (error) => {
      stopTracking();
      if (settled) return;
      settled = true;
      reject(new Error(`Could not start ffmpeg: ${error.message}`));
    });
    child.once('close', (code) => {
      stopTracking();
      if (settled) return;
      settled = true;
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg failed (${code}): ${stderr.trim() || 'no details'}`));
    });
  });
}

/**
 * Take each moment's frame into `directory`, in the order said, as f01.jpg,
 * f02.jpg… A moment whose frame cannot be taken (past a movie's end, a damaged
 * movie) is left out; when none can be, that is an error.
 */
export async function extractScreenFrames(
  moments: readonly ScreenMoment[], directory: string, options: { gate?: HeavyWorkGate } = {},
): Promise<ScreenFrame[]> {
  const frames: ScreenFrame[] = [];
  let failure: unknown;
  for (const [index, moment] of moments.entries()) {
    const id = `f${String(index + 1).padStart(2, '0')}`;
    const path = join(directory, `${id}.jpg`);
    try {
      await runFfmpeg(frameArgs(moment.movie, path), options.gate ?? heavyWork);
      if (existsSync(path) && statSync(path).size > 0) frames.push({ id, path, moment });
      else failure ??= new Error(`No picture at ${sentenceClock(moment.movie.atSeconds)} in ${basename(moment.movie.file)}`);
    } catch (error) { failure ??= error; }
  }
  if (!frames.length && moments.length) throw failure instanceof Error ? failure : new Error('No frame could be taken from the video');
  return frames;
}

/** What Humain read in one frame. */
export interface ScreenReading {
  id: string;
  /** The call is on the screen at all: not another app, a blank or the desktop. */
  callVisible: boolean;
  /** The name on the tile marked as speaking, or null when none is. */
  speaking: string | null;
  /** Every name on the call's tiles. */
  participants: string[];
  confidence: ReadingConfidence;
}

/**
 * The one place Seashell's request meets Humain's `meeting screen-speakers`:
 * every field name it is sent is here. `atSeconds` is the transcript's clock;
 * `owner` is left out when Seashell does not know your name, and `candidates`
 * are the invite's people, as they go by.
 */
export function screenSpeakersRequest(input: {
  meetingId: string;
  route: HumainMeetingRoute;
  frames: readonly ScreenFrame[];
  owner?: string;
  candidates: readonly string[];
  idempotencyKey: string;
}) {
  // The route's backend only: Humain reads frames on that backend's cheapest vision model, and the notes' own
  // model, effort and token caps do not fit reading a picture (Humain refuses maxOutputTokens here).
  return {
    action: 'screen-speakers' as const,
    meetingId: input.meetingId,
    backend: input.route.backend,
    ...(input.route.maxCostMicrousd === undefined ? {} : { maxCostMicrousd: input.route.maxCostMicrousd }),
    frames: input.frames.map((frame) => ({ id: frame.id, path: frame.path, atSeconds: rounded(frame.moment.atSeconds, 1) })),
    ...(input.owner ? { owner: { name: input.owner } } : {}),
    candidates: [...input.candidates],
    idempotencyKey: input.idempotencyKey,
  };
}

const plain = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Humain's readings, one per frame, checked: each for a frame it was sent,
 * once, in the shape `screenSpeakersRequest` asks for. The output is the list
 * itself or `{ frames: [...] }`. A reading of a different shape is an error,
 * never quietly no name: a renamed field must show.
 */
export function parseScreenReadings(output: unknown, sent: ReadonlySet<string>): ScreenReading[] {
  const list = Array.isArray(output) ? output : plain(output) && Array.isArray(output.frames) ? output.frames : undefined;
  if (!list) throw new Error('Humain screen-speakers output has no frames');
  const seen = new Set<string>();
  return list.map((raw, index) => {
    const reading = plain(raw) ? raw : {};
    const { id, callVisible, speaking, participants, confidence } = reading;
    if (typeof id !== 'string' || !sent.has(id) || seen.has(id) || typeof callVisible !== 'boolean' ||
        (speaking !== null && typeof speaking !== 'string') || !Array.isArray(participants) ||
        participants.some((name) => typeof name !== 'string') ||
        !(READING_CONFIDENCE as readonly unknown[]).includes(confidence)) {
      throw new Error(`Humain screen-speakers frame ${index} is invalid`);
    }
    seen.add(id);
    return { id, callVisible, speaking: speaking as string | null, participants: [...participants] as string[],
      confidence: confidence as ReadingConfidence };
  });
}

/**
 * A name as a tile shows it, tidied: no control characters or extra spaces,
 * none of Meet's marks ("(Presenting)", "(You)"), and an address as the
 * person's words. Nothing when no name is left.
 */
export function tileName(text: string): string | undefined {
  const name = text.normalize('NFKC').replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s*\([^()]*\)\s*$/u, '')
    .replace(/\s+/gu, ' ').trim().slice(0, 100).trim();
  if (!/\p{L}/u.test(name)) return undefined;
  return isEmailAddress(name) ? attendeeDisplayName({ name }) : name;
}

function nameKey(name: string): string {
  return name.normalize('NFKD').replace(/\p{Diacritic}/gu, '').toLocaleLowerCase('en-US').replace(/[’']/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** Who a voice was read as, by how many frames, and why each other frame was set aside. */
export interface ScreenVoiceVote {
  speakerId: string;
  /** Frames sent for this voice. */
  frames: number;
  /** Frames that still count, each showing someone speaking who is not you or a bot: the name must be two thirds of these. */
  read: number;
  /** The names read, most frames first. */
  names: Array<{ name: string; frames: number }>;
  setAside: { noCall: number; nobody: number; you: number; bot: number; unsure: number };
  /** The name to suggest. */
  name?: string;
  /** The name is the only other person on screen, in a call with one other voice: Meet marks nobody then. */
  alone?: boolean;
  /** Why there is none, in words. */
  why?: string;
}

/**
 * A name for each voice from what its frames showed. A reading counts unless
 * the call was not on the screen, nobody was marked speaking, it shows you
 * (any of `owner`, or Meet's "You"), a notetaker or bot, or the AI was unsure.
 * A name is suggested only when MIN_AGREEING_FRAMES frames agree on it and
 * they are two thirds of the voice's frames that still count; never one
 * another speaker here already has (`taken`). One person is one voice: when
 * two voices win the same name, the one that beats the other on both counts
 * keeps it, and when neither does, both lose it.
 */
export function voteScreenNames(
  frames: ReadonlyArray<{ id: string; moment: Pick<ScreenMoment, 'speakerId'> }>,
  readings: readonly ScreenReading[],
  context: { owner?: readonly string[]; candidates?: readonly string[]; taken?: readonly string[] } = {},
): ScreenVoiceVote[] {
  const byId = new Map(readings.map((reading) => [reading.id, reading]));
  const owner = (context.owner ?? []).filter((name) => name.trim());
  const candidates = context.candidates ?? [];
  // "Dana" on a tile is the invite's Dana Whitfield, when the invite has only one Dana; the same for a fuller name on the call.
  const canonical = (name: string, participants: readonly string[]): string => {
    // The fuller of the two: a tile's "Ben Riazy" over an invite's "Ben" read off an address, and an invite's
    // "Dana Whitfield" over a tile's "Dana".
    const invited = candidates.filter((candidate) => namesAgree(candidate, name));
    if (invited.length === 1) return nameKey(invited[0]!).length >= nameKey(name).length ? invited[0]! : name;
    const fuller = [...new Set(participants.flatMap((raw) => tileName(raw) ?? []))]
      .filter((other) => namesAgree(other, name) && nameKey(other).length > nameKey(name).length);
    return fuller.length === 1 ? fuller[0]! : name;
  };
  const voices = [...new Set(frames.map((frame) => frame.moment.speakerId))];
  const votes = voices.map((speakerId): ScreenVoiceVote & { counts: Map<string, { name: string; frames: number }> } => {
    const own = frames.filter((frame) => frame.moment.speakerId === speakerId);
    const setAside = { noCall: 0, nobody: 0, you: 0, bot: 0, unsure: 0 };
    const counts = new Map<string, { name: string; frames: number }>();
    for (const frame of own) {
      const reading = byId.get(frame.id);
      if (!reading) continue;
      const shown = reading.speaking === null ? undefined : tileName(reading.speaking);
      if (!reading.callVisible) setAside.noCall += 1;
      else if (!shown) setAside.nobody += 1;
      else if (nameKey(shown) === 'you' || owner.some((name) => namesAgree(name, shown))) setAside.you += 1;
      else if (botName(shown)) setAside.bot += 1;
      else if (reading.confidence === 'low') setAside.unsure += 1;
      else {
        const name = canonical(shown, reading.participants);
        const count = counts.get(nameKey(name)) ?? { name, frames: 0 };
        count.frames += 1;
        counts.set(nameKey(name), count);
      }
    }
    // A shorter form of exactly one fuller name read for the same voice is that name.
    for (const [key, count] of [...counts]) {
      const fuller = [...counts].filter(([other, entry]) => other !== key && other.length > key.length && namesAgree(entry.name, count.name));
      if (fuller.length !== 1) continue;
      fuller[0]![1].frames += count.frames;
      counts.delete(key);
    }
    const names = [...counts.values()].toSorted((a, b) => b.frames - a.frames || a.name.localeCompare(b.name));
    const read = names.reduce((sum, entry) => sum + entry.frames, 0);
    const vote = { speakerId, frames: own.length, read, names: names.map((entry) => ({ ...entry })), setAside, counts };
    const [best] = names;
    // A call with one other person: Meet marks nobody, but the one name on screen that is not you or a notetaker is the
    // voice, when at least two frames show it and no frame shows anyone else.
    if (!best && voices.length === 1) {
      const shown = own.flatMap((frame) => {
        const reading = byId.get(frame.id);
        if (!reading?.callVisible || reading.confidence === 'low') return [];
        return [[...new Set(reading.participants.flatMap((raw) => tileName(raw) ?? [])
          .filter((name) => nameKey(name) !== 'you' && !owner.some((you) => namesAgree(you, name)) && !botName(name)))]
          .map((name) => canonical(name, reading.participants))];
      });
      const single = shown.filter((others) => others.length === 1).map(([name]) => name!);
      const name = single[0];
      if (name && single.length >= MIN_AGREEING_FRAMES && shown.every((others) => others.length <= 1) &&
          single.every((other) => nameKey(other) === nameKey(name)) && !(context.taken ?? []).some((other) => namesAgree(other, name))) {
        return { ...vote, read: single.length, names: [{ name, frames: single.length }], name, alone: true };
      }
    }
    if (!best) return { ...vote, why: 'no frame showed anyone else speaking' };
    if (best.frames < MIN_AGREEING_FRAMES) return { ...vote, why: names.length > 1 ? 'no name was in two frames' : `only one frame showed ${best.name}` };
    if (best.frames * AGREEING_SHARE.denominator < read * AGREEING_SHARE.numerator) {
      return { ...vote, why: `${best.name} in ${best.frames} of ${read} frames, under two thirds` };
    }
    if ((context.taken ?? []).some((name) => namesAgree(name, best.name))) return { ...vote, why: `another speaker here is already ${best.name}` };
    return { ...vote, name: best.name };
  });
  // One person, one voice.
  const share = (vote: ScreenVoiceVote) => vote.read ? vote.names[0]!.frames / vote.read : 0;
  const beats = (a: ScreenVoiceVote, b: ScreenVoiceVote) => {
    const [x, y] = [a.names[0]!.frames, b.names[0]!.frames];
    return x >= y && share(a) >= share(b) && (x > y || share(a) > share(b));
  };
  const won = votes.filter((vote) => vote.name);
  const lost = new Map<string, string>();
  for (const vote of won) {
    const rivals = won.filter((other) => other !== vote && namesAgree(other.name!, vote.name!));
    if (!rivals.length) continue;
    if (rivals.every((other) => beats(vote, other))) continue;
    lost.set(vote.speakerId, rivals.some((other) => beats(other, vote))
      ? `${vote.name} was read more surely for another voice` : `${vote.name} was read for another voice as surely`);
  }
  return votes.map(({ counts: _counts, ...vote }) => {
    const why = lost.get(vote.speakerId);
    if (!why) return vote;
    const { name: _name, ...unnamed } = vote;
    return { ...unnamed, why };
  });
}

/**
 * Put names read off the screen on voices still unnamed, as suggestions: the
 * label becomes the name so every view reads naturally, and `suggestion` keeps
 * the old label, so renaming the speaker back to it undoes the suggestion.
 * Only separated remote voices nobody named, never you, computer audio or the
 * unknown remote speaker, and never over a name.
 */
export function applyScreenSuggestions<T extends { speakers: Speaker[] }>(
  document: T, names: ReadonlyMap<string, { name: string; frames: number; of: number }>,
): T {
  if (names.size === 0) return document;
  return {
    ...document,
    speakers: document.speakers.map((speaker) => {
      const found = names.get(speaker.id);
      if (!found || !separatedVoice(speaker.id) || speaker.suggestion || !anonymousSpeakerLabel(speaker)) return speaker;
      return { ...speaker, label: found.name, suggestion: { source: 'screen' as const, previous: speaker.label, frames: found.frames, of: found.of } };
    }),
  };
}

/** Your full name as this Mac knows it, or nothing. */
export function macFullName(): string | undefined {
  if (process.platform !== 'darwin') return undefined;
  try {
    const result = spawnSync('/usr/bin/id', ['-F'], { encoding: 'utf8', timeout: 2_000 });
    return result.status === 0 ? tileName(result.stdout ?? '') : undefined;
  } catch { return undefined; }
}

/**
 * You and the people invited, as the screen would show them. You are the
 * invitee whose address is the calendar the event is on, and the name this
 * Mac has for you; "About me"'s name only when neither is known. The rest of
 * the invite, by the names they go by, are the candidates: never you, a room,
 * or anyone who said no.
 */
export function meetingPeople(
  libraryDir: string, artifact: Pick<MeetingArtifact, 'calendar' | 'attendees'> | undefined,
  options: { attendees?: readonly MeetingAttendee[]; owner?: readonly string[]; macName?: () => string | undefined } = {},
): { owner: string[]; candidates: string[] } {
  const calendar = artifact?.calendar?.calendar?.trim().toLocaleLowerCase('en-US');
  const invited = options.attendees ?? [...artifact?.calendar?.attendees ?? [], ...artifact?.attendees ?? []];
  const yours = (person: MeetingAttendee) => Boolean(calendar && isEmailAddress(calendar) && person.email?.trim().toLocaleLowerCase('en-US') === calendar);
  let owner = options.owner ? [...options.owner] : [
    ...invited.filter(yours).map((person) => attendeeDisplayName(person)),
    ...[(options.macName ?? macFullName)()].flatMap((name) => name ?? []),
  ].filter((name, index, all) => name && !isEmailAddress(name) && all.findIndex((other) => nameKey(other) === nameKey(name)) === index);
  if (!owner.length && !options.owner) {
    try { owner = [profileName(libraryDir) ?? ''].filter(Boolean); } catch { /* Then nobody is set aside as you but "You". */ }
  }
  const candidates: string[] = [];
  for (const person of invited) {
    if (yours(person) || person.response === 'declined' || /@resource\.calendar\.google\.com$/iu.test(person.email ?? '')) continue;
    const name = attendeeDisplayName(person);
    if (!name || isEmailAddress(name) || owner.some((you) => nameKey(you) === nameKey(name)) ||
        candidates.some((other) => nameKey(other) === nameKey(name))) continue;
    candidates.push(name);
  }
  return { owner, candidates };
}

/** The route the frames go through: the notes' own, which Humain reads them with on its cheapest vision model. */
export function screenRoute(config: SeashellConfig): HumainMeetingRoute | undefined {
  for (const role of ['reconciliation', 'observer', 'chat'] as const) {
    try {
      const route = resolveMeetingRoute(config.meeting, role);
      if (route) return route;
    } catch { /* A half-set shared route chooses no AI. */ }
  }
  return undefined;
}

export interface ScreenNamesOptions {
  config: SeashellConfig;
  /** Say per voice what would be suggested, and change nothing. */
  dryRun?: boolean;
  /** With a dry run: only choose the moments; no frame is taken or sent. */
  noAi?: boolean;
  /** The meeting is being finalized, so its "processing" is this pass's own. */
  finalizing?: boolean;
  /** The invite's people, when only those of an event proven to be this call may be used. Unset: the meeting's own. */
  attendees?: readonly MeetingAttendee[];
  /** Your names, when known otherwise (tests). */
  owner?: readonly string[];
  onStatus?: (message: string) => void;
  /** Seams for tests: the Humain run, what the engine can do, the frame taker and the gate it waits at. */
  runner?: typeof runHumainMeeting;
  engine?: MeetingEngineCheck;
  extract?: typeof extractScreenFrames;
  gate?: HeavyWorkGate;
}

export interface ScreenNamesResult {
  id: string;
  title: string;
  /** Why nothing was read, when nothing was. */
  skipped?: string;
  /** The moments chosen, and each frame's name once taken. */
  frames: Array<{ id?: string; speakerId: string; atSeconds: number; movie: ScreenMoment['movie'] }>;
  /** Every unnamed voice that spoke for SCREEN_VOICE_SECONDS or more, and what its frames said. */
  voices: Array<ScreenVoiceVote & { label: string; seconds: number }>;
  /** Names put on speakers, or that a dry run would put. */
  named: Array<{ speakerId: string; from: string; to: string }>;
  /** Frames went to the meeting AI. */
  sent: boolean;
}

/**
 * Read a meeting's speakers' names off its video and suggest them. Nothing is
 * taken or sent unless the owner allows it, the meeting has AI on, video and
 * an AI chosen, and some voice talked alone long enough; a dry run changes
 * nothing, and with `noAi` takes and sends nothing either. Names go on as a
 * names-only edit (saveTranscriptRecord): no word or time changes, the notes
 * stay, and their "Speaker 2" takes the name.
 */
export async function nameSpeakersFromScreen(libraryDir: string, transcriptId: string, options: ScreenNamesOptions): Promise<ScreenNamesResult> {
  const { path, record } = findTranscriptRecord(libraryDir, transcriptId);
  const directory = dirname(path);
  const result: ScreenNamesResult = { id: record.id, title: record.title, frames: [], voices: [], named: [], sent: false };
  const skip = (why: string) => ({ ...result, skipped: why });
  if (!speakerNamesFromScreen(options.config)) return skip('names from the screen are off');
  // A meeting.json that can't be read might have said AI is off, so it counts as private.
  if (meetingIsPrivateAt(directory)) return skip('AI is off for this meeting');
  const state = readBackgroundMeetingState(directory);
  if (!options.finalizing && (state === 'recording' || state === 'processing')) return skip('still recording or processing');
  const video = videoMapIn(directory);
  if (!video) return skip('no video');
  const route = screenRoute(options.config);
  if (!route && !options.noAi) return skip('no AI chosen for notes');
  if (route && !options.noAi && !SCREEN_BACKENDS.includes(route.backend)) return skip(`${route.backend} cannot read the screen; Claude Code or Codex can`);

  const spoke = unnamedVoices(record).filter((voice) => voice.seconds >= SCREEN_VOICE_SECONDS);
  const moments = pickScreenMoments(record, video);
  // Every voice that said enough, with what its frames showed, or why it had none to show.
  const describe = (votes: readonly ScreenVoiceVote[], read = false) => spoke.map(({ speaker, seconds }) => ({
    ...votes.find((vote) => vote.speakerId === speaker.id) ?? { speakerId: speaker.id, frames: 0, read: 0, names: [],
      setAside: { noCall: 0, nobody: 0, you: 0, bot: 0, unsure: 0 },
      why: !moments.some((moment) => moment.speakerId === speaker.id) ? 'not alone long enough, twice, while the video ran'
        : read ? 'its frames could not be taken' : 'not read' },
    label: speaker.label, seconds: rounded(seconds, 1),
  }));
  // The moments first chosen, then any a second read added.
  const listed = (taken: readonly ScreenFrame[] = []) => [...moments,
    ...taken.map((frame) => frame.moment).filter((moment) => !moments.includes(moment))].map((moment) => {
    const frame = taken.find((candidate) => candidate.moment === moment);
    return { ...(frame ? { id: frame.id } : {}), speakerId: moment.speakerId, atSeconds: moment.atSeconds, movie: moment.movie };
  });
  result.frames = listed();
  result.voices = describe([]);
  if (!moments.length) return skip(spoke.length ? 'no voice talked alone long enough while the video ran' : 'no unnamed voice said enough');
  if (options.noAi) return result;

  const actions = await engineCheck(options)().catch(() => undefined);
  if (actions && !actions.has('screen-speakers')) return skip('this AI engine cannot read names from the screen yet');
  const artifact = loadMeetingArtifact(libraryDir, record.id);
  const people = meetingPeople(libraryDir, artifact, {
    ...(options.attendees ? { attendees: options.attendees } : {}), ...(options.owner ? { owner: options.owner } : {}),
  });

  const taken = record.speakers.filter((speaker) => !anonymousSpeakerLabel(speaker) && !['LOCAL', 'SYSTEM'].includes(speaker.id))
    .map((speaker) => speaker.label);
  const endManagedSession = beginManagedProcessSession();
  const scratch = mkdtempSync(join(tmpdir(), 'seashell-screen-'));
  const stopTrackingScratch = trackTempDirectory(scratch);
  const frames: ScreenFrame[] = [];
  const readings: ScreenReading[] = [];
  /** Takes frames at these moments, under ids with this letter, and has Humain read them; false when the meeting went private meanwhile. */
  const read = async (chosen: readonly ScreenMoment[], letter: string): Promise<boolean> => {
    const directory_ = mkdtempSync(join(scratch, `${letter}-`));
    options.onStatus?.(`Taking ${chosen.length} frames from the video…`);
    const batch = (await (options.extract ?? extractScreenFrames)(chosen, directory_, { gate: options.gate ?? heavyWork }))
      .map((frame) => ({ ...frame, id: `${letter}${frame.id.replace(/^\D+/u, '')}` }));
    frames.push(...batch);
    result.frames = listed(frames);
    // Taking frames can wait out a call: a meeting made private meanwhile is not sent.
    if (meetingIsPrivateAt(directory)) return false;
    // Each frame's bytes and path are in the key: Humain hashes the frames again on a replay and holds a key to one
    // request, and a frame's path is new every run, so the same key means the same frames, in the same files.
    const idempotencyKey = stableKey([record.id, 'screen-speakers',
      batch.map((frame) => [frame.id, frame.path, frame.moment.atSeconds, basename(frame.moment.movie.file), frame.moment.movie.atSeconds,
        createHash('sha256').update(readFileSync(frame.path)).digest('hex')]),
      route, people.owner[0] ?? null, people.candidates]);
    const storeDir = join(directory, '.humain');
    const { runId, idempotencyKey: attemptKey } = retryableRun(storeDir,
      runSafeId(`meeting-${record.id}-screen-speakers`, idempotencyKey), idempotencyKey);
    options.onStatus?.('Reading names from the screen…');
    const run = await (options.runner ?? runHumainMeeting)('screen-speakers', screenSpeakersRequest({
      meetingId: artifact?.meetingId ?? record.id, route: route!, frames: batch,
      ...(people.owner[0] ? { owner: people.owner[0] } : {}), candidates: people.candidates, idempotencyKey: attemptKey,
    }), { storeDir, runId, timeoutMs: SCREEN_TIMEOUT_MS, ...(options.onStatus ? { onStatus: options.onStatus } : {}) });
    result.sent = true;
    readings.push(...parseScreenReadings(run.output, new Set(batch.map((frame) => frame.id))));
    return true;
  };
  const vote = () => voteScreenNames(frames, readings, { owner: people.owner, candidates: people.candidates, taken });
  let votes: ScreenVoiceVote[];
  try {
    if (!await read(moments, 'f')) return skip('AI is off for this meeting');
    votes = vote();
    // A voice its frames left unnamed, most often with the call out of sight or nobody marked, is read once more at
    // moments between those, and every frame then votes together.
    const again = votes.filter((entry) => !entry.name).flatMap((entry) => voiceMoments(record.transcript, entry.speakerId, video,
      MOMENTS_PER_VOICE, frames.filter((frame) => frame.moment.speakerId === entry.speakerId).map((frame) => frame.moment.atSeconds)))
      .slice(0, MAX_FRAMES);
    if (again.length) {
      if (!await read(again, 'g')) return skip('AI is off for this meeting');
      votes = vote();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    stopTrackingScratch();
    endManagedSession();
  }

  result.voices = describe(votes, true);
  const names = new Map(votes.flatMap((vote) => vote.name ? [[vote.speakerId, { name: vote.name, frames: vote.names[0]!.frames, of: vote.read }] as const] : []));
  if (options.dryRun) {
    result.named = [...names].map(([speakerId, { name }]) => ({ speakerId, from: record.speakers.find((speaker) => speaker.id === speakerId)!.label, to: name }));
    return result;
  }
  // Read again: a name given while the frames were read is never overwritten.
  for (const [speakerId, found] of names) {
    const current = findTranscriptRecord(libraryDir, record.id).record;
    const before = current.speakers.find((speaker) => speaker.id === speakerId);
    const named = applyScreenSuggestions(current, new Map([[speakerId, found]]));
    const after = named.speakers.find((speaker) => speaker.id === speakerId);
    if (!before || !after || after.label === before.label) continue;
    saveTranscriptRecord(libraryDir, { ...named, updatedAt: new Date().toISOString() }, { namesOnly: { from: before.label, to: after.label } });
    result.named.push({ speakerId, from: before.label, to: after.label });
  }
  return result;
}

const setAsideWords: Record<keyof ScreenVoiceVote['setAside'], [string, string]> = {
  noCall: ['showed no call', 'showed no call'], nobody: ['showed nobody speaking', 'showed nobody speaking'],
  you: ['showed you', 'showed you'], bot: ['showed a notetaker', 'showed a notetaker'], unsure: ['was unsure', 'were unsure'],
};

/** What `seashell speakers from-screen` says, per meeting and voice. */
export function renderScreenNames(results: readonly ScreenNamesResult[], options: { dryRun?: boolean; noAi?: boolean } = {}): string {
  if (!results.length) return 'No meetings with video to read.';
  const lines: string[] = [];
  for (const meeting of results) {
    const named = new Map(meeting.named.map((entry) => [entry.speakerId, entry.to]));
    if (meeting.skipped) {
      lines.push(`${meeting.title} (${meeting.id}): skipped, ${meeting.skipped}`);
      continue;
    }
    if (options.noAi) {
      lines.push(`${meeting.title} (${meeting.id}): ${meeting.frames.length} frames would be sent`);
      for (const voice of meeting.voices) {
        const at = meeting.frames.filter((frame) => frame.speakerId === voice.speakerId);
        lines.push(`  ${speakerDisplayName(voice.speakerId, voice.label)}, ${Math.round(voice.seconds)} s: ${at.length
          ? at.map((frame) => `${sentenceClock(frame.atSeconds)} (movie ${basename(frame.movie.file)} at ${frame.movie.atSeconds.toFixed(1)} s)`).join(', ')
          : `none, ${voice.why}`}`);
      }
      continue;
    }
    lines.push(`${meeting.title} (${meeting.id}): ${meeting.frames.filter((frame) => frame.id).length} frames read`);
    for (const voice of meeting.voices) {
      const counts = voice.names.map((entry) => `${entry.name} ${entry.frames}`).join(', ');
      const aside = (Object.keys(setAsideWords) as Array<keyof typeof setAsideWords>).flatMap((key) => voice.setAside[key]
        ? [`${voice.setAside[key]} ${setAsideWords[key][voice.setAside[key] === 1 ? 0 : 1]}`] : []).join(', ');
      const votes = [counts && (voice.alone ? `the only other person on screen in ${voice.read} frames` : `read as ${counts}`), aside]
        .filter(Boolean).join('; ');
      const to = named.get(voice.speakerId);
      lines.push(`  ${speakerDisplayName(voice.speakerId, voice.label)} ${to ? `→ ${to}` : `· no name, ${voice.why ?? 'not suggested'}`}${votes ? ` (${votes})` : ''}`);
    }
  }
  const total = results.reduce((sum, meeting) => sum + meeting.named.length, 0);
  if (!options.noAi) lines.push('', options.dryRun
    ? `Dry run: nothing changed. ${total} ${total === 1 ? 'name' : 'names'} would be suggested.`
    : total ? `${total} ${total === 1 ? 'name' : 'names'} suggested. In a meeting, r shows them "from the screen"; y keeps one and teaches Seashell the voice.`
      : 'No names suggested.');
  else lines.push('', 'Nothing was taken or sent.');
  return lines.join('\n');
}
