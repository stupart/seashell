import { createHash, randomUUID } from 'crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import {
  captureChunkPath,
  captureStoreLibrary,
  type CaptureSessionStore,
  loadCaptureSession,
  readVerifiedCaptureChunk,
  type CaptureSessionManifest,
  type CaptureTrackId,
} from './capture-session.ts';
import { diarizationStatus } from './diarization-environment.ts';
import { remoteVoiceCeiling, type SpeakerVoice } from './diarize.ts';
import { meetingIsPrivateAt, parseMeetingArtifact, type MeetingAttendee } from './meeting-artifact.ts';
import { carryCaptureNotes } from './owner-notes.ts';
import { isLikelySystemAudioLeak } from './live-echo.ts';
import { meetSpeakerForSegment, nameRemoteSpeakers, readMeetSamples, type MeetSpeaker } from './meet-speakers.ts';
import { amplifyPcm, hasAudiblePcmSignal, pcmS16leSignalLevel, pcmS16leToWav, quietAudioGain } from './live-system-audio.ts';
import { numberRemoteSpeakers } from './speaker-labeling.ts';
import { createTranscriptRecord } from './transcript-record.ts';
import { findTranscriptRecord, saveTranscriptRecord } from './transcript-library.ts';
import { coalesceTranscriptSegments } from './transcript-renderer.ts';
import type {
  StructuredTranscript,
  TranscriptRecord,
  TranscriptSegment,
} from './transcript-types.ts';
import { transcribeMedia, type TranscribeMediaOptions } from './transcription-service.ts';
import {
  applyVoiceSuggestions, forgetExpiredMeetingVoices, forgetMeetingVoices, matchKnownVoices, saveMeetingVoices, type VoiceMatch,
} from './voiceprints.ts';
import { transcribeWithTimestamps } from './whisper-timestamps.ts';
import { concurrentTrackTranscription } from './local-asr-profile.ts';
import {
  runHumainTranscription,
  type HumainTranscriptionRoute,
} from './humain-client.ts';

const SAMPLE_RATE = 16_000;
const BYTES_PER_FRAME = 2;

function wavPcm(wav: Buffer, path: string): Buffer {
  if (wav.length < 44 || wav.subarray(0, 4).toString('ascii') !== 'RIFF' ||
      wav.subarray(8, 12).toString('ascii') !== 'WAVE') {
    throw new Error(`Capture chunk is not a WAV file: ${path}`);
  }
  let offset = 12;
  while (offset + 8 <= wav.length) {
    const id = wav.subarray(offset, offset + 4).toString('ascii');
    const size = wav.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > wav.length) throw new Error(`Capture chunk has a truncated ${id} section: ${path}`);
    if (id === 'data') return wav.subarray(start, end);
    offset = end + (size % 2);
  }
  throw new Error(`Capture chunk has no PCM data section: ${path}`);
}

function writeZeros(descriptor: number, bytes: number): void {
  const block = Buffer.alloc(Math.min(64 * 1024, Math.max(0, bytes)));
  let remaining = bytes;
  while (remaining > 0) {
    const length = Math.min(remaining, block.length);
    writeSync(descriptor, block, 0, length);
    remaining -= length;
  }
}

