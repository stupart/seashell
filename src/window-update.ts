import { dlopen } from 'bun:ffi';
import { accessSync, appendFileSync, constants, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';

/**
 * An open window that moves itself onto a newer Seashell.
 *
 * Homebrew installs each version in a Cellar folder of its own and points the opt path,
 * SEASHELL_PACKAGE_ROOT, at the newest, while an open window keeps running the folder it
 * started from, which a cleanup may later delete. The launcher (the repository's `seashell`
 * script) gives an app it opened from Homebrew a file for its place, SEASHELL_RESUME_FILE.
 * Once the app finds a newer install and is idle, it writes its place there and exits with
 * RELOAD_EXIT_CODE; the launcher then opens the newer Seashell, which reopens at that place
 * and says it was updated. A dev checkout, an install not managed by Homebrew, and any
 * command other than the app itself never do this.
 *
 * Idle, for this, is: nothing being typed, no sheet, picker, question or setup screen open,
 * no recording or job (notes, an answer, an import) in this window, no recording on screen,
 * and no key pressed for two minutes. A recording the background recorder makes elsewhere is
 * another process, which the reload never touches.
 *
 * The same way out gives memory back. A window open for weeks must never take the Mac down:
 * one that holds more than MEMORY_LIMIT_BYTES, once idle, leaves its place, notes why in the
 * window log, and exits with RELOAD_EXIT_CODE, and the launcher opens Seashell again there.
 */

/** "Temporary failure" in sysexits: the window stepped aside for a newer Seashell, which opens in its place. */
export const RELOAD_EXIT_CODE = 75;
/** Someone who pressed a key this recently may be reading: the window waits. */
export const QUIET_BEFORE_UPDATE_MS = 2 * 60_000;
/** How often a window looks for a newer install: two small files, read now and then. */
export const UPDATE_CHECK_MS = 45_000;
/** A window holds about 100 MB. Past this, something in it grows that should not, and it reopens once idle. */
export const MEMORY_LIMIT_BYTES = 1.5 * 1024 ** 3;
/** How often a window weighs itself: one system call. */
export const MEMORY_CHECK_MS = 60_000;

/**
 * The version installed at this root. Homebrew's Cellar folder is named for its formula's version
 * ("1.1.0-rc37"), which tells release candidates apart where package.json says "1.1.0" for all of
 * them; outside a Cellar, package.json says it.
 */
export function installVersion(root: string): string | undefined {
  let real: string;
  try { real = realpathSync(root); } catch { return undefined; }
  const keg = /\/Cellar\/[^/]+\/([^/]+)\/libexec\/?$/u.exec(real)?.[1];
  if (keg) return keg;
  try {
    const version = (JSON.parse(readFileSync(join(real, 'package.json'), 'utf8')) as { version?: unknown }).version;
    return typeof version === 'string' && version.trim() ? version.trim() : undefined;
  } catch { return undefined; }
}

const VERSION = /^v?(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?(?:_(\d+))?$/u;

/** A pre-release's identifier in parts, numbers apart from words, so "rc10" comes after "rc9". */
const runs = (identifier: string) => identifier.match(/\d+|\D+/gu) ?? [];

function comparePrerelease(left: string, right: string): number {
  const a = left.split('.').flatMap(runs), b = right.split('.').flatMap(runs);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const x = a[index], y = b[index];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const numeric = /^\d+$/u.test(x), otherNumeric = /^\d+$/u.test(y);
    // As semver orders them: a number before a word, numbers by value, words by their letters.
    const order = numeric && otherNumeric ? Number(x) - Number(y) : numeric ? -1 : otherNumeric ? 1 : x < y ? -1 : x > y ? 1 : 0;
    if (order) return Math.sign(order);
  }
  return 0;
}

/**
 * Which of two versions is newer, as Homebrew names them: "1.1.0-rc37" after "1.1.0-rc36", "1.1.0" after
 * both, and a formula's revision "1.1.0_1" after "1.1.0". Unreadable versions compare equal: never an update.
 */
export function compareVersions(left: string, right: string): number {
  const a = VERSION.exec(left.trim()), b = VERSION.exec(right.trim());
  if (!a || !b) return 0;
  const mainA = a[1]!.split('.').map(Number), mainB = b[1]!.split('.').map(Number);
  for (let index = 0; index < Math.max(mainA.length, mainB.length); index += 1) {
    const order = (mainA[index] ?? 0) - (mainB[index] ?? 0);
    if (order) return Math.sign(order);
  }
  // A release comes after its own release candidates.
  if (a[2] !== b[2]) {
    if (a[2] === undefined || b[2] === undefined) return a[2] === undefined ? 1 : -1;
    const order = comparePrerelease(a[2], b[2]);
    if (order) return order;
  }
  return Math.sign(Number(a[3] ?? 0) - Number(b[3] ?? 0));
}

/**
 * Whether the launcher opened this window from Homebrew and opens Seashell again in its place when it
 * exits with RELOAD_EXIT_CODE: its place file is there, and so is the launcher it runs then.
 */
export function launcherReopens(env: NodeJS.ProcessEnv = process.env): boolean {
  const root = env.SEASHELL_PACKAGE_ROOT;
  if (env.SEASHELL_MANAGED_BY !== 'homebrew' || !root || !env.SEASHELL_RESUME_FILE) return false;
  // Without it the window would close with nothing in its place.
  try { accessSync(join(root, '..', 'bin', 'seashell'), constants.X_OK); return true; } catch { return false; }
}

/**
 * The newer version Homebrew installed, when this window should move onto it: an app the launcher
 * opened from Homebrew, whose installed Seashell is newer than the one running, with its own
 * launcher there to open. Otherwise nothing, and the window carries on as it is.
 */
export function newerInstall(running: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!running || !launcherReopens(env)) return undefined;
  const installed = installVersion(env.SEASHELL_PACKAGE_ROOT!);
  return installed && compareVersions(installed, running) > 0 ? installed : undefined;
}

