import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AutomaticMeetingWatchService } from '../src/automatic-meeting-watch.ts';
import { CaptureSessionStore } from '../src/capture-session.ts';
import type { MeetingAttendee, MeetingCalendarEvent } from '../src/meeting-artifact.ts';
import { createTranscriptRecord } from '../src/transcript-record.ts';
import { findTranscriptRecord } from '../src/transcript-library.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const ada: MeetingAttendee = { name: 'Ada Example', email: 'ada@example.com', response: 'accepted' };

/** The speakers a Zoom call recorded at 15:05 is saved with, its one remote voice saying "Hi, I'm Ada." */
async function savedSpeakers(event: Partial<MeetingCalendarEvent>): Promise<string[]> {
  const root = mkdtempSync(join(tmpdir(), 'seashell-invitee-naming-'));
  roots.push(root);
  let now = Date.parse('2026-11-10T15:05:00Z');
  let active = true;
  let finalized = false;
  const service = new AutomaticMeetingWatchService({
    config: { libraryDir: root, meeting: {
      calendar: { enabled: true, policy: 'all' },
      automation: { enabled: true, mode: 'automatic', confirmationPolls: 2, endGraceSeconds: 1 },
    } },
    dependencies: {
      now: () => new Date(now),
      readCalendar: async () => [{ provider: 'macos-eventkit', eventId: 'e1', title: 'Made-up review',
        startAt: '2026-11-10T15:00:00Z', endAt: '2026-11-10T15:30:00Z', attendees: [ada], ...event }],
      readSignals: () => ({ schemaVersion: 1, capturedAtUnixMs: now, supported: true,
        inputProcesses: active ? [{ pid: 42, bundleId: 'us.zoom.xos', name: 'Zoom' }] : [] }),
      startCapture: () => {
        const store = new CaptureSessionStore({ libraryDir: root, sessionId: 'invitee-naming', startedAtUnixMs: now });
        return { store, sessionId: 'invitee-naming', manifestPath: store.manifestPath,
          async stop() { return store.setStatus('captured', 'test'); } };
      },
      finalizeCapture: async () => {
        finalized = true;
        return createTranscriptRecord({
          transcript: [{ start: 0, end: 2, speaker: 'REMOTE_SPEAKER_00', text: "Hi, I'm Ada." }],
          speakers: [{ id: 'REMOTE_SPEAKER_00', label: 'Remote speaker 1' }],
        }, { id: 'invitee-naming', now: new Date(now) });
      },
    },
  });
  for (let poll = 0; poll < 4 && service.phase !== 'recording'; poll += 1) {
    await service.pollOnce();
    await Bun.sleep(5);
    now += 1_000;
  }
  active = false;
  for (let poll = 0; poll < 4 && !finalized; poll += 1) {
    await service.pollOnce();
    now += 1_000;
  }
  await service.shutdown();
  return findTranscriptRecord(root, 'invitee-naming').record.speakers.map((speaker) => speaker.label);
}

test('invitees of an event proven to be this call can name its voices', async () => {
  // A Zoom link, and the event started five minutes before the recording.
  expect(await savedSpeakers({ joinUrl: 'https://us02web.zoom.us/j/123456789' })).toEqual(['Ada Example']);
});

test('a nearby event that is not proven to be this call names nobody', async () => {
  // No link: the nearest event in the window, attached for its title only.
  expect(await savedSpeakers({})).toEqual(['Remote speaker 1']);
  // A Zoom link, but the event started 20 minutes before the recording.
  expect(await savedSpeakers({ joinUrl: 'https://zoom.us/j/123456789', startAt: '2026-11-10T14:45:00Z' })).toEqual(['Remote speaker 1']);
});

test('an invitee who declined names nobody, even on the proven event', async () => {
  expect(await savedSpeakers({ joinUrl: 'https://us02web.zoom.us/j/123456789', attendees: [{ ...ada, response: 'declined' }] }))
    .toEqual(['Remote speaker 1']);
});