/** Build a continuous track without loading the whole meeting into memory. */
export function assembleCaptureTrack(
  manifestPath: string,
  manifest: CaptureSessionManifest,
  trackId: CaptureTrackId,
  destination?: string,
  options: { normalizeQuiet?: boolean } = {},
): string | undefined {
  const chunks = manifest.chunks.filter((chunk) => chunk.trackId === trackId)
    .toSorted((left, right) => left.startMs - right.startMs || left.sequence - right.sequence);
  if (chunks.length === 0) return undefined;
  let peak = 0;
  if (options.normalizeQuiet) {
    for (const chunk of chunks) {
      const pcm = wavPcm(readVerifiedCaptureChunk(manifestPath, chunk), captureChunkPath(manifestPath, chunk));
      peak = Math.max(peak, pcmS16leSignalLevel(pcm).peak);
    }
  }
  // A microphone the recorder already raised (microphone-gain.ts) gets only what is left of the quiet boost,
  // so its room stays where the recorder put it, under -50 dBFS, and the phantom check's quiet line holds.
  const raisedDb = Math.max(0, ...chunks.map((chunk) => chunk.gainDb ?? 0));
  const gain = options.normalizeQuiet ? quietAudioGain(peak, raisedDb) : 1;
  const output = destination ?? join(
    tmpdir(),
    `seashell-final-${manifest.sessionId}-${trackId}-${randomUUID()}.wav`,
  );
  mkdirSync(dirname(output), { recursive: true });
  const temporary = `${output}.partial`;
  const descriptor = openSync(temporary, 'wx', 0o600);
  let writtenFrames = 0;
  try {
    writeSync(descriptor, Buffer.alloc(44));
    for (const chunk of chunks) {
      const desiredStartFrame = Math.round(chunk.startMs * SAMPLE_RATE / 1_000);
      if (desiredStartFrame > writtenFrames) {
        writeZeros(descriptor, (desiredStartFrame - writtenFrames) * BYTES_PER_FRAME);
        writtenFrames = desiredStartFrame;
      }
      const pcm = amplifyPcm(wavPcm(readVerifiedCaptureChunk(manifestPath, chunk), captureChunkPath(manifestPath, chunk)), gain);
      const overlapFrames = Math.max(0, writtenFrames - desiredStartFrame);
      const offset = Math.min(pcm.length, overlapFrames * BYTES_PER_FRAME);
      if (offset < pcm.length) {
        writeSync(descriptor, pcm, offset, pcm.length - offset);
        writtenFrames += (pcm.length - offset) / BYTES_PER_FRAME;
      }
    }
    const dataBytes = writtenFrames * BYTES_PER_FRAME;
    const header = pcmS16leToWav(Buffer.alloc(0));
    header.writeUInt32LE(36 + dataBytes, 4);
    header.writeUInt32LE(dataBytes, 40);
    writeSync(descriptor, header, 0, header.length, 0);
    fsyncSync(descriptor);
  } catch (error) {
    closeSync(descriptor);
    rmSync(temporary, { force: true });
    throw error;
  }
  closeSync(descriptor);
  renameSync(temporary, output);
  return output;
}

function trackSegments(
  units: Awaited<ReturnType<typeof transcribeWithTimestamps>>,
  speaker: 'LOCAL' | 'SYSTEM',
  label: (segments: TranscriptSegment[]) => TranscriptSegment[] = segments => segments,
): TranscriptSegment[] {
  return coalesceTranscriptSegments({
    transcript: label(units.map((unit) => ({
      start: unit.start,
      end: unit.end,
      text: unit.text,
      speaker,
    }))),
    speakers: [],
  });
}

function remoteSpeakerId(id: string): string {
  return `REMOTE_${id.replace(/[^A-Za-z0-9._-]+/gu, '_')}`;
}

/** Reconcile speaker playback while preserving remote diarization identities. */
export function reconcileCaptureEcho(
  existing: readonly TranscriptSegment[],
  incoming: TranscriptSegment,
): readonly TranscriptSegment[] {
  if (incoming.speaker === 'LOCAL') {
    const duplicate = existing.some((segment) => (
      segment.speaker !== undefined && segment.speaker !== 'LOCAL' &&
      isLikelySystemAudioLeak(incoming, { ...segment, speaker: 'SYSTEM' })
    ));
    return duplicate ? existing : [...existing, incoming].toSorted((left, right) =>
      left.start - right.start || left.end - right.end);
  }
  const systemShadow = { ...incoming, speaker: 'SYSTEM' };
  const retained = existing.filter((segment) => !(
    segment.speaker === 'LOCAL' && isLikelySystemAudioLeak(segment, systemShadow)
  ));
  return [...retained, incoming].toSorted((left, right) =>
    left.start - right.start || left.end - right.end);
}