function loadUsage() {
  return dlopen('/usr/lib/libSystem.B.dylib', {
    proc_pid_rusage: { args: ['i32', 'i32', 'ptr'], returns: 'i32' },
  });
}
let usage: ReturnType<typeof loadUsage> | undefined;

/**
 * The memory this window holds, as macOS counts it for Activity Monitor and its force-quit warning: the
 * physical footprint, which includes what macOS compressed or swapped out. Resident size leaves those out,
 * and memory nothing touches, as a leak's is, is the first to be swapped out, filling the disk instead.
 */
export function memoryFootprint(): number {
  if (process.platform === 'darwin') {
    try {
      const info = new BigUint64Array(20); // struct rusage_info_v2
      if ((usage ??= loadUsage()).symbols.proc_pid_rusage(process.pid, 2, info) === 0) return Number(info[9]); // ri_phys_footprint
    } catch { /* Then what is resident, as everywhere else. */ }
  }
  return process.memoryUsage().rss;
}

/** Where the window notes what it did by itself, beside the recorder's log. SEASHELL_WINDOW_LOG moves it; tests always do. */
export function windowLogPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.SEASHELL_WINDOW_LOG?.trim() || join(homedir(), 'Library', 'Application Support', 'Sea Shell', 'Logs', 'window.jsonl');
}

/** One line in the window log. Nothing the window does waits on it, or fails with it. */
export function logWindowEvent(event: { event: string } & Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): void {
  try {
    const path = windowLogPath(env);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...event })}\n`, { mode: 0o600 });
  } catch { /* The window still reopens. */ }
}

/** What the window is doing, for whether it can step aside now. */
export interface WindowActivity {
  /** This window records a call itself. */
  recording: boolean;
  /** Something is being typed: a question, a note, a search, a name. */
  typing: boolean;
  /** A sheet, a picker, a question or a setup screen is open. */
  open: boolean;
  /** Notes, an answer, an import or any other job runs in this window. */
  working: boolean;
  /** A recording is on screen, this window's or the background recorder's. */
  recordingInView: boolean;
  lastKeyUnixMs: number;
  nowUnixMs: number;
}

/** Whether the window may close and reopen as the newer Seashell now, losing nothing anyone is doing. */
export function idleForUpdate(activity: WindowActivity): boolean {
  return !activity.recording && !activity.typing && !activity.open && !activity.working && !activity.recordingInView
    && activity.nowUnixMs - activity.lastKeyUnixMs >= QUIET_BEFORE_UPDATE_MS;
}

/** Where the window was, for the newer one to reopen at. */
export interface WindowPlace {
  /** The meeting open, if one was. */
  meetingId?: string;
  tab?: 'notes' | 'transcript' | 'chat';
  /** The list of meetings was open. */
  history?: boolean;
  /** The version the window stepped aside from. */
  from?: string;
  /** It stepped aside to give back memory, this many bytes of it, not for a newer Seashell. */
  memory?: number;
}

/** Leave the window's place for the launcher to hand to the newer Seashell. Says whether it could. */
export function leavePlace(place: WindowPlace, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!env.SEASHELL_RESUME_FILE) return false;
  try { writeFileSync(env.SEASHELL_RESUME_FILE, JSON.stringify(place), { mode: 0o600 }); return true; } catch { return false; }
}

/**
 * The place an older window left, which the launcher passes in SEASHELL_RESUME. Taken once: it
 * leaves the environment, so nothing this window starts sees it.
 */
export function takeResumedPlace(env: NodeJS.ProcessEnv = process.env): WindowPlace | undefined {
  const raw = env.SEASHELL_RESUME;
  delete env.SEASHELL_RESUME;
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const text = (field: unknown) => typeof field === 'string' && field.trim() ? field.trim() : undefined;
    const meetingId = text(value.meetingId), from = text(value.from);
    const tab = value.tab === 'notes' || value.tab === 'transcript' || value.tab === 'chat' ? value.tab : undefined;
    const memory = typeof value.memory === 'number' && Number.isFinite(value.memory) && value.memory > 0 ? value.memory : undefined;
    return { ...(meetingId ? { meetingId } : {}), ...(tab ? { tab } : {}), ...(value.history === true ? { history: true } : {}),
      ...(from ? { from } : {}), ...(memory ? { memory } : {}) };
  } catch { return undefined; }
}
