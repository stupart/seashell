import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { AutomaticMeetingWatchService, type AutomaticMeetingWatchEvent } from '../src/automatic-meeting-watch.ts';
import { CaptureSessionStore } from '../src/capture-session.ts';
import { loadMeetingArtifact } from '../src/meeting-artifact.ts';
import { enrichMeeting } from '../src/meeting-enrichment.ts';
import { nameSpeakersFromScreen, type ScreenNamesOptions } from '../src/screen-speakers.ts';
import { findTranscriptRecord } from '../src/transcript-library.ts';
import { createTranscriptRecord } from '../src/transcript-record.ts';
import type { TranscriptSegment } from '../src/transcript-types.ts';

// A made-up call, from the recorder noticing it to its notes. Nothing is recorded, filmed or sent.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const ROUTE = { backend: 'claude-code' as const, model: 'sonnet' };
/** You, Dana and Priya take 20 s turns, 2 s apart, for eight rounds. */
const transcript: TranscriptSegment[] = Array.from({ length: 24 }, (_, index) => ({
  start: index * 22, end: index * 22 + 20, speaker: ['LOCAL', 'REMOTE_SPEAKER_00', 'REMOTE_SPEAKER_01'][index % 3]!,
  text: index === 1 ? 'I will send the deck on Friday.' : `A made-up line, number ${index + 1}.`,
}));

/** The call's tiles: Dana's voice is Dana's tile, Priya's is Priya's. */
const tiles: ScreenNamesOptions['runner'] = async (_action, request: any) => {
  const frames = request.frames.map((frame: { id: string; atSeconds: number }) => {
    const speaker = transcript.find((segment) => segment.start <= frame.atSeconds && frame.atSeconds <= segment.end)!.speaker;
    return { id: frame.id, callVisible: true, speaking: speaker === 'REMOTE_SPEAKER_00' ? 'Dana Whitfield' : 'Priya Raman',
      participants: ['Dana Whitfield', 'Priya Raman', 'You'], confidence: 'high' };
  });
  return { runId: 'screen', compiledRunId: 'screen', status: 'succeeded', output: { frames }, receipt: {} };
};
const pretendFrames: ScreenNamesOptions['extract'] = async (moments, directory) => moments.map((moment, index) => {
  const path = join(directory, `f${String(index + 1).padStart(2, '0')}.jpg`);
  writeFileSync(path, 'jpeg');
  return { id: `f${String(index + 1).padStart(2, '0')}`, path, moment };
});
/** Who the notes AI was told said each line, by the last call. */
let told: string[] = [];
/** Notes as the AI writes them: under the names the transcript shows. */
const notes: ScreenNamesOptions['runner'] = async (action, request: any) => {
  expect(action).toBe('reconcile');
  told = [...new Set<string>(request.segments.map((segment: { speakerLabel: string }) => segment.speakerLabel))];
  const deck = request.segments.find((segment: { id: string }) => segment.id === 's000002');
  return { runId: 'notes', compiledRunId: 'notes', status: 'succeeded', receipt: {}, output: {
    summary: `${deck.speakerLabel} will send the deck on Friday.`,
    claims: [{ id: 'c1', type: 'action_item', text: `${deck.speakerLabel} sends the deck.`, person: deck.speakerLabel,
      evidenceSegmentIds: ['s000002'], confidence: 0.9 }],
  } };
};

