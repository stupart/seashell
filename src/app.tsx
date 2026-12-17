import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, measureElement, useApp, useInput, useStdin, useStdout, type DOMElement } from 'ink';
import { execFileSync, spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import { existsSync, readFileSync, statSync, unlinkSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import {
  readMacCalendarEventsAsync,
  suggestCalendarMeeting,
} from './calendar.ts';
import {
  defaultConfigPath,
  loadConfig,
  updateMeetingConfig,
  resolveLibraryDir,
  resolveMeetingRoute,
  resolveSaveByDefault,
  speakerNamesFromScreen,
  updateSpeakersConfig,
} from './config.ts';
import {
  findTranscriptRecord,
  listTranscriptRecords,
  renameTranscriptSpeaker,
  saveTranscriptRecord,
  searchTranscriptRecords,
  trashTranscriptRecord,
  writeTranscriptExport,
  type TranscriptLibraryEntry,
} from './transcript-library.ts';
import { createTranscriptRecord } from './transcript-record.ts';
import { loadMeetingTemplates, meetingInstructions, NO_TEMPLATE } from './meeting-templates.ts';
import {
  createChatMessage,
  createMeetingArtifact,
  loadMeetingArtifact,
  saveMeetingArtifact,
  type MeetingArtifact,
  type MeetingCalendarEvent,
  type MeetingClaim,
} from './meeting-artifact.ts';
import { askDuringCall, catchUpQuestion, chatWithMeeting, enrichMeeting, type LiveAnswer } from './meeting-enrichment.ts';
import { addMeetingNote, addRecordingNote, meetingOwnerNotes, recordingBundle } from './owner-notes.ts';
import { briefKey, briefPointOwner, findBrief, makeBrief, newestSource, NoBriefHistoryError, ownerKeys, readComingUp, type Brief, type BriefSource, type ComingUpMeeting } from './briefs.ts';
import { continuesList, draftFollowUp, draftText, mailtoUrl, type DraftKind, type FollowUpDraft } from './drafts.ts';
import { Chalk } from 'chalk';
import { CAUTION, CITED_TOO, HEADING, META, meetingViewLines, OWNER_NOTES_UNREAD, plainMeetingLines, SUBHEADING, whosWhoNames, type MeetingView } from './meeting-tui.ts';
import { FROM_YOUR_NOTES_HELP, HELP_ROWS, HelpRow, KeyBar, oneRow, Paragraph, Prompt, recorderHint, ScreenTitle, Sheet, sheetInset, SOURCE_REMOVED_HELP, Toast, withFix, type Hint, type TitleStatus } from './tui-chrome.tsx';
import { lastTranscriptScroll, lineAt, timedTranscriptRows, transcriptWindow, wrappedMeetingRows, MouseScrollDecoder } from './transcript-viewport.ts';
import {
  renderText,
} from './transcript-renderer.ts';
import type { TranscriptFormat, TranscriptRecord } from './transcript-types.ts';
import { transcribeMedia } from './transcription-service.ts';
import {
  startSystemAudioCapture,
  type SystemAudioCaptureHandle,
  type LiveCaptureClock,
} from './live-system-audio.ts';
import {
  startMicrophoneCapture,
  type MicrophoneCaptureHandle,
} from './live-microphone.ts';
import { CaptureSessionStore, listRecoverableCaptureSessions } from './capture-session.ts';
import { finalizeCaptureTranscript, saveFinalizedCapture } from './capture-finalizer.ts';
import { reconcileLiveEcho } from './live-echo.ts';
import {
  LiveAsrScheduler,
  OwnedWhisperServer,
  type LocalAsrProfile,
} from './local-asr-scheduler.ts';
import { loadLocalAsrProfile } from './local-asr-profile.ts';
import {
  DEFAULT_TRANSCRIPTION_ROUTING,
  selectDraftTranscriptionRoute,
  selectCanonicalTranscriptionRoute,
  type TranscriptionRoute,
} from './transcription-routing.ts';
import AIProviderPicker from './AISettings.tsx';
import { providerName } from './ai-provider.ts';
import SpeakerSettings from './SpeakerSettings.tsx';
import SettingsScreen, { MENU_LABEL, openTextFile, type SettingsActions } from './SettingsScreen.tsx';
import Onboarding, { DEFAULT_LEVEL_SOURCES, switchedOff, type GuideProgress, type LevelSources, type SystemSettingsPane } from './Onboarding.tsx';
import { FEATURE_STATE_COLOR, FEATURE_STATE_SYMBOL, readFeatureStatuses, type FeatureId, type FeatureStatus } from './feature-status.ts';
import { stripVTControlCharacters } from 'util';
import { startMeetSpeakerReader, meetBrowserMatchesApp, probeMeetSpeakers, type MeetSpeakerReader, type MeetProbe } from './meet-speakers.ts';
import { backgroundMeetingMessage } from './background-meeting-status.ts';
import { readBackgroundWatchStatus, type BackgroundWatchStatus } from './background-watch-status.ts';
import { LIVE_TEXT_PAUSED } from './live-text-guard.ts';
import { writeMeetingConsent } from './meeting-consent.ts';
import { writeMeetingCommand } from './meeting-command.ts';
import { CaptureHealthTracker, readMeetingCoverage, yourSideNotice, type CaptureHealthSnapshot } from './capture-health.ts';
import { ALLOW_MIC, captureRecordingMode, recordingClock, recordingSummary, sourceFinding, type RecordingMode } from './RecordingStatus.tsx';
import { allowMicrophone, MICROPHONE_PRIVACY_OPENING } from './microphone-permission.ts';
import { diarizationStatus } from './diarization-environment.ts';
import { identifySavedSpeakers } from './speaker-reprocessing.ts';
import { NEWER_ENGINE_PLAIN, OlderEngineError, runHumainTranscription } from './humain-client.ts';
import {
  DEFAULT_WHISPER_MODEL_FILENAME,
} from './model-config.ts';
import {
  meetingEntryRow,
  listWhen,
  meetingWhen,
  snippetAround,
  VIDEO_MARK,
  moveSelection,
  moveTranscriptScroll,
  fitColumns,
  formatTuiClock,
  sentenceClock,
  speakerDisplayName,
  tuiLayout,
  upcomingWhen,
  wrapWords,
  YOUR_SPEAKER_ID,
} from './tui-state.ts';
import {
  DEFAULT_MEETING_AUTOMATION,
  followedCallUnobserved,
  hasConfirmedMeetingEnd,
  preserveMeetingCandidateDuringObservationGap,
  MeetingAutomationController,
  MeetingSignalMonitor,
  resolveMeetingCandidate,
  type MeetingAutomationPhase,
  type MeetingCandidate,
  type MeetingSignalSnapshot,
} from './meeting-automation.ts';
import { acquireMeetingWatchLock, type MeetingWatchLock } from './watch-lock.ts';
import { meetingLaunchAgentInstalled } from './launch-at-login.ts';
import { anonymousSpeakerLabel, applySpeakerLabels, EvidenceSpeakerLabeler, inviteeEvidence } from './speaker-labeling.ts';
import { buildMeetingContext } from './meeting-context.ts';
import { afterMeetingReady, askAutomationApprovalWithDialog } from './automations.ts';
import { runAutomaticExtractors } from './extractors.ts';
import { meetingVideo, openMeetingVideo, videoMapIn } from './video-meeting.ts';
import { clearVideoRequest, startRecordingWithVideo } from './video-recording.ts';
import { speakerEngine, speakerModelSize } from './speaker-engine.ts';
import { defaultWhisperPrompt } from './vocabulary.ts';
import { teachableVoices } from './voiceprints.ts';
import { attendeeDisplayName, isEmailAddress } from './attendee-names.ts';
import {
  idleForUpdate,
  installVersion,
  launcherReopens,
  leavePlace,
  logWindowEvent,
  MEMORY_CHECK_MS,
  MEMORY_LIMIT_BYTES,
  memoryFootprint,
  newerInstall,
  RELOAD_EXIT_CODE,
  takeResumedPlace,
  UPDATE_CHECK_MS,
  type WindowPlace,
} from './window-update.ts';

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = join(dirname(__filename), '..');
const WHISPER_SERVER = join(PROJECT_ROOT, 'whisper.cpp/build/bin/whisper-server');
const MODEL_PATH = join(PROJECT_ROOT, 'models', DEFAULT_WHISPER_MODEL_FILENAME);
/** The version this window runs, read as it opens: once Homebrew installs a newer one, it may remove this one's folder. */
const RUNNING_VERSION = installVersion(PROJECT_ROOT);
const HIGHLIGHT = new Chalk({ level: 1 }).black.bgYellow;
/** Part of a row that says something about the rows, not what was said: dim. */
const DIM = new Chalk({ level: 1 }).dim;
/** Another match than the one n is on: in the same yellow, underlined rather than filled. */
const SOFT_HIGHLIGHT = new Chalk({ level: 1 }).yellow.underline;

type ListenerState = 'listening' | 'recording';
type View = 'live' | 'record';
type WatchOwnership = 'disabled' | 'checking' | 'owned' | 'external';

/** A meeting's tabs, in the order 1, 2 and 3 choose them and ←→ step through them. */
const MEETING_TABS: readonly MeetingView[] = ['notes', 'transcript', 'chat'];
/** A remote voice that said this much is worth a name: naming it once teaches Seashell the voice. */
const UNNAMED_VOICE_SECONDS = 30;

interface ProcessingState {
  label: string;
  progress?: number;
}

interface RenameState {
  speakerId: string;
  label: string;
  input: string;
}

interface ChatInputState {
  input: string;
  /** A question during the call: when you last looked before asking, for "What did I miss?". */
  live?: { lookedAtUnixMs: number };
}

/** A line of a sheet that scrolls: wrapped to its width before it is drawn. */
interface SheetLine {
  text: string;
  dim?: boolean;
  bold?: boolean;
  color?: 'cyan' | 'red';
  /** Already laid out to the width, as a notes row is; drawn as it is. */
  raw?: boolean;
  /** The chosen point of a list in a sheet: inverse, with › where its bullet was. */
  inverse?: boolean;
  /** Which point of the sheet's list this row belongs to. */
  point?: number;
}

/** Blocks of text as rows a sheet can scroll through, each wrapped at word breaks. */
function sheetLines(blocks: readonly (SheetLine | '')[], width: number): SheetLine[] {
  return blocks.flatMap((block) => block === '' ? [{ text: '' }] : block.raw ? [block]
    : wrapWords(block.text, Math.max(8, width)).map((text) => ({ ...block, text })));
}

type NavigationItem =
  | { kind: 'live'; label: string }
  | { kind: 'record'; label: string; entry: TranscriptLibraryEntry };

function cleanDroppedPath(raw: string): string | null {
  let value = raw.replace(/\x1b\[20[01]~/gu, '').trim();
  if (!value) return null;
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1);
  }
  value = value.replace(/\\(.)/gu, '$1');
  if (value.startsWith('~/') || value === '~') {
    value = (process.env.HOME ?? '') + value.slice(1);
  }
  return value.startsWith('/') ? value : null;
}

function liveTitle(now = new Date()): string {
  return `Live ${now.toLocaleDateString()} ${now.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  })}`;
}

function createLiveRecord(): TranscriptRecord {
  return createTranscriptRecord({
    transcript: [],
    speakers: [{ id: 'LOCAL', label: 'Microphone' }],
  }, {
    title: liveTitle(),
    source: { filename: 'Live capture session' },
  });
}

/** What each export is, in the words the key bar uses. */
const EXPORT_WORDS: Record<TranscriptFormat, string> = { srt: 'subtitles', vtt: 'subtitles', text: 'the text', json: 'the data' };

function truncate(value: string, width: number): string {
  if (width <= 1) return value.slice(0, Math.max(0, width));
  return value.length <= width ? value : `${value.slice(0, width - 1)}…`;
}

function useTerminalSize(): { columns: number; rows: number } {
  const read = () => ({
    columns: process.stdout.columns ?? 100,
    rows: process.stdout.rows ?? 30,
  });
  const [size, setSize] = useState(read);
  useEffect(() => {
    const onResize = () => setSize(read());
    process.stdout.on('resize', onResize);
    return () => {
      process.stdout.off('resize', onResize);
    };
  }, []);
  return size;
}

export default function App(props: {
  libraryDir?: string;
  /** Open on the guided setup, as `seashell setup` does. */
  guide?: boolean;
  /** Tests and journeys pass fakes: nothing here may open a real microphone, launch agent or System Settings. */
  levels?: LevelSources;
  setupActions?: SettingsActions;
  openSettings?: (pane: SystemSettingsPane) => void;
} = {}) {
  const { exit } = useApp();
  // No settings file yet: Seashell has never been set up on this Mac.
  const [firstRun] = useState(() => !existsSync(defaultConfigPath()));
  const [config, setConfig] = useState(() => loadConfig());
  const [speakerSetupOpen, setSpeakerSetupOpen] = useState(false);
  const [meetSpeakerStatus, setMeetSpeakerStatus] = useState<MeetProbe>();
  const [captureAppBundle, setCaptureAppBundle] = useState<string>();
  const [aiSetupOpen, setAiSetupOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** The row Settings opens on, when a fix in the title's status slot sent the person there. */
  const [settingsFocus, setSettingsFocus] = useState<FeatureId>();
  /** What the title's status slot showed last, for the key that fixes it. */
  const shownSlot = useRef<TitleStatus & { focus?: FeatureId }>(undefined);
  const [guideOpen, setGuideOpen] = useState(Boolean(props.guide));
  const [guideProgress, setGuideProgress] = useState<GuideProgress>();
  /** A test of one source from its Settings row, rather than the whole guide. */
  const [guideTest, setGuideTest] = useState<'microphone' | 'computer'>();
  // The guide offers itself once, on a first run that still needs it.
  const guideOffered = useRef(Boolean(props.guide));
  // Speakers and AI return to whatever opened them; the guide returns to Settings when started there.
  const [returnTo, setReturnTo] = useState<'settings' | 'guide'>();
  /** What just worked in speaker or AI setup, for Settings or the guide to say when it opens again. */
  const [subNotice, setSubNotice] = useState<string>();
  const [guideFromSettings, setGuideFromSettings] = useState(false);
  const [attention, setAttention] = useState<FeatureStatus[]>([]);
  /** What the screen shows needs doing, for keys: Ink hands a key to the last render's handler
   * until its effect runs, so Enter pressed as the statuses appear must not act on none. */
  const attentionShown = useRef(attention);
  attentionShown.current = attention;
  /** macOS has not allowed Seashell Microphone (undecided, or said no): Enter at home asks. */
  const micToAllow = attention.some(needsMicrophone);
  /** Everything Settings checks, read once more whenever Settings or the guide closes. Speaker setup reads it too. */
  const [featureStatuses, setFeatureStatuses] = useState<FeatureStatus[]>();
  const [setupNeeded, setSetupNeeded] = useState(false);
  const [aiSetupIntent, setAiSetupIntent] = useState<'notes' | 'chat' | null>(null);
  const libraryRoot = useMemo(
    () => resolveLibraryDir(props.libraryDir, process.env, config),
    [props.libraryDir, config],
  );
  const saveByDefault = useMemo(() => resolveSaveByDefault(config), [config]);
  const meetingAutomation = config.meeting?.automation ?? DEFAULT_MEETING_AUTOMATION;
  const automaticMeetingEnabled = meetingAutomation.enabled !== false &&
    (meetingAutomation.mode ?? DEFAULT_MEETING_AUTOMATION.mode) !== 'off';
  const initiallyPaused = automaticMeetingEnabled;
  const listenerDisabled = process.env.SEASHELL_DISABLE_LISTENER === '1';
  const systemAudioDisabled = listenerDisabled ||
    process.env.SEASHELL_DISABLE_SYSTEM_AUDIO === '1';
  const terminal = useTerminalSize();
  const layout = useMemo(
    () => tuiLayout(terminal.columns, terminal.rows),
    [terminal.columns, terminal.rows],
  );

  const [listenerState, setListenerState] = useState<ListenerState>('listening');
  const [transcribingCount, setTranscribingCount] = useState(0);
  const [paused, setPaused] = useState(initiallyPaused);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNoticeState] = useState<{ text: string; color: 'green' | 'yellow' } | null>(null);
  /** What just worked, in green in the key bar until the next key. */
  const setNotice = useCallback((text: string | null) => setNoticeState(text ? { text, color: 'green' } : null), []);
  /** Something to look at that is not a failure, in yellow. */
  const setCaution = useCallback((text: string) => setNoticeState({ text, color: 'yellow' }), []);
  const [backgroundWatch, setBackgroundWatch] = useState<BackgroundWatchStatus>();
  const [backgroundApproval, setBackgroundApproval] = useState<string>();
  const [audioHelpOpen, setAudioHelpOpen] = useState(false);
  const [statusNow, setStatusNow] = useState(Date.now());
  const [liveHealth, setLiveHealth] = useState<CaptureHealthSnapshot>();
  const liveHealthTracker = useRef<CaptureHealthTracker | undefined>(undefined);
  const [copied, setCopied] = useState(false);
  const [processing, setProcessing] = useState<ProcessingState | null>(null);
  const [exitRequested, setExitRequested] = useState(false);
  const [libraryEntries, setLibraryEntries] = useState<TranscriptLibraryEntry[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchMode, setSearchMode] = useState(false);
  const [view, setView] = useState<View>('live');
  const [selectedRecord, setSelectedRecord] = useState<TranscriptRecord | null>(null);
  const [selectedMeeting, setSelectedMeeting] = useState<MeetingArtifact | null>(null);
  const [liveMeeting, setLiveMeeting] = useState<MeetingArtifact | null>(null);
  const [meetingView, setMeetingView] = useState<MeetingView>('transcript');
  const [chatInputState, setChatInputState] = useState<ChatInputState | null>(null);
  /** [G] Notes setup for the open meeting: its template, its note, and whether AI may see it. Enter writes the notes.
   * `opened` is the meeting's AI choices when the sheet opened, so leaving says something only after a change. */
  const [notesSetup, setNotesSetup] = useState<{ row: 0 | 1 | 2; options: string[]; editing?: string; opened: string } | null>(null);
  const [calendarSuggestion, setCalendarSuggestion] = useState<MeetingCalendarEvent | null>(null);
  const [automaticCandidate, setAutomaticCandidate] = useState<MeetingCandidate | null>(null);
  const [automationPhase, setAutomationPhase] = useState<MeetingAutomationPhase>('watching');
  const [automaticFinishRequested, setAutomaticFinishRequested] = useState(false);
  const automaticTransition = useRef(false);
  const [watchOwnership, setWatchOwnership] = useState<WatchOwnership>(
    automaticMeetingEnabled ? 'checking' : 'disabled',
  );
  const [selectionIndex, setSelectionIndex] = useState(0);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [transcriptScroll, setTranscriptScroll] = useState(0);
  const [followLiveTranscript, setFollowLiveTranscript] = useState(true);
  const transcriptPaneRef = useRef<DOMElement>(null);
  const [transcriptContentRows, setTranscriptContentRows] = useState<number>();
  const [transcriptContentColumns, setTranscriptContentColumns] = useState<number>();
  useEffect(() => {
    if (!transcriptPaneRef.current) return;
    const measured = measureElement(transcriptPaneRef.current);
    const rows = Math.max(1, Math.floor(measured.height));
    const columns = Math.max(1, Math.floor(measured.width));
    setTranscriptContentColumns((previous) => previous === columns ? previous : columns);
    setTranscriptContentRows((previous) => previous === rows ? previous : rows);
  });
  const [showTimestamps, setShowTimestamps] = useState(true);
  const [showSpeakers, setShowSpeakers] = useState(true);
  const [speakerSelection, setSpeakerSelection] = useState(0);
  const [renameState, setRenameState] = useState<RenameState | null>(null);
  const [speakerPickerOpen, setSpeakerPickerOpen] = useState(false);
  const [confirmRewrite, setConfirmRewrite] = useState(false);
  /** Stopping a recording asks first, whichever recorder runs it: this window, or the background recorder. */
  const [confirmStop, setConfirmStop] = useState<{ own: boolean; title?: string; sessionId?: string } | null>(null);
  /** Opened from a search: which match is at the top of the transcript; n moves to the next. */
  const [searchHit, setSearchHit] = useState<number | null>(null);
  const [exportMode, setExportMode] = useState(false);
  const [helpMode, setHelpMode] = useState(false);
  const [confirmTrashId, setConfirmTrashId] = useState<string | null>(null);
  const [liveRecord, setLiveRecord] = useState<TranscriptRecord>(() => createLiveRecord());
  /** [+] A note typed at the key bar, timed by when + was pressed during a call, or by the line in view after one. */
  const [noteInput, setNoteInput] = useState<{ input: string; typedAtUnixMs?: number; at?: number } | null>(null);
  /** Bumped when a note is saved, so the notes read again. */
  const [notesVersion, setNotesVersion] = useState(0);
  /** [a] during a call: a question over what has been said so far, answered in a sheet. Esc stops waiting.
   * `saved`: + kept the answer as one of your notes, so it is not offered twice. */
  const [liveAnswer, setLiveAnswer] = useState<{ shown: string; catchUp: boolean; answer?: LiveAnswer; error?: string; saved?: boolean; abort: AbortController; scroll: number;
    /** Live text paused here, in seconds: the answer reads no further, and says so. */
    upTo?: number } | null>(null);
  /** When a key was last pressed here: "What did I miss?" covers at least the time since. */
  const lastLookedAt = useRef(Date.now());
  /** When anything was last pressed or scrolled here: someone may be reading, so the window does not reload under them. */
  const lastInputAt = useRef(Date.now());
  /** Where an older window was when it stepped aside for this one, which reopens there. */
  const [resumed] = useState(takeResumedPlace);
  /** A newer Seashell Homebrew installed, which this window moves onto once idle. */
  const [newer, setNewer] = useState<string>();
  /** More memory than a window should ever hold, in bytes: it gives it back by reopening in its place once idle. */
  const [heavy, setHeavy] = useState<number>();
  /** [u] A follow-up: its kind, then anything to add, at the key bar; the draft in a sheet. Its `ask` is what
   * was typed at "Anything to add?", so writing it again starts from it. */
  const [draftPrompt, setDraftPrompt] = useState<{ kind?: DraftKind; input: string } | null>(null);
  const [draft, setDraft] = useState<{ kind: DraftKind; ask: string; result?: FollowUpDraft; error?: string; sources: boolean; abort: AbortController; scroll: number } | null>(null);
  /** [b] The meetings coming up in the next 36 hours, as the recorder last saw them; the list's chosen row while it is open. */
  const [comingUp, setComingUp] = useState<ComingUpMeeting[]>([]);
  const [comingUpRow, setComingUpRow] = useState<number | null>(null);
  /** `retry`: it failed, and trying again may work; having nothing to brief from is not a failure. */
  const [briefSheet, setBriefSheet] = useState<{ meeting: ComingUpMeeting; brief?: Brief; error?: string; retry?: boolean; status?: string; abort?: AbortController; scroll: number;
    /** The chosen point, which Enter finds in the past meeting it cites. */
    point?: number } | null>(null);
  /** A past meeting opened at a moment, from a brief: its transcript scrolls there once its rows are laid out. */
  const [jumpTo, setJumpTo] = useState<{ id: string; at: number } | null>(null);
  /** A past meeting opened from a brief, at the line a point cites: that line is chosen, and Esc goes back to the
   * brief as it was, over the screen it was opened from. */
  const [fromBrief, setFromBrief] = useState<{ id: string; at?: number; sheet: NonNullable<typeof briefSheet>; comingUpRow: number | null;
    under: { view: View; recordId?: string; meetingView: MeetingView; scroll: number; historyOpen: boolean } } | null>(null);

  const microphoneCapture = useRef<MicrophoneCaptureHandle | null>(null);
  const systemAudioCapture = useRef<SystemAudioCaptureHandle | null>(null);
  const captureSessionStore = useRef<CaptureSessionStore | null>(null);
  const meetSpeakerReader = useRef<MeetSpeakerReader | null>(null);
  const localAsrServer = useRef<OwnedWhisperServer | null>(null);
  const localAsrScheduler = useRef<LiveAsrScheduler | null>(null);
  const cloudAsrScheduler = useRef<LiveAsrScheduler | null>(null);
  const liveSessionGeneration = useRef(0);
  const isExiting = useRef(false);
  const exitInProgress = useRef(false);
  const pausedRef = useRef(initiallyPaused);
  const liveRecordRef = useRef(liveRecord);
  const liveMeetingRef = useRef<MeetingArtifact | null>(null);
  const observerActiveRef = useRef(false);
  const liveSessionStartedAt = useRef<number | null>(null);
  const calendarSuggestionRef = useRef<MeetingCalendarEvent | null>(null);
  const meetingAutomationController = useRef(new MeetingAutomationController(meetingAutomation));
  const meetingSignalFailure = useRef<string | null>(null);
  const meetingWatchLock = useRef<MeetingWatchLock | null>(null);
  /** The app a call this window recorded ran in, for automations that filter by app. */
  const liveAppName = useRef<string | undefined>(undefined);

  const refreshLibrary = useCallback(() => {
    setLibraryEntries(listTranscriptRecords(libraryRoot));
    setBackgroundWatch(readBackgroundWatchStatus(libraryRoot));
    const next = readComingUp(libraryRoot);
    setComingUp((current) => JSON.stringify(current) === JSON.stringify(next) ? current : next);
  }, [libraryRoot]);

  useEffect(() => {
    const interval = setInterval(() => {
      setStatusNow(Date.now());
      // React's development build, which loads only when NODE_ENV asks for it (src/cli.tsx), times every render into
      // the performance timeline. Nothing here reads it; kept, it grows for as long as the window is open.
      performance.clearMeasures();
    }, 1000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    refreshLibrary();
    const recoverable = listRecoverableCaptureSessions(libraryRoot);
    if (recoverable.length > 0) {
      setCaution(`${recoverable.length} recoverable live capture${recoverable.length === 1 ? '' : 's'} found · run seashell capture list`);
    }
  }, [refreshLibrary]);

  // Reopened after an update, or to give back memory: said once, unless something more needs saying.
  useEffect(() => {
    const said = resumed?.memory ? `Reopened to free memory: the window had grown to ${gigabytes(resumed.memory)}.`
      : resumed?.from && RUNNING_VERSION ? `Updated to ${RUNNING_VERSION}.` : undefined;
    if (said) setNoticeState((current) => current ?? { text: said, color: 'green' });
  }, []);
  // Now and then, whether Homebrew has installed a newer Seashell than this window runs.
  useEffect(() => {
    const look = () => setNewer(newerInstall(RUNNING_VERSION));
    look();
    const interval = setInterval(look, UPDATE_CHECK_MS);
    return () => clearInterval(interval);
  }, []);
  // Now and then, how much memory the window holds, where the launcher can reopen it to give that back.
  useEffect(() => {
    if (!launcherReopens()) return;
    const weigh = () => {
      const held = memoryFootprint();
      if (held > MEMORY_LIMIT_BYTES) setHeavy(held);
    };
    const interval = setInterval(weigh, MEMORY_CHECK_MS);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    if (!automaticMeetingEnabled || listenerDisabled) {
      setWatchOwnership('disabled');
      return;
    }
    // The background recorder, once installed, owns the lock. An update restarts it and reopens this window at once,
    // and a window that took the lock in between kept the recorder out until it closed: no call was recorded.
    const lock = meetingLaunchAgentInstalled() ? undefined : acquireMeetingWatchLock();
    if (!lock) {
      setWatchOwnership('external');
      if (!layout.compact) setHistoryOpen(true);
      const interval = setInterval(refreshLibrary, 1_000);
      return () => clearInterval(interval);
    }
    meetingWatchLock.current = lock;
    setWatchOwnership('owned');
    return () => {
      lock.release();
      meetingWatchLock.current = null;
    };
  }, [automaticMeetingEnabled, listenerDisabled, refreshLibrary]);

  const visibleEntries = useMemo(
    () => searchQuery.trim()
      ? searchTranscriptRecords(libraryRoot, searchQuery)
      : libraryEntries,
    [libraryEntries, libraryRoot, searchQuery],
  );
  const navigationItems: NavigationItem[] = useMemo(() => [
    // With a background recorder there is nothing live here: its meeting is a row like any other.
    ...(watchOwnership === 'external' ? [] : [{
      kind: 'live' as const,
      label: paused ? 'Live transcription' : '● Live transcription',
    }]),
    ...visibleEntries.map((entry) => ({
      kind: 'record' as const,
      label: entry.title,
      entry,
    })),
  ], [paused, visibleEntries, watchOwnership]);

  // Reload an open background transcript when the watcher publishes it.
  useEffect(() => {
    if (watchOwnership !== 'external' || view !== 'record' || !selectedRecord || processing) return;
    try {
      setSelectedRecord(findTranscriptRecord(libraryRoot, selectedRecord.id).record);
      setSelectedMeeting(loadMeetingArtifact(libraryRoot, selectedRecord.id) ?? null);
    } catch { /* The user may have just removed this entry. */ }
  }, [libraryEntries, libraryRoot, watchOwnership, view, selectedRecord?.id, processing]);

  // The cursor stays on its meeting when a new one arrives above it.
  useEffect(() => {
    const open = navigationItems.findIndex((item) => item.kind === 'record' && item.entry.id === selectedRecord?.id);
    setSelectionIndex((current) => (open >= 0 ? open : moveSelection(current, 0, navigationItems.length)));
  }, [navigationItems, selectedRecord?.id]);

  const cleanupFile = useCallback((path: string) => {
    try {
      if (existsSync(path)) unlinkSync(path);
    } catch {}
  }, []);

  const appendLiveSegment = useCallback((segment: TranscriptRecord['transcript'][number]) => {
    if (!/[\p{L}\p{N}]/u.test(segment.text)) return;
    const meetSpeaker = meetSpeakerReader.current?.speakerFor(segment);
    if (meetSpeaker) segment = { ...segment, speaker: meetSpeaker.id, speakerSource: meetSpeaker.source ?? 'google-meet-dom' };
    const current = liveRecordRef.current;
    const nextSpeakers = segment.speaker && !current.speakers.some(
      (speaker) => speaker.id === segment.speaker,
    )
      ? [
          ...current.speakers,
          {
            id: segment.speaker,
            label: meetSpeaker?.label ?? (segment.speaker === 'LOCAL'
              ? 'Microphone'
              : segment.speaker === 'SYSTEM'
                ? 'System audio'
                : segment.speaker),
          },
        ]
      : current.speakers;
    const next: TranscriptRecord = {
      ...current,
      updatedAt: new Date().toISOString(),
      speakers: nextSpeakers,
      ...(meetSpeaker ? { speakerAnalysis: { status: 'platform-hints' as const,
        detail: 'Names suggested by Google Meet speaking indicators; review speaker changes and overlap.' } } : {}),
      transcript: [...reconcileLiveEcho(current.transcript, segment)],
    };
    liveRecordRef.current = next;
    setLiveRecord(next);
    if (saveByDefault || liveMeetingRef.current) {
      try {
        const saved = saveTranscriptRecord(libraryRoot, next);
        if (saved.meetingWarning) setCaution(saved.meetingWarning);
        if (liveMeetingRef.current) {
          const meeting = loadMeetingArtifact(libraryRoot, next.id) ?? null;
          liveMeetingRef.current = meeting;
          setLiveMeeting(meeting);
        }
        refreshLibrary();
      } catch (saveError) {
        setError(saveError instanceof Error ? saveError.message : String(saveError));
      }
    }
  }, [libraryRoot, refreshLibrary, saveByDefault]);

  const transcribeLiveChunk = useCallback((
    audioFile: string,
    start: number,
    end: number,
    speaker: 'LOCAL' | 'SYSTEM',
    sessionGeneration = liveSessionGeneration.current,
    cleanupAfter = true,
    raisedDb?: number,
  ) => {
    if (!existsSync(audioFile)) return;
    try {
      if (statSync(audioFile).size < 1000) {
        if (cleanupAfter) cleanupFile(audioFile);
        return;
      }
    } catch {
      return;
    }

    const updateDepth = () => setTranscribingCount(
      (localAsrScheduler.current?.depth ?? 0) + (cloudAsrScheduler.current?.depth ?? 0),
    );
    const routing = config.transcription ?? DEFAULT_TRANSCRIPTION_ROUTING;
    let selectedRoute: TranscriptionRoute;
    try {
      selectedRoute = selectDraftTranscriptionRoute(
        routing,
        localAsrScheduler.current?.depth ?? 0,
      );
    } catch (routeError) {
      setError(routeError instanceof Error ? routeError.message : String(routeError));
      selectedRoute = 'local';
    }
    if (selectedRoute === 'local' && !localAsrServer.current) {
      const selected = loadLocalAsrProfile(MODEL_PATH);
      const prompt = defaultWhisperPrompt();
      const profile: LocalAsrProfile = {
        id: selected.id,
        modelPath: selected.modelPath,
        threads: selected.threads,
        requestTimeoutMs: 120_000,
        idleTimeoutMs: 60_000,
        disableGpu: process.env.SEASHELL_DISABLE_GPU === '1',
        ...(prompt ? { prompt } : {}),
      };
      localAsrServer.current = new OwnedWhisperServer(WHISPER_SERVER, profile);
    }
    if (selectedRoute === 'local' && !localAsrScheduler.current) {
      localAsrScheduler.current = new LiveAsrScheduler({
        maxPending: 4,
        transcribe: async (path, signal, raisedDb) => await localAsrServer.current!.transcribe(path, signal, raisedDb),
        onDepth: updateDepth,
      });
    }
    if (selectedRoute === 'cloud' && !cloudAsrScheduler.current) {
      const cloud = routing.cloud;
      if (!cloud?.uploadConsent) {
        setError('Cloud draft routing requires explicit upload consent.');
        return;
      }
      cloudAsrScheduler.current = new LiveAsrScheduler({
        maxPending: 8,
        maxConcurrent: 2,
        transcribe: async (path, signal) => {
          const result = await runHumainTranscription(path, {
            model: cloud.model,
            ...(cloud.upstreamProvider === undefined ? {} : { upstreamProvider: cloud.upstreamProvider }),
            ...(cloud.maxCostMicrousd === undefined ? {} : { maxCostMicrousd: cloud.maxCostMicrousd }),
            uploadConsent: true,
          }, {
            storeDir: join(libraryRoot, '_Humain'),
            runId: `live-${liveRecordRef.current.id}-${randomUUID()}`,
            signal,
          });
          return result.output.segments.map((segment) => segment.text).join(' ').trim();
        },
        onDepth: updateDepth,
      });
    }
    const scheduler = selectedRoute === 'cloud'
      ? cloudAsrScheduler.current
      : localAsrScheduler.current;
    if (!scheduler) return;
    void scheduler.enqueue({
      id: `${sessionGeneration}:${speaker}:${start.toFixed(3)}:${end.toFixed(3)}`,
      audioFile,
      start,
      end,
      speaker,
      sessionGeneration,
      ...(raisedDb === undefined ? {} : { raisedDb }),
    }).then((result) => {
      if (result.status === 'completed' && result.text &&
          sessionGeneration === liveSessionGeneration.current && !isExiting.current) {
        appendLiveSegment({ start, end: Math.max(start, end), text: result.text, speaker });
      }
    }).catch((transcriptionError: unknown) => {
      setError(`Live transcription failed: ${
        transcriptionError instanceof Error ? transcriptionError.message : String(transcriptionError)
      }`);
    }).finally(() => {
      if (cleanupAfter) cleanupFile(audioFile);
    });
  }, [appendLiveSegment, cleanupFile, config.transcription, libraryRoot]);

  const ensureLiveSessionStartedAt = useCallback(() => {
    if (liveSessionStartedAt.current === null) {
      const startedAt = Date.now();
      const now = new Date(startedAt);
      liveSessionStartedAt.current = startedAt;
      const record = {
        ...liveRecordRef.current,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        title: liveMeetingRef.current ? liveRecordRef.current.title : liveTitle(now),
      };
      liveRecordRef.current = record;
      setLiveRecord(record);
    }
    return liveSessionStartedAt.current;
  }, []);

  const ensureCaptureStore = useCallback((generation: number) => {
    if (generation !== liveSessionGeneration.current) return null;
    if (
      !captureSessionStore.current ||
      captureSessionStore.current.manifest.sessionId !== liveRecordRef.current.id
    ) {
      captureSessionStore.current = new CaptureSessionStore({
        libraryDir: libraryRoot,
        sessionId: liveRecordRef.current.id,
        startedAtUnixMs: ensureLiveSessionStartedAt(),
        createdAt: liveRecordRef.current.createdAt,
      });
    }
    return captureSessionStore.current;
  }, [ensureLiveSessionStartedAt, libraryRoot]);

  const persistLiveChunk = useCallback((options: {
    path: string;
    source: 'microphone' | 'system-audio';
    startSeconds: number;
    endSeconds: number;
    audible: boolean;
    gainDb?: number;
    clock: LiveCaptureClock;
    generation: number;
  }): Promise<Awaited<ReturnType<CaptureSessionStore['commitChunkAsync']>> | null> => {
    const store = ensureCaptureStore(options.generation);
    if (!store) {
      cleanupFile(options.path);
      return Promise.resolve(null);
    }
    return store.commitChunkAsync({
        sourcePath: options.path,
        trackId: options.source,
        startSeconds: options.startSeconds,
        endSeconds: options.endSeconds,
        audible: options.audible,
        ...(options.gainDb === undefined ? {} : { gainDb: options.gainDb }),
        clock: options.clock,
      }).catch((captureError: unknown) => {
      cleanupFile(options.path);
      setError(`Could not preserve live audio: ${
        captureError instanceof Error ? captureError.message : String(captureError)
      }`);
      return null;
    });
  }, [cleanupFile, ensureCaptureStore]);

  const startSystemListener = useCallback(() => {
    if (systemAudioDisabled || isExiting.current || pausedRef.current) return;
    systemAudioCapture.current?.stop();
    const generation = liveSessionGeneration.current;
    const healthTracker = liveHealthTracker.current;
    const capture = startSystemAudioCapture({
      startAfter: microphoneCapture.current?.startup,
      sessionStartedAtUnixMs: ensureLiveSessionStartedAt(),
      onChunk: (chunk) => {
        void persistLiveChunk({ ...chunk, generation }).then((committed) => {
          if (!committed || !chunk.audible) return;
          transcribeLiveChunk(
            committed.path,
            chunk.startSeconds,
            chunk.endSeconds,
            'SYSTEM',
            generation,
            false,
          );
        });
      },
      onDiscontinuity: (event) => {
        const store = ensureCaptureStore(generation);
        if (!store) return;
        void store.recordDiscontinuityAsync({
          trackId: 'system-audio',
          atSeconds: event.atFrame / 16_000,
          durationSeconds: event.durationFrames / 16_000,
          reason: event.reason,
        }).catch((gapError: unknown) => {
          setError(`Could not preserve a capture gap: ${
            gapError instanceof Error ? gapError.message : String(gapError)
          }`);
        });
      },
      onLevel: (level) => {
        if (generation !== liveSessionGeneration.current || healthTracker !== liveHealthTracker.current) return;
        if (healthTracker) setLiveHealth(healthTracker.pcm('systemAudio', level));
      },
      onWarning: (message) => setCaution(message),
      onState: (update) => {
        if (generation !== liveSessionGeneration.current || healthTracker !== liveHealthTracker.current) return;
        if (healthTracker) setLiveHealth(healthTracker.state('systemAudio', update));
        if (update.state === 'unavailable' && update.message) {
          setCaution(`System audio unavailable; continuing with microphone only. ${update.message}`);
        }
      },
    });
    systemAudioCapture.current = capture;
  }, [ensureCaptureStore, ensureLiveSessionStartedAt, persistLiveChunk, systemAudioDisabled, transcribeLiveChunk]);

  const startListener = useCallback(() => {
    if (listenerDisabled || isExiting.current || pausedRef.current) return;
    microphoneCapture.current?.stop();
    const sessionGeneration = liveSessionGeneration.current;
    const healthTracker = new CaptureHealthTracker({ systemAudio: !systemAudioDisabled });
    liveHealthTracker.current = healthTracker;
    setLiveHealth(healthTracker.snapshot);
    const capture = startMicrophoneCapture({
      sessionStartedAtUnixMs: ensureLiveSessionStartedAt(),
      onChunk: (chunk) => {
        void persistLiveChunk({ ...chunk, generation: sessionGeneration }).then((committed) => {
          if (!committed || !chunk.audible) return;
          transcribeLiveChunk(
            committed.path,
            chunk.startSeconds,
            chunk.endSeconds,
            'LOCAL',
            sessionGeneration,
            false,
            chunk.gainDb,
          );
        });
      },
      onLevel: (level) => {
        if (sessionGeneration !== liveSessionGeneration.current || healthTracker !== liveHealthTracker.current) return;
        setLiveHealth(healthTracker.pcm('microphone', level));
        // A voice standing out from the room, not a fixed level: a quiet built-in microphone in a call
        // sends a voice far under -55 dBFS, and a raised or noisy room is not you talking.
        setListenerState(level.voiced ? 'recording' : 'listening');
      },
      onState: (update) => {
        if (sessionGeneration !== liveSessionGeneration.current || healthTracker !== liveHealthTracker.current) return;
        setLiveHealth(healthTracker.state('microphone', update));
      },
    });
    microphoneCapture.current = capture;
  }, [ensureLiveSessionStartedAt, listenerDisabled, persistLiveChunk, systemAudioDisabled, transcribeLiveChunk]);

  useEffect(() => {
    if (listenerDisabled) return;
    startListener();
    return () => {
      isExiting.current = true;
      microphoneCapture.current?.stop();
      void localAsrScheduler.current?.stop();
      void cloudAsrScheduler.current?.stop();
      void localAsrServer.current?.stop();
    };
  }, [listenerDisabled, startListener]);

  useEffect(() => {
    if (systemAudioDisabled) return;
    startSystemListener();
    return () => {
      systemAudioCapture.current?.stop();
      systemAudioCapture.current = null;
    };
  }, [startSystemListener, systemAudioDisabled]);

  useEffect(() => {
    const browser = config.meeting?.speakerBrowser;
    if (paused || systemAudioDisabled || !browser || browser === 'off' || !meetBrowserMatchesApp(browser, captureAppBundle)) return;
    const store = ensureCaptureStore(liveSessionGeneration.current);
    if (!store) return;
    setMeetSpeakerStatus(undefined);
    const reader = startMeetSpeakerReader({ browser, store, onStatus: setMeetSpeakerStatus });
    meetSpeakerReader.current = reader;
    return () => { reader.stop(); if (meetSpeakerReader.current === reader) meetSpeakerReader.current = null; };
  }, [paused, systemAudioDisabled, config.meeting?.speakerBrowser, captureAppBundle, liveRecord.id, ensureCaptureStore]);

  const setListeningPaused = useCallback((nextPaused: boolean) => {
    pausedRef.current = nextPaused;
    setPaused(nextPaused);
    if (nextPaused) {
      meetSpeakerReader.current?.stop();
      const captureHandles = [microphoneCapture.current, systemAudioCapture.current]
        .filter((handle): handle is MicrophoneCaptureHandle | SystemAudioCaptureHandle => Boolean(handle));
      microphoneCapture.current?.stop();
      microphoneCapture.current = null;
      setListenerState('listening');
      systemAudioCapture.current?.stop();
      systemAudioCapture.current = null;
      void Promise.all(captureHandles.map((handle) => handle.done)).then(async () => {
        await captureSessionStore.current?.drainCommits();
        if (pausedRef.current) captureSessionStore.current?.setStatus('paused');
      });
    } else if (!microphoneCapture.current) {
      captureSessionStore.current?.setStatus('recording');
      startListener();
      startSystemListener();
    } else if (!systemAudioCapture.current) {
      startSystemListener();
    }
  }, [startListener, startSystemListener, systemAudioDisabled]);

  const importMedia = useCallback((filePath: string, withSpeakers: boolean) => {
    if (processing) return;
    const wasListening = !pausedRef.current;
    setListeningPaused(true);
    setError(null);
    setNotice(null);
    setProcessing({ label: 'Inspecting media…' });

    void (async () => {
      try {
        const record = await transcribeMedia(filePath, {
          speakers: withSpeakers,
          routing: config.transcription,
          humainStoreDir: join(libraryRoot, '_Humain'),
          onStatus: (label) => setProcessing((current) => ({ ...current, label })),
          onWhisperProgress: (progress) => setProcessing({
            label: 'Transcribing…',
            progress,
          }),
          onWhisperFallback: (label) => setProcessing({ label }),
          onDiarizationMessage: () => setProcessing({ label: 'Identifying speakers…' }),
        });
        setProcessing({ label: 'Saving transcript…' });
        saveTranscriptRecord(libraryRoot, record);
        setSelectedRecord(record);
        setSelectedMeeting(null);
        setView('record');
        setHistoryOpen(false);
        setTranscriptScroll(0);
        setSpeakerSelection(0);
        refreshLibrary();
        setNotice('Saved transcript.');
      } catch (importError) {
        setError(importError instanceof Error ? importError.message : String(importError));
      } finally {
        setProcessing(null);
        if (wasListening) setListeningPaused(false);
      }
    })();
  }, [config.transcription, libraryRoot, processing, refreshLibrary, setListeningPaused]);

  const pickMedia = useCallback((withSpeakers: boolean) => {
    if (withSpeakers && !diarizationStatus().ready) {
      setSpeakerSetupOpen(true);
      return;
    }
    const script = `
      set theFile to choose file with prompt "Select audio or video to transcribe" of type {"public.audio", "public.movie", "public.mpeg-4"}
      return POSIX path of theFile
    `;
    try {
      const filePath = execFileSync('osascript', ['-e', script], { encoding: 'utf8' }).trim();
      if (filePath) importMedia(filePath, withSpeakers);
    } catch {
      setNotice('Import cancelled.');
    }
  }, [importMedia]);

  const openRecord = useCallback((entry: TranscriptLibraryEntry) => {
    try {
      const meeting = loadMeetingArtifact(libraryRoot, entry.id) ?? null;
      setSelectedRecord(findTranscriptRecord(libraryRoot, entry.id).record);
      setSelectedMeeting(meeting);
      setView('record');
      // Notes are what people come back for, and where they are asked for.
      // While a call is running there are no notes yet, only its words.
      setMeetingView(meeting && entry.captureState !== 'recording' && entry.captureState !== 'processing' ? 'notes' : 'transcript');
      setTranscriptScroll(0);
      setFollowLiveTranscript(true);
      setSpeakerSelection(0);
      setError(null);
    } catch (openError) {
      setError(openError instanceof Error ? openError.message : String(openError));
    }
  }, [libraryRoot]);

  const showNavigationItem = useCallback((item: NavigationItem | undefined) => {
    if (!item) return;
    if (item.kind === 'live') {
      setView('live');
      setFollowLiveTranscript(true);
      setTranscriptScroll(0);
      setError(null);
      return;
    }
    openRecord(item.entry);
  }, [openRecord]);

  const toggleHistory = useCallback(() => {
    if (historyOpen) {
      setHistoryOpen(false);
      return;
    }
    const freshEntries = listTranscriptRecords(libraryRoot);
    setLibraryEntries(freshEntries);
    const entries = searchQuery.trim() ? searchTranscriptRecords(libraryRoot, searchQuery) : freshEntries;
    const offset = watchOwnership === 'external' ? 0 : 1;
    const currentIndex = view === 'record' && selectedRecord
      ? entries.findIndex((entry) => entry.id === selectedRecord.id) + offset
      : 0;
    setSelectionIndex(currentIndex >= 0 ? currentIndex : 0);
    setHistoryOpen(true);
  }, [historyOpen, libraryRoot, searchQuery, selectedRecord, view, watchOwnership]);

  const currentRecord = view === 'live' ? liveRecord : selectedRecord;
  const currentMeeting = view === 'live' ? liveMeeting : selectedMeeting;
  const currentEntry = view === 'record' ? libraryEntries.find(entry => entry.id === selectedRecord?.id) : undefined;
  const activeBackgroundEntry = watchOwnership === 'external'
    ? libraryEntries.find(entry => entry.id === backgroundWatch?.sessionId && entry.captureState === 'recording') ??
      libraryEntries.find(entry => entry.captureState === 'recording') : undefined;
  const followedBackgroundId = useRef<string | undefined>(undefined);
  const backgroundEntry = view === 'record' ? currentEntry : activeBackgroundEntry;
  const currentRecordBusy = currentEntry?.captureState === 'recording' || currentEntry?.captureState === 'processing';
  const backgroundRecording = backgroundEntry?.captureState === 'recording';
  const showBackgroundStatus = (watchOwnership === 'external' && view === 'live') || Boolean(currentEntry?.captureState);
  // The newest meeting opens by itself, and giving way to a call that starts is part of that.
  const openedOnLaunch = useRef<string | undefined>(undefined);
  // Reopened after an update, the window opens where the older one was, in place of the newest meeting.
  const resumedOpen = useRef(false);
  useEffect(() => {
    if (!resumed || resumedOpen.current || !libraryEntries.length) return;
    resumedOpen.current = true;
    const entry = resumed.meetingId ? libraryEntries.find((candidate) => candidate.id === resumed.meetingId) : undefined;
    if (entry) {
      openedOnLaunch.current = entry.id;
      openRecord(entry);
      if (resumed.tab) setMeetingView(resumed.tab);
    }
    setHistoryOpen(Boolean(resumed.history));
  }, [resumed, libraryEntries, openRecord]);
  useEffect(() => {
    if (watchOwnership !== 'external' || openedOnLaunch.current || view !== 'live' || activeBackgroundEntry) return;
    const newest = libraryEntries[0];
    if (!newest) return;
    openedOnLaunch.current = newest.id;
    openRecord(newest);
    setSelectionIndex(0);
  }, [watchOwnership, view, activeBackgroundEntry, libraryEntries, openRecord]);
  useEffect(() => {
    if (watchOwnership !== 'external' || !activeBackgroundEntry || followedBackgroundId.current === activeBackgroundEntry.id) return;
    // Never swap the meeting out from under someone who is typing about it.
    if (chatInputState || renameState || searchMode) return;
    if (view === 'live' || selectedRecord?.id === followedBackgroundId.current || selectedRecord?.id === openedOnLaunch.current) {
      openRecord(activeBackgroundEntry);
      setSelectionIndex(Math.max(0, navigationItems.findIndex(item => item.kind === 'record' && item.entry.id === activeBackgroundEntry.id)));
      setFollowLiveTranscript(true);
      // A list open beside a call only gets in the way of reading it.
      setHistoryOpen(false);
    }
    followedBackgroundId.current = activeBackgroundEntry.id;
  }, [watchOwnership, view, activeBackgroundEntry?.id, selectedRecord?.id, openRecord, navigationItems]);
  const backgroundMessage = view === 'record'
    ? backgroundMeetingMessage(currentEntry?.captureState)
    : undefined;
  const drawerOnly = historyOpen && layout.compact;
  const mainPanelColumns = historyOpen && !drawerOnly
    ? terminal.columns - layout.sidebarWidth - 4
    : terminal.columns - 2;
  const contentColumns = transcriptContentColumns ?? Math.max(1, mainPanelColumns);
  // Opened from a brief, the transcript is a list with one line chosen: every row keeps the glyph's two columns.
  const citing = Boolean(fromBrief && view === 'record' && selectedRecord?.id === fromBrief.id && meetingView === 'transcript');
  const gutter = citing ? 2 : 0;
  const timedRows = useMemo(() => currentRecord
    ? timedTranscriptRows(currentRecord, Math.max(1, contentColumns - gutter), { timestamps: showTimestamps, speakers: showSpeakers })
    : [], [currentRecord, contentColumns, gutter, showTimestamps, showSpeakers]);
  /** The line the brief's point cites, by its start, while the transcript is opened at it. */
  const citedLine = citing && fromBrief?.at !== undefined ? lineAt(timedRows, fromBrief.at) : undefined;
  // Live text the recorder paused while the Mac is busy: the words stop where it paused, and the
  // transcript's last row, dim, says why, so a still transcript never reads as a quiet call.
  const liveTextPaused = view === 'record' && currentEntry?.captureState === 'recording' && currentEntry.draftStatus?.stage === 'paused';
  /** Where the live text stopped, in seconds on the call's clock: what a question during the call can read up to. */
  const liveTextPausedAt = liveTextPaused ? Math.max(0, ...(currentRecord?.transcript.map((segment) => segment.end) ?? [])) : undefined;
  const readerRows = useMemo(() => liveTextPaused
    ? [...timedRows, ...timedRows.length ? [{ text: '' }] : [], ...wrapWords(LIVE_TEXT_PAUSED, contentColumns).map((text) => ({ text: DIM(text) }))]
    : timedRows, [timedRows, liveTextPaused, contentColumns]);
  const displayRows = useMemo(() => readerRows.map((row) => row.text), [readerRows]);
  const visibleRows = Math.max(1, transcriptContentRows ?? layout.visibleTranscriptRows);
  // A search shows the line that matched under each meeting, so the list holds half as many.
  const listCapacity = Math.max(1, Math.floor(layout.visibleLibraryItems / (searchQuery.trim() ? 2 : 1)));
  const sidebarStart = Math.max(0, selectionIndex - listCapacity + 1);
  // Meetings kept with their video show ▶ in the list; each is looked up once per change. Only the meetings as
  // they are now are remembered, so a window open for weeks does not keep every version of every meeting.
  const videoLookups = useRef(new Map<string, boolean>());
  const videoEntries = useMemo(() => {
    const lookups = new Map<string, boolean>();
    const kept = libraryEntries.filter((entry) => {
      if (entry.captureState === 'recording' || entry.captureState === 'processing') return false;
      const key = `${entry.directory}:${entry.updatedAt}`;
      let video = videoLookups.current.get(key);
      if (video === undefined) try { video = Boolean(videoMapIn(entry.directory)); } catch { video = false; }
      lookups.set(key, video);
      return video;
    });
    videoLookups.current = lookups;
    return new Set(kept.map((entry) => entry.id));
  }, [libraryEntries]);
  const showingLiveTranscript = meetingView === 'transcript' && (view === 'live' || currentEntry?.captureState === 'recording');
  const latestTranscriptScroll = lastTranscriptScroll(readerRows, visibleRows);
  // The first row of every line that says what was searched for, so a match opens with its whole line at the top.
  const matchRows = useMemo(() => {
    const needle = searchQuery.trim().toLocaleLowerCase();
    if (!needle || meetingView !== 'transcript') return [];
    const lines = new Map<number | undefined, { first: number; text: string }>();
    timedRows.forEach((row, index) => {
      const line = lines.get(row.start);
      if (line) line.text += ` ${stripVTControlCharacters(row.text).trim()}`;
      else lines.set(row.start, { first: index, text: stripVTControlCharacters(row.text) });
    });
    // A phrase can wrap across rows, so the line is read whole.
    return [...lines.values()].filter((line) => line.text.replace(/\s+/gu, ' ').toLocaleLowerCase().includes(needle)).map((line) => line.first);
  }, [timedRows, searchQuery, meetingView]);
  // Choosing among search results, the reader shows the chosen meeting's lines that say it, whole.
  const searchPane = historyOpen && !drawerOnly && Boolean(searchQuery.trim()) && view === 'record'
    && visibleEntries.some((entry) => entry.id === selectedRecord?.id);
  const searchLines = useMemo(() => {
    const needle = searchQuery.trim().toLocaleLowerCase();
    if (!searchPane || !needle) return [];
    const lines = new Map<number | undefined, { rows: string[]; text: string }>();
    timedRows.forEach((row) => {
      const line = lines.get(row.start);
      if (line) { line.rows.push(row.text); line.text += ` ${stripVTControlCharacters(row.text).trim()}`; }
      else lines.set(row.start, { rows: [row.text], text: stripVTControlCharacters(row.text) });
    });
    return [...lines.values()].filter((line) => line.text.replace(/\s+/gu, ' ').toLocaleLowerCase().includes(needle));
  }, [timedRows, searchQuery, searchPane]);
  // The match n is on: its line starts at the top of the view, even near the end, where the view runs past the last row.
  const currentMatch = searchHit !== null && matchRows.length ? matchRows[searchHit % matchRows.length]! : undefined;
  const visibleTranscriptScroll = showingLiveTranscript && followLiveTranscript
    ? latestTranscriptScroll
    : Math.min(transcriptScroll, Math.max(latestTranscriptScroll, currentMatch ?? 0));
  // A line cut at the top keeps its time and speaker in view.
  // At the end, the newest words sit on the key bar, unless a search's match is to start the view.
  const visibleTranscriptRows = transcriptWindow(readerRows, visibleTranscriptScroll, visibleRows,
    { end: currentMatch === undefined && visibleTranscriptScroll === latestTranscriptScroll });
  // A brief's point opens its past meeting at the moment it cites. The rows rewrap as the reader is
  // measured and the list closes, so the moment is found again whenever they do, until the next key.
  useEffect(() => {
    if (!jumpTo || selectedRecord?.id !== jumpTo.id || meetingView !== 'transcript' || !timedRows.length) return;
    const line = lineAt(timedRows, jumpTo.at);
    setTranscriptScroll(Math.max(0, timedRows.findIndex((row) => row.start === line)));
  }, [jumpTo, selectedRecord?.id, meetingView, timedRows]);
  // Leaving the meeting a brief opened leaves the brief behind too.
  useEffect(() => {
    if (fromBrief && (view !== 'record' || selectedRecord?.id !== fromBrief.id)) setFromBrief(null);
  }, [fromBrief, view, selectedRecord?.id]);
  // The rows rewrap once the list closes, so the match is found again whenever they do.
  useEffect(() => {
    if (currentMatch !== undefined) setTranscriptScroll(currentMatch);
  }, [searchHit, matchRows]);
  // Finished notes arrive by themselves; say so, and show them unless someone is reading.
  const notesStatus = useRef<{ id?: string; status?: string }>({});
  useEffect(() => {
    const previous = notesStatus.current;
    notesStatus.current = { id: selectedMeeting?.meetingId, status: selectedMeeting?.status };
    if (previous.id !== selectedMeeting?.meetingId || previous.status === 'ready' || selectedMeeting?.status !== 'ready' || !previous.status) return;
    setNotice('Notes ready.');
    if (followLiveTranscript) setMeetingView('notes');
  }, [selectedMeeting?.meetingId, selectedMeeting?.status, followLiveTranscript]);
  const configuredMeetingRoutes = useMemo(() => ({
    observer: resolveMeetingRoute(config.meeting, 'observer'),
    reconciliation: resolveMeetingRoute(config.meeting, 'reconciliation'),
    chat: resolveMeetingRoute(config.meeting, 'chat'),
  }), [config.meeting]);

  const commitMeetingState = useCallback((artifact: MeetingArtifact) => {
    if (view === 'live') {
      liveMeetingRef.current = artifact;
      setLiveMeeting(artifact);
    } else {
      setSelectedMeeting(artifact);
    }
  }, [view]);

  const markCurrentAsMeeting = useCallback((calendar?: MeetingCalendarEvent) => {
    if (!currentRecord) return;
    try {
      saveTranscriptRecord(libraryRoot, currentRecord);
      const existing = loadMeetingArtifact(libraryRoot, currentRecord.id);
      const artifact = existing ?? createMeetingArtifact(currentRecord, {
        mode: config.meeting?.mode ?? 'hybrid',
        ...(calendar ? { calendar } : {}),
        maxObserverRuns: config.meeting?.maxObserverRuns,
      });
      saveMeetingArtifact(libraryRoot, artifact);
      commitMeetingState(artifact);
      setMeetingView('transcript');
      setCalendarSuggestion(null);
      refreshLibrary();
      setNotice(calendar ? `Meeting attached: ${calendar.title}.` : null);
    } catch (meetingError) {
      setError(meetingError instanceof Error ? meetingError.message : String(meetingError));
    }
  }, [commitMeetingState, config.meeting, currentRecord, libraryRoot, refreshLibrary]);

  const stopDraftTranscription = useCallback(async () => {
    await Promise.all([localAsrScheduler.current?.stop(), cloudAsrScheduler.current?.stop()]);
    await localAsrServer.current?.stop();
    localAsrScheduler.current = null;
    cloudAsrScheduler.current = null;
    localAsrServer.current = null;
    setTranscribingCount(0);
  }, []);

  const completeCaptureSession = useCallback(async (reason: string, alreadyFinalized = false) => {
    meetSpeakerReader.current?.stop();
    const store = captureSessionStore.current;
    if (!store) return;
    try {
      await store.drainCommits();
      const current = liveRecordRef.current;
      if (saveByDefault || liveMeetingRef.current || current.transcript.length > 0) {
        const routing = config.transcription ?? DEFAULT_TRANSCRIPTION_ROUTING;
        const canonicalRoute = selectCanonicalTranscriptionRoute(routing);
        const cloud = routing.cloud;
        const attendees = liveMeetingRef.current?.calendar?.attendees;
        const record = await saveFinalizedCapture(store, libraryRoot, reason, {
          title: current.title,
          // A recording started from a calendar event: its invitees cap how many voices there are.
          ...(attendees?.length ? { attendees } : {}),
          onStatus: (label) => setProcessing({ label }),
          ...(alreadyFinalized ? { finalizedRecord: current } : {}),
          ...(canonicalRoute === 'cloud' && cloud?.uploadConsent ? {
            remoteRoute: { model: cloud.model, uploadConsent: true as const,
              ...(cloud.upstreamProvider === undefined ? {} : { upstreamProvider: cloud.upstreamProvider }),
              ...(cloud.maxCostMicrousd === undefined ? {} : { maxCostMicrousd: cloud.maxCostMicrousd }) },
          } : {}),
        });
        liveRecordRef.current = record;
        setLiveRecord(record);
        if (liveMeetingRef.current) {
          const meeting = loadMeetingArtifact(libraryRoot, record.id) ?? null;
          liveMeetingRef.current = meeting;
          setLiveMeeting(meeting);
        }
        refreshLibrary();
      } else {
        store.setStatus('interrupted', 'capture-retained-without-published-transcript');
      }
    } catch (captureError) {
      try { store.setStatus('interrupted', 'finalization-failed'); } catch {}
      setError(`Capture remains recoverable: ${
        captureError instanceof Error ? captureError.message : String(captureError)
      }`);
      throw captureError;
    } finally {
      captureSessionStore.current = null;
    }
  }, [config.transcription, libraryRoot, refreshLibrary, saveByDefault]);

  const runCurrentMeetingEnrichment = useCallback((finishLive = false) => {
    const targetRecord = finishLive ? liveRecordRef.current : currentRecord;
    const targetMeeting = finishLive ? liveMeetingRef.current : currentMeeting;
    if (!targetRecord || !targetMeeting || processing) return;
    if (observerActiveRef.current) {
      setCaution('The live meeting observer is finishing its current window. Try again in a moment.');
      return;
    }
    const mode = config.meeting?.mode ?? targetMeeting.mode;
    const missingObserver = mode !== 'post-session' && !configuredMeetingRoutes.observer;
    const missingReconciliation = mode !== 'streaming' && !configuredMeetingRoutes.reconciliation;
    if ((missingObserver || missingReconciliation) && !finishLive) {
      setAiSetupIntent('notes');
      setAiSetupOpen(true);
      return;
    }
    const wasListening = (finishLive || view === 'live') && !pausedRef.current;
    const captureHandles = [microphoneCapture.current, systemAudioCapture.current]
      .filter((handle): handle is MicrophoneCaptureHandle | SystemAudioCaptureHandle => Boolean(handle));
    if (wasListening) setListeningPaused(true);
    setError(null);
    setProcessing({ label: finishLive ? 'Finishing capture…' : 'Writing the notes…' });
    const onStatus = (label: string) => setProcessing({ label });
    // A meeting this window finished is ready, as one the background recorder finishes is:
    // extractors that fit it, then automations. Whatever fails is said; the notes stay.
    let readyId: string | undefined;
    const followUpReadyMeeting = async (id: string): Promise<string | undefined> => {
      const result = await afterMeetingReady(libraryRoot, id, {
        ...(configuredMeetingRoutes.reconciliation ? { route: configuredMeetingRoutes.reconciliation } : {}),
        ...(liveAppName.current ? { app: liveAppName.current } : {}),
        ask: askAutomationApprovalWithDialog,
        onStatus,
      });
      const failed = [...result.extractorFailures.map((failure) => failure.extractor),
        ...result.automations.filter((run) => run.status === 'failed').map((run) => run.automation)];
      return failed.length ? `${failed.join(', ')} failed. Settings (,) shows why.` : undefined;
    };
    const reload = (id: string, fallback?: MeetingArtifact) => {
      const artifact = loadMeetingArtifact(libraryRoot, id) ?? fallback;
      if (!artifact) return;
      if (finishLive) { liveMeetingRef.current = artifact; setLiveMeeting(artifact); }
      else commitMeetingState(artifact);
    };
    void (async () => {
      try {
        if (finishLive) {
          await Promise.all(captureHandles.map((handle) => handle.done));
          const store = captureSessionStore.current;
          await store?.drainCommits();
          await stopDraftTranscription();
          if (store?.manifest.chunks.length) {
            const routing = config.transcription ?? DEFAULT_TRANSCRIPTION_ROUTING;
            const canonicalRoute = selectCanonicalTranscriptionRoute(routing);
            const cloud = routing.cloud;
            const finalized = await finalizeCaptureTranscript(store.manifestPath, {
              title: liveRecordRef.current.title,
              // A recording started from a calendar event: its invitees cap how many voices there are.
              ...(targetMeeting.calendar?.attendees.length ? { attendees: targetMeeting.calendar.attendees } : {}),
              onStatus: (label) => setProcessing({ label }),
              ...(canonicalRoute === 'cloud' && cloud?.uploadConsent ? {
                remoteRoute: {
                  model: cloud.model,
                  ...(cloud.upstreamProvider === undefined
                    ? {}
                    : { upstreamProvider: cloud.upstreamProvider }),
                  ...(cloud.maxCostMicrousd === undefined
                    ? {}
                    : { maxCostMicrousd: cloud.maxCostMicrousd }),
                  uploadConsent: true as const,
                },
              } : {}),
            });
            const attendeeEvidence = inviteeEvidence(targetMeeting.attendees);
            const labeled = attendeeEvidence
              ? await applySpeakerLabels(finalized, new EvidenceSpeakerLabeler(), attendeeEvidence) as TranscriptRecord
              : finalized;
            liveRecordRef.current = labeled;
            setLiveRecord(labeled);
          }
          await completeCaptureSession('meeting-finished', true);
        }
        const record = finishLive ? liveRecordRef.current : targetRecord;
        saveTranscriptRecord(libraryRoot, record);
        if (finishLive) readyId = record.id;
        if (missingObserver || missingReconciliation) {
          readyId = undefined;
          const failed = finishLive ? await followUpReadyMeeting(record.id) : undefined;
          if (finishLive) reload(record.id);
          refreshLibrary();
          if (failed) setError(`Meeting saved, but ${failed}`);
          else setNotice('Meeting saved. Connect AI for notes, or return to your transcript.');
          return;
        }
        const artifact = await enrichMeeting(libraryRoot, record.id, {
          routes: {
            ...(configuredMeetingRoutes.observer === undefined
              ? {}
              : { observer: configuredMeetingRoutes.observer }),
            ...(configuredMeetingRoutes.reconciliation === undefined
              ? {}
              : { reconciliation: configuredMeetingRoutes.reconciliation }),
          },
          mode,
          minimumNewSegments: config.meeting?.observerMinSegments,
          maximumNewSegments: config.meeting?.observerMaxSegments,
          maxObserverRuns: config.meeting?.maxObserverRuns,
          context: buildMeetingContext(config.meeting?.contextFiles, targetMeeting.calendar),
          onStatus,
        });
        // The notes show at once; what runs after them updates the view when it is done.
        reload(record.id, artifact);
        setMeetingView('notes');
        let failed: string | undefined;
        if (finishLive) {
          readyId = undefined;
          failed = await followUpReadyMeeting(record.id);
        } else if (configuredMeetingRoutes.reconciliation && artifact.analysis?.final) {
          // Notes written again: the extractors that fit run again over them.
          const extracted = await runAutomaticExtractors(libraryRoot, record.id, { route: configuredMeetingRoutes.reconciliation, onStatus });
          if (extracted.failed.length) failed = `${extracted.failed.map((failure) => failure.extractor).join(', ')} failed: ${extracted.failed[0]!.message}`;
        }
        reload(record.id, artifact);
        refreshLibrary();
        if (failed) setError(`Notes are ready, but ${failed}`);
        else setNotice(finishLive
          ? 'Meeting capture, final transcript, notes, and analysis are ready.'
          : 'Meeting notes and analysis are ready.');
      } catch (meetingError) {
        setError(meetingError instanceof Error ? meetingError.message : String(meetingError));
        // Saved, even without notes: the meeting is still ready for its automations.
        if (readyId) await followUpReadyMeeting(readyId).catch(() => undefined);
        const failed = loadMeetingArtifact(libraryRoot, targetRecord.id);
        if (failed) {
          if (finishLive) {
            liveMeetingRef.current = failed;
            setLiveMeeting(failed);
          } else {
            commitMeetingState(failed);
          }
        }
      } finally {
        if (finishLive) automaticTransition.current = false;
        setProcessing(null);
        if (wasListening && !finishLive) setListeningPaused(false);
      }
    })();
  }, [
    commitMeetingState,
    config.meeting,
    configuredMeetingRoutes,
    completeCaptureSession,
    stopDraftTranscription,
    currentMeeting,
    currentRecord,
    libraryRoot,
    processing,
    refreshLibrary,
    setListeningPaused,
    view,
  ]);

  useEffect(() => {
    if (aiSetupOpen || !aiSetupIntent || processing) return;
    if (aiSetupIntent === 'chat' && configuredMeetingRoutes.chat) {
      setAiSetupIntent(null);
      setMeetingView('chat');
      setChatInputState({ input: '' });
    } else if (aiSetupIntent === 'notes' && (config.meeting?.mode === 'streaming'
      ? configuredMeetingRoutes.observer : configuredMeetingRoutes.reconciliation)) {
      setAiSetupIntent(null);
      runCurrentMeetingEnrichment();
    }
  }, [aiSetupOpen, aiSetupIntent, processing, config.meeting?.mode, configuredMeetingRoutes, runCurrentMeetingEnrichment]);

  const submitMeetingQuestion = useCallback((question: string) => {
    if (!currentRecord || !currentMeeting || !configuredMeetingRoutes.chat || processing) return;
    setProcessing({ label: 'Reading the meeting…' });
    setError(null);
    void chatWithMeeting(
      libraryRoot,
      currentRecord.id,
      question,
      configuredMeetingRoutes.chat,
      (label) => setProcessing({ label }),
    ).then((artifact) => {
      commitMeetingState(artifact);
      setMeetingView('chat');
    }).catch((chatError) => {
      setError(chatError instanceof Error ? chatError.message : String(chatError));
    }).finally(() => setProcessing(null));
  }, [
    commitMeetingState,
    configuredMeetingRoutes,
    currentMeeting,
    currentRecord,
    libraryRoot,
    processing,
  ]);

  useEffect(() => {
    const calendar = config.meeting?.calendar;
    if (!calendar?.enabled || (calendar.policy ?? 'ask') === 'off') return;
    // The background recorder reads the calendar itself; a second reader here only adds a way to fail.
    if (watchOwnership === 'external' || watchOwnership === 'checking') return;
    let cancelled = false;
    let polling = false;
    let retryAtUnixMs = 0;
    const calendarAbort = new AbortController();
    const poll = async () => {
      if (polling || Date.now() < retryAtUnixMs) return;
      polling = true;
      try {
        const events = await readMacCalendarEventsAsync({
          leadMinutes: calendar.leadMinutes,
          signal: calendarAbort.signal,
        });
        const suggestion = suggestCalendarMeeting(events, {
          policy: calendar.policy ?? 'ask',
          selectedCalendars: calendar.selectedCalendars,
          leadMinutes: calendar.leadMinutes,
        });
        if (!cancelled) {
          retryAtUnixMs = 0;
          calendarSuggestionRef.current = suggestion ?? null;
          setCalendarSuggestion(suggestion ?? null);
        }
      } catch (calendarError) {
        if (!cancelled) {
          retryAtUnixMs = Date.now() + 5 * 60_000;
          setError(calendarError instanceof Error ? calendarError.message : String(calendarError));
        }
      } finally {
        polling = false;
      }
    };
    void poll();
    const interval = setInterval(() => { void poll(); }, 60_000);
    return () => {
      cancelled = true;
      calendarAbort.abort();
      clearInterval(interval);
    };
  }, [config.meeting?.calendar, watchOwnership]);

  useEffect(() => {
    if (!calendarSuggestion || liveMeeting || view !== 'live') return;
    const policy = config.meeting?.calendar?.policy ?? 'ask';
    if (pausedRef.current) {
      setCaution(`Upcoming: ${calendarSuggestion.title} · waiting for meeting audio.`);
    } else if (policy === 'all' || policy === 'selected-calendars') {
      markCurrentAsMeeting(calendarSuggestion);
    } else if (policy === 'ask') {
      setCaution(`Meeting starting: ${calendarSuggestion.title}. Press M to attach it.`);
    }
  }, [
    calendarSuggestion,
    config.meeting?.calendar?.policy,
    liveMeeting,
    markCurrentAsMeeting,
    view,
  ]);

  useEffect(() => {
    if (
      view !== 'live' ||
      !liveMeeting ||
      !configuredMeetingRoutes.observer ||
      observerActiveRef.current ||
      liveMeeting.ai?.off ||
      liveMeeting.status === 'failed' ||
      liveMeeting.session.observerRunIds.length >= liveMeeting.session.maxObserverRuns ||
      (config.meeting?.mode ?? liveMeeting.mode) === 'post-session'
    ) return;
    const minimum = config.meeting?.observerMinSegments ?? 3;
    if (liveRecord.transcript.length - liveMeeting.session.cursor < minimum) return;
    observerActiveRef.current = true;
    saveTranscriptRecord(libraryRoot, liveRecord);
    void enrichMeeting(libraryRoot, liveRecord.id, {
      routes: {
        observer: configuredMeetingRoutes.observer,
      },
      mode: 'streaming',
      minimumNewSegments: minimum,
      maximumNewSegments: config.meeting?.observerMaxSegments,
      maxObserverRuns: config.meeting?.maxObserverRuns,
      context: buildMeetingContext(config.meeting?.contextFiles, liveMeeting.calendar),
    }).then((artifact) => {
      const configuredMode = config.meeting?.mode ?? liveMeeting.mode;
      const updated = configuredMode === artifact.mode
        ? artifact
        : { ...artifact, mode: configuredMode };
      saveMeetingArtifact(libraryRoot, updated);
      liveMeetingRef.current = updated;
      setLiveMeeting(updated);
      refreshLibrary();
    }).catch((observerError) => {
      const failed = loadMeetingArtifact(libraryRoot, liveRecord.id);
      if (failed) {
        liveMeetingRef.current = failed;
        setLiveMeeting(failed);
      }
      setCaution(`Meeting observer paused: ${
        observerError instanceof Error ? observerError.message : String(observerError)
      }`);
    }).finally(() => {
      observerActiveRef.current = false;
    });
  }, [
    config.meeting,
    configuredMeetingRoutes,
    libraryRoot,
    liveMeeting,
    liveRecord,
    refreshLibrary,
    view,
  ]);

  // Your side of a finished call was barely heard: said once, as the first line of
  // the meeting's notes, never in the list.
  const yourSide = useMemo(() => {
    if (!currentEntry || currentEntry.captureState === 'recording' || currentEntry.captureState === 'processing') return undefined;
    return yourSideNotice(readMeetingCoverage(currentEntry.directory, currentEntry.captureHealth));
  }, [currentEntry?.directory, currentEntry?.captureState, currentEntry?.captureHealth?.coverage?.yourSideMissing]);
  // A call still being recorded, here or by the recorder: its notes come when it ends.
  const recordingNow = view === 'live' ? !paused && !listenerDisabled : currentEntry?.captureState === 'recording';
  // Everything you typed about this meeting, including notes still beside a recording's audio.
  const ownerNotes = useMemo(() => {
    if (!currentRecord || !currentMeeting) return [];
    try { return meetingOwnerNotes(libraryRoot, currentRecord.id, currentMeeting); } catch { return currentMeeting.ownerNotes ?? []; }
  }, [libraryRoot, currentRecord?.id, currentMeeting, notesVersion, currentEntry?.updatedAt]);
  const meetingLines = useMemo(() => currentMeeting && meetingView !== 'transcript'
    ? meetingViewLines(currentMeeting, meetingView, currentRecord ?? undefined, ownerNotes, recordingNow) : [],
  [currentMeeting, meetingView, currentRecord, ownerNotes, recordingNow]);
  // The notes left out what you typed: the line under your notes says so, and the key bar leads with AI settings.
  const notesUnread = meetingLines.includes(`${CAUTION}${OWNER_NOTES_UNREAD}`);
  // Who's who in the notes names speakers still without one: the speaker picker suggests those names, one key from kept.
  const whosWho = useMemo(() => currentMeeting && currentRecord
    ? whosWhoNames(currentMeeting.analysis?.claims ?? currentMeeting.provisionalClaims, currentRecord.speakers) : new Map<string, string>(),
  [currentMeeting, currentRecord?.speakers]);
  /** Who's who names said not to be someone, by meeting, speaker and name, so n is not asked again. */
  const [declinedNames, setDeclinedNames] = useState<ReadonlySet<string>>(() => new Set());
  const declinedKey = (speakerId: string, name: string) => `${currentRecord?.id}\n${speakerId}\n${name}`;
  /** A name the picker suggests: from a voice named before or the call's video, already in place, or from Who's who, not yet. */
  const nameSuggestion = (speaker: TranscriptRecord['speakers'][number]): { name: string; from: 'voice' | 'screen' | 'notes' } | undefined => {
    if (speaker.suggestion) return { name: speaker.label, from: speaker.suggestion.source };
    const named = whosWho.get(speaker.id);
    return named && !declinedNames.has(declinedKey(speaker.id, named)) ? { name: named, from: 'notes' } : undefined;
  };
  // The people on the meeting's invite, for naming a voice in one key while the picker is open: by the name they go by,
  // never you, a room or anyone who said no, and nobody a voice here is already called.
  const inviteNames = useMemo(() => {
    if (!speakerPickerOpen || !currentMeeting || !currentRecord) return [];
    let you = new Set<string>();
    try { you = ownerKeys(libraryRoot, currentMeeting.calendar); } catch { /* Then everyone on the invite is offered. */ }
    const lower = (text: string) => text.toLocaleLowerCase('en-US');
    const taken = currentRecord.speakers.map((speaker) => lower(speakerDisplayName(speaker.id, speaker.label)));
    // "Dana" here already is the invite's "Dana Whitfield", and the other way round.
    const used = (name: string) => taken.some((label) => label === name || label.startsWith(`${name} `) || name.startsWith(`${label} `));
    const names: string[] = [];
    for (const person of [...currentMeeting.calendar?.attendees ?? [], ...currentMeeting.attendees]) {
      if (you.has(lower(person.email?.trim() || person.name.trim())) || person.response === 'declined'
        || /@resource\.calendar\.google\.com$/iu.test(person.email ?? '')) continue;
      const name = attendeeDisplayName(person);
      if (!name || isEmailAddress(name) || used(lower(name)) || names.some((other) => lower(other) === lower(name))) continue;
      names.push(name);
    }
    return names.slice(0, 9);
  }, [speakerPickerOpen, currentMeeting, currentRecord?.speakers, libraryRoot]);
  // Voices that said enough to know them by and still have no name, once the meeting is over: the transcript says so
  // in one quiet line, until they are named.
  const unnamedVoices = useMemo(() => {
    if (view !== 'record' || !currentRecord || currentRecordBusy) return [];
    const spoke = new Map<string, number>();
    for (const segment of currentRecord.transcript) {
      if (segment.speaker) spoke.set(segment.speaker, (spoke.get(segment.speaker) ?? 0) + Math.max(0, segment.end - segment.start));
    }
    return currentRecord.speakers.filter((speaker) => speaker.id !== YOUR_SPEAKER_ID && speaker.id !== 'SYSTEM' && !speaker.suggestion
      && anonymousSpeakerLabel(speaker) && (spoke.get(speaker.id) ?? 0) >= UNNAMED_VOICE_SECONDS).map((speaker) => speaker.id);
  }, [view, currentRecord, currentRecordBusy]);
  // Naming them teaches Seashell their voices only when the meeting kept them, so only then does the line promise it.
  const unnamedTeach = useMemo(() => {
    if (!unnamedVoices.length || !currentRecord) return false;
    const kept = teachableVoices(currentRecord.id);
    return unnamedVoices.some((id) => kept.has(id));
  }, [unnamedVoices, currentRecord?.id]);
  const auxiliaryMeetingLines = useMemo(() => (
    currentMeeting && meetingView !== 'transcript'
      ? wrappedMeetingRows([...(yourSide && view === 'record' && meetingView === 'notes' ? [`${CAUTION}${yourSide}`, ''] : []), ...meetingLines], contentColumns)
      : []
  ), [currentMeeting, meetingView, contentColumns, yourSide, view, meetingLines]);
  const visibleAuxiliaryMeetingLines = auxiliaryMeetingLines.slice(
    transcriptScroll,
    transcriptScroll + visibleRows,
  );
  const scrollItemCount = currentMeeting && meetingView !== 'transcript'
    ? auxiliaryMeetingLines.length
    : displayRows.length;
  const scrollVisibleRows = visibleRows;
  const scrollTranscriptBy = (delta: number) => {
    const next = currentMeeting && meetingView !== 'transcript'
      ? moveTranscriptScroll(transcriptScroll, delta, scrollItemCount, scrollVisibleRows)
      : Math.min(Math.max(latestTranscriptScroll, visibleTranscriptScroll), Math.max(0, visibleTranscriptScroll + delta));
    setTranscriptScroll(next);
    if (showingLiveTranscript) setFollowLiveTranscript(next >= latestTranscriptScroll);
  };

  const copyCurrentView = useCallback(() => {
    if (!currentRecord) return;
    const text = currentMeeting && meetingView !== 'transcript'
      ? plainMeetingLines(meetingViewLines(currentMeeting, meetingView, currentRecord, ownerNotes)).join('\n')
      : renderText(currentRecord, { timestamps: showTimestamps, speakers: showSpeakers });
    if (!text) return;
    const result = spawnSync('pbcopy', [], { input: text, encoding: 'utf8' });
    if (result.error || result.status !== 0) {
      setError('Copy failed');
      return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }, [currentMeeting, currentRecord, meetingView, ownerNotes, showSpeakers, showTimestamps]);

  const performExport = useCallback((format: TranscriptFormat) => {
    if (!currentRecord) return;
    try {
      writeTranscriptExport(libraryRoot, currentRecord.id, format);
      setNotice(`Saved ${EXPORT_WORDS[format]} in the meeting's folder. o opens it.`);
    } catch (exportError) {
      setError(exportError instanceof Error ? exportError.message : String(exportError));
    }
    setExportMode(false);
  }, [currentRecord, libraryRoot]);

  const openCurrentFolder = useCallback(() => {
    try {
      const path = currentRecord
        ? dirname(findTranscriptRecord(libraryRoot, currentRecord.id).path)
        : libraryRoot;
      const result = spawnSync('open', [path], { stdio: 'ignore' });
      if (result.error || result.status !== 0) throw new Error(`Could not open ${path}`);
    } catch (openError) {
      setError(openError instanceof Error ? openError.message : String(openError));
    }
  }, [currentRecord, libraryRoot]);

  const resetLiveSession = useCallback(async () => {
    const resumeCapture = !pausedRef.current;
    setProcessing({ label: 'Finishing previous transcript…' });
    const captureHandles = [microphoneCapture.current, systemAudioCapture.current]
      .filter((handle): handle is MicrophoneCaptureHandle | SystemAudioCaptureHandle => Boolean(handle));
    microphoneCapture.current?.stop();
    microphoneCapture.current = null;
    systemAudioCapture.current?.stop();
    systemAudioCapture.current = null;
    meetSpeakerReader.current?.stop();
    try {
      await Promise.all(captureHandles.map((handle) => handle.done));
      await captureSessionStore.current?.drainCommits();
      await stopDraftTranscription();
      await completeCaptureSession('new-live-session');
      liveSessionGeneration.current += 1;
      const next = createLiveRecord();
      liveRecordRef.current = next;
      liveSessionStartedAt.current = null;
      setLiveRecord(next);
      liveMeetingRef.current = null;
      setLiveMeeting(null);
      setCaptureAppBundle(undefined);
      liveAppName.current = undefined;
      setMeetingView('transcript');
      setTranscriptScroll(0);
      setNotice('Started a fresh live transcript.');
      setFollowLiveTranscript(true);
      if (resumeCapture) {
        startListener();
        startSystemListener();
      }
    } catch (resetError) {
      setError(resetError instanceof Error ? resetError.message : String(resetError));
    } finally {
      setProcessing(null);
    }
  }, [completeCaptureSession, startListener, startSystemListener, stopDraftTranscription]);

  const beginAutomaticMeeting = useCallback(async (candidate: MeetingCandidate) => {
    const needsFreshSession = pausedRef.current && (
      liveRecordRef.current.transcript.length > 0 ||
      liveMeetingRef.current !== null ||
      captureSessionStore.current !== null
    );
    if (needsFreshSession) await resetLiveSession();
    setCaptureAppBundle(candidate.bundleId);
    liveAppName.current = candidate.appName;
    ensureLiveSessionStartedAt();
    const base = liveRecordRef.current;
    const record: TranscriptRecord = {
      ...base,
      title: candidate.title,
      updatedAt: new Date().toISOString(),
    };
    liveRecordRef.current = record;
    setLiveRecord(record);
    saveTranscriptRecord(libraryRoot, record);
    const existing = loadMeetingArtifact(libraryRoot, record.id);
    const artifact = existing ?? createMeetingArtifact(record, {
      mode: config.meeting?.mode ?? 'hybrid',
      ...(candidate.calendar === undefined ? {} : { calendar: candidate.calendar }),
      maxObserverRuns: config.meeting?.maxObserverRuns,
    });
    saveMeetingArtifact(libraryRoot, artifact);
    liveMeetingRef.current = artifact;
    setLiveMeeting(artifact);
    setView('live');
    setMeetingView('transcript');
    setHistoryOpen(false);
    setAutomaticCandidate(null);
    setFollowLiveTranscript(true);
    setError(null);
    setNotice(null);
    refreshLibrary();
    if (pausedRef.current) setListeningPaused(false);
  }, [
    config.meeting,
    ensureLiveSessionStartedAt,
    libraryRoot,
    refreshLibrary,
    resetLiveSession,
    setListeningPaused,
  ]);

  useEffect(() => {
    if (!automaticMeetingEnabled || listenerDisabled || watchOwnership !== 'owned') return;
    let cancelled = false;
    let polling = false;
    const abort = new AbortController();
    /** The call being recorded or asked about, which a reading that tells nothing must not end. */
    const followed = () => {
      const state = meetingAutomationController.current.state;
      return ['recording', 'ending', 'awaiting-consent'].includes(state.phase) ||
        (state.phase === 'cooldown' && state.stoppedByHand) ? state.candidate : undefined;
    };
    const detectorFailed = (signalError: unknown) => {
      if (cancelled || isExiting.current || automaticTransition.current) return;
      // A detector that failed says nothing about the call: it is not the call ending.
      const action = meetingAutomationController.current.step(undefined, Date.now(), false, followed() !== undefined);
      setAutomationPhase(meetingAutomationController.current.state.phase);
      const message = signalError instanceof Error ? signalError.message : String(signalError);
      if (action.kind === 'finish') {
        automaticTransition.current = true;
        setAutomaticFinishRequested(true);
        setNotice(`Meeting signals unavailable · finishing ${action.candidate.title}.`);
      } else if (meetingSignalFailure.current !== message) {
        setCaution(`${message} Manual recording is still available.`);
      }
      meetingSignalFailure.current = message;
    };
    const poll = async (snapshot: MeetingSignalSnapshot) => {
      if (polling || cancelled || isExiting.current || automaticTransition.current) return;
      polling = true;
      try {
        const browser = config.meeting?.speakerBrowser;
        const meet = browser && browser !== 'off' ? await probeMeetSpeakers(browser, abort.signal) : undefined;
        if (cancelled || isExiting.current) return;
        const candidate = preserveMeetingCandidateDuringObservationGap(
          resolveMeetingCandidate(snapshot, calendarSuggestionRef.current ?? undefined, meetingAutomation, meet),
          meetingAutomationController.current.state, snapshot, meet,
        );
        const confirmedEnd = hasConfirmedMeetingEnd(meetingAutomationController.current.state.candidate, meet);
        const action = meetingAutomationController.current.step(candidate, Date.now(), confirmedEnd,
          followedCallUnobserved(followed(), candidate, snapshot, confirmedEnd));
        setAutomationPhase(meetingAutomationController.current.state.phase);
        meetingSignalFailure.current = null;
        if (action.kind === 'suggest') {
          setAutomaticCandidate(action.candidate);
        } else if (action.kind === 'start') {
          automaticTransition.current = true;
          void beginAutomaticMeeting(action.candidate).catch((automationError: unknown) => {
            meetingAutomationController.current.reset();
            setAutomationPhase(meetingAutomationController.current.state.phase);
            setError(automationError instanceof Error ? automationError.message : String(automationError));
          }).finally(() => { automaticTransition.current = false; });
        } else if (action.kind === 'finish') {
          automaticTransition.current = true;
          setAutomaticFinishRequested(true);
          setNotice(`Meeting audio ended · finishing ${action.candidate.title}.`);
        }
      } catch (signalError) {
        detectorFailed(signalError);
      } finally { polling = false; }
    };
    const monitor = new MeetingSignalMonitor(
      undefined,
      (meetingAutomation.pollSeconds ?? DEFAULT_MEETING_AUTOMATION.pollSeconds) * 1_000,
    );
    const unsubscribe = monitor.subscribe(poll);
    const unsubscribeError = monitor.onError(detectorFailed);
    monitor.start();
    return () => {
      cancelled = true;
      abort.abort();
      unsubscribe();
      unsubscribeError();
      monitor.stop();
    };
  }, [
    automaticMeetingEnabled,
    beginAutomaticMeeting,
    listenerDisabled,
    meetingAutomation,
    watchOwnership,
    config.meeting?.speakerBrowser,
  ]);

  useEffect(() => {
    if (!automaticFinishRequested || processing || observerActiveRef.current) return;
    setAutomaticFinishRequested(false);
    if (!liveMeetingRef.current) { automaticTransition.current = false; return; }
    runCurrentMeetingEnrichment(true);
  }, [automaticFinishRequested, processing, runCurrentMeetingEnrichment]);

  const gracefulExit = useCallback(() => {
    if (exitInProgress.current) return;
    if (processing) {
      setExitRequested(true);
      setCaution('Finishing the current operation before quitting…');
      return;
    }
    exitInProgress.current = true;
    pausedRef.current = true;
    setPaused(true);
    setProcessing({ label: 'Finishing live transcript…' });
    const captureHandles = [microphoneCapture.current, systemAudioCapture.current]
      .filter((handle): handle is MicrophoneCaptureHandle | SystemAudioCaptureHandle => Boolean(handle));
    microphoneCapture.current?.stop();
    systemAudioCapture.current?.stop();
    microphoneCapture.current = null;
    systemAudioCapture.current = null;
    void (async () => {
      try {
        await Promise.all(captureHandles.map((handle) => handle.done));
        await captureSessionStore.current?.drainCommits();
        await stopDraftTranscription();
        await completeCaptureSession('application-exit');
      } catch {
        try { captureSessionStore.current?.setStatus('interrupted', 'graceful-exit-failed'); } catch {}
      } finally {
        isExiting.current = true;
        exit();
      }
    })();
  }, [completeCaptureSession, exit, processing, stopDraftTranscription]);

  useEffect(() => {
    if (exitRequested && !processing) gracefulExit();
  }, [exitRequested, gracefulExit, processing]);

  const { stdin } = useStdin();
  const { stdout } = useStdout();
  const mouseDecoder = useRef(new MouseScrollDecoder());
  const mouseEnabled = !speakerSetupOpen && !aiSetupOpen && !guideOpen && !chatInputState && !renameState && !speakerPickerOpen && !searchMode && !exportMode && !confirmTrashId && !notesSetup
    && !noteInput && !draftPrompt && !liveAnswer && !draft && !briefSheet && comingUpRow === null;

  const renameSpeaker = (speakerId: string, name: string, done: string) => {
    if (!currentRecord) return;
    try {
      const renamed = renameTranscriptSpeaker(libraryRoot, currentRecord.id, speakerId, name);
      if (view === 'live') {
        liveRecordRef.current = renamed;
        setLiveRecord(renamed);
      } else {
        setSelectedRecord(renamed);
      }
      const meeting = loadMeetingArtifact(libraryRoot, renamed.id);
      if (meeting) commitMeetingState(meeting);
      refreshLibrary();
      setNotice(done);
    } catch (renameError) {
      setError(renameError instanceof Error ? renameError.message : String(renameError));
    }
  };

  // A meeting kept with its video plays it, from the line being read.
  const videoAvailable = useMemo(() => {
    if (view !== 'record' || !selectedRecord || currentRecordBusy) return false;
    try { return Boolean(meetingVideo(libraryRoot, selectedRecord.id)); } catch { return false; }
  }, [view, selectedRecord?.id, currentRecordBusy, libraryRoot]);
  const watchVideo = () => {
    if (!selectedRecord) return;
    // From the line at the top: a line cut there keeps its time pinned in view, so that is where it plays from.
    const at = meetingView === 'transcript' ? timedRows[visibleTranscriptScroll]?.start : undefined;
    try {
      openMeetingVideo(libraryRoot, selectedRecord.id, at === undefined ? {} : { atSeconds: at });
      setNotice(at === undefined ? 'Opened the video.' : `Opened the video at ${sentenceClock(at)}.`);
    } catch (videoError) {
      setError(videoError instanceof Error ? videoError.message : String(videoError));
    }
  };


  const saveMeetingAi = useCallback((change: (ai: NonNullable<MeetingArtifact['ai']>) => void) => {
    if (!currentMeeting) return;
    const ai = { ...currentMeeting.ai };
    change(ai);
    const next: MeetingArtifact = { ...currentMeeting, ai };
    if (!Object.keys(ai).length) delete next.ai;
    try {
      saveMeetingArtifact(libraryRoot, next);
      commitMeetingState(next);
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    }
  }, [commitMeetingState, currentMeeting, libraryRoot]);
  // The recording on screen, while it records: the call this window captures, or the one the recorder does.
  const recordingInView = view === 'live' && !paused && !listenerDisabled
    ? { id: liveRecord.id, startedAtUnixMs: liveSessionStartedAt.current ?? statusNow, bundle: () => captureSessionStore.current?.root, own: true }
    : view === 'record' && selectedRecord && currentEntry?.captureState === 'recording'
      ? { id: selectedRecord.id, startedAtUnixMs: Date.parse(currentEntry.createdAt), bundle: () => recordingBundle(libraryRoot, selectedRecord.id), own: false }
      : undefined;
  // + takes a note on a recording, or on any meeting.
  const noteTarget = Boolean(recordingInView || (currentMeeting && currentRecord));
  // b lists what is coming up when any of it has a brief to read or make; the nearest is the title's "Next:".
  const briefable = comingUp.some(canBrief);
  const nearest = briefable ? comingUp[0] : undefined;
  // An engine too old for a follow-up or a brief says what to do next in plain words; the command is for the command line.
  const failureText = (cause: unknown) => cause instanceof OlderEngineError ? `${cause.message} ${NEWER_ENGINE_PLAIN}`
    : cause instanceof Error ? cause.message : String(cause);

  /** A note, durable before it is confirmed: beside the recording's audio, or in the meeting. Says whether it was kept. */
  const saveNote = (note: NonNullable<typeof noteInput>): boolean => {
    if (!currentRecord && !recordingInView) return false;
    try {
      let saved;
      if (recordingInView && note.typedAtUnixMs !== undefined) {
        const bundle = recordingInView.bundle();
        if (!bundle) throw new Error('No audio is saved yet. Try again once someone speaks.');
        saved = addRecordingNote(bundle, note.input, note.typedAtUnixMs);
      } else {
        saved = addMeetingNote(libraryRoot, currentRecord!.id, note.input, note.at === undefined ? {} : { at: note.at });
        const meeting = loadMeetingArtifact(libraryRoot, currentRecord!.id);
        if (meeting) commitMeetingState(meeting);
      }
      setNotesVersion((value) => value + 1);
      const where = saved.at === undefined ? 'Noted.' : `Noted at ${sentenceClock(saved.at)}.`;
      setNotice(!recordingInView && currentMeeting?.analysis?.final && !currentMeeting.ai?.off ? `${where} Press g to rewrite the notes with it.` : where);
      return true;
    } catch (cause) { setError(failureText(cause)); return false; }
  };

  /** "What did I miss?" or a question of your own, over the call so far. Recording carries on; Esc stops waiting. */
  const askLive = (question: string, lookedAtUnixMs: number) => {
    const route = configuredMeetingRoutes.chat;
    if (!recordingInView || !route) return;
    const typed = question.trim();
    // With live text paused, the words stop where it paused: what you missed is asked up to there.
    const upTo = liveTextPausedAt;
    const catchUp = catchUpQuestion(upTo ?? (Date.now() - recordingInView.startedAtUnixMs) / 1000, (lookedAtUnixMs - recordingInView.startedAtUnixMs) / 1000);
    const abort = new AbortController();
    setLiveAnswer({ abort, scroll: 0, catchUp: !typed, ...(upTo === undefined ? {} : { upTo }),
      shown: typed || (catchUp.from > 0 ? `What did I miss since ${sentenceClock(catchUp.from)}?` : 'What did I miss?') });
    if (recordingInView.own) { try { saveTranscriptRecord(libraryRoot, liveRecordRef.current); } catch { /* The saved draft so far is asked about. */ } }
    void askDuringCall(libraryRoot, recordingInView.id, typed || catchUp.question, route, { signal: abort.signal })
      .then((answer) => setLiveAnswer((current) => current?.abort === abort ? { ...current, answer } : current))
      .catch((cause) => {
        if (!abort.signal.aborted) setLiveAnswer((current) => current?.abort === abort ? { ...current, error: failureText(cause) } : current);
      });
  };

  /** A follow-up from this meeting. Nothing is sent: it is shown, copied, or opened as a draft. */
  const writeDraft = (kind: DraftKind, ask: string) => {
    const route = configuredMeetingRoutes.chat;
    if (!currentRecord || !route) return;
    const abort = new AbortController();
    setDraft({ kind, ask, sources: false, abort, scroll: 0 });
    void draftFollowUp(libraryRoot, currentRecord.id, kind, route, { ...(ask.trim() ? { ask } : {}), signal: abort.signal })
      .then((result) => setDraft((current) => current?.abort === abort ? { ...current, result } : current))
      .catch((cause) => {
        if (!abort.signal.aborted) setDraft((current) => current?.abort === abort ? { ...current, error: failureText(cause) } : current);
      });
  };

  /** A meeting's brief: the saved one, or written now from its past meetings. One with no past meetings has none. */
  const openBrief = (meeting: ComingUpMeeting) => {
    const saved = findBrief(libraryRoot, meeting.upcoming);
    if (saved) { setBriefSheet({ meeting, brief: saved, scroll: 0 }); return; }
    // Said in the key bar's one row; the meeting is the row it was chosen from, so its title is not repeated.
    if (!canBrief(meeting)) { setCaution(NO_PAST_MEETINGS); return; }
    const route = configuredMeetingRoutes.reconciliation;
    if (!route) { setAiSetupIntent(null); setAiSetupOpen(true); return; }
    const abort = new AbortController();
    const count = `${meeting.history} past ${meeting.history === 1 ? 'meeting' : 'meetings'}`;
    setBriefSheet({ meeting, status: `Reading ${count}…`, abort, scroll: 0 });
    void makeBrief(libraryRoot, meeting.upcoming, { route, signal: abort.signal,
      onStatus: (status) => setBriefSheet((current) => current?.abort === abort && !current.brief ? { ...current, status } : current) })
      .then((brief) => {
        setBriefSheet((current) => current?.abort === abort ? { meeting, brief, scroll: 0 } : current);
        // The list says it is ready at once; reading the list again finds it saved.
        setComingUp((current) => current.map((candidate) => briefKey(candidate.upcoming) === brief.key ? { ...candidate, brief: brief.path } : candidate));
      })
      .catch((cause) => {
        if (abort.signal.aborted) return;
        setBriefSheet((current) => current?.abort === abort ? { meeting, scroll: 0, error: failureText(cause),
          ...(cause instanceof NoBriefHistoryError ? {} : { retry: true }) } : current);
      });
  };

  /** Back from the line a brief's point cites: the brief as it was, over the screen it was opened from. */
  const backToBrief = (back: NonNullable<typeof fromBrief>) => {
    setFromBrief(null);
    const under = back.under.recordId ? libraryEntries.find((entry) => entry.id === back.under.recordId) : undefined;
    if (under) openRecord(under);
    else showNavigationItem({ kind: 'live', label: '' });
    setMeetingView(back.under.meetingView);
    setTranscriptScroll(back.under.scroll);
    setHistoryOpen(back.under.historyOpen);
    setComingUpRow(back.comingUpRow);
    setBriefSheet(back.sheet);
  };

  /** One of a meeting's tabs, from its top; the transcript follows a call's latest words. */
  const showTab = (tab: MeetingView) => {
    setMeetingView(tab);
    if (tab === 'transcript') setFollowLiveTranscript(true);
    setTranscriptScroll(0);
  };

  /** Space: a recording by hand, or, after asking, the end of the one running. The background recorder's, when it
   * runs; otherwise this window's own. Stopping is never one stray key away. */
  const recordByHand = () => {
    if (watchOwnership === 'external') {
      if (activeBackgroundEntry) {
        // Named for the recording asked about, so a stop read late can never end a later one.
        setConfirmStop({ own: false, title: activeBackgroundEntry.title,
          ...(activeBackgroundEntry.id === backgroundWatch?.sessionId ? { sessionId: activeBackgroundEntry.id } : {}) });
        return;
      }
      try {
        // Plain Space is audio only, even if an earlier request for video was never picked up.
        clearVideoRequest();
        writeMeetingCommand('start');
        setNotice('Starting a recording…');
      } catch (cause) { setError(`Could not start recording: ${cause instanceof Error ? cause.message : String(cause)}`); }
      return;
    }
    if (listenerDisabled) return;
    if (!pausedRef.current) { setConfirmStop({ own: true, ...(/^Live \d/u.test(liveRecordRef.current.title) ? {} : { title: liveRecordRef.current.title }) }); return; }
    if (automaticCandidate) {
      meetingAutomationController.current.decline();
      setAutomationPhase(meetingAutomationController.current.state.phase);
      setAutomaticCandidate(null);
    }
    setListeningPaused(false);
  };

  /** V: a recording by hand with video of what a call films: the call's window, or the screen only when the person chose that. */
  const recordWithVideo = () => {
    if (watchOwnership !== 'external') { setCaution('Recording with video needs the background recorder. Press , to start it.'); return; }
    if (activeBackgroundEntry) { setCaution('Already recording. Video can only start with a new recording.'); return; }
    try {
      startRecordingWithVideo();
      setNotice('Starting a recording with video…');
    } catch (cause) { setError(`Could not start recording: ${cause instanceof Error ? cause.message : String(cause)}`); }
  };

  // The sheets that scroll, as rows: an answer during the call, a follow-up, a brief.
  // Sheets start where the notes do, a column in on a wide window.
  const sheetColumns = terminal.columns - 2 - sheetInset(terminal.columns);
  const sheetRowCount = Math.max(1, terminal.rows - 3);
  const liveLines = liveAnswer ? sheetLines([
    { text: liveAnswer.shown, dim: true },
    ...(liveAnswer.upTo === undefined ? [] : [{ text: `Up to ${sentenceClock(liveAnswer.upTo)}, when live text paused.`, dim: true }]), '',
    ...(liveAnswer.error ? [{ text: liveAnswer.error, color: 'red' as const }]
      : liveAnswer.answer ? [{ text: liveAnswer.answer.answer },
        // The times are the citation: where to look in the transcript.
        ...(liveAnswer.answer.moments.length ? ['' as const, { text: 'From the call', dim: true },
          // As the transcript shows them: the time, who, then the words, wrapped under the words.
          ...liveAnswer.answer.moments.flatMap((moment) => {
            const lead = `${formatTuiClock(moment.start)}  ${moment.speaker ? `${speakerDisplayName(moment.speakerId, moment.speaker)}: ` : ''}`;
            const room = Math.max(8, sheetColumns - Bun.stringWidth(lead));
            return wrapWords(moment.text.replace(/\s+/gu, ' ').trim(), room).map((text, index) =>
              ({ dim: true, raw: true, text: `${index ? ' '.repeat(Bun.stringWidth(lead)) : lead}${text}` }));
          })] : [])]
      : [{ text: '◐ Reading the call so far…', dim: true }]),
  ], sheetColumns) : [];
  const draftLines = draft ? (() => {
    if (draft.error) return sheetLines([{ text: draft.error, color: 'red' }], sheetColumns);
    if (!draft.result) return sheetLines([{ text: draft.kind === 'email' ? '◐ Writing the email…' : '◐ Writing the message…', dim: true }], sheetColumns);
    const result = draft.result;
    // Who it is for, dim, as a mail app shows it above the subject: with their addresses where the row has room.
    const addressed = `To: ${result.people.map((person) => person.email ? `${person.name} <${person.email}>` : person.name).join(', ')}`;
    const to = Bun.stringWidth(addressed) <= sheetColumns ? addressed : `To: ${result.names.join(', ')}`;
    // Where each paragraph came from, as the notes say it: zero-padded times in one column against the right edge,
    // one to a row, so a paragraph that cites several lists them down the column.
    const times = result.paragraphs.map((paragraph) => [...new Set(paragraph.evidenceSegmentIds
      .flatMap((id) => result.moments[id] === undefined ? [] : [result.moments[id]!]).sort((a, b) => a - b).map(formatTuiClock))]);
    const clockWidth = Math.max(0, ...times.flat().map((time) => time.length));
    const shown = draft.sources && clockWidth;
    const room = Math.max(8, sheetColumns - (shown ? clockWidth + 2 : 0));
    // A bullet wraps under its own words, past its "- ", as the notes' bullets do.
    const timed = (paragraph: FollowUpDraft['paragraphs'][number], index: number): SheetLine[] => {
      const bullet = paragraph.kind === 'bullet';
      const rows = wrapWords(paragraph.text, bullet ? Math.max(6, room - 2) : room)
        .map((words, row) => bullet ? `${row ? '  ' : '- '}${words}` : words);
      return Array.from({ length: Math.max(rows.length, shown ? times[index]!.length : 0) }, (_, row) => {
        const words = rows[row] ?? '', time = shown ? times[index]![row] : undefined;
        return { raw: true, text: time ? `${words}${' '.repeat(Math.max(0, room - Bun.stringWidth(words)))}  ${DIM(time.padStart(clockWidth))}` : words };
      });
    };
    return sheetLines([
      ...(result.kind === 'email' && result.names.length ? [{ text: to, dim: true }] : []),
      ...(result.subject ? [{ text: `Subject: ${result.subject}`, bold: true }, '' as const] : []),
      // Paragraphs a blank row apart; the bullets of a list, a row each.
      ...result.paragraphs.flatMap((paragraph, index) => [...(index && !continuesList(result.paragraphs, index) ? ['' as const] : []),
        ...timed(paragraph, index)]),
    ], sheetColumns);
  })() : [];
  // Who owns each point a brief cites, from the past meeting's own notes: "You · Fri".
  const briefClaims = useMemo(() => new Map((briefSheet?.brief?.meetings ?? []).map((meeting): [string, MeetingClaim[]] => {
    try { const artifact = loadMeetingArtifact(libraryRoot, meeting.id); return [meeting.id, artifact?.analysis?.claims ?? artifact?.provisionalClaims ?? []]; }
    catch { return [meeting.id, []]; }
  })), [briefSheet?.brief?.key, libraryRoot]);
  // The points a brief cites, in order: every past meeting each cites and when in it, as the saved brief
  // lists them. Enter opens the newest, which supersedes the rest, and its owner is read there.
  const briefPoints = (briefSheet?.brief?.sections ?? []).flatMap((section) => section.items.map((item) => ({ section, item })))
    .map(({ section, item }) => {
      const brief = briefSheet!.brief!;
      const cite = (source: BriefSource) => {
        const meeting = brief.meetings.find((candidate) => candidate.id === source.meetingId);
        const times = source.evidenceSegmentIds.flatMap((id) => meeting?.moments[id] === undefined ? [] : [meeting.moments[id]!]).sort((a, b) => a - b);
        return { meeting, at: times[0] };
      };
      const newest = newestSource(brief, item);
      return { ...newest ? cite(newest) : { meeting: undefined, at: undefined }, cites: item.sources.map(cite),
        owner: briefPointOwner(brief, section.heading, item, (id) => briefClaims.get(id) ?? []) };
    });
  const briefLines = briefSheet ? (() => {
    const brief = briefSheet.brief;
    if (!brief) return sheetLines([briefSheet.error ? { text: briefSheet.error, color: 'red' } : { text: `◐ ${briefSheet.status ?? 'Writing the brief…'}`, dim: true }], sheetColumns);
    const now = new Date(statusNow);
    // One past meeting is named once, under the title; each point then needs only its time. From several,
    // each point says which day, too. Who owns it sits against the right edge, as in the notes.
    const single = brief.meetings.length === 1 ? brief.meetings[0] : undefined;
    const from = single ? `${single.title}, ${listWhen(single.startedAt, now)}` : `${brief.meetings.length} past meetings`;
    let point = 0;
    return sheetLines([
      { text: `${upcomingWhen(brief.upcoming.startsAt, now)} · from ${from}`, dim: true },
      '', { text: brief.summary },
      ...brief.sections.flatMap((section) => {
        const first = point;
        point += section.items.length;
        const bullets = section.items.map((item, index) => {
          const { cites, owner } = briefPoints[first + index]!;
          const when = cites.flatMap(({ meeting, at }) => meeting
            ? [[...(single ? [] : [listWhen(meeting.startedAt, now)]), ...(at === undefined ? [] : [formatTuiClock(at)])].join(' ')] : [])
            .filter(Boolean).join(CITED_TOO);
          return owner || when ? `- ${item.text}${META}${owner ?? ''}${META}${when}` : `- ${item.text}`;
        });
        let index = first - 1;
        return ['' as const, { text: section.heading, bold: true, color: 'cyan' as const },
          ...(section.items.length ? wrappedMeetingRows(bullets, sheetColumns).map((text) => {
            if (text.startsWith('- ')) index += 1;
            const chosen = index === (briefSheet.point ?? 0);
            return { text: chosen && text.startsWith('- ') ? `› ${text.slice(2)}` : text, raw: true, point: index, ...(chosen ? { inverse: true } : {}) };
          }) : [{ text: '- Nothing came up.', dim: true }])];
      }),
    ], sheetColumns);
  })() : [];
  const scrolling = liveAnswer ? { lines: liveLines, scroll: liveAnswer.scroll, set: (scroll: number) => setLiveAnswer((current) => current && { ...current, scroll }) }
    : draft ? { lines: draftLines, scroll: draft.scroll, set: (scroll: number) => setDraft((current) => current && { ...current, scroll }) }
    : briefSheet ? { lines: briefLines, scroll: briefSheet.scroll, set: (scroll: number) => setBriefSheet((current) => current && { ...current, scroll }) }
    : undefined;
  const sheetScrolls = Boolean(scrolling && scrolling.lines.length > sheetRowCount);

  useEffect(() => {
    if (!mouseEnabled || !stdin.isTTY || !stdout.isTTY) return;
    stdout.write('\x1b[?1000h\x1b[?1006h');
    const restore = () => { stdout.write('\x1b[?1006l\x1b[?1000l'); };
    process.once('exit', restore);
    return () => { process.removeListener('exit', restore); restore(); };
  }, [mouseEnabled, stdin, stdout]);

  useInput((input, key) => {
    lastInputAt.current = Date.now();
    const mouse = mouseDecoder.current.read(input);
    if (mouse.consumed) {
      if (mouseEnabled && mouse.events.length) {
        const inHistory = historyOpen && (drawerOnly || mouse.events[0]!.column <= layout.sidebarWidth + 2);
        const delta = mouse.events.reduce((sum, event) => sum + event.delta, 0);
        if (inHistory) {
          const next = moveSelection(selectionIndex, delta, navigationItems.length);
          setSelectionIndex(next);
          showNavigationItem(navigationItems[next]);
        } else scrollTranscriptBy(delta);
      }
      return;
    }
    setError(null);
    setNotice(null);
    setJumpTo(null);
    // Any key means someone is looking; "What did I miss?" covers the time since the one before.
    const lookedAtUnixMs = lastLookedAt.current;
    lastLookedAt.current = Date.now();
    if (chatInputState) {
      if (key.escape) {
        setChatInputState(null);
        return;
      }
      if (key.return) {
        const question = chatInputState.input.trim();
        setChatInputState(null);
        // During a call, Enter with nothing typed asks what you missed.
        if (chatInputState.live) askLive(question, chatInputState.live.lookedAtUnixMs);
        else if (question) submitMeetingQuestion(question);
        return;
      }
      if (key.backspace || key.delete) {
        setChatInputState((current) => current
          ? { ...current, input: current.input.slice(0, -1) }
          : null);
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setChatInputState((current) => current ? { ...current, input: current.input + input } : null);
      }
      return;
    }

    if (noteInput) {
      if (key.escape) { setNoteInput(null); return; }
      if (key.return) {
        setNoteInput(null);
        if (noteInput.input.trim()) saveNote(noteInput);
        return;
      }
      if (key.backspace || key.delete) { setNoteInput((current) => current && { ...current, input: current.input.slice(0, -1) }); return; }
      if (input && !key.ctrl && !key.meta) setNoteInput((current) => current && { ...current, input: current.input + input });
      return;
    }

    if (draftPrompt) {
      if (key.escape) { setDraftPrompt(null); return; }
      if (!draftPrompt.kind) {
        if (input === 'e' || input === 's') setDraftPrompt({ kind: input === 'e' ? 'email' : 'slack', input: '' });
        return;
      }
      if (key.return) { setDraftPrompt(null); writeDraft(draftPrompt.kind, draftPrompt.input); return; }
      if (key.backspace || key.delete) { setDraftPrompt((current) => current && { ...current, input: current.input.slice(0, -1) }); return; }
      if (input && !key.ctrl && !key.meta) setDraftPrompt((current) => current && { ...current, input: current.input + input });
      return;
    }

    // The answer, the follow-up and the brief: Esc goes back, and stops one still being written.
    if (scrolling) {
      if (key.escape) {
        liveAnswer?.abort.abort(); draft?.abort.abort(); briefSheet?.abort?.abort();
        setLiveAnswer(null); setDraft(null); setBriefSheet(null);
        return;
      }
      const most = Math.max(0, scrolling.lines.length - sheetRowCount);
      // In a brief, ↑↓ choose a point, and the view follows it; Page Up and Down scroll.
      const choose = key.upArrow || input === 'k' ? -1 : key.downArrow || input === 'j' ? 1 : 0;
      if (briefSheet?.brief && briefPoints.length && choose) {
        const point = Math.min(briefPoints.length - 1, Math.max(0, (briefSheet.point ?? 0) + choose));
        const rows = briefLines.flatMap((line, index) => line.point === point ? [index] : []);
        const top = Math.min(briefSheet.scroll, rows[0] ?? 0);
        const scroll = Math.min(most, Math.max(top, (rows.at(-1) ?? 0) - sheetRowCount + 1));
        setBriefSheet((current) => current && { ...current, point, scroll: point === 0 ? 0 : scroll });
        return;
      }
      const step = choose || (key.pageUp ? -sheetRowCount : key.pageDown ? sheetRowCount : 0);
      if (step) { scrolling.set(Math.min(most, Math.max(0, scrolling.scroll + step))); return; }
      // + keeps the answer as one of your notes, timed now, as a note typed now would be.
      if (liveAnswer?.answer && !liveAnswer.saved && input === '+') {
        if (saveNote({ input: liveAnswer.answer.answer.slice(0, 2_000), typedAtUnixMs: Date.now() })) setLiveAnswer((current) => current && { ...current, saved: true });
        return;
      }
      if (draft?.result && input === 'c') {
        const copied = spawnSync('pbcopy', [], { input: draftText(draft.result), encoding: 'utf8' });
        if (copied.error || copied.status !== 0) setError('Copy failed');
        else setNotice('Copied. Nothing was sent.');
      } else if (draft?.result?.kind === 'email' && input === 'o') {
        const opened = spawnSync('/usr/bin/open', [mailtoUrl(draft.result)], { stdio: 'ignore' });
        if (opened.error || opened.status !== 0) setError('Could not open the mail app. Press c to copy the email instead.');
        else setNotice('Opened in Mail as a draft. Nothing was sent.');
      } else if (draft?.result && input === 't') {
        setDraft((current) => current && { ...current, sources: !current.sources });
      } else if (draft && (draft.result || draft.error) && input === 'g') {
        // Write it again: "Anything to add?" comes back with what was typed last time, over the email it rewrites.
        setDraftPrompt({ kind: draft.kind, input: draft.ask });
      } else if (draft?.error && key.return) {
        writeDraft(draft.kind, draft.ask);
      } else if (briefSheet?.retry && key.return) {
        openBrief(briefSheet.meeting);
      } else if (briefSheet?.brief && input === 'o') {
        try { openTextFile(briefSheet.brief.path); } catch (cause) { setError(failureText(cause)); }
      } else if (briefSheet?.brief && input === 'c') {
        // The brief as its file has it, without the lines at the top that are for agents.
        let text: string;
        try { text = readFileSync(briefSheet.brief.path, 'utf8').replace(/^---[\s\S]*?---\n/u, '').trim(); }
        catch (cause) { setError(failureText(cause)); return; }
        const copied = spawnSync('pbcopy', [], { input: text, encoding: 'utf8' });
        if (copied.error || copied.status !== 0) setError('Copy failed'); else setNotice('Copied.');
      } else if (briefSheet?.brief && key.return) {
        // Where the chosen point was said: that past meeting's transcript, at that moment.
        const { meeting, at } = briefPoints[briefSheet.point ?? 0] ?? {};
        const entry = meeting && libraryEntries.find((candidate) => candidate.id === meeting.id);
        if (!entry) { setCaution('That meeting is no longer in your library.'); return; }
        // Esc comes back to this point of the brief, over the screen it was opened from.
        setFromBrief({ id: entry.id, ...(at === undefined ? {} : { at }), sheet: briefSheet, comingUpRow,
          under: { view, ...(view === 'record' && selectedRecord ? { recordId: selectedRecord.id } : {}), meetingView, scroll: transcriptScroll, historyOpen } });
        setBriefSheet(null); setComingUpRow(null); setHistoryOpen(false);
        openRecord(entry);
        setMeetingView('transcript');
        setFollowLiveTranscript(false);
        if (at !== undefined) setJumpTo({ id: entry.id, at });
      }
      return;
    }

    // Coming up: Enter reads a meeting's brief or makes it; Esc, or b again, goes back.
    if (comingUpRow !== null) {
      if (key.escape || input === 'b') { setComingUpRow(null); return; }
      if (key.upArrow || input === 'k') setComingUpRow(moveSelection(comingUpRow, -1, comingUp.length));
      else if (key.downArrow || input === 'j') setComingUpRow(moveSelection(comingUpRow, 1, comingUp.length));
      else if (key.return && comingUp[comingUpRow]) openBrief(comingUp[comingUpRow]!);
      return;
    }

    if (renameState) {
      if (key.escape) {
        setRenameState(null);
        return;
      }
      if (key.return) {
        if (renameState.input.trim()) {
          renameSpeaker(renameState.speakerId, renameState.input, `${renameState.label} is now ${renameState.input.trim()}.`);
        }
        setRenameState(null);
        return;
      }
      if (key.backspace || key.delete) {
        setRenameState((current) => current ? { ...current, input: current.input.slice(0, -1) } : null);
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setRenameState((current) => current ? { ...current, input: current.input + input } : null);
      }
      return;
    }

    if (speakerPickerOpen) {
      if (key.escape || input === 'r') { setSpeakerPickerOpen(false); return; }
      const speakers = currentRecord?.speakers ?? [];
      const chosen = speakers[speakerSelection];
      const suggestion = chosen && nameSuggestion(chosen);
      if (key.upArrow) setSpeakerSelection((index) => moveSelection(index, -1, speakers.length));
      else if (key.downArrow) setSpeakerSelection((index) => moveSelection(index, 1, speakers.length));
      // A name Seashell suggested from a known voice: keep it, which also teaches the voice, or say it is not them.
      else if (input === 'y' && chosen?.suggestion) renameSpeaker(chosen.id, chosen.label, `Kept ${chosen.label}.`);
      else if (input === 'n' && chosen?.suggestion) renameSpeaker(chosen.id, chosen.suggestion.previous,
        `${chosen.label} is ${speakerDisplayName(chosen.id, chosen.suggestion.previous)} again.`);
      // A name from Who's who: y names them with it, n leaves them unnamed and stops suggesting it.
      else if (input === 'y' && chosen && suggestion) renameSpeaker(chosen.id, suggestion.name,
        `${speakerDisplayName(chosen.id, chosen.label)} is now ${suggestion.name}.`);
      else if (input === 'n' && chosen && suggestion) {
        setDeclinedNames((current) => new Set([...current, declinedKey(chosen.id, suggestion.name)]));
        setNotice(`Left ${speakerDisplayName(chosen.id, chosen.label)} unnamed.`);
      }
      // Someone on the invite, by their number: named in one key, which also teaches the voice.
      else if (/^[1-9]$/u.test(input) && chosen && chosen.id !== YOUR_SPEAKER_ID && inviteNames[Number(input) - 1]) {
        const name = inviteNames[Number(input) - 1]!;
        renameSpeaker(chosen.id, name, `${speakerDisplayName(chosen.id, chosen.label)} is now ${name}.`);
      }
      else if (key.return) {
        const speaker = speakers[speakerSelection];
        setSpeakerPickerOpen(false);
        if (speaker) setRenameState({ speakerId: speaker.id, input: '', label: speakerDisplayName(speaker.id, speaker.label) });
      }
      return;
    }

    if (searchMode) {
      if (key.escape) {
        setSearchMode(false);
        setSearchQuery('');
        setSearchHit(null);
        return;
      }
      if (key.return) {
        setSearchMode(false);
        const first = navigationItems.findIndex((item) => item.kind === 'record');
        if (first >= 0) {
          setSelectionIndex(first);
          showNavigationItem(navigationItems[first]);
        }
        return;
      }
      if (key.backspace || key.delete) {
        setSearchQuery((query) => query.slice(0, -1));
        return;
      }
      if (input && !key.ctrl && !key.meta) setSearchQuery((query) => query + input);
      return;
    }

    if (exportMode) {
      if (key.escape) {
        setExportMode(false);
        return;
      }
      const formats: Record<string, TranscriptFormat> = {
        s: 'srt',
        v: 'vtt',
        t: 'text',
        j: 'json',
      };
      const format = formats[input.toLowerCase()];
      if (format) performExport(format);
      return;
    }

    if (confirmStop) {
      setConfirmStop(null);
      if (input.toLowerCase() !== 'y') return;
      if (confirmStop.own) { setListeningPaused(true); return; }
      try {
        // Named for the recording asked about, so a stop read late can never end a later one.
        writeMeetingCommand('stop', undefined, Date.now(), confirmStop.sessionId ? { sessionId: confirmStop.sessionId } : {});
        setNotice('Stopping. The transcript and notes are written next.');
      } catch (cause) { setError(`Could not stop recording: ${cause instanceof Error ? cause.message : String(cause)}`); }
      return;
    }

    if (confirmRewrite) {
      setConfirmRewrite(false);
      if (input.toLowerCase() === 'y') runCurrentMeetingEnrichment(view === 'live');
      return;
    }

    if (confirmTrashId) {
      if (input.toLowerCase() === 'y') {
        try {
          trashTranscriptRecord(libraryRoot, confirmTrashId);
          setSelectedRecord(null);
          setSelectedMeeting(null);
          setView('live');
          setSelectionIndex(0);
          refreshLibrary();
          setNotice(`Moved "${selectedRecord?.title ?? 'the meeting'}" to the Trash folder.`);
        } catch (trashError) {
          setError(trashError instanceof Error ? trashError.message : String(trashError));
        }
        setConfirmTrashId(null);
      } else if (input.toLowerCase() === 'n' || key.escape) {
        setConfirmTrashId(null);
      }
      return;
    }

    if (notesSetup) {
      if (notesSetup.editing !== undefined) {
        if (key.escape) { setNotesSetup({ ...notesSetup, editing: undefined }); return; }
        if (key.return) {
          const note = notesSetup.editing.trim();
          saveMeetingAi((ai) => { if (note) ai.note = note; else delete ai.note; });
          setNotesSetup({ ...notesSetup, editing: undefined });
          return;
        }
        if (key.backspace || key.delete) { setNotesSetup({ ...notesSetup, editing: notesSetup.editing.slice(0, -1) }); return; }
        if (input && !key.ctrl && !key.meta) setNotesSetup({ ...notesSetup, editing: notesSetup.editing + input });
        return;
      }
      if (key.escape) {
        setNotesSetup(null);
        const changed = JSON.stringify(currentMeeting?.ai ?? {}) !== notesSetup.opened;
        if (changed && currentMeeting && !currentMeeting.ai?.off) {
          setNotice(`Saved for this meeting. Press g to ${currentMeeting.analysis ? 'rewrite' : 'write'} the notes with them.`);
        }
        return;
      }
      // Enter writes the notes with these choices; on the note, it edits the note.
      if (key.return && notesSetup.row !== 1) {
        if (!currentMeeting || currentMeeting.ai?.off) return;
        setNotesSetup(null);
        if (currentMeeting.analysis?.final) setConfirmRewrite(true);
        else runCurrentMeetingEnrichment(view === 'live');
        return;
      }
      if (key.upArrow) { setNotesSetup({ ...notesSetup, row: Math.max(0, notesSetup.row - 1) as 0 | 1 | 2 }); return; }
      if (key.downArrow) { setNotesSetup({ ...notesSetup, row: Math.min(2, notesSetup.row + 1) as 0 | 1 | 2 }); return; }
      if (notesSetup.row === 0 && (key.leftArrow || key.rightArrow)) {
        const current = currentMeeting?.ai?.template ?? 'auto';
        const index = Math.max(0, notesSetup.options.indexOf(current));
        const step = key.rightArrow ? 1 : -1;
        const chosen = notesSetup.options[(index + step + notesSetup.options.length) % notesSetup.options.length]!;
        saveMeetingAi((ai) => { if (chosen === 'auto') delete ai.template; else ai.template = chosen; });
        return;
      }
      if (notesSetup.row === 1 && key.return) {
        setNotesSetup({ ...notesSetup, editing: currentMeeting?.ai?.note ?? '' });
        return;
      }
      if (notesSetup.row === 2 && (key.leftArrow || key.rightArrow || input === ' ')) {
        saveMeetingAi((ai) => { if (ai.off) delete ai.off; else ai.off = true; });
        return;
      }
      return;
    }

    if (audioHelpOpen) {
      if (input === 'i' || key.escape) { setAudioHelpOpen(false); return; }
      // With access allowed, hearing it is the test: Enter listens to the microphone on its own.
      if (key.return && micHelpTests) { setAudioHelpOpen(false); openGuide(false, 'microphone'); return; }
      // The same keys as the guided setup: o for Sound settings, p for Privacy.
      if (input === 'o' || input === 'p') {
        const target = input === 'o' ? 'x-apple.systempreferences:com.apple.preference.sound?input'
          : 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone';
        const opened = spawnSync('/usr/bin/open', [target], { stdio: 'ignore' });
        if (opened.error || opened.status !== 0) setError('Open System Settings, then Sound → Input or Privacy & Security → Microphone.');
      }
      return;
    }

    if (helpMode) {
      if (input === '?' || key.escape) {
        setHelpMode(false);
      } else if (input === 'q') {
        gracefulExit();
      }
      return;
    }

    if (input.length > 1) {
      const path = cleanDroppedPath(input);
      if (path) importMedia(path, false);
      return;
    }

    if (input === '?') {
      setHelpMode(true);
      return;
    }
    // Esc goes back one level and never leaves the app; only Q does.
    if (key.escape) {
      // Opened from a brief, it goes back there, as the key bar says; with the meetings open over it, it closes them first.
      if (fromBrief && !searchQuery) { if (historyOpen) setHistoryOpen(false); else backToBrief(fromBrief); return; }
      if (searchQuery) { setSearchQuery(''); setSearchHit(null); }
      else if (!historyOpen) toggleHistory();
      else if (layout.compact && view === 'record') setHistoryOpen(false);
      return;
    }
    if (input === 'q') {
      gracefulExit();
      return;
    }
    // Space records by hand, or stops what is recording, from any screen, and V records with video: the title line's
    // right end says which. The background recorder takes them while this window works on something else.
    if (input === ' ' && (watchOwnership === 'external' || !processing)) { recordByHand(); return; }
    if (input === 'V') { recordWithVideo(); return; }
    if (processing) return;
    if (input === 'i') { setAudioHelpOpen(true); return; }
    // "Mic not allowed" during a call: Enter leads the key bar, and asks for it.
    if (key.return && shownSlot.current?.fix === ALLOW_MIC) { askForMicrophone(); return; }
    // + notes the moment during a call, or the line in view in a finished meeting's transcript.
    if (input === '+' && noteTarget) {
      const line = meetingView === 'transcript' ? timedRows[visibleTranscriptScroll]?.start : undefined;
      setNoteInput(recordingInView ? { input: '', typedAtUnixMs: Date.now() } : { input: '', ...(line === undefined ? {} : { at: line }) });
      return;
    }
    // During a call, a asks over what has been said so far; Enter alone asks what you missed.
    if (input === 'a' && recordingInView) {
      if (currentMeeting?.ai?.off) { setCaution('AI is off for this meeting.'); return; }
      if (!configuredMeetingRoutes.chat) { setAiSetupIntent(null); setAiSetupOpen(true); return; }
      setChatInputState({ input: '', live: { lookedAtUnixMs } });
      return;
    }
    // b lists the meetings coming up, on the first one with a brief to read or make.
    if (input === 'b' && briefable && !recordingInView) { setComingUpRow(Math.max(0, comingUp.findIndex(canBrief))); return; }
    // A noticed call is a question like any other: y records it, n ignores it.
    const answer = input.toLowerCase();
    if (watchOwnership === 'external' && (answer === 'y' || answer === 'n') && backgroundWatch?.phase === 'awaiting-consent'
        && backgroundApproval !== backgroundWatch.consentId) {
      const current = readBackgroundWatchStatus(libraryRoot);
      if (current?.phase !== 'awaiting-consent' || !current.consentId || current.consentId !== backgroundWatch.consentId) {
        refreshLibrary(); setCaution('The meeting request changed. Check its current status before recording.'); return;
      }
      try {
        writeMeetingConsent(answer === 'y' ? 'approve' : 'decline', undefined, Date.now(), current.consentId);
        setBackgroundApproval(current.consentId);
        setNotice(answer === 'y' ? 'Start requested. Waiting for the recorder to confirm.' : 'Ignore requested.');
      } catch (cause) { setError(`Could not send the meeting decision: ${cause instanceof Error ? cause.message : String(cause)}`); }
      return;
    }
    if (automaticCandidate && (answer === 'y' || answer === 'n')) {
      if (answer === 'y') {
        const approved = meetingAutomationController.current.approve();
        setAutomationPhase(meetingAutomationController.current.state.phase);
        setAutomaticCandidate(null);
        if (approved) {
          void beginAutomaticMeeting(approved).catch((automationError: unknown) => {
            setError(automationError instanceof Error ? automationError.message : String(automationError));
          });
        }
      } else {
        meetingAutomationController.current.decline();
        setAutomationPhase(meetingAutomationController.current.state.phase);
        setAutomaticCandidate(null);
        setNotice(`Ignored ${automaticCandidate.appName} for this detection window.`);
      }
      return;
    }
    if (currentRecordBusy && ['r', 'd', 'g', 'a', 'e', 'm', 'u'].includes(input)) {
      setCaution('Review and edit this when it finishes.');
      return;
    }
    // Speaker setup and AI are rows in Settings, so they have no keys of their own here.
    if (input === ',') {
      const fixing = shownSlot.current;
      setSettingsFocus(fixing?.fix?.[0] === ',' ? fixing.focus : notesUnread && meetingView === 'notes' ? 'ai-notes' : undefined);
      setSettingsOpen(true);
      return;
    }
    if (key.tab || input === '\t' || input === 'h') {
      toggleHistory();
      return;
    }
    if (input === '/') {
      setSearchMode(true);
      setHistoryOpen(true);
      return;
    }
    if (input === 'l') {
      if (activeBackgroundEntry) {
        openRecord(activeBackgroundEntry);
        setHistoryOpen(false);
        setFollowLiveTranscript(true);
        return;
      }
      if (watchOwnership === 'external') {
        setFollowLiveTranscript(true);
        return;
      }
      setView('live');
      setMeetingView('transcript');
      setFollowLiveTranscript(true);
      setHistoryOpen(false);
      setSelectionIndex(0);
      setTranscriptScroll(0);
      return;
    }
    if (input === 'f' || input === 'F') {
      pickMedia(input === 'F');
      return;
    }
    if (input === 'm') {
      if (currentRecord?.transcript.length) markCurrentAsMeeting(view === 'live' ? calendarSuggestion ?? undefined : undefined);
      return;
    }
    // n only ever moves to the next match.
    if (input === 'n' && searchHit !== null && matchRows.length && meetingView === 'transcript') {
      setSearchHit((hit) => ((hit ?? 0) + 1) % matchRows.length);
      return;
    }
    // g opens the notes setup, where Enter writes the notes; with AI off it opens on the switch.
    if (input === 'g' && currentMeeting) {
      let names: string[] = [];
      try { names = loadMeetingTemplates(libraryRoot).map((template) => template.name); } catch {}
      setNotesSetup({ row: currentMeeting.ai?.off ? 2 : 0, options: ['auto', ...names, NO_TEMPLATE], opened: JSON.stringify(currentMeeting.ai ?? {}) });
      return;
    }
    if (input === 'a' && currentMeeting) {
      if (currentMeeting.ai?.off) {
        setCaution('AI is off for this meeting. Press g to turn it on.');
        return;
      }
      if (!configuredMeetingRoutes.chat) {
        setAiSetupIntent('chat');
        setAiSetupOpen(true);
      } else {
        setMeetingView('chat');
        setChatInputState({ input: '' });
      }
      return;
    }
    // u writes a follow-up from a finished meeting: an email or a Slack message, sent by no one but you.
    if (input === 'u' && currentMeeting && currentRecord?.transcript.length) {
      if (currentMeeting.ai?.off) { setCaution('AI is off for this meeting. Press g to turn it on.'); return; }
      if (!configuredMeetingRoutes.chat) { setAiSetupIntent(null); setAiSetupOpen(true); return; }
      setDraftPrompt({ input: '' });
      return;
    }
    if (currentMeeting && input >= '1' && input <= '3') {
      showTab(MEETING_TABS[Number(input) - 1]!);
      return;
    }
    // ←→ step through the tabs wherever they show, stopping at either end; sheets and typing keep their own arrows.
    if (currentMeeting && !drawerOnly && (key.leftArrow || key.rightArrow)) {
      const next = MEETING_TABS[MEETING_TABS.indexOf(meetingView) + (key.rightArrow ? 1 : -1)];
      if (next) showTab(next);
      return;
    }
    if (input === 't') {
      setShowTimestamps((visible) => !visible);
      return;
    }
    if (input === 's') {
      setShowSpeakers((visible) => !visible);
      return;
    }
    if (input === 'c') {
      copyCurrentView();
      return;
    }
    if (input === 'o') {
      openCurrentFolder();
      return;
    }
    if (input === 'w' && videoAvailable) {
      watchVideo();
      return;
    }
    if (input === 'e' && currentRecord?.transcript.length) {
      setExportMode(true);
      return;
    }
    if (input === 'r' && currentRecord?.speakers.length) {
      // Start on the first name still to check: a suggestion, or a person without a real name.
      setSpeakerSelection(Math.max(0, currentRecord.speakers.findIndex((speaker) => speaker.suggestion || /^Remote speaker \d/u.test(speaker.label))));
      setSpeakerPickerOpen(true);
      return;
    }
    if (input === 'd' && view === 'record' && selectedRecord) {
      setConfirmTrashId(selectedRecord.id);
      return;
    }
    if ((key.delete || key.backspace) && view === 'live') {
      resetLiveSession();
      return;
    }
    // Until recording works, Enter at home asks for the microphone if that is missing, then starts
    // the guided setup; Space still records by hand.
    if (key.return && view === 'live' && !historyOpen && pausedRef.current && !currentMeeting && attentionShown.current.length) {
      if (attentionShown.current.some(needsMicrophone)) askForMicrophone(); else openGuide(false);
      return;
    }
    // In a window that records by itself, Enter on its live words does what Space does.
    if (key.return && view === 'live' && !historyOpen && watchOwnership !== 'external') {
      recordByHand();
      return;
    }

    if (key.upArrow || input === 'k') {
      if (historyOpen) {
        const next = moveSelection(selectionIndex, -1, navigationItems.length);
        setSelectionIndex(next);
        showNavigationItem(navigationItems[next]);
      } else {
        scrollTranscriptBy(-1);
      }
      return;
    }
    if (key.downArrow || input === 'j') {
      if (historyOpen) {
        const next = moveSelection(selectionIndex, 1, navigationItems.length);
        setSelectionIndex(next);
        showNavigationItem(navigationItems[next]);
      } else {
        scrollTranscriptBy(1);
      }
      return;
    }
    if (key.pageUp) {
      if (historyOpen) {
        const next = moveSelection(
          selectionIndex,
          -listCapacity,
          navigationItems.length,
        );
        setSelectionIndex(next);
        showNavigationItem(navigationItems[next]);
        return;
      }
      scrollTranscriptBy(-scrollVisibleRows);
      return;
    }
    if (key.pageDown) {
      if (historyOpen) {
        const next = moveSelection(
          selectionIndex,
          listCapacity,
          navigationItems.length,
        );
        setSelectionIndex(next);
        showNavigationItem(navigationItems[next]);
        return;
      }
      scrollTranscriptBy(scrollVisibleRows);
      return;
    }
    if (key.return && historyOpen) {
      showNavigationItem(navigationItems[selectionIndex]);
      setHistoryOpen(false);
      if (searchQuery.trim()) {
        setMeetingView('transcript');
        setSearchHit(0);
      }
    }
  }, { isActive: !aiSetupOpen && !speakerSetupOpen && !settingsOpen && !guideOpen });

  // A newer Seashell is installed, or the window holds far too much memory: once it is idle (src/window-update.ts says
  // what that is), it leaves its place for the launcher and steps aside, and Seashell opens there again, newer or afresh.
  useEffect(() => {
    if ((!newer && heavy === undefined) || exitInProgress.current) return;
    const idle = idleForUpdate({
      recording: (!paused && !listenerDisabled) || captureSessionStore.current !== null,
      typing: Boolean(chatInputState || noteInput || draftPrompt || renameState || searchMode),
      open: Boolean(helpMode || audioHelpOpen || notesSetup || speakerPickerOpen || liveAnswer || draft || briefSheet || comingUpRow !== null
        || exportMode || confirmTrashId || confirmRewrite || confirmStop || settingsOpen || guideOpen || speakerSetupOpen || aiSetupOpen
        || automaticCandidate || (watchOwnership === 'external' && backgroundWatch?.phase === 'awaiting-consent')),
      working: Boolean(processing || exitRequested || observerActiveRef.current || automaticTransition.current || automaticFinishRequested),
      recordingInView: Boolean(recordingInView),
      lastKeyUnixMs: lastInputAt.current,
      nowUnixMs: statusNow,
    });
    if (!idle) return;
    exitInProgress.current = true;
    isExiting.current = true;
    const place: WindowPlace = {
      ...(view === 'record' && selectedRecord ? { meetingId: selectedRecord.id, tab: meetingView } : {}),
      ...(historyOpen ? { history: true } : {}),
      ...(RUNNING_VERSION ? { from: RUNNING_VERSION } : {}),
      ...(!newer && heavy ? { memory: heavy } : {}),
    };
    // Something grew that should not have: noted, so that it is seen if it happens again.
    if (place.memory) logWindowEvent({ event: 'reopened-to-free-memory', footprintBytes: place.memory, limitBytes: MEMORY_LIMIT_BYTES,
      ...(RUNNING_VERSION ? { version: RUNNING_VERSION } : {}), openSeconds: Math.round(process.uptime()) });
    // Without its place the newer window still opens, as a new window would.
    leavePlace(place);
    process.exitCode = RELOAD_EXIT_CODE;
    exit();
  }, [newer, heavy, statusNow]);

  // A quiet footer nudge when something needed for recording meetings is broken.
  // What the guided setup just heard outweighs a silent or unconfirmed meeting from before.
  const heard = guideProgress?.heard;
  useEffect(() => {
    if (settingsOpen || guideOpen) return;
    const controller = new AbortController();
    void readFeatureStatuses({ config, libraryDir: libraryRoot, signal: controller.signal })
      .then(statuses => {
        if (controller.signal.aborted) return;
        setFeatureStatuses(statuses);
        setAttention(statuses.filter(status => !status.optional && (status.state === 'broken' ||
          (status.state === 'attention' && (status.id === 'microphone' && !heard?.microphone || status.id === 'computer-audio' && !heard?.computer)))));
        setSetupNeeded(statuses.some(status => (status.id === 'recorder' || status.id === 'microphone') && status.state !== 'ok' && Boolean(status.action)));
      })
      .catch(() => {});
    return () => controller.abort();
  }, [settingsOpen, guideOpen, libraryRoot, backgroundWatch?.phase, heard?.microphone, heard?.computer]);
  useEffect(() => {
    if (!firstRun || !setupNeeded || guideOffered.current) return;
    guideOffered.current = true;
    setGuideOpen(true);
  }, [firstRun, setupNeeded]);

  // A window started with listening off never opens a device for the guide either.
  const guideLevels = useMemo(() => props.levels ?? {
    microphone: listenerDisabled ? switchedOff('SEASHELL_DISABLE_LISTENER') : DEFAULT_LEVEL_SOURCES.microphone,
    computer: systemAudioDisabled ? switchedOff(listenerDisabled ? 'SEASHELL_DISABLE_LISTENER' : 'SEASHELL_DISABLE_SYSTEM_AUDIO')
      : DEFAULT_LEVEL_SOURCES.computer,
  }, [props.levels, listenerDisabled, systemAudioDisabled]);

  /** macOS's prompt for Seashell Microphone, or its Privacy pane once it said no. A recording
   * already running picks the microphone up by itself within seconds. */
  const askForMicrophone = () => {
    // What to do next is attention, not a confirmation: yellow until macOS answers.
    setCaution('macOS will ask about "Seashell Microphone". Choose Allow.');
    void allowMicrophone().then((status) => {
      // macOS never asks twice: once it said no, its Privacy pane opens, and the toast says what to turn on there.
      if (status.authorization === 'denied' || status.authorization === 'restricted') { setCaution(MICROPHONE_PRIVACY_OPENING); return; }
      if (status.authorization !== 'authorized') { setCaution(status.detail); return; }
      setAttention((current) => current.filter((item) => item.id !== 'microphone'));
      setNotice('Microphone allowed. Seashell records your side now.');
    }).catch((cause: unknown) => setError(`Could not ask for the microphone: ${cause instanceof Error ? cause.message : String(cause)}`));
  };
  const openGuide = (fromSettings: boolean, test?: 'microphone' | 'computer') => {
    setGuideProgress(undefined);
    setGuideTest(test);
    setGuideFromSettings(fromSettings);
    setSettingsOpen(false);
    setGuideOpen(true);
  };
  const connectMeetReader = () => {
    updateMeetingConfig({ speakerBrowser: 'auto' });
    setConfig(current => ({ ...current, meeting: { ...current.meeting, speakerBrowser: 'auto' } }));
    setMeetSpeakerStatus(undefined);
  };
  const enableCalendarTitles = () => {
    const policy = config.meeting?.calendar?.policy ?? 'ask';
    updateMeetingConfig({ calendar: { enabled: true, policy: policy === 'off' ? 'ask' : policy } });
    setConfig(current => ({ ...current, meeting: { ...current.meeting,
      calendar: { ...current.meeting?.calendar, enabled: true, policy: policy === 'off' ? 'ask' : policy } } }));
  };
  const openSpeakers = (from: 'settings' | 'guide') => {
    setSettingsOpen(false); setGuideOpen(false); setReturnTo(from); setSpeakerSetupOpen(true);
  };
  const openAI = (from: 'settings' | 'guide') => {
    setSettingsOpen(false); setGuideOpen(false); setReturnTo(from); setAiSetupIntent(null); setAiSetupOpen(true);
  };
  // Choosing an AI from Settings or the guide says so there, once, when it opens again.
  useEffect(() => { if (subNotice && (settingsOpen || guideOpen)) setSubNotice(undefined); }, [subNotice, settingsOpen, guideOpen]);
  const closeSubSettings = () => {
    if (returnTo === 'settings') setSettingsOpen(true);
    if (returnTo === 'guide') setGuideOpen(true);
    setReturnTo(undefined);
  };
  const setupActionProps = {
    libraryDir: libraryRoot,
    ...(props.setupActions ? { actions: props.setupActions } : {}),
    onConnectMeet: connectMeetReader,
    onEnableCalendar: enableCalendarTitles,
    onConfigChange: setConfig,
    ...(subNotice ? { notice: subNotice } : {}),
  };

  if (settingsOpen) return <SettingsScreen {...setupActionProps} config={config} columns={terminal.columns} rows={terminal.rows}
    {...(settingsFocus ? { focus: settingsFocus } : {})}
    onOpenSpeakers={() => openSpeakers('settings')}
    onOpenAI={() => openAI('settings')}
    onOpenGuide={() => openGuide(true)}
    onTest={(source) => openGuide(true, source)}
    onClose={() => setSettingsOpen(false)} />;

  if (guideOpen) return <Onboarding {...setupActionProps} config={config} columns={terminal.columns} rows={terminal.rows}
    progress={guideProgress} onProgress={setGuideProgress}
    levels={guideLevels}
    {...(props.openSettings ? { openSettings: props.openSettings } : {})}
    onOpenSpeakers={() => openSpeakers('guide')}
    onOpenAI={() => openAI('guide')}
    fromSettings={guideFromSettings}
    {...(guideTest ? { test: guideTest } : {})}
    onClose={() => { setGuideOpen(false); if (guideFromSettings) setSettingsOpen(true); }} />;

  const separation = featureStatuses?.find((status) => status.id === 'speaker-separation');
  if (speakerSetupOpen) return <SpeakerSettings columns={terminal.columns} rows={terminal.rows}
    modelSize={speakerModelSize(speakerEngine())}
    {...(separation ? { ready: separation.state === 'ok' } : {})}
    recording={Boolean(activeBackgroundEntry) || (!paused && !listenerDisabled)}
    browser={config.meeting?.speakerBrowser ?? 'off'}
    meetStatus={meetSpeakerStatus}
    onBrowser={(browser) => {
      updateMeetingConfig({ speakerBrowser: browser });
      setConfig(current => ({ ...current, meeting: { ...current.meeting, speakerBrowser: browser } }));
      setMeetSpeakerStatus(undefined);
    }}
    fromScreen={speakerNamesFromScreen(config)}
    onFromScreen={(on) => {
      const fromScreen = on ? 'ai' as const : 'off' as const;
      updateSpeakersConfig({ fromScreen });
      setConfig(current => ({ ...current, speakers: { ...current.speakers, fromScreen } }));
    }}
    canIdentify={view === 'record' && Boolean(selectedRecord) && !currentRecordBusy}
    onClose={() => { setSpeakerSetupOpen(false); closeSubSettings(); }}
    onIdentify={() => {
      if (view !== 'record' || !selectedRecord || currentRecordBusy) return;
      setSpeakerSetupOpen(false);
      setProcessing({ label: 'Separating speakers…' });
      setError(null);
      void identifySavedSpeakers(libraryRoot, selectedRecord.id, { onStatus: (label) => setProcessing({ label }) })
        .then((record) => {
          setSelectedRecord(record); setSelectedMeeting(null); setMeetingView('transcript');
          setTranscriptScroll(0); setSpeakerSelection(0); setHistoryOpen(false); refreshLibrary();
          setNotice('Saved a copy to review. The original and its notes are unchanged.');
        }).catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)))
        .finally(() => setProcessing(null));
    }} />;

  if (aiSetupOpen) return <AIProviderPicker current={config.meeting} recording={Boolean(activeBackgroundEntry) || (!paused && !listenerDisabled)}
    onClose={() => { setAiSetupIntent(null); setAiSetupOpen(false); closeSubSettings(); }}
    onSave={(patch) => {
      const saved = updateMeetingConfig(patch);
      // Keep capture settings and their object identities stable while changing AI routes.
      setConfig((current) => ({ ...current, meeting: { ...saved.meeting,
        calendar: current.meeting?.calendar, automation: current.meeting?.automation,
      } }));
      const names = [...new Set(Object.values(patch.routes ?? {}).flatMap((route) => route ? [providerName(route.backend)] : []))];
      const done = `Notes and chat use ${names.join(' and ')}.`;
      // Said wherever the person lands: Settings, the guide, or the meeting.
      if (returnTo) setSubNotice(done); else setNotice(done);
      setAiSetupOpen(false);
      closeSubSettings();
      setError(null);
    }} />;

  const consentPending = (watchOwnership === 'external' && backgroundWatch?.phase === 'awaiting-consent') || Boolean(automaticCandidate);
  const approvalPending = backgroundWatch?.consentId !== undefined && backgroundApproval === backgroundWatch.consentId;
  const consentTitle = automaticCandidate?.title ?? backgroundWatch?.candidate?.title;
  const reading = !historyOpen;
  const hasNotes = Boolean(currentMeeting?.analysis);
  const atHome = view === 'live' && paused && !currentMeeting;
  // Space is said at the title line's right end, on every screen; recording with video is offered where a recording can start.
  const withVideo: Hint[] = watchOwnership === 'external' && !activeBackgroundEntry ? [['V', 'record with video']] : [];
  const watch: Hint[] = videoAvailable ? [['w', 'watch video']] : [];
  const latest: Hint[] = followLiveTranscript ? [] : [['l', 'latest']];
  const nextMatch: Hint[] = searchHit !== null && matchRows.length > 1 && meetingView === 'transcript'
    ? [['n', `next match · ${(searchHit % matchRows.length) + 1} of ${matchRows.length}`]] : [];
  // During a call: what you missed, and a note at this moment. On a meeting: a note, and a follow-up.
  // With AI off for the meeting there is no one to ask, so the key is not offered, as u is not.
  const catchUp: Hint[] = recordingInView && !currentMeeting?.ai?.off ? [['a', 'catch up']] : [];
  const note: Hint[] = currentMeeting ? [['+', 'note']] : [];
  const followUp: Hint[] = currentMeeting && !currentMeeting.ai?.off ? [['u', 'follow-up']] : [];
  const brief: Hint[] = briefable && !recordingInView ? [['b', 'coming up']] : [];
  // One order everywhere: what can be done here, then moving, then Esc. The way back to
  // the meetings comes early, so a narrow window keeps it.
  const screenHints: Hint[] = atHome && attention.length ? [micToAllow ? ALLOW_MIC : ['Enter', 'guided setup'], ...withVideo, ['f', 'import']]
    : historyOpen && searchQuery.trim() ? visibleEntries.length ? [['Enter', 'read'], ['/', 'search again'], ['Esc', 'clear search'], ['↑↓', 'choose']]
      : [['/', 'search again'], ['Esc', 'clear search']]
    : historyOpen && !navigationItems.some((item) => item.kind === 'record') ? [...withVideo, ...brief, ['f', 'import'], ['/', 'search']]
    : historyOpen ? [['Enter', 'read'], ...withVideo, ...brief, ['/', 'search'], ['f', 'import'], ['↑↓', 'choose']]
    // Narrow, a note gives way before the ways back: it still works, and help lists it.
    : currentRecordBusy || showingLiveTranscript ? [
      ...catchUp, ...latest, ['h', 'meetings'], ...(recordingInView ? [['+', 'note'] as Hint] : []), ['i', 'audio help'], ['↑↓', 'scroll']]
    : !currentRecord?.transcript.length ? [...withVideo, ['h', 'meetings'], ...brief, ['f', 'import']]
    : !currentMeeting ? [...watch, ['h', 'meetings'], ...brief, ['r', 'name speakers'], ['m', 'make it a meeting'], ['c', 'copy'], ['↑↓', 'scroll']]
    : meetingView === 'notes' ? [
      // A call where your side was missing says what to do next, first.
      ...(yourSide ? [['i', 'check your mic'] as Hint] : []),
      ...(notesUnread ? [[',', 'AI settings'] as Hint] : []),
      ...(hasNotes ? [['a', 'ask'], ['h', 'meetings'], ...brief, ...watch, ...followUp, ...note, ['g', 'rewrite notes'], ['c', 'copy'], ['↑↓', 'scroll']] as Hint[]
        : [['g', 'write notes'], ['h', 'meetings'], ...brief, ...watch, ...note] as Hint[])]
    : meetingView === 'chat' ? [['a', 'ask'], ['h', 'meetings'], ...brief, ...followUp, ['c', 'copy'], ['↑↓', 'scroll']]
    : [...nextMatch, ...watch, ['h', 'meetings'], ...brief, ['r', 'name speakers'], ['a', 'ask'], ...note, ['e', 'export'], ['c', 'copy'], ['↑↓', 'scroll']];

  // Opened from a brief, the way back to it leads, so a narrow window keeps it.
  const hints: Hint[] = fromBrief && !historyOpen ? [['Esc', 'back to brief'], ...screenHints] : screenHints;
  // Today's meetings show their time, older ones their day, in one column against the right edge.
  const listRowWidth = (layout.compact ? terminal.columns - 2 : layout.sidebarWidth - 2) - 2;
  const dateColumn = Math.max(0, ...navigationItems.slice(sidebarStart, sidebarStart + listCapacity)
    .map((item) => item.kind === 'record' ? listWhen(item.entry.createdAt, new Date(statusNow)).length : 0));
  const list = (
    <Box width={layout.compact ? undefined : layout.sidebarWidth} flexGrow={layout.compact ? 1 : 0} flexShrink={0}
      flexDirection="column" overflow="hidden" paddingRight={layout.compact ? 0 : 1}
      {...(layout.compact ? {} : { borderStyle: 'single' as const, borderTop: false, borderBottom: false, borderLeft: false, borderDimColor: true })}
      aria-role="listbox" aria-label="Meetings">
      <Text bold color="cyan" wrap="truncate-end">{searchQuery.trim() ? searchHeading(visibleEntries.length, searchQuery.trim()) : 'Meetings'}</Text>
      {navigationItems.slice(sidebarStart, sidebarStart + listCapacity).map((item, windowIndex) => {
        const index = sidebarStart + windowIndex;
        const selected = selectionIndex === index;
        const label = item.kind === 'record' ? meetingEntryRow(item.entry, listRowWidth, new Date(statusNow), dateColumn,
          videoEntries.has(item.entry.id)) : item.label;
        const [title, date] = truncate(label, listRowWidth).split(VIDEO_MARK);
        const match = searchQuery.trim() && item.kind === 'record' ? item.entry.match : undefined;
        return <React.Fragment key={item.kind === 'record' ? item.entry.id : item.kind}>
          <Text inverse={selected} wrap="truncate-end" aria-role="option" aria-state={{ selected }}>{selected ? '› ' : '  '}{title}
            {date !== undefined && <><Text dimColor={!selected}>{VIDEO_MARK}</Text>{date}</>}</Text>
          {match && <Text wrap="truncate-end">{'  '}<Text dimColor>{formatTuiClock(match.start)}  </Text>
            <Highlighted text={snippetAround(match.text, searchQuery.trim(), listRowWidth - 7)} query={searchQuery} /></Text>}
        </React.Fragment>;
      })}
      {!searchQuery && libraryEntries.length === 0 && <Text dimColor>Your meetings will appear here.</Text>}
    </Box>
  );

  const readerTotal = currentMeeting && meetingView !== 'transcript' ? auxiliaryMeetingLines.length : displayRows.length;
  const readerScroll = currentMeeting && meetingView !== 'transcript' ? transcriptScroll : visibleTranscriptScroll;
  // How much is out of view, as Settings says it: what is below, or once at the end, what is above.
  // A time and speaker pinned at the top take a row of the view.
  const readerShown = readerScroll + visibleRows - (currentMeeting && meetingView !== 'transcript' || readerRows[readerScroll]?.heading === undefined ? 0 : 1);
  const readerMore = readerTotal - readerShown > 0 ? `↓ ${readerTotal - readerShown} more` : readerScroll > 0 ? `↑ ${readerScroll} more` : undefined;
  const searchHighlight = meetingView === 'transcript' ? searchQuery : '';
  const tabLabels: Array<[MeetingView, string]> = [['notes', '1 Notes'], ['transcript', '2 Transcript'], ['chat', '3 Chat']];
  // ←→ beside the tabs, dim, where the row has room for them and for what is out of view.
  const tabsWidth = tabLabels.reduce((total, [, label]) => total + Bun.stringWidth(label) + 2, 0) + tabLabels.length - 1;
  const tabArrows = tabsWidth + 5 + (readerMore ? 2 + Bun.stringWidth(readerMore) : 0) <= contentColumns;
  // Voices still unnamed after the meeting, said once over its transcript, until they are named.
  const unnamedLine = unnamedVoices.length > 0 && showSpeakers && (!currentMeeting || meetingView === 'transcript') ? (() => {
    const one = unnamedVoices.length === 1;
    const said = `${unnamedVoices.length} ${one ? 'voice' : 'voices'} unnamed · r to name ${one ? 'it' : 'them'}`;
    return oneRow(unnamedTeach ? `${said} — Seashell will know ${one ? 'it' : 'them'} next time` : said, contentColumns, said);
  })() : undefined;
  // The title says whether Seashell can record; the body says what is missing, or what happens next.
  const homeMessage = attention.length ? <>
    {attention.map((status) => <Text key={status.id} wrap="truncate-end">
      <Text color={FEATURE_STATE_COLOR[status.state]}>{FEATURE_STATE_SYMBOL[status.state]}</Text> {MENU_LABEL[status.id].padEnd(16)}<Text dimColor>{status.summary}</Text>
    </Text>)}
  </> : <>
    <Text>Join a call and recording starts by itself. Words appear here as people speak.</Text>
    <Text dimColor>Notes are written when the call ends.</Text>
    {nearest && <Box marginTop={1}><Text wrap="truncate-end">Next: {nearest.upcoming.title}, {upcomingWhen(nearest.upcoming.startsAt, new Date(statusNow), true)}
      <Text dimColor> · {briefState(nearest)}</Text></Text></Box>}
  </>;

  const reader = searchPane ? (
    <Box flexDirection="column" flexGrow={1} minWidth={0} paddingLeft={1} overflow="hidden" aria-label="Matching lines">
      <Box flexShrink={0} marginBottom={1}>
        <Text dimColor wrap="truncate-end">{searchLines.length
          ? `${searchLines.length} ${searchLines.length === 1 ? 'line mentions' : 'lines mention'} "${searchQuery.trim()}"`
          : `Its title mentions "${searchQuery.trim()}"; no line does.`}</Text>
      </Box>
      {/* Measured as the reader is, so the lines wrap to the room beside the list. */}
      <Box ref={transcriptPaneRef} flexGrow={1} flexDirection="column" overflow="hidden">
        {searchLines.flatMap((line) => line.rows).slice(0, visibleRows).map((row, index) => <Box key={index} flexShrink={0} height={1}>
          <Text wrap="truncate-end">{highlighted(row, searchQuery) || ' '}</Text>
        </Box>)}
      </Box>
    </Box>
  ) : (
    <Box flexDirection="column" flexGrow={1} minWidth={0} paddingLeft={layout.compact ? 0 : 1} overflow="hidden">
      {currentMeeting && !drawerOnly && (
        <Box flexShrink={0} marginBottom={unnamedLine ? 0 : 1} justifyContent="space-between">
          <Text>
            {tabLabels.map(([candidate, label], index) => (
              <React.Fragment key={candidate}>
                {index > 0 && <Text> </Text>}
                <Text inverse={meetingView === candidate} bold={meetingView === candidate}>{` ${label} `}</Text>
              </React.Fragment>
            ))}
            {tabArrows && <Text dimColor>  ← →</Text>}
          </Text>
          {readerMore && <Text dimColor>{readerMore}</Text>}
        </Box>
      )}
      {unnamedLine && !drawerOnly && <Box flexShrink={0} marginBottom={1}><Text dimColor wrap="truncate-end">{unnamedLine}</Text></Box>}
      <Box ref={transcriptPaneRef} flexGrow={1} minHeight={2} flexDirection="column" overflow="hidden" aria-label="Transcript reader">
        {currentMeeting && meetingView !== 'transcript' ? visibleAuxiliaryMeetingLines.map((line, index) => (
          <Box key={`${meetingView}-${index}`} flexShrink={0} height={1}>
            {line.startsWith(CAUTION) ? <Text color="yellow" wrap="truncate-end">{line.slice(CAUTION.length)}</Text>
              : line.startsWith(HEADING) ? <Text bold color="cyan" wrap="truncate-end">{line.slice(HEADING.length)}</Text>
              : line.startsWith(SUBHEADING) ? <Text bold wrap="truncate-end">{line.slice(SUBHEADING.length)}</Text>
              : <Text wrap="truncate-end">{line || ' '}</Text>}
          </Box>
        )) : visibleTranscriptRows.length === 0 ? (
          view === 'live' && paused ? homeMessage : (
            <Text dimColor>{view === 'live'
              ? transcribingCount > 0 ? 'Preparing transcript…' : 'Speak to transcribe · the first words take a moment'
              : backgroundMessage ?? 'No transcript text'}</Text>
          )
        ) : visibleTranscriptRows.map((row, index) => {
          // The line a brief's point cites is chosen as a list's row is: inverse across the reader, › on its first row.
          const cited = citedLine !== undefined && row.start === citedLine;
          const mark = !citing ? '' : cited && visibleTranscriptRows[index - 1]?.start !== citedLine ? '› ' : '  ';
          const text = highlighted(row.text, searchHighlight, currentMatch !== undefined && row.start !== timedRows[currentMatch]?.start) || ' ';
          return <Box key={index} flexShrink={0} height={1}>
            {/* The line n is on is marked in full; the other matches are only underlined. */}
            <Text wrap="truncate-end" inverse={cited}>{mark}{cited
              ? `${text}${' '.repeat(Math.max(0, contentColumns - gutter - Bun.stringWidth(stripVTControlCharacters(text))))}` : text}</Text>
          </Box>;
        })}
      </Box>
    </Box>
  );

  const notesSheet = notesSetup && currentMeeting ? (() => {
    const applied = currentMeeting.ai?.off ? undefined : (() => {
      try {
        return meetingInstructions(libraryRoot, {
          title: currentMeeting.title,
          ...(currentMeeting.calendar?.title ? { calendarTitle: currentMeeting.calendar.title } : {}),
          ...(currentMeeting.ai?.template ? { template: currentMeeting.ai.template } : {}),
        }).template?.name;
      } catch { return undefined; }
    })();
    const template = currentMeeting.ai?.template === NO_TEMPLATE ? 'None (summary and claims only)'
      : currentMeeting.ai?.template ?? `Auto · ${applied ?? 'General'} from the title`;
    const rows: Array<[string, string]> = [
      ['Template', `‹ ${template} ›`],
      ['Note', notesSetup.editing !== undefined ? `${notesSetup.editing}█` : currentMeeting.ai?.note ?? '— Enter to add, e.g. "Capture pricing"'],
      ['AI', currentMeeting.ai?.off ? '‹ Off › no notes or chat; agents are refused it' : '‹ On ›'],
    ];
    return <Sheet>
      {rows.map(([label, value], index) => (
        <Text key={label} inverse={index === notesSetup.row} wrap="truncate-end">{index === notesSetup.row ? '› ' : '  '}{label.padEnd(10)}{value}</Text>
      ))}
    </Sheet>;
  })() : null;
  const namedSpeakers = currentRecord?.speakers ?? [];
  const speakerName = (speaker: (typeof namedSpeakers)[number]) => {
    const suggestion = nameSuggestion(speaker);
    return suggestion ? `${speakerDisplayName(speaker.id, suggestion.name)} · ${suggestion.from === 'screen' ? 'from the screen' : 'suggested'}`
      : speakerDisplayName(speaker.id, speaker.label);
  };
  // Where the suggested names come from, said once under the list.
  const suggestedFrom = new Set(namedSpeakers.flatMap((speaker) => nameSuggestion(speaker)?.from ?? []));
  const suggestedWhere = ([['voice', 'voices you named before'], ['screen', "the call's video"], ['notes', "Who's who in the notes"]] as const)
    .flatMap(([from, words]) => suggestedFrom.has(from) ? [words] : []);
  const speakerColumn = Math.min(32, Math.max(18, ...namedSpeakers.map((speaker) => speakerName(speaker).length))) + 2;
  const speakerSheet = speakerPickerOpen && currentRecord ? <Sheet>
    {namedSpeakers.map((speaker, index) => {
      const said = currentRecord.transcript.find((segment) => segment.speaker === speaker.id)?.text ?? '';
      return <Text key={speaker.id} inverse={index === speakerSelection} wrap="truncate-end">
        {index === speakerSelection ? '› ' : '  '}{truncate(speakerName(speaker), speakerColumn - 1).padEnd(speakerColumn)}
        <Text dimColor={index !== speakerSelection}>“{said}”</Text>
      </Text>;
    })}
    {/* The invite's people, a number each, as one more way to name the chosen voice. */}
    {inviteNames.length > 0 && <Box marginTop={1} flexShrink={0} flexWrap="wrap" columnGap={2}>
      <Text dimColor>From the invite</Text>
      {inviteNames.map((name, index) => <Text key={name}><Text bold>{index + 1}</Text> {name}</Text>)}
    </Box>}
    {suggestedWhere.length > 0 && <Box marginTop={1}>
      <Paragraph width={sheetColumns} dimColor text={`Suggested names come from ${suggestedWhere.length > 1
        ? `${suggestedWhere.slice(0, -1).join(', ')}, and from ${suggestedWhere.at(-1)}` : suggestedWhere[0]}.`} />
    </Box>}
  </Sheet> : null;
  // Coming up: when, what, and whether its brief is ready or has nothing to read.
  const comingUpSheet = comingUpRow !== null ? (() => {
    const now = new Date(statusNow);
    const whens = comingUp.map((meeting) => upcomingWhen(meeting.upcoming.startsAt, now));
    const whenWidth = Math.max(0, ...whens.map((when) => Bun.stringWidth(when)));
    const stateWidth = Math.max(0, ...comingUp.map((meeting) => briefState(meeting, true).length));
    const titleRoom = Math.max(8, sheetColumns - 2 - whenWidth - 2 - 2 - stateWidth);
    return <Sheet>
      {comingUp.map((meeting, index) => {
        const chosen = index === comingUpRow;
        return <Text key={briefKey(meeting.upcoming)} inverse={chosen} wrap="truncate-end">
          {chosen ? '› ' : '  '}{whens[index]!.padEnd(whenWidth)}  {fitColumns(meeting.upcoming.title, titleRoom)}  <Text dimColor={!chosen}>{briefState(meeting, true).padStart(stateWidth)}</Text>
        </Text>;
      })}
    </Sheet>;
  })() : null;
  const helpSheet = helpMode ? <Sheet>
    {HELP_ROWS.map(([group, keys]) => <HelpRow key={group} group={group} keys={keys} />)}
    <Box marginTop={1} flexShrink={0} flexDirection="column">
      <Paragraph width={sheetColumns} dimColor text={FROM_YOUR_NOTES_HELP} />
      <Paragraph width={sheetColumns} dimColor text={SOURCE_REMOVED_HELP} />
    </Box>
  </Sheet> : null;

  // Questions and typed answers take the key bar's row. Their keys are never cut.
  const pickedSpeaker = speakerPickerOpen ? currentRecord?.speakers[speakerSelection] : undefined;
  const suggested = pickedSpeaker && nameSuggestion(pickedSpeaker);
  // A voice, not yours, can take a name from the invite by its number.
  const fromInvite: Hint[] = inviteNames.length && pickedSpeaker && pickedSpeaker.id !== YOUR_SPEAKER_ID
    ? [[inviteNames.length === 1 ? '1' : `1–${inviteNames.length}`, 'from the invite']] : [];
  const noteClock = noteInput?.typedAtUnixMs !== undefined && recordingInView
    ? sentenceClock((noteInput.typedAtUnixMs - recordingInView.startedAtUnixMs) / 1000)
    : noteInput?.at !== undefined ? sentenceClock(noteInput.at) : undefined;
  const prompt: Omit<React.ComponentProps<typeof Prompt>, 'columns'> | undefined = chatInputState
    ? { text: 'Ask:', input: chatInputState.input,
      hints: chatInputState.live && !chatInputState.input ? [['Enter', 'what did I miss?'], ['Esc', 'cancel']] : [['Enter', 'send'], ['Esc', 'cancel']] }
    : noteInput ? { text: noteClock ? `Note at ${noteClock}:` : 'Note:', short: 'Note:', input: noteInput.input, hints: [['Enter', 'save'], ['Esc', 'cancel']] }
    : draftPrompt && !draftPrompt.kind ? { text: 'Write a follow-up as', short: 'Follow-up:', hints: [['e', 'email'], ['s', 'Slack'], ['Esc', 'cancel']] }
    : draftPrompt ? { text: draftPrompt.kind === 'email' ? 'Email. Anything to add?' : 'Slack. Anything to add?', short: 'Add:', input: draftPrompt.input,
      hints: [['Enter', draftPrompt.input.trim() ? 'write it' : 'write it as is'], ['Esc', 'cancel']] }
    : renameState ? { text: `Name for ${renameState.label}:`, short: 'Name:', input: renameState.input, hints: [['Enter', 'save'], ['Esc', 'cancel']] }
    : searchMode ? { text: 'Search:', input: searchQuery, hints: [['Enter', 'choose'], ['Esc', 'cancel']] }
    : exportMode ? { text: 'Export', hints: [['s', 'subtitles'], ['t', 'text'], ['j', 'data'], ['Esc', 'cancel']] }
    : confirmTrashId ? { text: `Move "${selectedRecord?.title ?? 'this meeting'}" to the Trash?`, short: 'Move it to the Trash?',
      hints: [['y', 'move'], ['n', 'keep']] }
    : confirmRewrite ? { text: 'Rewrite these notes? This replaces them.', short: 'Rewrite and replace these notes?', hints: [['y', 'rewrite'], ['n', 'keep']] }
    : confirmStop ? { text: confirmStop.title ? `Stop recording "${confirmStop.title}"?` : 'Stop recording?', short: 'Stop recording?',
      hints: [['y', 'stop'], ['n', 'keep recording']] }
    : consentPending && !approvalPending && consentTitle ? { text: `Record "${consentTitle}"?`, short: 'Record this call?',
      hints: [['y', 'record'], ['n', 'ignore']] }
    : undefined;
  const write: Hint[] = currentMeeting?.ai?.off ? [] : [['Enter', hasNotes ? 'rewrite notes' : 'write notes']];
  const statusProps = showBackgroundStatus ? {
    mode: backgroundRecording ? backgroundWatch?.phase === 'recording' && backgroundWatch.sessionId === backgroundEntry?.id ? captureRecordingMode(backgroundEntry?.captureHealth) : 'unavailable' as RecordingMode
      : view === 'live' && backgroundWatch?.phase === 'awaiting-consent' ? 'awaiting-consent' as RecordingMode
      : backgroundEntry?.captureState === 'processing' ? 'processing' as RecordingMode
      : backgroundEntry?.captureState === 'ready' ? 'ready' as RecordingMode
      : backgroundEntry?.captureState === 'failed' || backgroundEntry?.captureState === 'interrupted' ? 'unavailable' as RecordingMode
      : backgroundWatch?.phase === 'watching' ? 'watching' as RecordingMode : 'unavailable' as RecordingMode,
    title: view === 'live' && backgroundWatch?.phase === 'awaiting-consent' ? backgroundWatch.candidate?.title : backgroundEntry?.title,
    health: backgroundEntry?.captureHealth,
    elapsedSeconds: backgroundEntry ? (statusNow - new Date(backgroundEntry.createdAt).getTime()) / 1000 : undefined,
    savedThroughSeconds: backgroundEntry?.audioSavedThroughMs === undefined
      ? backgroundEntry?.captureState === 'ready' ? backgroundEntry.duration : undefined
      : backgroundEntry.audioSavedThroughMs / 1000,
    draftLabel: backgroundEntry?.captureState === 'recording'
      ? backgroundEntry.draftStatus?.stage === 'paused' ? LIVE_TEXT_PAUSED
        : backgroundEntry.draftStatus?.stage === 'delayed' ? 'Live transcript delayed · final pass will retry'
        : backgroundEntry.draftStatus?.stage === 'transcribing' ? 'Live transcript updating…'
        : backgroundEntry.draftStatus?.stage === 'live' ? 'Live draft · updates as people speak'
        : 'Live transcript waiting for speech'
      : backgroundEntry?.captureState === 'processing' ? 'Final transcript in progress' : undefined,
    warning: (view === 'live' || backgroundRecording) && backgroundWatch?.warning ? backgroundWatch.warning
      : backgroundRecording && !backgroundWatch ? 'The recorder has not confirmed its status. Check seashell meeting watch status.' : undefined,
    approvalPending,
    nowUnixMs: statusNow,
  } : view === 'live' ? {
    mode: (paused ? automaticCandidate ? 'awaiting-consent' : automaticMeetingEnabled ? 'watching' : 'paused' : captureRecordingMode(liveHealth)) as RecordingMode,
    title: automaticCandidate?.title,
    health: liveHealth,
    elapsedSeconds: (statusNow - (liveSessionStartedAt.current ?? statusNow)) / 1000,
    savedThroughSeconds: Math.max(0, ...(captureSessionStore.current?.manifest.chunks.map(chunk => chunk.endMs / 1000) ?? [])),
    draftLabel: paused ? undefined : transcribingCount ? 'Live transcript updating…' : liveRecord.transcript.length ? 'Live draft' : 'Live transcript waiting for speech',
    nowUnixMs: statusNow,
  } : undefined;
  const summary = statusProps ? recordingSummary(statusProps) : undefined;
  const quietlyDone = statusProps?.mode === 'ready' && !summary?.alert && summary?.label === 'Saved · transcript ready';
  // A recording runs that this screen is not showing: the recorder's, or this window's own live one.
  const recordingElsewhere = Boolean(activeBackgroundEntry && backgroundEntry?.id !== activeBackgroundEntry.id)
    || (watchOwnership !== 'external' && !paused && !listenerDisabled && view !== 'live');
  // Home, before Seashell can record: the title says so, the body says what is missing.
  const settingUp = attention.length > 0 && view === 'live' && statusProps?.mode === 'watching';
  const recordHeading = currentRecord && view === 'record' ? { text: [currentRecord.title, meetingWhen(currentRecord.createdAt),
    ...(currentEntry?.duration ? [`${Math.max(1, Math.round(currentEntry.duration / 60))} min`] : [])].join(' · ') } : undefined;
  // The title names what is on screen; a call waiting to be recorded is asked about in the key bar,
  // and another call recording is said in the status slot.
  const heading: { text: string; color?: 'yellow'; keep?: number } = settingUp ? { text: "Can't record yet", color: 'yellow' }
    // Narrow, the meeting's title gives way before what is happening to it. What is happening keeps the
    // title's colour whatever happens: only the alert beside it says something is wrong.
    : summary && !quietlyDone ? { text: summary.headline, keep: Bun.stringWidth(summary.label) }
    // A long meeting title is cut before a warning beside it.
    : recordHeading ? { ...recordHeading, keep: 24 } : { text: '' };
  // Says the recorder is on, so a quiet screen never reads as a stopped one.
  // What comes next says the recorder is on, as "Watching for calls" does, when there is a brief to read or make.
  const nextUp = nearest ? { text: `Next: ${nearest.upcoming.title}, ${upcomingWhen(nearest.upcoming.startsAt, new Date(statusNow), true)}`,
    short: `Next: ${upcomingWhen(nearest.upcoming.startsAt, new Date(statusNow), true)}` } : undefined;
  const standing = watchOwnership === 'external' && backgroundWatch?.phase === 'watching' && statusProps?.mode !== 'watching'
    && !(summary && !quietlyDone) ? nextUp ?? { text: 'Watching for calls' }
    : currentMeeting?.status === 'reconciling' || currentMeeting?.status === 'observing' ? { text: 'Writing notes…' } : undefined;
  // Warnings take the title's status slot, most urgent first; nothing adds a row under the title.
  // The slot says only what is wrong; the key that fixes it leads the key bar, and a fix in
  // Settings opens Settings on the row that fixes it. A recording elsewhere is said dim, beside
  // the ● and clock at the line's end, and gives way to them.
  const slot: (TitleStatus & { focus?: FeatureId }) | undefined = recordingElsewhere
    ? { text: 'Another call is recording', short: 'Another call', fix: ['l', 'go to the call'] }
    : summary?.alert && !quietlyDone ? summary.alert
    : currentMeeting?.status === 'failed' ? { text: 'Notes failed', color: 'red', fix: ['g', 'retry notes'] }
    : attention[0] && !settingUp ? attentionStatus(attention[0])
    : currentMeeting && meetingView === 'transcript' && reading && showSpeakers && currentRecord?.speakers.some((speaker) => speaker.id === 'SYSTEM')
      ? { text: 'Voices not separated', color: 'yellow', fix: [',', 'speaker setup'], focus: 'speaker-separation' }
    // A meeting kept from AI says so where its state is, during the call and after.
    : currentMeeting?.ai?.off ? { text: 'AI off' }
    : standing;
  shownSlot.current = slot;
  const toast = error ? { text: error, color: 'red' as const } : copied ? { text: 'Copied.', color: 'green' as const } : notice ?? undefined;

  // Audio help leads with what Seashell found: during a call, what the source sent and since when;
  // after one, that your side was missing; at home, what the last meeting heard.
  const startedAt = showBackgroundStatus ? backgroundEntry ? Date.parse(backgroundEntry.createdAt) : undefined
    : liveSessionStartedAt.current ?? undefined;
  const silentSetup = attention.find((status) => (status.id === 'microphone' || status.id === 'computer-audio') && status.summary.includes('silent'));
  const live = summary?.alert && statusProps?.mode !== 'ready' && statusProps?.mode !== 'processing'
    ? sourceFinding(statusProps?.health, startedAt, statusNow) : undefined;
  // Live text paused is what the title's yellow says, so audio help opens on it: the audio itself is fine.
  const finding: { text: string; source?: 'microphone' | 'computer'; color: 'red' | 'yellow' } | undefined = live
    ? { ...live, color: summary!.alert!.color }
    : liveTextPaused ? { text: LIVE_TEXT_PAUSED, color: 'yellow' }
    : yourSide && view === 'record' ? { text: yourSide, source: 'microphone', color: 'yellow' }
    : silentSetup ? { text: silentSetup.detail, source: silentSetup.id === 'microphone' ? 'microphone' : 'computer', color: 'yellow' }
    : undefined;
  // Mic help with access allowed: one thing to check, and Enter listens to the microphone.
  const micStatus = featureStatuses?.find((status) => status.id === 'microphone');
  const micHelpTests = finding?.source !== 'computer' && micStatus !== undefined && micStatus.action !== 'allow-microphone' && summary?.alert?.fix !== ALLOW_MIC;
  const sheetHints: Hint[] | undefined = notesSetup ? notesSetup.editing !== undefined ? [['Enter', 'save'], ['Esc', 'cancel']]
      : [...(notesSetup.row === 1 ? [['Enter', 'edit note'] as Hint] : [...write, ['←→', 'change'] as Hint]), ['↑↓', 'choose'], ['Esc', 'back']]
    : speakerPickerOpen ? suggested ? [['y', 'keep'], ['n', `not ${suggested.name}`], ...fromInvite, ['Enter', 'rename'], ['↑↓', 'choose'], ['Esc', 'back']]
      : [...fromInvite, ['Enter', fromInvite.length ? 'type a name' : 'name'], ['↑↓', 'choose'], ['Esc', 'back']]
    : liveAnswer ? liveAnswer.answer || liveAnswer.error ? [...(liveAnswer.answer && !liveAnswer.saved ? [['+', 'save as note'] as Hint] : []),
      ...(sheetScrolls ? [['↑↓', 'scroll'] as Hint] : []), ['Esc', 'back']] : [['Esc', 'cancel']]
    : draft ? draft.result ? [['c', 'copy'], ...(draft.result.kind === 'email' ? [['o', 'open in Mail'] as Hint] : []), ['g', 'write again'],
      ['t', draft.sources ? 'hide times' : 'show times'], ...(sheetScrolls ? [['↑↓', 'scroll'] as Hint] : []), ['Esc', 'back']]
      : draft.error ? [['Enter', 'try again'], ['g', 'change what to add'], ['Esc', 'back']] : [['Esc', 'cancel']]
    : briefSheet ? briefSheet.brief ? [...(briefPoints[briefSheet.point ?? 0]?.meeting ? [['Enter', 'where it was said'] as Hint] : []), ['c', 'copy'],
      ...(briefPoints.length > 1 ? [['↑↓', 'choose'] as Hint] : []), ['o', 'open the file'], ['Esc', 'back']]
      : briefSheet.retry ? [['Enter', 'try again'], ['Esc', 'back']]
      : briefSheet.error ? [['Esc', 'back']] : [['Esc', 'cancel']]
    : comingUpRow !== null ? [...(comingUp[comingUpRow]?.brief ? [['Enter', 'read brief'] as Hint]
      : comingUp[comingUpRow] && canBrief(comingUp[comingUpRow]!) ? [['Enter', 'make brief'] as Hint] : []), ['↑↓', 'choose'], ['Esc', 'back']]
    : helpMode ? [['Esc', 'back']]
    : audioHelpOpen ? micHelpTests ? [['Enter', 'test mic'], ['o', 'Sound settings'], ['Esc', 'back']] : [['o', 'Sound settings'], ['p', 'Privacy'], ['Esc', 'back']]
    : undefined;
  const sheetWidth = sheetColumns;
  // Each step's wrapped lines hang under its words, not its number.
  const step = (number: number, text: string) => <Box key={number} flexShrink={0}>
    <Box width={3} flexShrink={0}><Text>{number}.</Text></Box>
    <Paragraph text={text} width={sheetWidth - 3} />
  </Box>;
  const audioSheet = audioHelpOpen ? <Sheet>
    {finding && <Box flexShrink={0} marginBottom={1}><Paragraph text={finding.text} width={sheetWidth} color={finding.color} /></Box>}
    {/* Allowed already, there is one thing to check, and no list of one. */}
    {micHelpTests ? <Paragraph text="Check the right microphone is chosen and its level moves." width={sheetWidth} /> : <>
      {step(1, 'Check the right microphone is chosen and its level moves.')}
      {step(2, 'Check Seashell Microphone is allowed in Privacy & Security.')}
    </>}
  </Sheet> : null;
  // The answer, the follow-up and the brief scroll: what is out of view is said in the corner, as a meeting's is.
  const scrollSheet = scrolling ? <Sheet>
    {scrolling.lines.slice(scrolling.scroll, scrolling.scroll + sheetRowCount).map((line, index) => <Box key={index} flexShrink={0} height={1}>
      <Text wrap="truncate-end" dimColor={line.dim ?? false} bold={line.bold ?? false} inverse={line.inverse ?? false} {...(line.color ? { color: line.color } : {})}>{line.text || ' '}</Text>
    </Box>)}
  </Sheet> : null;
  const sheet = helpSheet ?? scrollSheet ?? audioSheet ?? notesSheet ?? speakerSheet ?? comingUpSheet;
  // What Space does, at the title line's right end on every screen: record by hand, or stop the recording, as its clock runs.
  // Where Space types, answers a question or belongs to a sheet, only the recording is said. This window's own recording
  // waits for whatever this window is doing; the background recorder's never does.
  const recordingSince = watchOwnership === 'external' ? activeBackgroundEntry ? Date.parse(activeBackgroundEntry.createdAt) : undefined
    : !paused && !listenerDisabled ? liveSessionStartedAt.current ?? statusNow : undefined;
  const spaceRecords = watchOwnership === 'external' || (watchOwnership !== 'checking' && !listenerDisabled);
  const asking = Boolean(chatInputState || noteInput || draftPrompt || renameState || searchMode || exportMode || confirmTrashId || confirmRewrite || confirmStop);
  const recorder = !spaceRecords ? undefined : recorderHint({
    ...(recordingSince === undefined || Number.isNaN(recordingSince) ? {} : { recording: { clock: recordingClock((statusNow - recordingSince) / 1000) } }),
    key: !sheet && !asking && (watchOwnership === 'external' || !processing),
    // The recording on screen is in the title already, its clock and all.
    inTitle: !sheet && !recordingElsewhere && Boolean(summary && !quietlyDone && !settingUp),
  });
  // A sheet's name takes the title line, as a screen's does; what is wrong stays in the status slot.
  const sheetName = helpSheet ? 'Keys' : liveAnswer ? liveAnswer.catchUp ? 'Catch up' : 'Your question'
    : draft ? draft.kind === 'email' ? 'Follow-up email' : 'Slack message'
    : briefSheet ? `Brief · ${briefSheet.meeting.upcoming.title}`
    : comingUpSheet ? 'Coming up'
    : audioSheet ? finding?.source === 'microphone' ? 'Mic help' : 'Audio help'
    : notesSheet ? 'Notes setup' : speakerSheet ? 'Name a speaker' : undefined;

  return (
    <Box flexDirection="column" paddingX={1} height={terminal.rows} overflow="hidden">
      {sheetName ? <ScreenTitle name={sheetName} keep={briefSheet ? 5 : undefined} status={!slot?.color && sheetScrolls && scrolling
        ? { text: scrolling.scroll + sheetRowCount < scrolling.lines.length ? `↓ ${scrolling.lines.length - scrolling.scroll - sheetRowCount} more` : `↑ ${scrolling.scroll} more` }
        // A brief is for the next meeting, so the title line does not say it twice.
        : (briefSheet || comingUpSheet) && slot === standing && nextUp ? undefined : slot} recorder={recorder} />
        : <ScreenTitle name={heading.text} bold={Boolean(heading.color)} {...(heading.color ? { color: heading.color } : {})}
          {...(heading.keep ? { keep: heading.keep } : {})}
          {...(summary?.detail && !quietlyDone ? { detail: summary.detail, ...(summary.short ? { short: summary.short } : {}) } : {})}
          {...(summary?.calm ? { calm: summary.calm } : {})} status={slot} recorder={recorder} />}
      {sheet ?? <Box flexDirection="row" flexGrow={1} overflow="hidden">
        {historyOpen && list}
        {!drawerOnly && reader}
      </Box>}
      <Box flexShrink={0}>
        {prompt ? <Prompt {...prompt} color="yellow" columns={terminal.columns - 2} />
          : processing ? <Text dimColor wrap="truncate-end">◐ {processing.label}{processing.progress === undefined ? '' : ` ${processing.progress}%`}</Text>
          : toast ? <Toast text={toast.text} color={toast.color} columns={terminal.columns - 2} />
          : sheetHints ? <KeyBar hints={sheetHints} columns={terminal.columns - 2} help={false} />
          : <KeyBar hints={withFix(hints, slot)} columns={terminal.columns - 2} />}
      </Box>
    </Box>
  );
}

