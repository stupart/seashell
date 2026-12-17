import { randomUUID } from 'crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { homedir } from 'os';
import { dirname, isAbsolute, join, resolve } from 'path';
import type { MeetingCapturePolicy } from './calendar.ts';
import { meetingApps, type MeetingAutomationConfig } from './meeting-automation.ts';
import { MODEL_EFFORTS, type ModelEffort, type HumainBackend, type HumainMeetingRoute } from './humain-client.ts';
import type { MeetingEnrichmentMode } from './meeting-artifact.ts';
import { VIDEO_QUALITIES, type VideoQuality } from './video-capture.ts';
import { MEETING_VIDEO_TARGETS, type MeetingVideoConfig, type MeetingVideoTarget } from './video-recording.ts';
import {
  DEFAULT_TRANSCRIPTION_ROUTING,
  type TranscriptionMode,
  type TranscriptionRoute,
  type TranscriptionRoutingConfig,
} from './transcription-routing.ts';

export interface SeashellMeetingConfig {
  /** Optional, read-only Google Meet Accessibility hints. Off until connected; auto checks browser adapters. */
  speakerBrowser?: 'auto' | 'chrome' | 'safari' | 'off';
  modelSelection?: 'automatic' | 'custom';
  mode?: MeetingEnrichmentMode;
  backend?: HumainBackend;
  model?: string;
  maxOutputTokens?: number;
  maxBudgetMicrousd?: number;
  maxCostMicrousd?: number;
  observerMinSegments?: number;
  observerMaxSegments?: number;
  maxObserverRuns?: number;
  /** Explicit files whose contents may be sent to the configured meeting-intelligence route. */
  contextFiles?: string[];
  /** Per-job model routes. Legacy backend/model remain the shared fallback. */
  routes?: {
    observer?: HumainMeetingRoute;
    reconciliation?: HumainMeetingRoute;
    chat?: HumainMeetingRoute;
  };
  calendar?: {
    enabled?: boolean;
    policy?: MeetingCapturePolicy;
    selectedCalendars?: string[];
    leadMinutes?: number;
  };
  automation?: MeetingAutomationConfig;
  /** Record the call's window alongside its audio. */
  video?: MeetingVideoConfig;
  /** A brief about 15 minutes before a calendar meeting with history. On unless turned off. */
  briefs?: { enabled?: boolean };
  /** Record the microphone the call app records from, not only the Mac's default input (call-microphone.ts). On unless turned off. */
  microphone?: { followCall?: boolean };
}

export type MeetingRouteRole = 'observer' | 'reconciliation' | 'chat';