/** A Zoom call the recorder picks up and finishes, with video in its folder once saved. */
async function finishCall(screenNames: (typeof nameSpeakersFromScreen) | undefined, extra: { fromScreen?: 'ai' | 'off' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'seashell-screen-watch-'));
  roots.push(root);
  const events: AutomaticMeetingWatchEvent[] = [];
  const sent: unknown[] = [];
  const service = new AutomaticMeetingWatchService({
    config: { libraryDir: root, ...(extra.fromScreen ? { speakers: { fromScreen: extra.fromScreen } } : {}), meeting: {
      mode: 'post-session', routes: { reconciliation: ROUTE },
      automation: { enabled: true, mode: 'automatic', confirmationPolls: 2 },
    } },
    onEvent: (value) => events.push(value),
    dependencies: {
      now: () => new Date(1_000),
      readSignals: () => ({ schemaVersion: 1, capturedAtUnixMs: 1_000, supported: true,
        inputProcesses: [{ pid: 42, bundleId: 'us.zoom.xos', name: 'Zoom' }] }),
      startCapture: () => {
        const store = new CaptureSessionStore({ libraryDir: root, sessionId: 'screen-call', startedAtUnixMs: 1_000 });
        return { store, sessionId: 'screen-call', manifestPath: store.manifestPath, async stop() { return store.setStatus('captured', 'test'); } };
      },
      finalizeCapture: async () => createTranscriptRecord({ transcript, speakers: [
        { id: 'LOCAL', label: 'Microphone' }, { id: 'REMOTE_SPEAKER_00', label: 'Remote speaker 1' }, { id: 'REMOTE_SPEAKER_01', label: 'Remote speaker 2' },
      ] }, { id: 'screen-call', now: new Date(1_000) }),
      // The movie the recorder kept, started 16 s into the call.
      screenNames: async (libraryDir, id, options) => {
        const directory = dirname(findTranscriptRecord(libraryDir, id).path);
        const file = join(directory, 'capture', 'video', 'segment-1.mov');
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, '');
        writeFileSync(join(directory, 'video.json'), JSON.stringify({ file, startOffsetSeconds: -16, segments: [{ file, startOffsetSeconds: -16 }] }));
        return (screenNames ?? nameSpeakersFromScreen)(libraryDir, id, { ...options, owner: ['Alex Example'], extract: pretendFrames,
          runner: async (action, request, run) => { sent.push(request); return tiles!(action, request, run); } });
      },
      enrich: (libraryDir, id, options) => enrichMeeting(libraryDir, id, { ...options, runner: notes }),
    },
  });
  await service.pollOnce();
  await service.pollOnce();
  await service.shutdown();
  return { root, events, sent };
}

test('a finished call with video gets names from the screen before its notes, and the notes use them', async () => {
  const { root, events, sent } = await finishCall(undefined);
  expect(events.map((event) => event.type)).toContain('meeting.ready');
  expect(events.filter((event) => event.type === 'watch.warning')).toEqual([]);
  expect(sent).toHaveLength(1);
  const { record } = findTranscriptRecord(root, 'screen-call');
  expect(record.speakers.map((speaker) => [speaker.label, speaker.suggestion?.source])).toEqual([
    ['Microphone', undefined], ['Dana Whitfield', 'screen'], ['Priya Raman', 'screen'],
  ]);
  const artifact = loadMeetingArtifact(root, 'screen-call')!;
  expect(artifact.status).toBe('ready');
  expect(artifact.analysis).toMatchObject({ final: true, summary: 'Dana Whitfield will send the deck on Friday.' });
  expect(artifact.analysis!.claims[0]).toMatchObject({ person: 'Dana Whitfield' });
  expect(artifact.notesOutdated).toBeUndefined();
  // The names were there before the notes were written: the AI was told them, not "Speaker 1".
  expect(told).toEqual(['You', 'Dana Whitfield', 'Priya Raman']);
});

test('names from the screen that fail are logged, and the notes still come', async () => {
  const { root, events } = await finishCall(async () => { throw new Error('Provider unavailable'); });
  const warning = events.find((event) => event.type === 'watch.warning');
  expect(warning && 'message' in warning ? warning.message : '').toBe('Meeting screen-call: names from the screen failed: Provider unavailable');
  expect(events.map((event) => event.type).at(-1)).toBe('meeting.ready');
  expect(loadMeetingArtifact(root, 'screen-call')!.analysis!.summary).toBe('Speaker 1 will send the deck on Friday.');
  expect(told).toEqual(['You', 'Speaker 1', 'Speaker 2']);
});

test('with names from the screen off, a finished call sends no frame, and its notes number the voices', async () => {
  const { root, sent } = await finishCall(undefined, { fromScreen: 'off' });
  expect(sent).toEqual([]);
  expect(findTranscriptRecord(root, 'screen-call').record.speakers.map((speaker) => speaker.label)).toEqual(['Microphone', 'Remote speaker 1', 'Remote speaker 2']);
  expect(loadMeetingArtifact(root, 'screen-call')!.analysis!.summary).toBe('Speaker 1 will send the deck on Friday.');
});