export interface FinalizeCaptureOptions {
  readonly onStatus?: (message: string) => void;
  readonly title?: string;
  /** Defaults to true only when the fully local pyannote capability is ready. */
  readonly diarizeSystemAudio?: boolean;
  /** Explicit retry should report a failure; automatic finalization keeps source text. */
  readonly strictSpeakers?: boolean;
  /** Test/provider seam; output timing must use the supplied track's clock. */
  readonly systemDiarizer?: (path: string, options: TranscribeMediaOptions) => Promise<StructuredTranscript>;
  /** Calendar invitees, a ceiling on remote voices. Read from a saved meeting's meeting.json when omitted;
   * [] when the event is not proven to be this call (calendarEventIsThisCall). */
  readonly attendees?: readonly MeetingAttendee[];
  readonly localTranscriber?: typeof transcribeWithTimestamps;
  /** Explicit pinned remote canonical route. Omit to keep the final fully local. */
  readonly remoteRoute?: HumainTranscriptionRoute;
  /** Test/provider seam. Production defaults to the Humain CLI boundary. */
  readonly remoteTranscriber?: typeof runHumainTranscription;
  /** Transcribe both tracks at once. Defaults to whether this Mac has room; see concurrentTrackTranscription. */
  readonly concurrentTracks?: boolean;
}

/** The saved meeting a capture belongs to, if any yet: around a published capture, or found by ID from the capture store. */
function meetingFolderOf(manifestPath: string, sessionId: string): string | undefined {
  const library = captureStoreLibrary(manifestPath);
  if (!library) return dirname(dirname(manifestPath));
  try { return dirname(findTranscriptRecord(library, sessionId).path); } catch { return undefined; }
}

/** The invitees of a meeting already saved beside its capture, as when separating it again. */
function savedAttendees(manifestPath: string): readonly MeetingAttendee[] {
  try {
    return parseMeetingArtifact(JSON.parse(readFileSync(join(dirname(dirname(manifestPath)), 'meeting.json'), 'utf8'))).calendar?.attendees ?? [];
  } catch {
    return [];
  }
}

/** A stopped draft queue is not a complete transcript. Publish only a canonical
 * pass over the durable audio, or a canonical record already produced by the
 * meeting flow. Failures leave the bundle in the recoverable capture store. */
export async function saveFinalizedCapture(
  store: CaptureSessionStore,
  libraryDir: string,
  reason: string,
  options: FinalizeCaptureOptions & { readonly finalizedRecord?: TranscriptRecord } = {},
): Promise<TranscriptRecord> {
  try {
    await store.drainCommits();
    const record = options.finalizedRecord ?? await finalizeCaptureTranscript(store.manifestPath, options);
    const saved = saveTranscriptRecord(libraryDir, record);
    store.setStatus('completed', reason);
    store.attachTo(saved.directory);
    // Notes typed during the call move from the bundle into the meeting; enrichment carries any left behind.
    try { carryCaptureNotes(libraryDir, record.id); } catch { /* They stay in the bundle, where the meeting still reads them. */ }
    return record;
  } catch (error) {
    store.setStatus('interrupted', 'finalization-failed');
    throw error;
  }
}

