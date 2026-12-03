import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import type { MeetingCalendarEvent } from './meeting-artifact.ts';
import type { MeetProbe } from './meet-speakers.ts';
import { terminateManagedChild } from './process-lifecycle.ts';
import { StallClock } from './stall-clock.ts';

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export const MEETING_SIGNALS_HELPER = join(
  PROJECT_ROOT,
  'native',
  'bin',
  'seashell-meeting-signals',
);

/** `manual` is a recording someone started by hand: no app signal ends it, only a stop. */
export type MeetingApplicationKind = 'dedicated' | 'browser' | 'ambiguous' | 'manual';
export type MeetingAutomationMode = 'off' | 'ask' | 'automatic';
export type BrowserMeetingPolicy = 'off' | 'ask' | 'automatic';

export interface MeetingAutomationConfig {
  enabled?: boolean;
  mode?: MeetingAutomationMode;
  browserWithoutCalendar?: BrowserMeetingPolicy;
  confirmationPolls?: number;
  pollSeconds?: number;
  endGraceSeconds?: number;
  cooldownSeconds?: number;
  /** A meeting that reappears within this window continues its saved entry. */
  resumeWindowSeconds?: number;
  maxDurationMinutes?: number;
  launchAtLogin?: boolean;
  /** Per app, by id (facetime, zoom, chrome, safari…): never record, ask first, or record by itself. */
  apps?: Partial<Record<string, AppRecordingPolicy>>;
}

export type AppRecordingPolicy = 'off' | 'ask' | 'automatic';

export const DEFAULT_MEETING_AUTOMATION = Object.freeze({
  enabled: true,
  mode: 'automatic' as const,
  browserWithoutCalendar: 'ask' as const,
  confirmationPolls: 2,
  pollSeconds: 3,
  endGraceSeconds: 20,
  cooldownSeconds: 30,
  resumeWindowSeconds: 180,
  maxDurationMinutes: 240,
  launchAtLogin: false,
});

export interface AudioInputProcess {
  readonly pid: number;
  readonly bundleId: string;
  readonly name: string;
  /**
   * The input devices it records from, by Core Audio UID (call-microphone.ts).
   * Absent when the helper could not name them all, and from helpers before rc37.
   */
  readonly inputDeviceUids?: readonly string[];
}

export interface MeetingSignalSnapshot {
  readonly schemaVersion: 1;
  readonly capturedAtUnixMs: number;
  readonly supported: boolean;
  /**
   * False when Core Audio did not answer for every process, as on an
   * overloaded Mac: an app missing from inputProcesses may still hold its
   * microphone. Helpers built before this said nothing, which reads as complete.
   */
  readonly complete?: boolean;
  readonly frontmostBundleId?: string;
  /** The Mac's default input device, by UID; absent when unread, and from helpers before rc37. */
  readonly defaultInputDeviceUid?: string;
  readonly inputProcesses: readonly AudioInputProcess[];
}

export interface MeetingCandidate {
  readonly id: string;
  readonly appName: string;
  readonly bundleId: string;
  readonly pid: number;
  readonly kind: MeetingApplicationKind;
  readonly title: string;
  readonly calendar?: MeetingCalendarEvent;
  readonly evidence: readonly ('audio-input-process' | 'calendar' | 'frontmost' | 'joined-meet' | 'manual')[];
  readonly requiresConsent: boolean;
}

interface AppPattern {
  readonly id: string;
  readonly name: string;
  readonly kind: MeetingApplicationKind;
  readonly bundleIds: readonly string[];
}

/** The apps Seashell recognises, by the id used in settings. */
export function meetingApps(): ReadonlyArray<{ id: string; name: string; bundleIds: readonly string[] }> {
  return APP_PATTERNS.map(({ id, name, bundleIds }) => ({ id, name, bundleIds }));
}

/** Browsers' bundle IDs: a call in one is a tab, so its window is filmed only while that tab shows. */
export function browserBundleIds(): string[] {
  return APP_PATTERNS.filter((app) => app.kind === 'browser').flatMap((app) => app.bundleIds);
}

