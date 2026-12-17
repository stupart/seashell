import { existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { currentMeetingRoutes, providerName } from './ai-provider.ts';
import { computerAudioConfirmed, readAudioChecks, type AudioChecks } from './audio-checks.ts';
import { readBackgroundMeetingStatus } from './background-meeting-status.ts';
import { readBackgroundWatchStatus } from './background-watch-status.ts';
import { captureCoverage, type CaptureCoverage } from './capture-health.ts';
import { loadCaptureSession } from './capture-session.ts';
import type { SeashellConfig } from './config.ts';
import { diarizationStatus } from './diarization-environment.ts';
import { meetingEngineActions, olderThanRevision4, resolveHumainExecutable, type MeetingEngineCheck } from './humain-client.ts';
import { briefsEnabled, speakerNamesFromScreen } from './config.ts';
import { loadVocabulary, vocabularyPath } from './vocabulary.ts';
import { meetingLaunchAtLoginStatus } from './launch-at-login.ts';
import { loadMeetingTemplates, loadProfile, templatesDirectory } from './meeting-templates.ts';
import { checkMeetConnection, type MeetProbe } from './meet-speakers.ts';
import { microphoneAllowedBefore, microphonePermission, type MicrophonePermissionStatus } from './microphone-permission.ts';
import { calendarPermission } from './calendar-permission.ts';
import type { HelperPermissionStatus } from './helper-permission.ts';
import { DEFAULT_WHISPER_MODEL_FILENAME } from './model-config.ts';
import { microphoneRuntimeHelperPath, systemAudioRuntimeHelperPath } from './runtime-host.ts';
import { listTranscriptRecords } from './transcript-library.ts';
import { listPrompts } from './prompts.ts';
import { extractorsDirectory, loadExtractors } from './extractors.ts';
import { automationsDirectory, loadAutomations, readAutomationRuns, runFailure } from './automations.ts';
import { listVoiceprints } from './voiceprints.ts';
import { screenCapturePermission } from './video-capture.ts';
import { DEFAULT_MEETING_VIDEO, filmsScreen } from './video-recording.ts';
import { meetingWhen } from './tui-state.ts';

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** ok: works · attention: works partly or needs one step · off: not set up (optional) · broken: should work and does not. */
export type FeatureState = 'ok' | 'attention' | 'off' | 'broken';
export type FeatureAction = 'enable-recorder' | 'connect-meet' | 'allow-microphone' | 'allow-calendar' | 'open-speakers' | 'open-ai' | 'open-templates'
  | 'open-extractors' | 'open-automations' | 'turn-on-video' | 'allow-screen-recording' | 'check-computer-audio'
  | 'open-vocabulary' | 'turn-on-briefs';
export type FeatureId = 'recorder' | 'detection' | 'microphone' | 'computer-audio' | 'transcription'
  | 'meet-names' | 'screen-names' | 'speaker-separation' | 'voices' | 'ai-notes' | 'notes-templates' | 'prompts' | 'vocabulary' | 'extractors' | 'automations'
  | 'briefs' | 'calendar' | 'video';

export interface FeatureStatus {
  readonly id: FeatureId;
  readonly label: string;
  readonly optional: boolean;
  readonly state: FeatureState;
  /** A few words for the overview row. */
  readonly summary: string;
  /** What the feature does and what was observed. */
  readonly detail: string;
  /** The one thing to do next, in plain words. */
  readonly fix?: string;
  /** What Enter does in Settings, when Seashell can do it for you. */
  readonly action?: FeatureAction;
  /** The same step from a terminal. */
  readonly command?: string;
  /**
   * A step only Terminal can do, such as installing the AI engine, which is not part of Seashell:
   * c in Settings copies `text`, never shown, and the next step ends with `how`.
   */
  readonly copy?: { readonly text: string; readonly how: string };
}

export const FEATURE_ACTION_LABEL: Record<FeatureAction, string> = {
  'enable-recorder': 'Start the background recorder',
  'connect-meet': 'Connect Google Meet',
  'allow-microphone': 'Allow microphone',
  'allow-calendar': 'Turn on calendar titles',
  'open-speakers': 'Open speaker setup',
  'open-ai': 'Choose AI',
  'open-templates': 'Open your templates and About me',
  'open-extractors': 'Open Insights folder',
  'open-automations': 'Open Automations folder',
  'turn-on-video': 'Turn video on',
  'allow-screen-recording': 'Allow Screen Recording',
  'check-computer-audio': 'Check computer audio',
  'open-vocabulary': 'Open Vocabulary',
  'turn-on-briefs': 'Turn briefs on',
};

/** What the most recent recorded meeting actually captured, per source. */
export interface MeetingEvidence {
  readonly title: string;
  readonly createdAt: string;
  readonly microphoneChunks: number;
  readonly audibleMicrophoneChunks: number;
  readonly computerChunks: number;
  readonly audibleComputerChunks: number;
  /** Your side's share of the call, which a few audible moments cannot fake. */
  readonly coverage?: CaptureCoverage;
  readonly meetingKey?: string;
}

export interface FeatureStatusDependencies {
  readonly launchAtLogin?: typeof meetingLaunchAtLoginStatus;
  readonly watchStatus?: typeof readBackgroundWatchStatus;
  readonly meetConnection?: (browser: 'auto' | 'chrome' | 'safari', signal?: AbortSignal) => Promise<MeetProbe>;
  readonly microphone?: (signal?: AbortSignal) => Promise<MicrophonePermissionStatus>;
  /** An earlier copy of Seashell Microphone was allowed, so one not decided on came with an update. */
  readonly microphoneAllowedBefore?: () => boolean;
  readonly calendar?: (signal?: AbortSignal) => Promise<HelperPermissionStatus>;
  readonly lastMeeting?: (libraryDir: string) => MeetingEvidence | undefined;
  readonly speakerSeparationReady?: () => boolean;
  readonly aiEngineInstalled?: () => boolean;
  readonly transcriptionReady?: () => boolean;
  readonly systemAudioHelperReady?: () => boolean;
  /** When the native microphone recorder was installed; earlier meetings could not hear you. */
  readonly microphoneRecorderSince?: () => number | undefined;
  /** When the computer-audio helper macOS judges was installed; a check or meeting before it used another identity. */
  readonly systemAudioRecorderSince?: () => number | undefined;
  /** What the guided setup heard itself (src/audio-checks.ts). */
  readonly audioChecks?: () => AudioChecks;
  /** Seashell Screen Capture's permission, asked only while video is on. */
  readonly screenRecording?: (signal?: AbortSignal) => Promise<HelperPermissionStatus>;
  /** The people with a saved voice. */
  readonly voices?: () => ReadonlyArray<{ name: string; meetings: number }>;
  /** What the installed AI engine can do, read from its own usage line. */
  readonly engine?: MeetingEngineCheck;
}

export function lastMeetingEvidence(libraryDir: string): MeetingEvidence | undefined {
  for (const entry of listTranscriptRecords(libraryDir)) {
    if (entry.kind !== 'meeting' || entry.captureState === 'recording' || entry.captureState === 'processing') continue;
    const manifestPath = join(entry.directory, 'capture', 'manifest.json');
    if (!existsSync(manifestPath)) continue;
    try {
      const chunks = loadCaptureSession(manifestPath).chunks;
      const count = (track: string, audible?: boolean) =>
        chunks.filter(chunk => chunk.trackId === track && (audible === undefined || chunk.audible === audible)).length;
      const meetingKey = readBackgroundMeetingStatus(entry.directory)?.meetingKey;
      return {
        title: entry.title, createdAt: entry.createdAt,
        microphoneChunks: count('microphone'), audibleMicrophoneChunks: count('microphone', true),
        computerChunks: count('system-audio'), audibleComputerChunks: count('system-audio', true),
        coverage: entry.captureHealth?.coverage
          ?? captureCoverage(chunks, { microphone: entry.captureHealth?.microphone.state !== 'disabled' }),
        ...(meetingKey ? { meetingKey } : {}),
      };
    } catch { continue; }
  }
  return undefined;
}

function aiEngineInstalled(): boolean {
  try { resolveHumainExecutable(); return true; } catch { return false; }
}

// Local time, written the way the meetings list writes it, so "6:44 pm" here is 6:44 pm there.
const when = (evidence: MeetingEvidence) => meetingWhen(evidence.createdAt);
const checkedOn = (at: string) => meetingWhen(at);

/**
 * One honest checklist for every capability: permission and process state are
 * read without prompting, and recording quality is judged from what the last
 * meeting actually saved, not from configuration alone.
 */
export async function readFeatureStatuses(options: {
  readonly config: SeashellConfig;
  readonly libraryDir: string;
  readonly signal?: AbortSignal;
  readonly dependencies?: FeatureStatusDependencies;
}): Promise<FeatureStatus[]> {
  const deps = options.dependencies ?? {};
  const meeting = options.config.meeting;
  const automation = meeting?.automation;
  const automationOn = automation?.enabled !== false && automation?.mode !== 'off';
  const browser = meeting?.speakerBrowser ?? 'off';
  const calendarOn = meeting?.calendar?.enabled === true && meeting.calendar.policy !== 'off';
  const videoOn = meeting?.video?.enabled ?? DEFAULT_MEETING_VIDEO.enabled;
  const [meet, microphone, calendarAccess, screenRecording] = await Promise.all([
    browser === 'off' ? Promise.resolve(undefined)
      : (deps.meetConnection ?? checkMeetConnection)(browser, options.signal)
        .catch((): MeetProbe => ({ state: 'unavailable', detail: 'Meeting detection could not be checked.' })),
    (deps.microphone ?? (signal => microphonePermission({ ...(signal ? { signal } : {}) })))(options.signal)
      .catch((): MicrophonePermissionStatus => ({ authorization: 'unknown', detail: 'Could not check microphone access.' })),
    // Only ask about Calendar once titles are on; turning them on asks anyway.
    !calendarOn ? Promise.resolve(undefined)
      : (deps.calendar ?? (signal => calendarPermission({ ...(signal ? { signal } : {}) })))(options.signal)
        .catch((): HelperPermissionStatus => ({ authorization: 'unknown', detail: 'Could not check calendar access.' })),
    !videoOn ? Promise.resolve(undefined)
      : (deps.screenRecording ?? (signal => screenCapturePermission({ ...(signal ? { signal } : {}) })))(options.signal)
        .catch((): HelperPermissionStatus => ({ authorization: 'unknown', detail: 'Could not check Screen Recording.' })),
  ]);
  const evidence = (deps.lastMeeting ?? lastMeetingEvidence)(options.libraryDir);
  const statuses: FeatureStatus[] = [];

  // Background recorder: the login agent plus a watcher that is actually alive.
  const login = (deps.launchAtLogin ?? meetingLaunchAtLoginStatus)();
  const watch = (deps.watchStatus ?? readBackgroundWatchStatus)(options.libraryDir);
  const alive = Boolean(watch && watch.phase !== 'unavailable' && watch.phase !== 'stopped');
  statuses.push({
    id: 'recorder', label: 'Background recorder', optional: false,
    ...(!automationOn ? { state: 'off', summary: 'Automatic recording is off',
      detail: 'Meetings are only recorded when you start them yourself.',
      fix: 'Turn automatic recording back on.', command: 'seashell meeting setup --automation automatic' } as const
    : !login.enabled || !login.loaded ? { state: 'broken', summary: 'Not running',
      detail: 'Nothing watches for meetings while this window is closed.',
      fix: 'Start it and keep it on at login.', action: 'enable-recorder', command: 'seashell meeting autostart enable' } as const
    : !alive ? { state: 'attention', summary: 'Not responding',
      detail: watch?.warning ?? 'The login agent is installed but the recorder has not reported in.',
      fix: 'Restart it.', action: 'enable-recorder', command: 'seashell meeting autostart enable' } as const
    : { state: 'ok', summary: watch?.phase === 'recording' ? 'Recording now' : 'Running · starts at login',
      detail: 'Watches for meetings in the background and records them automatically, even with this window closed.' } as const),
  });

  // Meeting detection: Meet's page state through Accessibility, for both the window and the background host.
  statuses.push({
    id: 'detection', label: 'Meeting detection', optional: false,
    ...(browser === 'off' ? { state: 'attention', summary: 'Google Meet not connected',
      detail: 'Meetings are only noticed from microphone use, and browser calls ask before recording.',
      fix: 'Connect Google Meet; macOS asks for Accessibility once.', action: 'connect-meet', command: 'seashell meeting speakers setup' } as const
    : meet?.state === 'permission' ? { state: 'broken', summary: 'Needs Accessibility access',
      detail: meet.detail, fix: 'Allow the Seashell entries macOS shows under Accessibility.', action: 'connect-meet', command: 'seashell meeting speakers setup' } as const
    // Trusted but momentarily unreadable (another desktop, a busy page) is set up correctly.
    : meet?.state === 'connected' || meet?.state === 'idle' || meet?.accessibilityTrusted === true ? { state: 'ok', summary: 'Google Meet · Chrome & Safari',
      detail: 'Starts recording when you join a Meet call and stops when you leave. Switching tabs or desktops keeps the recording going.' +
        (meet?.state === 'unavailable' ? ` Right now: ${meet.detail}` : '') } as const
    : { state: 'attention', summary: 'Could not confirm',
      detail: meet?.detail ?? 'Meeting detection could not be checked.', fix: 'Reconnect Google Meet.', action: 'connect-meet', command: 'seashell meeting speakers setup' } as const),
  });

  // Microphone: the helper's own permission, then what the last meeting heard.
  const recorderSince = (deps.microphoneRecorderSince ?? (() => {
    try { return statSync(microphoneRuntimeHelperPath()).mtimeMs; } catch { return undefined; }
  }))();
  const predatesRecorder = Boolean(evidence && recorderSince !== undefined && Date.parse(evidence.createdAt) < recorderSince);
  // The guided setup hearing you since that meeting outweighs it, until the helper is replaced.
  const checks = (deps.audioChecks ?? readAudioChecks)();
  const heardInSetup = (at: string | undefined, since: number | undefined) => at !== undefined &&
    (since === undefined || Date.parse(at) >= since) && (!evidence || Date.parse(at) > Date.parse(evidence.createdAt));
  const micCheck = heardInSetup(checks.microphone, recorderSince) ? checks.microphone : undefined;
  const micSilent = evidence && evidence.microphoneChunks > 0 && evidence.audibleMicrophoneChunks === 0 && !predatesRecorder && !micCheck;
  // A couple of audible moments in an hour is not your side of the call.
  const almostSilent = evidence?.coverage?.yourSideMissing && !predatesRecorder && !micCheck
    ? { evidence, minutes: Math.max(1, Math.round(evidence.coverage.otherSideAudibleSeconds / 60)) } : undefined;
  statuses.push({
    id: 'microphone', label: 'Your microphone', optional: false,
    ...(microphone.authorization === 'authorized'
      ? micSilent
        ? { state: 'attention', summary: 'Allowed · last meeting silent',
          detail: `Access is allowed, but nothing was heard from your microphone in "${evidence.title}" (${when(evidence)}).`,
          fix: 'Check System Settings → Sound → Input, and that your Mac is not muted for Meet.' } as const
        : almostSilent
        ? { state: 'attention', summary: 'Allowed · your side almost silent',
          detail: `Your side was almost silent in "${almostSilent.evidence.title}" (${when(almostSilent.evidence)}). The others talked for about ${almostSilent.minutes} minutes, but your microphone picked up almost nothing.`,
          fix: 'Check that you are not muted, and that the right microphone is selected in System Settings → Sound → Input.' } as const
        : { state: 'ok', summary: micCheck ? 'Heard during setup' : evidence?.audibleMicrophoneChunks ? 'Heard in last meeting'
            : predatesRecorder ? 'Allowed · your next meeting confirms it' : 'Allowed',
          detail: 'Records your side of the conversation as its own track, so your words are labelled as you.' +
            (micCheck ? ` The guided setup heard you at ${checkedOn(micCheck)}.`
              : predatesRecorder && !evidence?.audibleMicrophoneChunks
              ? ' Meetings recorded before this update could not hear you; that is fixed now.' : '') } as const
      : microphone.authorization === 'notDetermined'
        // After an update macOS asks once more for the new copy: it was allowed, and needs your OK again. Nothing
        // failed, and one step fixes it, so it is something to look at, in yellow, never a red ✗.
        ? (deps.microphoneAllowedBefore ?? microphoneAllowedBefore)()
          ? { state: 'attention', summary: 'Needs your OK again',
            detail: 'Seashell was updated, so macOS asks once more about Seashell Microphone. Until you allow it, meetings record other people but not you.',
            fix: 'Press Enter, then choose Allow.', action: 'allow-microphone', command: 'seashell meeting microphone setup' } as const
          : { state: 'broken', summary: 'Not allowed yet',
            detail: 'Until you allow it, background meetings record other people but not you.',
            fix: 'Choose Allow when macOS asks.', action: 'allow-microphone', command: 'seashell meeting microphone setup' } as const
        : microphone.authorization === 'denied'
          ? { state: 'broken', summary: 'Blocked in System Settings', detail: microphone.detail,
            fix: 'Turn on Seashell Microphone in Privacy & Security → Microphone.', action: 'allow-microphone', command: 'seashell meeting microphone setup' } as const
          : { state: 'broken', summary: microphone.authorization === 'unavailable' ? 'Recorder missing' : 'Could not check',
            detail: microphone.detail, fix: 'Update Seashell.', command: 'brew upgrade stupart/tap/seashell' } as const),
  });

  // Computer audio: no prompt-free permission check exists, so rely on what was heard,
  // by the last meeting or by the guided setup, through the helper the recorder runs now.
  const helperReady = (deps.systemAudioHelperReady ?? (() => existsSync(join(PROJECT_ROOT, 'native', 'bin', 'seashell-system-audio'))))();
  const computerSince = (deps.systemAudioRecorderSince ?? (() => {
    try { return statSync(systemAudioRuntimeHelperPath()).mtimeMs; } catch { return undefined; }
  }))();
  // Until a check at the Mac confirms Seashell System Audio, the recorder keeps
  // the background recorder's permission (src/live-system-audio.ts), so meetings
  // recorded with it still count.
  const ownConfirmed = Boolean(computerAudioConfirmed(checks, computerSince));
  const computerCheck = ownConfirmed && heardInSetup(checks.computer, computerSince) ? checks.computer : undefined;
  const computerDetail = 'Records everyone else from your Mac\'s audio output.';
  const check = { action: 'check-computer-audio', command: 'seashell meeting computer-audio setup' } as const;
  // Recording works either way; a test sound at the Mac moves it onto Seashell's own permission,
  // which the key bar offers. Under a ✓ there is nothing more to say.
  const allow = 'Enter plays a test sound to check it.';
  statuses.push({
    id: 'computer-audio', label: 'Other people (computer audio)', optional: false,
    ...(!helperReady ? { state: 'broken', summary: 'Recorder missing', detail: 'The computer-audio recorder is not installed.',
      fix: 'Update Seashell.', command: 'brew upgrade stupart/tap/seashell' } as const
    : evidence?.audibleComputerChunks ? { state: 'ok', summary: 'Heard in last meeting',
      detail: `${computerDetail} Last meeting: "${evidence.title}" (${when(evidence)}).`,
      // Until a check at the Mac, it records with the background recorder's permission.
      ...(ownConfirmed ? {} : check) } as const
    : computerCheck ? { state: 'ok', summary: 'Heard during setup',
      detail: `${computerDetail} The check heard your Mac through Seashell System Audio at ${checkedOn(computerCheck)}.` } as const
    : evidence ? { state: 'attention', summary: 'Silent in last meeting',
      detail: `Nothing was heard from your computer in "${evidence.title}" (${when(evidence)}).`, fix: allow, ...check } as const
    : { state: 'attention', summary: 'Not confirmed yet',
      detail: `${computerDetail} Your first recorded meeting confirms it, or check it now.`, fix: allow, ...check } as const),
  });

  const transcriptionReady = (deps.transcriptionReady ?? (() =>
    existsSync(join(PROJECT_ROOT, 'whisper.cpp', 'build', 'bin', 'whisper-cli')) &&
    existsSync(join(PROJECT_ROOT, 'models', DEFAULT_WHISPER_MODEL_FILENAME))))();
  statuses.push({
    id: 'transcription', label: 'Transcription', optional: false,
    ...(transcriptionReady ? { state: 'ok', summary: 'On this Mac',
      detail: 'Live text while you talk, then a more accurate final transcript after the meeting. Nothing is uploaded.' } as const
    : { state: 'broken', summary: 'Model missing', detail: 'The local speech model is not installed.',
      fix: 'Update Seashell.', command: 'brew upgrade stupart/tap/seashell' } as const),
  });

  const safariLast = evidence?.meetingKey?.startsWith('meet:safari:');
  statuses.push({
    id: 'meet-names', label: 'Speaker names from Meet', optional: true,
    ...(browser === 'off' ? { state: 'off', summary: 'Off', detail: 'Uses Google Meet\'s speaking indicators to suggest names.',
      fix: 'Connect Google Meet first.', action: 'connect-meet', command: 'seashell meeting speakers setup' } as const
    : { state: safariLast ? 'attention' : 'ok', summary: safariLast ? 'Chrome only · you used Safari' : 'Chrome only',
      detail: 'Suggests who is talking from Google Meet\'s speaking indicators. Works in Chrome; Safari is not supported yet. Keep Meet\'s People panel open while unmuted.',
      action: 'open-speakers' } as const),
  });

  const separation = (deps.speakerSeparationReady ?? (() => diarizationStatus().ready))();
  statuses.push({
    id: 'speaker-separation', label: 'Who said what', optional: true,
    ...(separation ? { state: 'ok', summary: 'Ready', action: 'open-speakers',
      detail: 'Separates the other voices in a meeting into Speaker 1, Speaker 2… on this Mac. You can rename them.' } as const
    : { state: 'off', summary: 'Not set up', action: 'open-speakers',
      detail: 'Separates the other voices in a meeting into Speaker 1, Speaker 2… on this Mac. Needs a free Hugging Face account to download the voice model once.',
      fix: 'Set up the voice model once.', command: 'seashell setup --speakers --login' } as const),
  });

  statuses.push(voicesStatus((deps.voices ?? listVoiceprints)()));

  const engine = (deps.aiEngineInstalled ?? aiEngineInstalled)();
  const routes = currentMeetingRoutes(meeting);
  const mode = meeting?.mode ?? 'post-session';
  const aiConfigured = Boolean(routes.chat && (mode === 'streaming' || routes.reconciliation) &&
    (mode === 'post-session' || routes.observer));
  const backends = [...new Set(Object.values(routes).flatMap(route => route ? [route.backend] : []))];
  // Until an AI is chosen, that is what is missing: choosing one is the next step whether or not the engine is in yet.
  const aiDetail = 'Writes notes, decisions and action items after each meeting and answers questions about it.';
  // The engine says what it can do from its usage line, never a prompt, so reading it costs nothing.
  const older = engine && aiConfigured ? await olderThanRevision4(deps.engine ?? meetingEngineActions) : false;
  statuses.push({
    id: 'ai-notes', label: 'AI notes, summary & chat', optional: true,
    ...(!aiConfigured ? { state: 'off', summary: 'Not chosen', action: 'open-ai', detail: aiDetail,
      fix: 'Choose which AI writes your notes.', command: engine ? 'seashell ai setup' : 'seashell ai install <package.tgz>' } as const
    : !engine ? { state: 'off', summary: 'Not installed', action: 'open-ai', detail: `${aiDetail} The AI engine is not installed.`,
      fix: 'Install the AI engine.', command: 'seashell ai install <package.tgz>' } as const
    // Older than this Seashell: the notes still come, without what you typed, and briefs and follow-ups do not.
    // The engine is installed apart from Seashell, from a package file, so no key updates it: c copies the
    // command for Terminal, and the file is dropped in after it.
    : older ? { state: 'attention', summary: 'AI engine too old', action: 'open-ai',
      detail: `${aiDetail} The AI engine is older than this version of Seashell. Notes still work; typed notes, briefs and follow-ups need the newer engine.`,
      fix: 'Install the newer engine from its package file.', command: 'seashell ai install <package.tgz>',
      copy: { text: 'seashell ai install ', how: 'c copies the command: paste it in Terminal, then drag the file in.' } } as const
    : { state: 'ok', summary: `Using ${backends.map(providerName).join(' + ')}`, action: 'open-ai', detail: aiDetail } as const),
  });

  // Beside the names from Meet, which it reads the same tiles for.
  statuses.splice(statuses.findIndex(status => status.id === 'meet-names') + 1, 0,
    screenNamesStatus(speakerNamesFromScreen(options.config), videoOn, aiConfigured && engine));

  statuses.push(templatesStatus(options.libraryDir));
  const vocabulary = loadVocabulary(options.libraryDir);
  statuses.push(promptsStatus(options.libraryDir), vocabularyStatus(options.libraryDir, vocabulary, older),
    extractorsStatus(options.libraryDir), automationsStatus(options.libraryDir),
    briefsStatus(options.config, { calendarOn, aiConfigured: aiConfigured && engine, older }));

  const titlesDetail = 'Names each meeting after its calendar event (matched by its Meet link) and lists the attendees, which later helps name speakers.';
  statuses.push({
    id: 'calendar', label: 'Meeting titles from Calendar', optional: true,
    ...(!calendarOn ? { state: 'off', summary: 'Off',
      detail: `${titlesDetail} Until then, Meet calls are called "Google Meet". macOS asks for Calendar access once.`,
      fix: 'Turn on calendar titles; macOS asks for Calendar access once.', action: 'allow-calendar',
      command: 'seashell meeting calendar setup' } as const
    : calendarAccess?.authorization !== 'authorized' ? { state: 'attention', summary: 'On · needs Calendar access',
      detail: calendarAccess?.detail ?? titlesDetail,
      fix: 'Allow Seashell Calendar when macOS asks.', action: 'allow-calendar', command: 'seashell meeting calendar setup' } as const
    : calendarAccess.calendars === 0 ? { state: 'attention', summary: 'On · no calendars on this Mac',
      detail: `${titlesDetail} This Mac has no calendars to read.`,
      fix: 'Add your work account in System Settings → Internet Accounts, with Calendars on.' } as const
    : { state: 'ok', summary: 'On', detail: titlesDetail } as const),
  });

  statuses.push(videoStatus(videoOn, screenRecording, filmsScreen(options.config)));
  return statuses;
}

/** Names and words to spell right, as a file the owner edits. */
function vocabularyStatus(libraryDir: string, vocabulary: ReturnType<typeof loadVocabulary>, older: boolean): FeatureStatus {
  const base = { id: 'vocabulary', label: 'Vocabulary', optional: true, action: 'open-vocabulary', command: 'seashell vocabulary',
    detail: 'Names, companies and words for Seashell to spell right. Transcription and the meeting AI both use them.' } as const;
  const count = `${vocabulary.terms.length} ${vocabulary.terms.length === 1 ? 'word' : 'words'}`;
  if (vocabulary.problems.length) return { ...base, state: 'attention', summary: `${count} · some left out`, fix: vocabulary.problems[0]! };
  // Optional, so having none is not a step to take: the list is empty and + adds a word.
  if (!vocabulary.terms.length) return { ...base, state: 'off', summary: existsSync(vocabularyPath(libraryDir)) ? 'No words yet' : 'None yet' };
  // Transcription still uses them; only the notes cannot.
  return older ? { ...base, state: 'attention', summary: `${count} · AI engine too old`,
    fix: 'Transcription uses them, but this AI engine is too old to. AI notes says what to do.', command: 'seashell ai install <package.tgz>' }
    : { ...base, state: 'ok', summary: count };
}

const BRIEFS_DETAIL = 'About 15 minutes before a calendar meeting, Seashell writes a brief from past meetings with the same title or the same people, and tells you once. A meeting with no history gets none. Private meetings are never read.';

/**
 * Briefs before meetings: on by default, and only as useful as the calendar and the AI it needs. Off is
 * never a nag; on but waiting for one of them is something to check, and Enter does that step here.
 */
function briefsStatus(config: SeashellConfig, ready: { calendarOn: boolean; aiConfigured: boolean; older: boolean }): FeatureStatus {
  // Each says the one step that lets briefs happen; once they can, the command makes one now.
  const base = { id: 'briefs', label: 'Briefs before meetings', optional: true, detail: BRIEFS_DETAIL } as const;
  if (!briefsEnabled(config)) return { ...base, state: 'off', summary: 'Off', action: 'turn-on-briefs' };
  if (!ready.calendarOn) return { ...base, state: 'attention', summary: 'On · needs calendar titles', action: 'allow-calendar',
    fix: 'Turn on calendar titles, so Seashell knows what is coming up.', command: 'seashell meeting calendar setup' };
  if (!ready.aiConfigured) return { ...base, state: 'attention', summary: 'On · needs AI notes', action: 'open-ai',
    fix: 'Choose which AI writes your notes; it writes the briefs too.', command: 'seashell ai setup' };
  if (ready.older) return { ...base, state: 'attention', summary: 'On · AI engine too old',
    fix: 'This AI engine is too old to write briefs. AI notes says what to do.', command: 'seashell ai install <package.tgz>' };
  return { ...base, state: 'ok', summary: 'On · 15 minutes before', command: 'seashell brief next' };
}

/** What the video is, by what calls film: the call's window, or the whole screen the person chose. */
const videoDetail = (screen: boolean) => `${screen ? 'Records your whole screen beside the call\'s audio' : 'Records the call\'s window beside its audio'}, ` +
  'about 60 MB an hour. In a meeting, w plays it from the line you are reading.';

/** Video with calls: on or off, and whether macOS lets Seashell Screen Capture record. */
function videoStatus(on: boolean, permission: HelperPermissionStatus | undefined, screen: boolean): FeatureStatus {
  const base = { id: 'video', label: 'Meeting video', optional: true } as const;
  const detail = videoDetail(screen);
  // Off is a choice the person made, so there is nothing to nag about; Enter turns it back on.
  if (!on) return { ...base, state: 'off', summary: 'Off · calls record audio only', detail,
    action: 'turn-on-video', command: 'seashell meeting video on' };
  if (permission?.authorization === 'authorized') return { ...base, state: 'ok', summary: 'On · Screen Recording allowed', detail };
  if (permission?.authorization === 'unavailable') return { ...base, state: 'attention', summary: 'On · video recorder missing',
    detail: `${detail} The screen recorder is not installed, so calls record audio only.`, fix: 'Update Seashell.', command: 'brew upgrade stupart/tap/seashell' };
  return { ...base, state: 'attention', summary: 'On · needs Screen Recording',
    detail: `${detail} Until macOS allows it, calls record audio only.`,
    fix: 'Allow Seashell Screen Capture in Privacy & Security → Screen & System Audio Recording.',
    action: 'allow-screen-recording', command: 'seashell meeting video setup' };
}

/** What names from the screen send, said once wherever the setting is: in Speaker setup and here. */
export const SCREEN_NAMES_DETAIL = 'Frames from your screen recording are sent to your meeting AI to read names.';

/**
 * Names read off a call's video: on unless turned off, and only as useful as
 * the video and the AI it needs. Never something to check: until both are
 * there it simply waits, and Speaker setup turns it off.
 */
function screenNamesStatus(on: boolean, videoOn: boolean, aiReady: boolean): FeatureStatus {
  const base = { id: 'screen-names', label: 'Speaker names from the screen', optional: true, action: 'open-speakers',
    detail: `${SCREEN_NAMES_DETAIL} Only for calls with video and AI on; a private meeting sends none. Each name is a suggestion, a key from kept.` } as const;
  if (!on) return { ...base, state: 'off', summary: 'Off · no frames are sent' };
  if (!videoOn) return { ...base, state: 'off', summary: 'On · waits for meeting video', fix: 'Turn meeting video on.', command: 'seashell meeting video on' };
  if (!aiReady) return { ...base, state: 'off', summary: 'On · waits for AI notes', fix: 'Choose which AI writes your notes.', command: 'seashell ai setup' };
  return { ...base, state: 'ok', summary: 'On · read from meeting video' };
}

/** People Seashell recognises by voice. */
function voicesStatus(voices: ReadonlyArray<{ name: string; meetings: number }>): FeatureStatus {
  const base = { id: 'voices', label: 'Saved voices', optional: true,
    detail: 'When you name a speaker, Seashell keeps their voice on this Mac and suggests the name in later meetings. Forget anyone here.' } as const;
  return voices.length
    ? { ...base, state: 'ok', summary: `${voices.length} ${voices.length === 1 ? 'person' : 'people'}` }
    : { ...base, state: 'off', summary: 'None yet', fix: 'Name a speaker in a meeting to add one.' };
}

/** What each AI role is told, as files the owner edits. */
function promptsStatus(libraryDir: string): FeatureStatus {
  const detail = 'What the AI is told for live analysis, final notes and chat. Each is a Markdown file you can edit.';
  let summary = 'As shipped';
  try {
    const prompts = listPrompts(libraryDir);
    const edited = prompts.filter(prompt => prompt.state === 'edited').length;
    const empty = prompts.filter(prompt => prompt.state === 'empty').length;
    if (edited || empty) summary = [edited ? `${edited} edited` : '', empty ? `${empty} empty` : ''].filter(Boolean).join(' · ');
  } catch {}
  return { id: 'prompts', label: 'AI prompts', optional: true, state: 'ok', summary, detail, command: 'seashell prompts' };
}

/** Markdown files that pull the same things out of every meeting. */
function extractorsStatus(libraryDir: string): FeatureStatus {
  const base = { id: 'extractors', label: 'Insights', optional: true, action: 'open-extractors', command: 'seashell extractors',
    detail: 'The same few things pulled out of every meeting, each one cited, under Insights in the notes. Each comes from a Markdown file in the Extractors folder.' } as const;
  const { extractors, problems } = loadExtractors(libraryDir);
  if (problems.length) return { ...base, state: 'broken', summary: `${problems.length} ${problems.length === 1 ? 'file does' : 'files do'} not load`,
    fix: 'Fix the file marked ✗ below. Until then it never runs.' };
  if (!extractors.length) return { ...base, state: 'off', summary: existsSync(extractorsDirectory(libraryDir)) ? 'None' : 'None yet',
    fix: 'Open the folder; it starts with an example.' };
  const automatic = extractors.filter(extractor => extractor.when.kind !== 'manual').length;
  return { ...base, state: 'ok', summary: `${extractors.length} · ${automatic ? `${automatic} run by themselves` : 'run by hand'}` };
}

/** Markdown files that act when a meeting is ready, and how their last runs went. */
function automationsStatus(libraryDir: string): FeatureStatus {
  const base = { id: 'automations', label: 'Automations', optional: true, action: 'open-automations', command: 'seashell automations',
    detail: 'Do something by themselves when a meeting is ready: save the notes to a folder, run a command, or post to a web address.' } as const;
  const { automations, problems } = loadAutomations(libraryDir);
  if (problems.length) return { ...base, state: 'broken', summary: `${problems.length} ${problems.length === 1 ? 'file does' : 'files do'} not load`,
    fix: 'Fix the file marked ✗ below. Until then it never runs.' };
  const on = automations.filter(automation => automation.enabled);
  if (!on.length) return { ...base, state: 'off', summary: automations.length ? `${automations.length} · all off`
    : existsSync(automationsDirectory(libraryDir)) ? 'None' : 'None yet', fix: 'Open the folder; it starts with an example that is off.' };
  const last = readAutomationRuns(libraryDir).at(-1);
  // A server that did not answer needs nothing fixed: the failed run below offers to try again.
  return last?.status === 'failed'
    ? { ...base, state: 'broken', summary: `${on.length} on · last run failed`,
      ...(runFailure(last)?.retry ? {} : { fix: 'Check the failed run below, then fix its file.' }) }
    : last?.status === 'skipped' && last.actions.some(action => action.detail?.startsWith('Waiting for your approval'))
      ? { ...base, state: 'attention', summary: `${on.length} on · waiting for you`, fix: 'Allow it the next time Seashell asks, or run it by hand.' }
      : { ...base, state: 'ok', summary: `${on.length} on` };
}

/** Which notes templates meetings use, and whether the AI knows who it is writing for. */
function templatesStatus(libraryDir: string): FeatureStatus {
  const detail = 'Final notes follow a template picked from the meeting title (1:1, discovery call, standup…), with every point cited. "About me" tells the AI who you are and how you like notes. In a meeting, g picks its template.';
  let count = 0;
  let personalised = false;
  let profile = false;
  try {
    count = loadMeetingTemplates(libraryDir).length;
    personalised = existsSync(templatesDirectory(libraryDir));
    profile = loadProfile(libraryDir) !== undefined;
  } catch {}
  const base = { id: 'notes-templates', label: 'Notes templates & About me', optional: true, action: 'open-templates', command: 'seashell templates' } as const;
  if (!personalised) {
    return { ...base, state: 'off', summary: `${count} built in`, detail,
      fix: 'Open your templates folder and write a few lines in "About me".' };
  }
  return profile
    ? { ...base, state: 'ok', summary: `${count} templates · About me set`, detail }
    : { ...base, state: 'attention', summary: `${count} templates · About me empty`, detail,
      fix: 'Write who you are and how you like notes in "About me".' };
}

export const FEATURE_STATE_SYMBOL: Record<FeatureState, string> = { ok: '✓', attention: '!', off: '–', broken: '✗' };
export const FEATURE_STATE_COLOR: Record<FeatureState, 'green' | 'yellow' | 'gray' | 'red'> = {
  ok: 'green', attention: 'yellow', off: 'gray', broken: 'red',
};

/** Plain-text table for `seashell status`. */
export function renderFeatureStatusTable(statuses: readonly FeatureStatus[]): string {
  const width = Math.max(...statuses.map(status => status.label.length));
  const row = (status: FeatureStatus) => {
    const step = status.command ?? (status.action ? 'open Seashell and press ,' : undefined);
    const fix = status.state !== 'ok' && status.fix ? `\n    ${' '.repeat(width)}  → ${status.fix}${step ? ` (${step})` : ''}` : '';
    return `  ${FEATURE_STATE_SYMBOL[status.state]} ${status.label.padEnd(width)}  ${status.summary}${fix}`;
  };
  return [
    'Seashell status',
    ...statuses.filter(status => !status.optional).map(row),
    '',
    'Optional',
    ...statuses.filter(status => status.optional).map(row),
  ].join('\n');
}