async function remoteTrackSegments(
  manifestPath: string,
  manifest: CaptureSessionManifest,
  trackId: CaptureTrackId,
  speaker: 'LOCAL' | 'SYSTEM',
  route: HumainTranscriptionRoute,
  transcriber: typeof runHumainTranscription,
  onStatus?: (message: string) => void,
  label: (segments: TranscriptSegment[]) => TranscriptSegment[] = segments => segments,
): Promise<TranscriptSegment[]> {
  const chunks = manifest.chunks.filter((chunk) => chunk.trackId === trackId && chunk.audible)
    .toSorted((left, right) => left.startMs - right.startMs || left.sequence - right.sequence);
  const segments: TranscriptSegment[] = [];
  for (const [index, chunk] of chunks.entries()) {
    onStatus?.(`Cloud final ${trackId} ${index + 1}/${chunks.length}…`);
    const result = await transcriber(captureChunkPath(manifestPath, chunk), route, {
      storeDir: join(dirname(manifestPath), 'humain-runs'),
      runId: `final-${manifest.sessionId}-${trackId}-${chunk.sequence}-${randomUUID().slice(0, 8)}`,
    });
    segments.push(...result.output.segments.map((segment) => ({
      start: (chunk.startMs + segment.startMs) / 1_000,
      end: (chunk.startMs + segment.endMs) / 1_000,
      text: segment.text,
      speaker,
    })));
  }
  return coalesceTranscriptSegments({ transcript: label(segments), speakers: [] });
}