const APP_PATTERNS: readonly AppPattern[] = Object.freeze([
  {
    id: 'zoom',
    name: 'Zoom',
    kind: 'dedicated',
    bundleIds: ['us.zoom.xos', 'us.zoom.ZoomPhone'],
  },
  {
    id: 'teams',
    name: 'Microsoft Teams',
    kind: 'dedicated',
    bundleIds: ['com.microsoft.teams2', 'com.microsoft.teams'],
  },
  {
    id: 'webex',
    name: 'Webex',
    kind: 'dedicated',
    bundleIds: ['com.webex.meetingmanager', 'com.cisco.webexmeetingsapp'],
  },
  {
    id: 'facetime',
    name: 'FaceTime',
    kind: 'dedicated',
    bundleIds: ['com.apple.FaceTime', 'com.apple.avconferenced'],
  },
  {
    id: 'slack',
    name: 'Slack',
    kind: 'ambiguous',
    bundleIds: ['com.tinyspeck.slackmacgap'],
  },
  {
    id: 'whatsapp',
    name: 'WhatsApp',
    kind: 'ambiguous',
    bundleIds: ['net.whatsapp.WhatsApp'],
  },
  {
    id: 'chrome',
    name: 'Google Chrome',
    kind: 'browser',
    bundleIds: ['com.google.Chrome'],
  },
  {
    id: 'safari',
    name: 'Safari',
    kind: 'browser',
    bundleIds: ['com.apple.Safari', 'com.apple.WebKit'],
  },
  {
    id: 'arc',
    name: 'Arc',
    kind: 'browser',
    bundleIds: ['company.thebrowser.Browser'],
  },
  {
    id: 'edge',
    name: 'Microsoft Edge',
    kind: 'browser',
    bundleIds: ['com.microsoft.edgemac'],
  },
  {
    id: 'brave',
    name: 'Brave',
    kind: 'browser',
    bundleIds: ['com.brave.Browser'],
  },
  {
    id: 'firefox',
    name: 'Firefox',
    kind: 'browser',
    bundleIds: ['org.mozilla.firefox'],
  },
]);

function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** A device UID as Core Audio gives it, or nothing: a field the helper got wrong never costs the snapshot. */
function deviceUid(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() && value.length <= 512 && !/[\p{Cc}]/u.test(value) ? value : undefined;
}

function deviceUids(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length > 16) return undefined;
  const uids = value.map(deviceUid);
  return uids.every((uid) => uid !== undefined) ? Object.freeze(uids as string[]) : undefined;
}

function safeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return Number(value);
}

export function parseMeetingSignalSnapshot(value: unknown): MeetingSignalSnapshot {
  if (!object(value) || value.schemaVersion !== 1 || typeof value.supported !== 'boolean') {
    throw new Error('Meeting signal helper returned an unsupported snapshot');
  }
  if (!Array.isArray(value.inputProcesses)) {
    throw new Error('Meeting signal helper omitted inputProcesses');
  }
  const inputProcesses = value.inputProcesses.map((raw, index): AudioInputProcess => {
    if (!object(raw) || typeof raw.bundleId !== 'string' || !raw.bundleId.trim() ||
        typeof raw.name !== 'string') {
      throw new Error(`Meeting signal input process ${index} is invalid`);
    }
    const devices = deviceUids(raw.inputDeviceUids);
    return Object.freeze({
      pid: safeInteger(raw.pid, `Meeting signal input process ${index} pid`),
      bundleId: raw.bundleId.trim(),
      name: raw.name.trim(),
      ...(devices ? { inputDeviceUids: devices } : {}),
    });
  });
  return Object.freeze({
    schemaVersion: 1 as const,
    capturedAtUnixMs: safeInteger(value.capturedAtUnixMs, 'Meeting signal capture time'),
    supported: value.supported,
    ...(value.complete === false ? { complete: false } : {}),
    ...(typeof value.frontmostBundleId === 'string' && value.frontmostBundleId.trim()
      ? { frontmostBundleId: value.frontmostBundleId.trim() }
      : {}),
    ...(deviceUid(value.defaultInputDeviceUid) ? { defaultInputDeviceUid: value.defaultInputDeviceUid as string } : {}),
    inputProcesses: Object.freeze(inputProcesses),
  });
}

