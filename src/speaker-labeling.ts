import type {
  Speaker,
  StructuredTranscript,
  TranscriptSegment,
} from './transcript-types.ts';

export interface MeetScreenshotEvidence {
  /** Capture time in seconds from the beginning of the meeting recording. */
  capturedAt: number;
  imagePath: string;
}

export interface MeetAttendee {
  name: string;
  email?: string;
  /** The calendar's RSVP ("accepted", "declined"…): someone who declined is never a speaker's name. */
  response?: string;
}

/**
 * A meeting adapter can emit this after reading the visible active-speaker
 * indicator. `capturedAt` uses the same recording-relative clock as transcript
 * segments; Sea Shell never uploads the screenshot itself.
 */
export interface ActiveSpeakerObservation {
  capturedAt: number;
  name: string;
  source?: string;
}

export interface SpeakerLabelingEvidence {
  screenshots: MeetScreenshotEvidence[];
  attendees: MeetAttendee[];
  activeSpeakers?: ActiveSpeakerObservation[];
}

export interface SpeakerLabelingRequest {
  speakers: Speaker[];
  transcript: TranscriptSegment[];
  evidence: SpeakerLabelingEvidence;
}

/**
 * Seam for a future Meet vision implementation. Implementations can inspect
 * timestamped active-speaker screenshots and map diarized IDs to attendees.
 */
export interface SpeakerLabeler {
  labelSpeakers(request: SpeakerLabelingRequest): Promise<Speaker[]>;
}

/**
 * Deliberately performs no visual inference. It preserves channel-derived
 * labels (such as local/remote) and otherwise leaves pyannote IDs unchanged.
 */
export class StubMeetSpeakerLabeler implements SpeakerLabeler {
  async labelSpeakers(request: SpeakerLabelingRequest): Promise<Speaker[]> {
    return request.speakers.map((speaker) => ({ ...speaker }));
  }
}

type IdentitySource = 'screen' | 'self' | 'peer';

interface IdentityVote {
  score: number;
  sources: Set<IdentitySource>;
}