function parseRoute(value: unknown, label: string): HumainMeetingRoute | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Sea Shell config ${label} must be an object`);
  }
  const route = value as Record<string, unknown>;
  const backends: HumainBackend[] = ['codex', 'claude-code', 'openrouter', 'local-openai'];
  if (!backends.includes(route.backend as HumainBackend)) {
    throw new Error(`Sea Shell config ${label}.backend is invalid`);
  }
  if (typeof route.model !== 'string' || !route.model.trim()) {
    throw new Error(`Sea Shell config ${label}.model must be a non-empty string`);
  }
  if (route.effort !== undefined && (!MODEL_EFFORTS.includes(route.effort as ModelEffort) ||
    !['codex', 'claude-code'].includes(route.backend as string) ||
    (route.backend === 'claude-code' && ['none', 'minimal'].includes(route.effort as string)))) {
    throw new Error(`Sea Shell config ${label}.effort is not supported`);
  }
  return {
    ...(route.effort === undefined ? {} : { effort: route.effort as ModelEffort }),
    backend: route.backend as HumainBackend,
    model: route.model.trim(),
    ...(optionalPositiveInteger(route.maxOutputTokens, `${label}.maxOutputTokens`) === undefined
      ? {}
      : { maxOutputTokens: route.maxOutputTokens as number }),
    ...(optionalPositiveInteger(route.maxBudgetMicrousd, `${label}.maxBudgetMicrousd`) === undefined
      ? {}
      : { maxBudgetMicrousd: route.maxBudgetMicrousd as number }),
    ...(optionalPositiveInteger(route.maxCostMicrousd, `${label}.maxCostMicrousd`) === undefined
      ? {}
      : { maxCostMicrousd: route.maxCostMicrousd as number }),
  };
}

export type SpeakerEngineName = 'auto' | 'native' | 'nemotron3' | 'pyannote';
/** Whether the meeting AI reads speakers' names off a call's video (screen-speakers.ts): on unless turned off. */
export type SpeakerNamesFromScreen = 'ai' | 'off';

export interface SeashellConfig {
  libraryDir?: string;
  saveByDefault?: boolean;
  meeting?: SeashellMeetingConfig;
  transcription?: TranscriptionRoutingConfig;
  /** Local speaker separation: auto (both Core ML engines, the default), native (community-1), nemotron3 (NVIDIA) or pyannote (Python). */
  speakers?: { engine?: SpeakerEngineName; fromScreen?: SpeakerNamesFromScreen };
}

function optionalPositiveInteger(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new Error(`Sea Shell config ${label} must be a positive integer`);
  }
  return Number(value);
}

function optionalNonNegativeInteger(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new Error(`Sea Shell config ${label} must be a non-negative integer`);
  }
  return Number(value);
}

function parseMeetingVideoConfig(value: unknown): MeetingVideoConfig | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Sea Shell config meeting.video must be an object');
  }
  const candidate = value as Record<string, unknown>;
  const unknown = Object.keys(candidate).find((key) => !['enabled', 'apps', 'fps', 'quality', 'target'].includes(key));
  if (unknown) throw new Error(`Sea Shell config meeting.video.${unknown} is not supported`);
  if (candidate.enabled !== undefined && typeof candidate.enabled !== 'boolean') {
    throw new Error('Sea Shell config meeting.video.enabled must be a boolean');
  }
  if (candidate.fps !== undefined && (!Number.isSafeInteger(candidate.fps) || Number(candidate.fps) < 1 || Number(candidate.fps) > 30)) {
    throw new Error('Sea Shell config meeting.video.fps must be a whole number from 1 to 30');
  }
  if (candidate.quality !== undefined && !VIDEO_QUALITIES.includes(candidate.quality as VideoQuality)) {
    throw new Error(`Sea Shell config meeting.video.quality must be ${VIDEO_QUALITIES.join(', ')}`);
  }
  if (candidate.target !== undefined && !MEETING_VIDEO_TARGETS.includes(candidate.target as MeetingVideoTarget)) {
    throw new Error(`Sea Shell config meeting.video.target must be ${MEETING_VIDEO_TARGETS.join(' or ')}`);
  }
  if (candidate.apps !== undefined) {
    const apps = candidate.apps as Record<string, unknown>;
    const known = new Set(meetingApps().map((app) => app.id));
    if (!apps || typeof apps !== 'object' || Array.isArray(apps) ||
        Object.entries(apps).some(([id, enabled]) => !known.has(id) || typeof enabled !== 'boolean')) {
      throw new Error(`Sea Shell config meeting.video.apps maps ${[...known].join(', ')} to true or false`);
    }
  }
  return {
    ...(candidate.enabled === undefined ? {} : { enabled: candidate.enabled }),
    ...(candidate.apps === undefined ? {} : { apps: { ...(candidate.apps as Record<string, boolean>) } }),
    ...(candidate.fps === undefined ? {} : { fps: candidate.fps as number }),
    ...(candidate.quality === undefined ? {} : { quality: candidate.quality as VideoQuality }),
    ...(candidate.target === undefined ? {} : { target: candidate.target as MeetingVideoTarget }),
  };
}

function parseMeetingConfig(value: unknown): SeashellMeetingConfig | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Sea Shell config meeting must be an object');
  }
  const meeting = value as Record<string, unknown>;
  if (meeting.speakerBrowser !== undefined && !['auto', 'chrome', 'safari', 'off'].includes(meeting.speakerBrowser as string)) {
    throw new Error('Sea Shell config meeting.speakerBrowser must be auto, chrome, safari, or off');
  }
  if (meeting.modelSelection !== undefined && !['automatic', 'custom'].includes(meeting.modelSelection as string)) {
    throw new Error('Sea Shell config meeting.modelSelection is invalid');
  }
  const modes: MeetingEnrichmentMode[] = ['streaming', 'post-session', 'hybrid'];
  const backends: HumainBackend[] = ['codex', 'claude-code', 'openrouter', 'local-openai'];
  if (meeting.mode !== undefined && !modes.includes(meeting.mode as MeetingEnrichmentMode)) {
    throw new Error('Sea Shell config meeting.mode is invalid');
  }
  if (meeting.backend !== undefined && !backends.includes(meeting.backend as HumainBackend)) {
    throw new Error('Sea Shell config meeting.backend is invalid');
  }
  if (meeting.model !== undefined && (typeof meeting.model !== 'string' || !meeting.model.trim())) {
    throw new Error('Sea Shell config meeting.model must be a non-empty string');
  }
  if (
    meeting.contextFiles !== undefined &&
    (!Array.isArray(meeting.contextFiles) ||
      meeting.contextFiles.some((path) => typeof path !== 'string' || !path.trim()))
  ) {
    throw new Error('Sea Shell config meeting.contextFiles must be non-empty path strings');
  }
  let calendar: SeashellMeetingConfig['calendar'];
  let automation: SeashellMeetingConfig['automation'];
  let routes: SeashellMeetingConfig['routes'];
  if (meeting.routes !== undefined) {
    if (!meeting.routes || typeof meeting.routes !== 'object' || Array.isArray(meeting.routes)) {
      throw new Error('Sea Shell config meeting.routes must be an object');
    }
    const candidate = meeting.routes as Record<string, unknown>;
    const unknown = Object.keys(candidate).find(
      (key) => key !== 'observer' && key !== 'reconciliation' && key !== 'chat',
    );
    if (unknown) throw new Error(`Sea Shell config meeting.routes.${unknown} is not supported`);
    const observer = parseRoute(candidate.observer, 'meeting.routes.observer');
    const reconciliation = parseRoute(candidate.reconciliation, 'meeting.routes.reconciliation');
    const chat = parseRoute(candidate.chat, 'meeting.routes.chat');
    routes = {
      ...(observer === undefined ? {} : { observer }),
      ...(reconciliation === undefined ? {} : { reconciliation }),
      ...(chat === undefined ? {} : { chat }),
    };
  }
  if (meeting.calendar !== undefined) {
    if (!meeting.calendar || typeof meeting.calendar !== 'object' || Array.isArray(meeting.calendar)) {
      throw new Error('Sea Shell config meeting.calendar must be an object');
    }
    const candidate = meeting.calendar as Record<string, unknown>;
    const policies: MeetingCapturePolicy[] = ['off', 'ask', 'selected-calendars', 'all'];
    if (candidate.enabled !== undefined && typeof candidate.enabled !== 'boolean') {
      throw new Error('Sea Shell config meeting.calendar.enabled must be a boolean');
    }
    if (candidate.policy !== undefined && !policies.includes(candidate.policy as MeetingCapturePolicy)) {
      throw new Error('Sea Shell config meeting.calendar.policy is invalid');
    }
    if (
      candidate.selectedCalendars !== undefined &&
      (!Array.isArray(candidate.selectedCalendars) ||
        candidate.selectedCalendars.some((name) => typeof name !== 'string' || !name.trim()))
    ) {
      throw new Error('Sea Shell config meeting.calendar.selectedCalendars must be strings');
    }
    calendar = {
      ...(candidate.enabled === undefined ? {} : { enabled: candidate.enabled }),
      ...(candidate.policy === undefined
        ? {}
        : { policy: candidate.policy as MeetingCapturePolicy }),
      ...(candidate.selectedCalendars === undefined
        ? {}
        : { selectedCalendars: [...candidate.selectedCalendars] as string[] }),
      ...(optionalPositiveInteger(candidate.leadMinutes, 'meeting.calendar.leadMinutes') === undefined
        ? {}
        : { leadMinutes: candidate.leadMinutes as number }),
    };
  }
  if (meeting.automation !== undefined) {
    if (!meeting.automation || typeof meeting.automation !== 'object' || Array.isArray(meeting.automation)) {
      throw new Error('Sea Shell config meeting.automation must be an object');
    }
    const candidate = meeting.automation as Record<string, unknown>;
    const allowed = new Set([
      'enabled',
      'mode',
      'browserWithoutCalendar',
      'confirmationPolls',
      'pollSeconds',
      'endGraceSeconds',
      'cooldownSeconds',
      'resumeWindowSeconds',
      'maxDurationMinutes',
      'launchAtLogin',
      'apps',
    ]);
    const unknown = Object.keys(candidate).find((key) => !allowed.has(key));
    if (unknown) throw new Error(`Sea Shell config meeting.automation.${unknown} is not supported`);
    if (candidate.enabled !== undefined && typeof candidate.enabled !== 'boolean') {
      throw new Error('Sea Shell config meeting.automation.enabled must be a boolean');
    }
    if (candidate.launchAtLogin !== undefined && typeof candidate.launchAtLogin !== 'boolean') {
      throw new Error('Sea Shell config meeting.automation.launchAtLogin must be a boolean');
    }
    const modes = ['off', 'ask', 'automatic'];
    if (candidate.mode !== undefined && !modes.includes(candidate.mode as string)) {
      throw new Error('Sea Shell config meeting.automation.mode is invalid');
    }
    const browserPolicies = ['off', 'ask', 'automatic'];
    if (candidate.browserWithoutCalendar !== undefined &&
        !browserPolicies.includes(candidate.browserWithoutCalendar as string)) {
      throw new Error('Sea Shell config meeting.automation.browserWithoutCalendar is invalid');
    }
    if (candidate.apps !== undefined) {
      const apps = candidate.apps as Record<string, unknown>;
      const known = new Set(meetingApps().map((app) => app.id));
      if (!apps || typeof apps !== 'object' || Array.isArray(apps) || Object.entries(apps).some(([id, value]) =>
        !known.has(id) || !['off', 'ask', 'automatic'].includes(value as string))) {
        throw new Error(`Sea Shell config meeting.automation.apps maps ${[...known].join(', ')} to off, ask or automatic`);
      }
    }
    automation = {
      ...(candidate.apps === undefined ? {} : { apps: candidate.apps as MeetingAutomationConfig['apps'] }),
      ...(candidate.enabled === undefined ? {} : { enabled: candidate.enabled }),
      ...(candidate.mode === undefined ? {} : { mode: candidate.mode as MeetingAutomationConfig['mode'] }),
      ...(candidate.browserWithoutCalendar === undefined
        ? {}
        : { browserWithoutCalendar: candidate.browserWithoutCalendar as MeetingAutomationConfig['browserWithoutCalendar'] }),
      ...(optionalPositiveInteger(candidate.confirmationPolls, 'meeting.automation.confirmationPolls') === undefined
        ? {}
        : { confirmationPolls: candidate.confirmationPolls as number }),
      ...(optionalPositiveInteger(candidate.pollSeconds, 'meeting.automation.pollSeconds') === undefined
        ? {}
        : { pollSeconds: candidate.pollSeconds as number }),
      ...(optionalPositiveInteger(candidate.endGraceSeconds, 'meeting.automation.endGraceSeconds') === undefined
        ? {}
        : { endGraceSeconds: candidate.endGraceSeconds as number }),
      ...(optionalPositiveInteger(candidate.cooldownSeconds, 'meeting.automation.cooldownSeconds') === undefined
        ? {}
        : { cooldownSeconds: candidate.cooldownSeconds as number }),
      // Zero is meaningful here: it disables resuming a just-ended meeting.
      ...(optionalNonNegativeInteger(candidate.resumeWindowSeconds, 'meeting.automation.resumeWindowSeconds') === undefined
        ? {}
        : { resumeWindowSeconds: candidate.resumeWindowSeconds as number }),
      ...(optionalPositiveInteger(candidate.maxDurationMinutes, 'meeting.automation.maxDurationMinutes') === undefined
        ? {}
        : { maxDurationMinutes: candidate.maxDurationMinutes as number }),
      ...(candidate.launchAtLogin === undefined ? {} : { launchAtLogin: candidate.launchAtLogin }),
    };
  }
  return {
    ...(meeting.speakerBrowser === undefined ? {} : { speakerBrowser: meeting.speakerBrowser as SeashellMeetingConfig['speakerBrowser'] }),
    ...(meeting.modelSelection === undefined ? {} : { modelSelection: meeting.modelSelection as 'automatic' | 'custom' }),
    ...(meeting.mode === undefined ? {} : { mode: meeting.mode as MeetingEnrichmentMode }),
    ...(meeting.backend === undefined ? {} : { backend: meeting.backend as HumainBackend }),
    ...(meeting.model === undefined ? {} : { model: meeting.model as string }),
    ...(optionalPositiveInteger(meeting.maxOutputTokens, 'meeting.maxOutputTokens') === undefined
      ? {}
      : { maxOutputTokens: meeting.maxOutputTokens as number }),
    ...(optionalPositiveInteger(meeting.maxBudgetMicrousd, 'meeting.maxBudgetMicrousd') === undefined
      ? {}
      : { maxBudgetMicrousd: meeting.maxBudgetMicrousd as number }),
    ...(optionalPositiveInteger(meeting.maxCostMicrousd, 'meeting.maxCostMicrousd') === undefined
      ? {}
      : { maxCostMicrousd: meeting.maxCostMicrousd as number }),
    ...(optionalPositiveInteger(meeting.observerMinSegments, 'meeting.observerMinSegments') === undefined
      ? {}
      : { observerMinSegments: meeting.observerMinSegments as number }),
    ...(optionalPositiveInteger(meeting.observerMaxSegments, 'meeting.observerMaxSegments') === undefined
      ? {}
      : { observerMaxSegments: meeting.observerMaxSegments as number }),
    ...(optionalPositiveInteger(meeting.maxObserverRuns, 'meeting.maxObserverRuns') === undefined
      ? {}
      : { maxObserverRuns: meeting.maxObserverRuns as number }),
    ...(meeting.contextFiles === undefined
      ? {}
      : { contextFiles: [...meeting.contextFiles] as string[] }),
    ...(calendar === undefined ? {} : { calendar }),
    ...(automation === undefined ? {} : { automation }),
    ...(routes === undefined ? {} : { routes }),
    ...(meeting.video === undefined ? {} : { video: parseMeetingVideoConfig(meeting.video) }),
    ...(meeting.briefs === undefined ? {} : { briefs: parseBriefsConfig(meeting.briefs) }),
    ...(meeting.microphone === undefined ? {} : { microphone: parseMicrophoneConfig(meeting.microphone) }),
  };
}

function parseMicrophoneConfig(value: unknown): NonNullable<SeashellMeetingConfig['microphone']> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Sea Shell config meeting.microphone must be an object');
  const microphone = value as Record<string, unknown>;
  const unknown = Object.keys(microphone).find((key) => key !== 'followCall');
  if (unknown) throw new Error(`Sea Shell config meeting.microphone.${unknown} is not supported`);
  if (microphone.followCall !== undefined && typeof microphone.followCall !== 'boolean') {
    throw new Error('Sea Shell config meeting.microphone.followCall must be a boolean');
  }
  return microphone.followCall === undefined ? {} : { followCall: microphone.followCall };
}

/** Recordings take the call app's microphone unless the owner turned it off. */
export function followCallMicrophone(config: SeashellConfig): boolean {
  return config.meeting?.microphone?.followCall !== false;
}

function parseBriefsConfig(value: unknown): NonNullable<SeashellMeetingConfig['briefs']> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Sea Shell config meeting.briefs must be an object');
  const briefs = value as Record<string, unknown>;
  const unknown = Object.keys(briefs).find((key) => key !== 'enabled');
  if (unknown) throw new Error(`Sea Shell config meeting.briefs.${unknown} is not supported`);
  if (briefs.enabled !== undefined && typeof briefs.enabled !== 'boolean') throw new Error('Sea Shell config meeting.briefs.enabled must be a boolean');
  return briefs.enabled === undefined ? {} : { enabled: briefs.enabled };
}

/** Briefs before meetings are on unless the owner turned them off. */
export function briefsEnabled(config: SeashellConfig): boolean {
  return config.meeting?.briefs?.enabled !== false;
}

function parseTranscriptionConfig(value: unknown): TranscriptionRoutingConfig | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Sea Shell config transcription must be an object');
  }
  const candidate = value as Record<string, unknown>;
  const unknown = Object.keys(candidate).find((key) =>
    !['mode', 'canonicalFinal', 'adaptiveCloudQueueDepth', 'cloud'].includes(key));
  if (unknown) throw new Error(`Sea Shell config transcription.${unknown} is not supported`);
  const modes: TranscriptionMode[] = ['local', 'cloud', 'adaptive'];
  const routes: TranscriptionRoute[] = ['local', 'cloud'];
  const mode = candidate.mode ?? DEFAULT_TRANSCRIPTION_ROUTING.mode;
  const canonicalFinal = candidate.canonicalFinal ?? DEFAULT_TRANSCRIPTION_ROUTING.canonicalFinal;
  if (!modes.includes(mode as TranscriptionMode)) {
    throw new Error('Sea Shell config transcription.mode is invalid');
  }
  if (!routes.includes(canonicalFinal as TranscriptionRoute)) {
    throw new Error('Sea Shell config transcription.canonicalFinal is invalid');
  }
  const adaptiveCloudQueueDepth = candidate.adaptiveCloudQueueDepth === undefined
    ? DEFAULT_TRANSCRIPTION_ROUTING.adaptiveCloudQueueDepth
    : optionalPositiveInteger(candidate.adaptiveCloudQueueDepth, 'transcription.adaptiveCloudQueueDepth') as number;
  let cloud: TranscriptionRoutingConfig['cloud'];
  if (candidate.cloud !== undefined) {
    if (!candidate.cloud || typeof candidate.cloud !== 'object' || Array.isArray(candidate.cloud)) {
      throw new Error('Sea Shell config transcription.cloud must be an object');
    }
    const raw = candidate.cloud as Record<string, unknown>;
    const unknownCloud = Object.keys(raw).find((key) =>
      !['model', 'upstreamProvider', 'maxCostMicrousd', 'uploadConsent'].includes(key));
    if (unknownCloud) throw new Error(`Sea Shell config transcription.cloud.${unknownCloud} is not supported`);
    if (typeof raw.model !== 'string' || !raw.model.trim()) {
      throw new Error('Sea Shell config transcription.cloud.model must be an exact model ID');
    }
    if (raw.upstreamProvider !== undefined &&
        (typeof raw.upstreamProvider !== 'string' || !raw.upstreamProvider.trim())) {
      throw new Error('Sea Shell config transcription.cloud.upstreamProvider must be a string');
    }
    if (typeof raw.uploadConsent !== 'boolean') {
      throw new Error('Sea Shell config transcription.cloud.uploadConsent must be a boolean');
    }
    cloud = {
      model: raw.model.trim(),
      ...(raw.upstreamProvider === undefined ? {} : { upstreamProvider: raw.upstreamProvider.trim() }),
      ...(optionalPositiveInteger(raw.maxCostMicrousd, 'transcription.cloud.maxCostMicrousd') === undefined
        ? {}
        : { maxCostMicrousd: raw.maxCostMicrousd as number }),
      uploadConsent: raw.uploadConsent,
    };
  }
  return {
    mode: mode as TranscriptionMode,
    canonicalFinal: canonicalFinal as TranscriptionRoute,
    adaptiveCloudQueueDepth,
    ...(cloud === undefined ? {} : { cloud }),
  };
}

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.SEASHELL_CONFIG || join(
    homedir(),
    'Library',
    'Application Support',
    'Sea Shell',
    'config.json',
  );
}

export function loadConfig(path = defaultConfigPath()): SeashellConfig {
  if (!existsSync(path)) return {};
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not read Sea Shell config at ${path}: ${message}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Sea Shell config at ${path} must be a JSON object`);
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.libraryDir !== undefined && typeof candidate.libraryDir !== 'string') {
    throw new Error('Sea Shell config libraryDir must be a string');
  }
  if (candidate.saveByDefault !== undefined && typeof candidate.saveByDefault !== 'boolean') {
    throw new Error('Sea Shell config saveByDefault must be a boolean');
  }
  const speakers = candidate.speakers as Record<string, unknown> | undefined;
  if (speakers !== undefined && (!speakers || typeof speakers !== 'object' || Array.isArray(speakers) ||
      (speakers.engine !== undefined && !['auto', 'native', 'nemotron3', 'pyannote'].includes(speakers.engine as string)))) {
    throw new Error('Sea Shell config speakers.engine must be auto, native, nemotron3 or pyannote');
  }
  if (speakers?.fromScreen !== undefined && !['ai', 'off'].includes(speakers.fromScreen as string)) {
    throw new Error('Sea Shell config speakers.fromScreen must be ai or off');
  }
  return {
    ...(typeof candidate.libraryDir === 'string' ? { libraryDir: candidate.libraryDir } : {}),
    ...(typeof candidate.saveByDefault === 'boolean'
      ? { saveByDefault: candidate.saveByDefault }
      : {}),
    ...(parseMeetingConfig(candidate.meeting) === undefined
      ? {}
      : { meeting: parseMeetingConfig(candidate.meeting) as SeashellMeetingConfig }),
    ...(parseTranscriptionConfig(candidate.transcription) === undefined
      ? {}
      : { transcription: parseTranscriptionConfig(candidate.transcription) as TranscriptionRoutingConfig }),
    ...(speakers?.engine || speakers?.fromScreen ? { speakers: {
      ...(speakers.engine ? { engine: speakers.engine as SpeakerEngineName } : {}),
      ...(speakers.fromScreen ? { fromScreen: speakers.fromScreen as SpeakerNamesFromScreen } : {}),
    } } : {}),
  };
}