const searchPattern = (needle: string, flags: string) => new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), flags);

/** Every place a row says what was searched for, in the transcript's yellow: filled, or underlined when another match is current. */
function highlighted(row: string, query: string, soft = false): string {
  const needle = query.trim();
  return needle ? row.replace(searchPattern(needle, 'giu'), (match) => (soft ? SOFT_HIGHLIGHT : HIGHLIGHT)(match)) : row;
}

/** A dim line with what was searched for in the transcript's yellow, at full strength. */
function Highlighted(props: { text: string; query: string }) {
  const needle = props.query.trim();
  // Split around a captured match, the text and the matches alternate.
  const parts = needle ? props.text.split(new RegExp(`(${searchPattern(needle, 'u').source})`, 'giu')) : [props.text];
  return <>{parts.map((part, index) => index % 2
    ? <Text key={index} color="black" backgroundColor="yellow">{part}</Text>
    : <Text key={index} dimColor>{part}</Text>)}</>;
}

/** The list's heading during a search: how many meetings say it, and what was searched for. */
function searchHeading(count: number, query: string): string {
  return `${count === 0 ? 'No meeting mentions' : count === 1 ? '1 meeting mentions' : `${count} meetings mention`} "${query}"`;
}

/** Why a meeting coming up has no brief, in the key bar's one row. */
const NO_PAST_MEETINGS = 'No past meetings with these people or this title.';