function normalizedWords(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '')
    .toLocaleLowerCase('en-US')
    .replace(/[’']/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * Whether two names can be the same person: equal once case, accents and
 * punctuation are set aside, or one is the start of the other ("Ada" and
 * "Ada Lovelace"). "Alex Smith" and "Alex Jones" are not.
 */
export function namesAgree(left: string, right: string): boolean {
  const a = normalizedWords(left).split(' ').filter(Boolean);
  const b = normalizedWords(right).split(' ').filter(Boolean);
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  return shorter.length > 0 && shorter.every((word, index) => word === longer[index]);
}

function hasPhrase(text: string, phrase: string): boolean {
  return ` ${text} `.includes(` ${phrase} `);
}

/**
 * Build aliases that resolve to exactly one roster name. First names are only
 * accepted when unique, so a meeting with two people named Alex stays safe.
 */
function attendeeAliases(attendees: MeetAttendee[]): Map<string, string> {
  const candidates = new Map<string, Set<string>>();
  const add = (alias: string, name: string) => {
    if (!alias) return;
    const names = candidates.get(alias) ?? new Set<string>();
    names.add(name);
    candidates.set(alias, names);
  };

  const coming = new Set<string>();
  for (const attendee of attendees) {
    const name = attendee.name.trim();
    const normalized = normalizedWords(name);
    if (!name || !normalized) continue;
    add(normalized, name);
    add(normalized.split(' ')[0] ?? '', name);
    if (attendee.response !== 'declined' && !emailAddress(name)) coming.add(name);
  }

  // An invitee with no display name is listed by address ("over to Sam" once
  // named the next voice "sam@example.com"), and one who declined is most
  // likely not there. Neither is a speaker's name, but both still make a first
  // name they share ambiguous: dropping someone who declined would hand their
  // first name to the other invitee if they came anyway.
  return new Map(
    [...candidates]
      .filter(([, names]) => names.size === 1 && coming.has([...names][0]!))
      .map(([alias, names]) => [alias, [...names][0]!] as const),
  );
}

/**
 * A calendar event's invitees as EvidenceSpeakerLabeler's evidence, RSVPs
 * included, or nothing when there is nobody to name. Use it only for an event
 * proven to be the call (calendarEventIsThisCall in meeting-automation.ts) or
 * chosen for it by hand: a nearby event's invitees are other people.
 */
export function inviteeEvidence(
  attendees: readonly { name: string; email?: string; response?: string }[],
): SpeakerLabelingEvidence | undefined {
  if (!attendees.some((attendee) => attendee.response !== 'declined')) return undefined;
  return {
    attendees: attendees.map((attendee) => ({
      name: attendee.name,
      ...(attendee.email === undefined ? {} : { email: attendee.email }),
      ...(attendee.response === undefined ? {} : { response: attendee.response }),
    })),
    screenshots: [],
    activeSpeakers: [],
  };
}

function emailAddress(name: string): boolean {
  return /^[^\s@]+@[^\s@]+$/u.test(name);
}

/** A label that numbers a voice rather than naming a person. */
export function anonymousSpeakerLabel(speaker: Speaker): boolean {
  const label = speaker.label.trim();
  return label === speaker.id || /^(?:SPEAKER|REMOTE)[_ ]\d+$|^Remote speaker \d+$|^(?:LOCAL|UNKNOWN|Unknown remote speaker)$/i.test(label);
}

/** Remote speech diarization could not give to a voice, and the stray voices folded into it. */
export const UNKNOWN_REMOTE_SPEAKER = 'REMOTE_UNKNOWN';
/**
 * A separated remote voice heard for less than this, in at most
 * STRAY_VOICE_LINES lines, is a stray: a few words split off someone's voice,
 * a cough, a burst of echo. Across 17 recorded calls with 50 remote voices,
 * two were this small, single lines of 0.5 s and 1.5 s; the next smallest, a
 * line of 4 s, stays a voice.
 */
export const STRAY_VOICE_SECONDS = 3;
export const STRAY_VOICE_LINES = 2;

export interface NumberedRemoteSpeakers {
  /** The transcript with each stray voice's lines given to the unknown remote speaker. */
  transcript: TranscriptSegment[];
  /** Every remote speaker left, in the order they first speak. */
  speakers: Speaker[];
  /** The stray voices folded away; nothing in the transcript is theirs any more. */
  folded: Set<string>;
}

/**
 * Number a new meeting's separated remote voices "Remote speaker 1, 2, 3…" in
 * the order they first speak. The unknown remote speaker is not a voice and
 * takes no number: counting it is how a call came to show speakers 1, 3 and 4.
 * A stray voice beside a real one keeps its words and loses only who said
 * them, to the unknown remote speaker; a call's only voices are never strays.
 *
 * Only labels are new. IDs stay diarization's (REMOTE_SPEAKER_00…), so the
 * voices saved for voiceprints and the names Meet gave by voice, both keyed by
 * ID, still line up. Run it when a meeting is first transcribed, never on a
 * saved one: labels are part of a meeting's evidence (meeting-evidence.ts), so
 * renumbering one would read as an edit.
 */
export function numberRemoteSpeakers(transcript: readonly TranscriptSegment[]): NumberedRemoteSpeakers {
  const voice = (speaker?: string) => Boolean(speaker?.startsWith('REMOTE_') && speaker !== UNKNOWN_REMOTE_SPEAKER);
  const heard = new Map<string, { seconds: number; lines: number }>();
  for (const segment of transcript) {
    if (!voice(segment.speaker)) continue;
    const entry = heard.get(segment.speaker!) ?? { seconds: 0, lines: 0 };
    entry.seconds += Math.max(0, segment.end - segment.start);
    entry.lines += 1;
    heard.set(segment.speaker!, entry);
  }
  const stray = ([, { seconds, lines }]: [string, { seconds: number; lines: number }]) =>
    seconds < STRAY_VOICE_SECONDS && lines <= STRAY_VOICE_LINES;
  const folded = new Set([...heard].some((entry) => !stray(entry)) ? [...heard].filter(stray).map(([id]) => id) : []);
  const numbered = transcript.map((segment) => (folded.has(segment.speaker ?? '') ? { ...segment, speaker: UNKNOWN_REMOTE_SPEAKER } : segment));
  let count = 0;
  const speakers = firstSpeechOrder(numbered).filter((id) => id.startsWith('REMOTE_'))
    .map((id) => ({ id, label: id === UNKNOWN_REMOTE_SPEAKER ? 'Unknown remote speaker' : `Remote speaker ${++count}` }));
  return { transcript: numbered, speakers, folded };
}

/**
 * Number an imported file's separated voices "Speaker 1, 2, 3…" in the order
 * they first speak, as numberRemoteSpeakers does for meetings. A voice with no
 * words in the transcript (its turns all fell between words, or to the local
 * channel) takes no number and leaves the speaker table, so the numbers have
 * no gaps. A label the separation gave, anything but the voice's ID, is kept.
 */
export function numberSpeakers(speakers: readonly Speaker[], transcript: readonly TranscriptSegment[]): Speaker[] {
  const separated = new Map(speakers.map((speaker) => [speaker.id, speaker]));
  let count = 0;
  return firstSpeechOrder(transcript).flatMap((id) => {
    const speaker = separated.get(id);
    return speaker ? [{ ...speaker, label: speaker.label === speaker.id ? `Speaker ${++count}` : speaker.label }] : [];
  });
}

/** Each speaker in the transcript once, by the time of their first line. */
function firstSpeechOrder(transcript: readonly TranscriptSegment[]): string[] {
  return [...new Set(transcript.toSorted((left, right) => left.start - right.start)
    .flatMap((segment) => (segment.speaker ? [segment.speaker] : [])))];
}

function speakerAt(
  transcript: TranscriptSegment[],
  capturedAt: number,
): string | undefined {
  const containing = transcript.filter(
    (segment) =>
      segment.speaker &&
      capturedAt >= segment.start &&
      capturedAt < segment.end,
  );
  const containingSpeakers = new Set(containing.map((segment) => segment.speaker!));
  if (containingSpeakers.size === 1) return [...containingSpeakers][0];
  if (containingSpeakers.size > 1) return undefined;

  const nearby = transcript
    .filter((segment): segment is TranscriptSegment & { speaker: string } => Boolean(segment.speaker))
    .map((segment) => ({
      speaker: segment.speaker,
      distance: capturedAt < segment.start
        ? segment.start - capturedAt
        : capturedAt - segment.end,
    }))
    .filter((candidate) => candidate.distance <= 0.75)
    .toSorted((a, b) => a.distance - b.distance);

  const closest = nearby[0];
  if (!closest) return undefined;
  const conflicting = nearby.find(
    (candidate) =>
      candidate.speaker !== closest.speaker &&
      candidate.distance - closest.distance < 0.2,
  );
  return conflicting ? undefined : closest.speaker;
}

/**
 * Conservative local identity pass. It names diarization clusters only from:
 * timestamped active-speaker observations, roster-matched self-introductions,
 * or an explicit handoff to the next speaker. Conflicts remain anonymous.
 *
 * An opt-in LLM can implement SpeakerLabeler later, but should follow the same
 * contract: choose only from supplied attendees and preserve unknowns.
 */
export class EvidenceSpeakerLabeler implements SpeakerLabeler {
  async labelSpeakers(request: SpeakerLabelingRequest): Promise<Speaker[]> {
    const aliases = attendeeAliases(request.evidence.attendees);
    const votes = new Map<string, Map<string, IdentityVote>>();
    const addVote = (
      speakerId: string | undefined,
      name: string | undefined,
      score: number,
      source: IdentitySource,
    ) => {
      if (!speakerId || !name) return;
      const speakerVotes = votes.get(speakerId) ?? new Map<string, IdentityVote>();
      const vote = speakerVotes.get(name) ?? { score: 0, sources: new Set() };
      vote.score += score;
      vote.sources.add(source);
      speakerVotes.set(name, vote);
      votes.set(speakerId, speakerVotes);
    };

    for (const observation of request.evidence.activeSpeakers ?? []) {
      const name = aliases.get(normalizedWords(observation.name));
      addVote(speakerAt(request.transcript, observation.capturedAt), name, 6, 'screen');
    }

    for (const segment of request.transcript) {
      if (!segment.speaker) continue;
      const text = normalizedWords(segment.text);
      const selfIdentifiedNames = new Set<string>();
      for (const [alias, name] of aliases) {
        const selfIdentified = [
          `my name is ${alias}`,
          `i am ${alias}`,
          `im ${alias}`,
          `this is ${alias}`,
          `${alias} here`,
        ].some((phrase) => hasPhrase(text, phrase));
        if (selfIdentified) selfIdentifiedNames.add(name);
      }
      for (const name of selfIdentifiedNames) addVote(segment.speaker, name, 5, 'self');
    }

    for (const [index, segment] of request.transcript.entries()) {
      const text = normalizedWords(segment.text);
      const handedOffNames = new Set<string>();
      for (const [alias, name] of aliases) {
        const handoff = [
          `over to ${alias}`,
          `hear from ${alias}`,
          `question for ${alias}`,
          `${alias} what do you think`,
          `${alias} can you`,
          `${alias} could you`,
          `${alias} would you`,
          `${alias} go ahead`,
          `${alias} take it away`,
          `${alias} youre up`,
        ].some((phrase) => hasPhrase(text, phrase));
        if (handoff) handedOffNames.add(name);
      }
      const response = request.transcript.slice(index + 1).find((candidate) => {
        if (candidate.start - segment.end > 12) return false;
        return Boolean(
          candidate.speaker &&
          candidate.speaker !== segment.speaker &&
          candidate.text.trim(),
        );
      });
      if (response && response.start - segment.end <= 12) {
        for (const name of handedOffNames) addVote(response.speaker, name, 3, 'peer');
      }
    }

    return request.speakers.map((speaker) => {
      const suggested = speaker.suggestion?.source === 'voice';
      if (!suggested && !anonymousSpeakerLabel(speaker)) return { ...speaker };
      const ranked = [...(votes.get(speaker.id) ?? new Map())]
        .toSorted(([, a], [, b]) => b.score - a.score);
      const [bestName, bestVote] = ranked[0] ?? [];
      const runnerUp = ranked[1]?.[1].score ?? 0;
      if (!bestName || !bestVote || bestVote.score < 3 || bestVote.score - runnerUp < 2) {
        return { ...speaker };
      }
      // A voice match and the meeting's own evidence that disagree are both
      // set aside: the speaker goes back to its number rather than a guess.
      if (suggested) {
        if (namesAgree(bestName, speaker.label)) return { ...speaker };
        // No longer a suggestion, so it doesn't stay marked as one.
        const { suggestion, ...unsuggested } = speaker;
        return { ...unsuggested, label: suggestion!.previous };
      }
      return { ...speaker, label: bestName };
    });
  }
}

export function parseSpeakerLabelingEvidence(value: unknown): SpeakerLabelingEvidence {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Speaker evidence must be a JSON object');
  }
  const candidate = value as Record<string, unknown>;
  const attendees = candidate.attendees ?? [];
  const screenshots = candidate.screenshots ?? [];
  const activeSpeakers = candidate.activeSpeakers ?? [];
  if (!Array.isArray(attendees) || !Array.isArray(screenshots) || !Array.isArray(activeSpeakers)) {
    throw new Error('Speaker evidence arrays are invalid');
  }

  const parsedAttendees = attendees.map((raw, index): MeetAttendee => {
    if (!raw || typeof raw !== 'object' || typeof (raw as Record<string, unknown>).name !== 'string') {
      throw new Error(`Speaker evidence attendee ${index} is invalid`);
    }
    const attendee = raw as Record<string, unknown>;
    const name = (attendee.name as string).trim();
    if (!name || (attendee.email !== undefined && typeof attendee.email !== 'string') ||
      (attendee.response !== undefined && typeof attendee.response !== 'string')) {
      throw new Error(`Speaker evidence attendee ${index} is invalid`);
    }
    return {
      name,
      ...(typeof attendee.email === 'string' ? { email: attendee.email } : {}),
      ...(typeof attendee.response === 'string' ? { response: attendee.response } : {}),
    };
  });
  const parsedScreenshots = screenshots.map((raw, index): MeetScreenshotEvidence => {
    if (!raw || typeof raw !== 'object') {
      throw new Error(`Speaker evidence screenshot ${index} is invalid`);
    }
    const screenshot = raw as Record<string, unknown>;
    if (
      typeof screenshot.capturedAt !== 'number' ||
      !Number.isFinite(screenshot.capturedAt) ||
      screenshot.capturedAt < 0 ||
      typeof screenshot.imagePath !== 'string' ||
      !screenshot.imagePath.trim()
    ) {
      throw new Error(`Speaker evidence screenshot ${index} is invalid`);
    }
    return { capturedAt: screenshot.capturedAt, imagePath: screenshot.imagePath };
  });
  const parsedActiveSpeakers = activeSpeakers.map((raw, index): ActiveSpeakerObservation => {
    if (!raw || typeof raw !== 'object') {
      throw new Error(`Active-speaker observation ${index} is invalid`);
    }
    const observation = raw as Record<string, unknown>;
    if (
      typeof observation.capturedAt !== 'number' ||
      !Number.isFinite(observation.capturedAt) ||
      observation.capturedAt < 0 ||
      typeof observation.name !== 'string' ||
      !observation.name.trim() ||
      (observation.source !== undefined && typeof observation.source !== 'string')
    ) {
      throw new Error(`Active-speaker observation ${index} is invalid`);
    }
    return {
      capturedAt: observation.capturedAt,
      name: observation.name.trim(),
      ...(typeof observation.source === 'string' ? { source: observation.source } : {}),
    };
  });

  return {
    attendees: parsedAttendees,
    screenshots: parsedScreenshots,
    activeSpeakers: parsedActiveSpeakers,
  };
}

export async function applySpeakerLabels(
  document: StructuredTranscript,
  labeler: SpeakerLabeler,
  evidence: SpeakerLabelingEvidence,
): Promise<StructuredTranscript> {
  const proposedSpeakers = await labeler.labelSpeakers({
    speakers: document.speakers,
    transcript: document.transcript,
    evidence,
  });

  if (!Array.isArray(proposedSpeakers)) {
    throw new Error('Speaker labeler must return an array');
  }

  const knownIds = new Set(document.speakers.map((speaker) => speaker.id));
  const labels = new Map<string, string>();
  for (const speaker of proposedSpeakers) {
    if (
      !speaker ||
      typeof speaker.id !== 'string' ||
      typeof speaker.label !== 'string' ||
      !speaker.label.trim()
    ) {
      throw new Error('Speaker labeler returned an invalid speaker');
    }
    if (!knownIds.has(speaker.id)) {
      throw new Error(`Speaker labeler returned unknown ID: ${speaker.id}`);
    }
    if (labels.has(speaker.id)) {
      throw new Error(`Speaker labeler returned duplicate ID: ${speaker.id}`);
    }
    labels.set(speaker.id, speaker.label);
  }

  // A suggested name the labeler kept stays a suggestion; one it changed is gone.
  const speakers = document.speakers.map((speaker) => {
    const label = labels.get(speaker.id) ?? speaker.label;
    return label === speaker.label && speaker.suggestion
      ? { id: speaker.id, label, suggestion: { ...speaker.suggestion } }
      : { id: speaker.id, label };
  });

  return { ...document, speakers };
}