/** Re-run ASR over each complete source track and publish one canonical record. */
export async function finalizeCaptureTranscript(
  manifestPath: string,
  options: FinalizeCaptureOptions = {},
): Promise<TranscriptRecord> {
  const absoluteManifest = resolve(manifestPath);
  const manifest = loadCaptureSession(absoluteManifest);
  const meetSamples = readMeetSamples(absoluteManifest, manifest);
  // Legacy browser hints can keep a participant ID when its display name
  // changes. A transcript's speaker table has one label per ID, so preserve
  // historical names with deterministic aliases only for IDs that conflict.
  // Do not rewrite the evidence sidecar or disturb stable, unrenamed IDs.
  const observedMeetLabels = new Map<string, Set<string>>();
  for (const sample of meetSamples) {
    if (!sample.speaker) continue;
    const labels = observedMeetLabels.get(sample.speaker.id) ?? new Set<string>();
    labels.add(sample.speaker.label);
    observedMeetLabels.set(sample.speaker.id, labels);
  }
  const meetSpeakers = new Map<string, { id: string; label: string }>();
  const labelMeet = (segments: TranscriptSegment[], found: Array<MeetSpeaker | undefined> =
    segments.map(segment => meetSpeakerForSegment(meetSamples, segment))): TranscriptSegment[] => segments.map((segment, index) => {
    if (segment.speaker === 'LOCAL') return segment;
    const speaker = found[index];
    if (!speaker) return segment;
    const id = (observedMeetLabels.get(speaker.id)?.size ?? 0) > 1
      ? `${speaker.id}_LABEL_${createHash('sha256').update(speaker.label).digest('hex')}`
      : speaker.id;
    meetSpeakers.set(id, { id, label: speaker.label });
    return { ...segment, speaker: id, speakerSource: speaker.source ?? 'google-meet-dom' };
  });
  const temporaryTracks: string[] = [];
  try {
    const hasMicrophone = manifest.chunks.some((chunk) => chunk.trackId === 'microphone');
    const hasSystem = manifest.chunks.some((chunk) => chunk.trackId === 'system-audio');
    // Older captures used a whole-chunk average that dropped quiet/short speech.
    // Re-evaluate local raw audio instead of treating that old draft flag as truth.
    // A chunk the recorder raised was judged on what it sent: its flag is the truth,
    // and its raised room would pass a level check made now.
    const audibleMicrophone = manifest.chunks.some((chunk) => chunk.trackId === 'microphone' &&
      (chunk.audible || (!options.remoteRoute && chunk.gainDb === undefined && hasAudiblePcmSignal(wavPcm(
        readVerifiedCaptureChunk(absoluteManifest, chunk), captureChunkPath(absoluteManifest, chunk),
      )))));
    const audibleSystem = manifest.chunks.some((chunk) =>
      chunk.trackId === 'system-audio' && chunk.audible);
    if (!hasMicrophone && !hasSystem) throw new Error('Capture session has no audio chunks');

    if (options.remoteRoute) {
      // Check the entire bundle before the first potentially paid/uploading
      // dispatch. A damaged later chunk must not produce a partial cloud run.
      for (const chunk of manifest.chunks) readVerifiedCaptureChunk(absoluteManifest, chunk);
    }

    let microphone: string | undefined;
    let system: string | undefined;
    if (!options.remoteRoute) {
      options.onStatus?.('Assembling microphone track…');
      microphone = assembleCaptureTrack(absoluteManifest, manifest, 'microphone', undefined, { normalizeQuiet: true });
      if (microphone) temporaryTracks.push(microphone);
      options.onStatus?.('Assembling system-audio track…');
      system = assembleCaptureTrack(absoluteManifest, manifest, 'system-audio');
      if (system) temporaryTracks.push(system);
    }

    const microphoneSegments: TranscriptSegment[] = [];
    const systemSegments: TranscriptSegment[] = [];
    let speakerAnalysis: NonNullable<StructuredTranscript['speakerAnalysis']> = {
      status: 'source-only', detail: 'Labels identify audio sources, not individual people.',
    };
    let remoteVoices = new Map<string, SpeakerVoice>();
    let voiceNames = new Map<string, VoiceMatch>();
    const transcribeMicrophone = async () => {
      if (audibleMicrophone) {
        if (options.remoteRoute) {
          microphoneSegments.push(...await remoteTrackSegments(
            absoluteManifest, manifest, 'microphone', 'LOCAL', options.remoteRoute,
            options.remoteTranscriber ?? runHumainTranscription, options.onStatus,
          ));
        } else if (microphone) {
          options.onStatus?.('Final microphone transcription…');
          microphoneSegments.push(...trackSegments(await (options.localTranscriber ?? transcribeWithTimestamps)(microphone), 'LOCAL'));
        }
      }
    };
    const transcribeSystem = async () => {
      if (audibleSystem) {
        const useDiarization = options.remoteRoute === undefined &&
          (options.diarizeSystemAudio ?? diarizationStatus().ready);
        let separated = false;
        if (useDiarization && system) {
          options.onStatus?.('Separating remote speakers…');
          try {
            const ceiling = remoteVoiceCeiling(options.attendees ?? savedAttendees(absoluteManifest));
            let voices: ReadonlyMap<string, SpeakerVoice> = new Map();
            const separation: TranscribeMediaOptions = { speakers: true, title: options.title, onStatus: options.onStatus,
              ...(ceiling === undefined ? {} : { maxSpeakers: ceiling }), onVoices: (found) => { voices = found; } };
            const document = await (options.systemDiarizer ?? transcribeMedia)(system, separation);
            const speakerIds = new Map(document.speakers.map((speaker) => [speaker.id, remoteSpeakerId(speaker.id)]));
            // The final combined timeline needs fresh evidence IDs. Per-track IDs can collide.
            const remote = document.transcript.map(({ id: _id, ...segment }) => ({ ...segment,
              speaker: speakerIds.get(segment.speaker ?? '') ?? remoteSpeakerId('UNKNOWN'),
            }));
            // Known voices and Meet's hints name only what they agree on.
            remoteVoices = new Map([...voices].flatMap(([id, voice]) => (speakerIds.has(id) ? [[speakerIds.get(id)!, voice] as const] : [])));
            const names = nameRemoteSpeakers(meetSamples, remote, matchKnownVoices(remoteVoices));
            voiceNames = names.voices;
            systemSegments.push(...labelMeet(remote, names.meet));
            separated = true;
            speakerAnalysis = { status: 'complete', model: document.speakerAnalysis?.model ?? diarizationStatus().model,
              detail: 'Remote voices separated locally. Microphone is a separate source; names need confirmation.' };
          } catch (error) {
            if (options.strictSpeakers) throw error;
            speakerAnalysis = { status: 'failed', detail: 'Speaker separation failed. Transcript kept with source labels. Press V to check setup or retry.' };
            options.onStatus?.(speakerAnalysis.detail);
          }
        } else if (!options.remoteRoute && options.diarizeSystemAudio !== false) {
          speakerAnalysis = { status: 'unavailable', detail: 'Source labels only. Press V to set up local speaker separation.' };
        }
        if (!separated) {
          if (options.remoteRoute) {
            systemSegments.push(...await remoteTrackSegments(
              absoluteManifest, manifest, 'system-audio', 'SYSTEM', options.remoteRoute,
              options.remoteTranscriber ?? runHumainTranscription, options.onStatus, labelMeet,
            ));
          } else if (system) {
            options.onStatus?.('Final system-audio transcription…');
            systemSegments.push(...trackSegments(await (options.localTranscriber ?? transcribeWithTimestamps)(system), 'SYSTEM', labelMeet));
          }
        }
      }
    };
    // Local Whisper keeps the GPU busy while speaker separation and speech
    // detection use the CPU and Neural Engine. With memory for both, the
    // microphone pass runs beside system audio instead of before it; the two
    // tracks' Whisper runs still take turns on the GPU (heavy-work.ts).
    if (!options.remoteRoute && (options.concurrentTracks ?? concurrentTrackTranscription())) {
      // Both finish before temporary tracks are removed, even if one fails.
      const results = await Promise.allSettled([transcribeMicrophone(), transcribeSystem()]);
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    } else {
      await transcribeMicrophone();
      await transcribeSystem();
    }
    const segments = [...microphoneSegments, ...systemSegments];
    const reconciled = segments.toSorted((left, right) => left.start - right.start)
      .reduce<readonly TranscriptSegment[]>((current, segment) => (
        reconcileCaptureEcho(current, segment)
      ), []);
    // A stray voice folded away has no lines left to name, so it keeps no voice either.
    const remote = numberRemoteSpeakers(reconciled);
    for (const id of remote.folded) { remoteVoices.delete(id); voiceNames.delete(id); }
    const duration = Math.max(0, ...manifest.chunks.map((chunk) => chunk.endMs)) / 1_000;
    if (meetSpeakers.size > 0) speakerAnalysis = { status: 'platform-hints',
      detail: 'Names suggested by Google Meet speaking indicators. Review overlap and speaker changes; other computer audio may be misattributed.' };
    const record = createTranscriptRecord({
      speakerAnalysis,
      transcript: remote.transcript,
      speakers: [
        ...(hasMicrophone
          ? [{ id: 'LOCAL', label: 'Microphone' }]
          : []),
        ...remote.speakers,
        ...[...meetSpeakers.values()].filter(speaker => reconciled.some(segment => segment.speaker === speaker.id)),
        ...(hasSystem && (reconciled.some(s => s.speaker === 'SYSTEM') || !reconciled.length)
          ? [{ id: 'SYSTEM', label: 'System audio' }] : []),
      ],
    }, {
      id: manifest.sessionId,
      now: new Date(manifest.createdAt),
      title: options.title ?? `Recovered live capture ${new Date(manifest.createdAt).toLocaleString()}`,
      source: { filename: 'Live capture session', duration, format: 'capture-session/0.1' },
    });
    // The voices go to the local voice library, never into the transcript; a private meeting keeps none,
    // and voices nobody named in 90 days go as each meeting is finalized.
    try {
      forgetExpiredMeetingVoices();
      const folder = meetingFolderOf(absoluteManifest, manifest.sessionId);
      if (folder && meetingIsPrivateAt(folder)) forgetMeetingVoices(record.id);
      else saveMeetingVoices(record.id, remoteVoices);
    } catch { /* Naming a speaker later just won't learn the voice. */ }
    return applyVoiceSuggestions(record, voiceNames);
  } finally {
    for (const path of temporaryTracks) {
      if (existsSync(path)) rmSync(path, { force: true });
    }
  }
}