export function readMeetingSignalSnapshot(
  helperPath = MEETING_SIGNALS_HELPER,
  timeoutMs = 15_000,
): MeetingSignalSnapshot {
  const result = spawnSync(helperPath, [], {
    encoding: 'utf8',
    // CoreAudio's first process-list query can take several seconds on a busy Mac.
    // Long-running consumers use MeetingSignalMonitor and pay this cost only once.
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    maxBuffer: 256_000,
  });
  if (result.error || result.status !== 0) {
    const detail = result.stderr?.trim() || result.error?.message || `exit ${result.status}`;
    throw new Error(`Could not inspect meeting signals: ${detail}`);
  }
  try {
    return parseMeetingSignalSnapshot(JSON.parse(result.stdout));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not parse meeting signals: ${message}`);
  }
}

/**
 * The detector did not answer in time. On a busy Mac that is a reason to back
 * off and to pause live text, never a fact about any call.
 */
export class MeetingSignalTimeout extends Error {}

/** The longest a failing detector waits before it is started again. */
const DETECTOR_RESTART_MAX_MS = 30_000;
/**
 * A detector whose heartbeat is late is slow, not gone: Core Audio's process
 * list can take seconds to answer on a busy Mac, and each new detector is one
 * more Core Audio client starting up. It is respawned only after this long
 * without a snapshot, and each respawn that brings none back waits twice as
 * long, up to DETECTOR_RESPAWN_MAX_MS.
 */
export const DETECTOR_RESPAWN_AFTER_MS = 60_000;
const DETECTOR_RESPAWN_MAX_MS = 5 * 60_000;

type SnapshotListener = (snapshot: MeetingSignalSnapshot) => void;
type ErrorListener = (error: Error) => void;

/**
 * Keep one native CoreAudio process alive and consume its JSONL heartbeat.
 * Re-spawning the helper for every poll repeatedly initializes CoreAudio and can
 * cause both false timeouts and avoidable CPU/audio pressure.
 */
export class MeetingSignalMonitor {
  readonly #helperPath: string;
  readonly #helperArgs: readonly string[];
  readonly #intervalMs: number;
  #child?: ChildProcess;
  #buffer = '';
  #latest?: MeetingSignalSnapshot;
  #listeners = new Set<SnapshotListener>();
  #errorListeners = new Set<ErrorListener>();
  #failure?: Error;
  #restartTimer?: ReturnType<typeof setTimeout>;
  #heartbeatTimer?: ReturnType<typeof setInterval>;
  /** On receipt time, which a late check does not count against the helper (stall-clock.ts). */
  #heartbeat: StallClock;
  /** Restarts since the last snapshot: each waits twice as long, so a struggling Core Audio is not hammered. */
  #restarts = 0;
  /** Silent detectors replaced since the last snapshot: each is given twice as long. */
  #respawns = 0;
  /** The heartbeat is late and that was said; cleared by the next snapshot. */
  #slow = false;
  readonly #respawnAfterMs: number;
  #stopped = true;

  constructor(helperPath = MEETING_SIGNALS_HELPER, intervalMs = 3_000, helperArgs: readonly string[] = [],
    options: { readonly respawnAfterMs?: number } = {}) {
    this.#helperPath = helperPath;
    this.#helperArgs = [...helperArgs];
    this.#intervalMs = Math.max(250, Math.min(60_000, Math.round(intervalMs)));
    this.#heartbeat = new StallClock(this.#intervalMs, performance.now());
    this.#respawnAfterMs = options.respawnAfterMs ?? DETECTOR_RESPAWN_AFTER_MS;
  }

  start(): void {
    if (this.#child || this.#restartTimer) return;
    this.#stopped = false;
    this.#failure = undefined;
    this.#latest = undefined;
    this.#buffer = '';
    this.#slow = false;
    this.#heartbeat.reset(performance.now());
    this.#heartbeatTimer ??= setInterval(() => this.checkHeartbeat(), this.#intervalMs);
    const child = spawn(this.#helperPath, [
      ...this.#helperArgs,
      '--watch',
      '--interval-ms',
      String(this.#intervalMs),
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    this.#child = child;
    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      if (this.#child === child) this.consume(chunk);
    });
    child.stderr!.on('data', (chunk: string) => {
      if (this.#child !== child) return;
      const message = chunk.trim();
      if (message) this.fail(new Error(`Meeting signal detector: ${message}`));
    });
    child.on('error', (error) => {
      if (this.#child !== child) return;
      this.#child = undefined;
      this.fail(new Error(`Could not start meeting signal detector: ${error.message}`));
      this.scheduleRestart();
    });
    child.on('exit', (code, signal) => {
      if (this.#child !== child) return;
      this.#child = undefined;
      this.fail(new Error(`Meeting signal detector stopped (${signal ?? `exit ${code}`})`));
      this.scheduleRestart();
    });
  }

  latest(): MeetingSignalSnapshot {
    this.checkHeartbeat();
    if (this.#failure) throw this.#failure;
    if (this.#latest) return this.#latest;
    throw new Error('Meeting signal detector is still starting');
  }

  async waitForSnapshot(timeoutMs = 15_000): Promise<MeetingSignalSnapshot> {
    this.start();
    this.checkHeartbeat();
    if (this.#failure) throw this.#failure;
    if (this.#latest) return this.#latest;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        removeSnapshot();
        removeError();
        callback();
      };
      const removeSnapshot = this.subscribe((snapshot) => finish(() => resolve(snapshot)));
      const removeError = this.onError((error) => finish(() => reject(error)));
      const timeout = setTimeout(() => finish(() => reject(new MeetingSignalTimeout(
        `Meeting signal detector did not become ready within ${Math.ceil(timeoutMs / 1_000)} seconds`,
      ))), timeoutMs);
    });
  }

  subscribe(listener: SnapshotListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  onError(listener: ErrorListener): () => void {
    this.#errorListeners.add(listener);
    return () => this.#errorListeners.delete(listener);
  }

  stop(): void {
    this.#stopped = true;
    if (this.#restartTimer) clearTimeout(this.#restartTimer);
    this.#restartTimer = undefined;
    if (this.#heartbeatTimer) clearInterval(this.#heartbeatTimer);
    this.#heartbeatTimer = undefined;
    const child = this.#child;
    this.#child = undefined;
    this.#latest = undefined;
    this.#buffer = '';
    this.fail(new Error('Meeting signal detector stopped'));
    if (child) void terminateManagedChild(child);
  }

  private consume(chunk: string): void {
    this.#buffer += chunk;
    const lines = this.#buffer.split('\n');
    this.#buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const snapshot = parseMeetingSignalSnapshot(JSON.parse(line));
        this.#heartbeat.data(performance.now());
        this.#restarts = 0;
        this.#respawns = 0;
        this.#slow = false;
        this.#latest = snapshot;
        this.#failure = undefined;
        for (const listener of this.#listeners) listener(snapshot);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.fail(new Error(`Could not parse meeting signals: ${message}`));
      }
    }
  }

  private fail(error: Error): void {
    this.#failure = error;
    for (const listener of this.#errorListeners) listener(error);
  }

  private checkHeartbeat(): void {
    if (this.#stopped || !this.#child) return;
    // Use receipt time: a native wall-clock adjustment must not extend a lease
    // on stale evidence. Three missed intervals allow normal scheduling jitter.
    const silent = this.#heartbeat.silentFor(performance.now());
    if (silent <= Math.max(1_000, this.#intervalMs * 3)) return;
    // Late: the last snapshot is no longer evidence, and polls hear why. The
    // detector keeps running; its next snapshot ends this.
    this.#latest = undefined;
    if (!this.#slow) {
      this.#slow = true;
      this.fail(new MeetingSignalTimeout('Meeting signal detector heartbeat timed out'));
    }
    if (silent < Math.min(DETECTOR_RESPAWN_MAX_MS, this.#respawnAfterMs * 2 ** this.#respawns)) return;
    const child = this.#child;
    this.#child = undefined;
    this.#respawns += 1;
    void terminateManagedChild(child);
    this.scheduleRestart();
  }

  private scheduleRestart(): void {
    if (this.#stopped || this.#restartTimer) return;
    const delay = Math.min(DETECTOR_RESTART_MAX_MS, 1_000 * 2 ** this.#restarts);
    this.#restarts += 1;
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = undefined;
      if (!this.#stopped) this.start();
    }, delay);
  }
}

function bundleMatches(actual: string, expected: string): boolean {
  const normalized = actual.toLocaleLowerCase('en-US');
  const prefix = expected.toLocaleLowerCase('en-US');
  return normalized === prefix || normalized.startsWith(`${prefix}.`);
}

function patternFor(bundleId: string): AppPattern | undefined {
  return APP_PATTERNS.find((pattern) => (
    pattern.bundleIds.some((candidate) => bundleMatches(bundleId, candidate))
  ));
}

/** A browser a web call can run in, or one of its helper processes. */
export function isBrowserApplication(bundleId: string): boolean {
  return patternFor(bundleId)?.kind === 'browser';
}

/** Browsers capture audio in helper processes: Safari's microphone belongs to
 * com.apple.WebKit.GPU and Chrome's to com.google.Chrome.helper. Compare the
 * application family, never the literal bundle ID of the browser itself. */
export function sameApplicationFamily(left: string, right: string): boolean {
  const pattern = patternFor(left);
  return pattern ? pattern === patternFor(right) : bundleMatches(left, right);
}

/** Only a complete inspection can prove a different call replaced this one.
 * A positive call on a partial inspection can coexist with an unreadable old
 * call; it must use the normal grace period instead of proving departure. */
export function hasConfirmedMeetingEnd(candidate: MeetingCandidate | undefined, meet?: MeetProbe): boolean {
  if (!candidate?.evidence.includes('joined-meet') || !meet) return false;
  return (meet.state === 'idle' && (meet.source !== 'google-meet-accessibility' || meet.absenceConfirmed === true)) || Boolean(meet.state === 'connected' && meet.snapshot?.joined && meet.browser &&
    candidate.id !== `meet:${meet.browser}:${meet.snapshot.meeting}`);
}

/**
 * Whether a poll could not tell if the call being followed is still on. A
 * detector that timed out or is restarting, a process list Core Audio only
 * half answered, or a Meet page that could not be read is not the call
 * ending. Only positive evidence is: a complete reading in which the call's
 * app no longer holds the microphone, another call seen in its place, or
 * Meet's page saying the call left (confirmedEnd).
 */
export function followedCallUnobserved(
  followed: MeetingCandidate | undefined,
  candidate: MeetingCandidate | undefined,
  snapshot: MeetingSignalSnapshot,
  confirmedEnd = false,
): boolean {
  if (!followed || followed.kind === 'manual' || confirmedEnd || candidate?.id === followed.id) return false;
  // Nothing about the followed app can be proven from a partial reading, whatever else it shows.
  if (!snapshot.supported || snapshot.complete === false) return true;
  if (candidate) return false;
  // Its app still holds the microphone, it just no longer resolves as a call.
  return snapshot.inputProcesses.some((process) => sameApplicationFamily(process.bundleId, followed.bundleId));
}

/**
 * The followed call's app has let go of the microphone and nothing else took
 * its place: a complete reading shows no call holding it. While the end grace
 * runs, Seashell should hold no microphone either.
 */
export function callReleasedMicrophone(
  followed: MeetingCandidate | undefined,
  candidate: MeetingCandidate | undefined,
  snapshot: MeetingSignalSnapshot,
): boolean {
  if (!followed || followed.kind === 'manual' || candidate || !snapshot.supported || snapshot.complete === false) return false;
  return !snapshot.inputProcesses.some((process) => sameApplicationFamily(process.bundleId, followed.bundleId));
}

/** Losing a readable Meet tree is not a new audio-only meeting. Preserve an
 * already recording call while its browser still owns microphone input. This
 * never starts capture or overrides a known end. Losing permission to read
 * names does not revoke permission to keep recording the existing audio.
 * Without either UI or audio evidence, the controller's normal grace applies.
 * `held` is a just-ended call that may still resume into its saved entry. */
export function preserveMeetingCandidateDuringObservationGap(
  candidate: MeetingCandidate | undefined,
  state: MeetingAutomationState,
  snapshot: MeetingSignalSnapshot,
  meet?: MeetProbe,
  held?: MeetingCandidate,
): MeetingCandidate | undefined {
  const active = state.phase === 'recording' || state.phase === 'ending' ? state.candidate : held;
  // A call recorded from its browser's microphone that Meet later becomes
  // readable for is the same call, not a second one starting.
  if (active?.evidence.includes('audio-input-process') && active.kind === 'browser' &&
      candidate?.evidence.includes('joined-meet') && sameApplicationFamily(candidate.bundleId, active.bundleId)) {
    return Object.freeze({ ...active, pid: candidate.pid || active.pid });
  }
  const unobservable = meet?.state === 'unavailable' || meet?.state === 'permission' ||
    (meet?.state === 'idle' && meet.source === 'google-meet-accessibility' && meet.absenceConfirmed !== true);
  if (!active?.evidence.includes('joined-meet') || !unobservable ||
      meet?.snapshot?.joined || !snapshot.supported) return candidate;
  const input = snapshot.inputProcesses.find(process => sameApplicationFamily(process.bundleId, active.bundleId));
  return input ? Object.freeze({ ...active, pid: input.pid }) : candidate;
}

const VIDEO_CALL_HOSTS = ['meet.google.com', 'zoom.us', 'teams.microsoft.com', 'teams.live.com', 'webex.com', 'whereby.com', 'around.co'];

/** A calendar event that is itself a video call, by its join link or location. */
export function isVideoCallEvent(calendar?: MeetingCalendarEvent): boolean {
  const text = `${calendar?.joinUrl ?? ''} ${calendar?.location ?? ''}`.toLocaleLowerCase();
  return VIDEO_CALL_HOSTS.some((host) => text.includes(host));
}

/** The services each app's calls run on, by app id. A browser can run any of them. */
const APP_CALL_HOSTS: Readonly<Record<string, readonly string[]>> = {
  zoom: ['zoom.us'],
  teams: ['teams.microsoft.com', 'teams.live.com'],
  webex: ['webex.com'],
};
/** An event counts as the call being recorded only if it starts this close to the recording. */
export const CALENDAR_CALL_START_MS = 10 * 60_000;

function linkHosts(calendar: MeetingCalendarEvent): string[] {
  return `${calendar.joinUrl ?? ''} ${calendar.location ?? ''}`.match(/https?:\/\/[^\s<>"]+/giu)?.flatMap((link) => {
    try { return [new URL(link).hostname.toLocaleLowerCase()]; } catch { return []; }
  }) ?? [];
}

/**
 * Whether the calendar event attached to a call is provably that call, so its
 * invitees may cap how many voices it has. The nearest event in the window is
 * not proof: a small meeting beside a large call would cap the call at two
 * voices. Proof is the event's Meet link naming the call joined in the
 * browser, or a join link on the app's own service with the event starting
 * within 10 minutes of the recording.
 */
export function calendarEventIsThisCall(
  candidate: Pick<MeetingCandidate, 'id' | 'bundleId' | 'kind' | 'calendar'>,
  recordingStartedAtUnixMs: number,
): boolean {
  const calendar = candidate.calendar;
  if (!calendar) return false;
  // A joined Meet call is named by its code, as resolveMeetingCandidate matched it.
  const meet = /^meet:[^:]+:(.+)$/su.exec(candidate.id)?.[1];
  if (meet) return calendar.joinUrl?.includes(`meet.google.com${meet}`) === true;
  const start = Date.parse(calendar.startAt);
  if (!Number.isFinite(start) || Math.abs(start - recordingStartedAtUnixMs) > CALENDAR_CALL_START_MS) return false;
  const app = patternFor(candidate.bundleId);
  const hosts = candidate.kind === 'browser' && app?.kind === 'browser' ? VIDEO_CALL_HOSTS : app ? APP_CALL_HOSTS[app.id] ?? [] : [];
  return linkHosts(calendar).some((host) => hosts.some((service) => host === service || host.endsWith(`.${service}`)));
}

/** Calendar alone never starts capture. A joined Meet call also works with the mic muted. */
export function resolveMeetingCandidate(
  snapshot: MeetingSignalSnapshot,
  calendar?: MeetingCalendarEvent,
  automation: MeetingAutomationConfig = DEFAULT_MEETING_AUTOMATION,
  meet?: MeetProbe,
): MeetingCandidate | undefined {
  if (automation.enabled === false || automation.mode === 'off') return undefined;
  const policy = (id: string) => automation.apps?.[id];
  if (meet?.snapshot?.joined && meet.browser && policy(meet.browser) !== 'off') {
    const bundleId = meet.browser === 'chrome' ? 'com.google.Chrome' : 'com.apple.Safari';
    // Only attach a calendar event when its URL identifies this call.
    const matchingCalendar = calendar?.joinUrl?.includes(`meet.google.com${meet.snapshot.meeting}`)
      ? calendar : undefined;
    return Object.freeze({
      id: `meet:${meet.browser}:${meet.snapshot.meeting}`,
      appName: 'Google Meet', bundleId,
      pid: snapshot.inputProcesses.find(p => sameApplicationFamily(p.bundleId, bundleId))?.pid ?? 0,
      kind: 'browser' as const,
      title: matchingCalendar?.title?.trim() || 'Google Meet',
      ...(matchingCalendar ? { calendar: matchingCalendar } : {}),
      evidence: Object.freeze(['joined-meet' as const, ...(matchingCalendar ? ['calendar' as const] : [])]),
      requiresConsent: policy(meet.browser) === 'ask' || (automation.mode === 'ask' && policy(meet.browser) !== 'automatic'),
    });
  }
  if (!snapshot.supported) return undefined;
  const mapped = snapshot.inputProcesses.flatMap((process) => {
    const pattern = patternFor(process.bundleId);
    return pattern && policy(pattern.id) !== 'off' ? [{ process, pattern }] : [];
  });
  const ranked = mapped.toSorted((left, right) => {
    const weight = (kind: MeetingApplicationKind) => kind === 'dedicated' ? 3 : kind === 'browser' ? 2 : 1;
    const frontmost = (bundleId: string) => snapshot.frontmostBundleId &&
      bundleMatches(bundleId, snapshot.frontmostBundleId) ? 1 : 0;
    return weight(right.pattern.kind) - weight(left.pattern.kind) ||
      frontmost(right.process.bundleId) - frontmost(left.process.bundleId) ||
      left.process.pid - right.process.pid;
  });
  const selected = ranked[0];
  if (!selected) return undefined;
  const browserPolicy = automation.browserWithoutCalendar ??
    DEFAULT_MEETING_AUTOMATION.browserWithoutCalendar;
  if (!calendar && selected.pattern.kind === 'browser' && browserPolicy === 'off') return undefined;
  const frontmost = snapshot.frontmostBundleId !== undefined &&
    bundleMatches(selected.process.bundleId, snapshot.frontmostBundleId);
  // A connected reader seeing no joined call must not auto-record a prejoin
  // preview or a voice form. A video call on the calendar right now is the
  // exception: Meet is often unreadable (full screen, another desktop, a
  // background tab), and missing the call costs far more than recording its lobby.
  // Someone who chose to record every browser call has already answered.
  const appPolicy = policy(selected.pattern.id);
  const requiresConsent = appPolicy === 'automatic' ? false : appPolicy === 'ask' || automation.mode === 'ask' ||
    Boolean(meet && browserPolicy !== 'automatic' && !isVideoCallEvent(calendar) &&
      selected.pattern.kind === 'browser' && ['chrome', 'safari'].includes(selected.pattern.id)) || (!calendar && (
      selected.pattern.kind === 'ambiguous' ||
      (selected.pattern.kind === 'browser' && browserPolicy !== 'automatic')
    ));
  return Object.freeze({
    id: `audio:${selected.pattern.id}`,
    appName: selected.pattern.name,
    bundleId: selected.process.bundleId,
    pid: selected.process.pid,
    kind: selected.pattern.kind,
    title: calendar?.title?.trim() || `${selected.pattern.name} meeting`,
    ...(calendar ? { calendar } : {}),
    evidence: Object.freeze([
      'audio-input-process' as const,
      ...(calendar ? ['calendar' as const] : []),
      ...(frontmost ? ['frontmost' as const] : []),
    ]),
    requiresConsent,
  });
}

export type MeetingAutomationPhase =
  | 'watching'
  | 'confirming'
  | 'awaiting-consent'
  | 'recording'
  | 'ending'
  | 'cooldown';

export type MeetingAutomationAction =
  | { readonly kind: 'none' }
  | { readonly kind: 'suggest'; readonly candidate: MeetingCandidate }
  | { readonly kind: 'start'; readonly candidate: MeetingCandidate }
  | { readonly kind: 'finish'; readonly candidate: MeetingCandidate; readonly reason: 'signal-ended' | 'maximum-duration' };

export interface MeetingAutomationState {
  readonly phase: MeetingAutomationPhase;
  readonly candidate?: MeetingCandidate;
  readonly confirmations: number;
  readonly recordingStartedAtUnixMs?: number;
  readonly missingSinceUnixMs?: number;
  readonly cooldownUntilUnixMs?: number;
  /** Stopped by hand: stays stopped while this same call continues. */
  readonly stoppedByHand?: boolean;
}

const NONE = Object.freeze({ kind: 'none' as const });

/** Deterministic hysteresis controller; all system reads and side effects stay outside. */
export class MeetingAutomationController {
  #state: MeetingAutomationState = Object.freeze({ phase: 'watching', confirmations: 0 });
  readonly #config: Required<Omit<MeetingAutomationConfig, 'launchAtLogin' | 'resumeWindowSeconds' | 'apps'>>;

  constructor(config: MeetingAutomationConfig = {}) {
    this.#config = {
      enabled: config.enabled ?? DEFAULT_MEETING_AUTOMATION.enabled,
      mode: config.mode ?? DEFAULT_MEETING_AUTOMATION.mode,
      browserWithoutCalendar: config.browserWithoutCalendar ?? DEFAULT_MEETING_AUTOMATION.browserWithoutCalendar,
      confirmationPolls: config.confirmationPolls ?? DEFAULT_MEETING_AUTOMATION.confirmationPolls,
      pollSeconds: config.pollSeconds ?? DEFAULT_MEETING_AUTOMATION.pollSeconds,
      endGraceSeconds: config.endGraceSeconds ?? DEFAULT_MEETING_AUTOMATION.endGraceSeconds,
      cooldownSeconds: config.cooldownSeconds ?? DEFAULT_MEETING_AUTOMATION.cooldownSeconds,
      maxDurationMinutes: config.maxDurationMinutes ?? DEFAULT_MEETING_AUTOMATION.maxDurationMinutes,
    };
  }

  get state(): MeetingAutomationState {
    return this.#state;
  }

  /**
   * `unobserved` says this poll could not tell whether the followed call is
   * still on (followedCallUnobserved). It neither counts toward the end grace
   * nor resets it: a call ends on positive evidence at both ends of the grace
   * period, with nothing in between saying it is still on.
   */
  step(candidate: MeetingCandidate | undefined, nowUnixMs = Date.now(), confirmedEnd = false, unobserved = false): MeetingAutomationAction {
    if (!this.#config.enabled || this.#config.mode === 'off') {
      this.#state = Object.freeze({ phase: 'watching', confirmations: 0 });
      return NONE;
    }
    if (this.#state.phase === 'cooldown' && this.#state.stoppedByHand) {
      // Someone stopped this call; it does not restart until it has really ended.
      if (candidate?.id === this.#state.candidate?.id) {
        this.#state = Object.freeze({ ...this.#state, missingSinceUnixMs: undefined });
        return NONE;
      }
      // A detector timeout is not the call ending: it stays stopped.
      if (unobserved) return NONE;
      const missingSince = this.#state.missingSinceUnixMs ?? nowUnixMs;
      if (nowUnixMs - missingSince < this.#config.endGraceSeconds * 1_000) {
        this.#state = Object.freeze({ ...this.#state, missingSinceUnixMs: missingSince });
        return NONE;
      }
      this.#state = Object.freeze({ phase: 'watching', confirmations: 0 });
    }
    if (this.#state.phase === 'cooldown') {
      if (nowUnixMs < (this.#state.cooldownUntilUnixMs ?? 0) &&
          (!candidate || candidate.id === this.#state.candidate?.id)) return NONE;
      this.#state = Object.freeze({ phase: 'watching', confirmations: 0 });
    }
    if (this.#state.phase === 'recording' || this.#state.phase === 'ending') {
      if (confirmedEnd && this.#state.candidate) {
        const ending = this.#state.candidate;
        this.reset();
        return Object.freeze({ kind: 'finish', candidate: ending, reason: 'signal-ended' });
      }
      const startedAt = this.#state.recordingStartedAtUnixMs ?? nowUnixMs;
      // A recording started by hand ends by hand, or at the maximum length.
      if (this.#state.candidate?.kind === 'manual') {
        if (nowUnixMs - startedAt < this.#config.maxDurationMinutes * 60_000) return NONE;
        const ending = this.#state.candidate;
        this.reset();
        return Object.freeze({ kind: 'finish' as const, candidate: ending, reason: 'maximum-duration' as const });
      }
      const active = candidate?.id === this.#state.candidate?.id;
      if (nowUnixMs - startedAt >= this.#config.maxDurationMinutes * 60_000) {
        const ending = this.#state.candidate;
        if (!ending) return NONE;
        this.beginCooldown(nowUnixMs);
        return Object.freeze({ kind: 'finish' as const, candidate: ending, reason: 'maximum-duration' as const });
      }
      if (active) {
        this.#state = Object.freeze({
          ...this.#state,
          phase: 'recording',
          candidate,
          missingSinceUnixMs: undefined,
        });
        return NONE;
      }
      if (unobserved) return NONE;
      const missingSince = this.#state.missingSinceUnixMs ?? nowUnixMs;
      if (nowUnixMs - missingSince < this.#config.endGraceSeconds * 1_000) {
        this.#state = Object.freeze({ ...this.#state, phase: 'ending', missingSinceUnixMs: missingSince });
        return NONE;
      }
      const ending = this.#state.candidate;
      if (!ending) return NONE;
      // No cooldown: if the same call comes back, the watcher resumes its
      // saved entry rather than starting a second recording.
      this.reset();
      return Object.freeze({ kind: 'finish' as const, candidate: ending, reason: 'signal-ended' as const });
    }
    if (this.#state.phase === 'awaiting-consent') {
      if (candidate?.id === this.#state.candidate?.id) {
        this.#state = Object.freeze({ ...this.#state, candidate });
      } else if (!unobserved) {
        this.#state = Object.freeze({ phase: 'watching', confirmations: 0 });
      }
      return NONE;
    }
    if (!candidate) {
      this.#state = Object.freeze({ phase: 'watching', confirmations: 0 });
      return NONE;
    }
    const confirmations = this.#state.candidate?.id === candidate.id
      ? this.#state.confirmations + 1
      : 1;
    if (confirmations < this.#config.confirmationPolls) {
      this.#state = Object.freeze({ phase: 'confirming', candidate, confirmations });
      return NONE;
    }
    if (candidate.requiresConsent) {
      this.#state = Object.freeze({ phase: 'awaiting-consent', candidate, confirmations });
      return Object.freeze({ kind: 'suggest' as const, candidate });
    }
    this.#state = Object.freeze({
      phase: 'recording',
      candidate,
      confirmations,
      recordingStartedAtUnixMs: nowUnixMs,
    });
    return Object.freeze({ kind: 'start' as const, candidate });
  }

  approve(nowUnixMs = Date.now()): MeetingCandidate | undefined {
    if (this.#state.phase !== 'awaiting-consent' || !this.#state.candidate) return undefined;
    const candidate = this.#state.candidate;
    this.#state = Object.freeze({
      ...this.#state,
      phase: 'recording',
      recordingStartedAtUnixMs: nowUnixMs,
      missingSinceUnixMs: undefined,
    });
    return candidate;
  }

  decline(nowUnixMs = Date.now()): void {
    this.beginCooldown(nowUnixMs);
  }

  /** Record now, by hand. A call already being asked about is that call. */
  startByHand(candidate: MeetingCandidate, nowUnixMs = Date.now()): MeetingCandidate | undefined {
    if (this.#state.phase === 'recording' || this.#state.phase === 'ending') return undefined;
    if (this.#state.phase === 'awaiting-consent') return this.approve(nowUnixMs);
    this.#state = Object.freeze({ phase: 'recording', candidate, confirmations: 0, recordingStartedAtUnixMs: nowUnixMs });
    return candidate;
  }

  /** Stop now, by hand. The same call is not recorded again until it ends. */
  stopByHand(nowUnixMs = Date.now()): MeetingCandidate | undefined {
    if (this.#state.phase !== 'recording' && this.#state.phase !== 'ending') return undefined;
    const stopped = this.#state.candidate;
    if (!stopped || stopped.kind === 'manual') this.reset();
    else this.#state = Object.freeze({ phase: 'cooldown', candidate: stopped, confirmations: 0, stoppedByHand: true,
      cooldownUntilUnixMs: nowUnixMs });
    return stopped;
  }

  reset(): void {
    this.#state = Object.freeze({ phase: 'watching', confirmations: 0 });
  }

  private beginCooldown(nowUnixMs: number): void {
    this.#state = Object.freeze({
      phase: 'cooldown',
      candidate: this.#state.candidate,
      confirmations: 0,
      cooldownUntilUnixMs: nowUnixMs + this.#config.cooldownSeconds * 1_000,
    });
  }
}