/** Names come from the screen unless the owner turned it off. */
export function speakerNamesFromScreen(config: SeashellConfig): boolean {
  return config.speakers?.fromScreen !== 'off';
}

function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return path;
}

export function resolveLibraryDir(
  override?: string,
  env: NodeJS.ProcessEnv = process.env,
  config: SeashellConfig = loadConfig(),
): string {
  const configured = override || env.SEASHELL_LIBRARY_DIR || config.libraryDir || join(
    homedir(),
    'Documents',
    'Sea Shell',
    'Transcripts',
  );
  const expanded = expandHome(configured);
  return isAbsolute(expanded) ? expanded : resolve(expanded);
}

export function resolveSaveByDefault(config: SeashellConfig = loadConfig()): boolean {
  return config.saveByDefault ?? true;
}

function writeConfigFile(path: string, next: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), `.config.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

export function updateSpeakerEngine(engine: SpeakerEngineName, path = defaultConfigPath()): void {
  updateSpeakersConfig({ engine }, path);
}

/** Change one speaker setting, keeping the others. */
export function updateSpeakersConfig(
  patch: { engine?: SpeakerEngineName; fromScreen?: SpeakerNamesFromScreen }, path = defaultConfigPath(),
): SeashellConfig {
  let raw: Record<string, unknown> = {};
  if (existsSync(path)) {
    loadConfig(path);
    raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  }
  const current = raw.speakers && typeof raw.speakers === 'object' && !Array.isArray(raw.speakers) ? raw.speakers as Record<string, unknown> : {};
  writeConfigFile(path, { ...raw, speakers: { ...current, ...patch } });
  return loadConfig(path);
}

export function updateMeetingConfig(
  patch: SeashellMeetingConfig,
  path = defaultConfigPath(),
): SeashellConfig {
  let raw: Record<string, unknown> = {};
  if (existsSync(path)) {
    loadConfig(path);
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      raw = parsed as Record<string, unknown>;
    }
  }
  const currentMeeting = raw.meeting && typeof raw.meeting === 'object' && !Array.isArray(raw.meeting)
    ? raw.meeting as Record<string, unknown>
    : {};
  const next = {
    ...raw,
    meeting: {
      ...currentMeeting,
      ...patch,
      ...(patch.calendar === undefined
        ? {}
        : {
            calendar: {
              ...(currentMeeting.calendar && typeof currentMeeting.calendar === 'object'
                ? currentMeeting.calendar as Record<string, unknown>
                : {}),
              ...patch.calendar,
            },
          }),
      ...(patch.routes === undefined
        ? {}
        : {
            routes: {
              ...(currentMeeting.routes && typeof currentMeeting.routes === 'object'
                ? currentMeeting.routes as Record<string, unknown>
                : {}),
              ...patch.routes,
            },
          }),
      ...(patch.automation === undefined
        ? {}
        : {
            automation: {
              ...(currentMeeting.automation && typeof currentMeeting.automation === 'object'
                ? currentMeeting.automation as Record<string, unknown>
                : {}),
              ...patch.automation,
            },
          }),
      ...(patch.briefs === undefined
        ? {}
        : {
            briefs: {
              ...(currentMeeting.briefs && typeof currentMeeting.briefs === 'object'
                ? currentMeeting.briefs as Record<string, unknown>
                : {}),
              ...patch.briefs,
            },
          }),
      ...(patch.video === undefined
        ? {}
        : {
            video: {
              ...(currentMeeting.video && typeof currentMeeting.video === 'object'
                ? currentMeeting.video as Record<string, unknown>
                : {}),
              ...patch.video,
            },
          }),
    },
  };
  writeConfigFile(path, next);
  return loadConfig(path);
}

/** Resolve a job-specific route without ever inventing or silently changing a model. */
export function resolveMeetingRoute(
  config: SeashellMeetingConfig | undefined,
  role: MeetingRouteRole,
  override?: Partial<Pick<HumainMeetingRoute, 'backend' | 'model'>>,
): HumainMeetingRoute | undefined {
  const exact = config?.routes?.[role];
  if ((override?.backend === undefined) !== (override?.model === undefined)) {
    throw new Error(`Meeting ${role} route requires both backend and model`);
  }
  const selected = override?.backend && override.model
    ? { backend: override.backend, model: override.model }
    : exact ?? (config?.backend && config.model
      ? { backend: config.backend, model: config.model }
      : undefined);
  const backend = selected?.backend;
  const model = selected?.model;
  if ((config?.backend === undefined) !== (config?.model === undefined)) {
    throw new Error('Shared meeting route requires both backend and model');
  }
  if (!backend || !model) return undefined;
  return {
    ...(!override && exact?.effort !== undefined ? { effort: exact.effort } : {}),
    backend,
    model,
    ...(exact?.maxOutputTokens ?? config?.maxOutputTokens) === undefined
      ? {}
      : { maxOutputTokens: exact?.maxOutputTokens ?? config?.maxOutputTokens },
    ...(exact?.maxBudgetMicrousd ?? config?.maxBudgetMicrousd) === undefined
      ? {}
      : { maxBudgetMicrousd: exact?.maxBudgetMicrousd ?? config?.maxBudgetMicrousd },
    ...(exact?.maxCostMicrousd ?? config?.maxCostMicrousd) === undefined
      ? {}
      : { maxCostMicrousd: exact?.maxCostMicrousd ?? config?.maxCostMicrousd },
  };
}