/** A meeting coming up has a brief to read, or past meetings to make one from. */
function canBrief(meeting: ComingUpMeeting): boolean {
  return Boolean(meeting.brief) || meeting.history > 0;
}

/** Where a meeting's brief stands: in the Coming up list's few words, or the home screen's longer ones. The list
 * says only a state; that Enter makes a brief is the key bar's to say, so one still to make says nothing there. */
function briefState(meeting: ComingUpMeeting, short = false): string {
  if (meeting.brief) return 'brief ready';
  if (!meeting.history) return 'no past meetings';
  return short ? '' : `${meeting.history} past ${meeting.history === 1 ? 'meeting' : 'meetings'} to brief from`;
}

/** Bytes as the notice says them: "1.6 GB". */
function gigabytes(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

/** The microphone is not allowed yet, and Seashell can ask macOS (or open its pane). */
function needsMicrophone(status: FeatureStatus): boolean {
  return status.id === 'microphone' && status.action === 'allow-microphone';
}

/** A setup problem in the title's status slot: what is wrong in a word or two. The key that helps
 * leads the key bar: audio help for a silent source, otherwise Settings, opened on the row that fixes it. */
function attentionStatus(status: FeatureStatus): TitleStatus & { focus: FeatureId } {
  const silent = status.summary.includes('silent');
  const [what, fix] = status.id === 'recorder' ? [status.state === 'attention' ? 'Recorder not responding' : 'Recorder off', 'fix recorder']
    : status.id === 'microphone' ? silent ? ['Mic silent', 'mic help'] : status.summary.startsWith('Needs your OK') ? ['Mic needs your OK', 'allow mic'] : ['Mic not allowed', 'allow mic']
    : status.id === 'computer-audio' ? silent ? ['Computer audio silent', 'audio help'] : ['Computer audio unconfirmed', 'check audio']
    : status.id === 'detection' ? ['Meet not connected', 'connect Meet']
    : [`${MENU_LABEL[status.id]} needs you`, 'settings'];
  return { text: what, color: 'yellow', fix: [silent ? 'i' : ',', fix], focus: status.id };
}
