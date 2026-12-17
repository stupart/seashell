import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// Status checks copy permission-bearing helpers into the runtime folder. Pointed at the
// real one, a test run replaces the installed microphone helper and macOS drops its
// permission, so the next call records only the other side.
process.env.SEASHELL_RUNTIME_DIR ||= mkdtempSync(join(tmpdir(), 'seashell-test-runtime-'));

// Automation approvals are signed with a key from the login Keychain. Tests use a key file beside their own settings.
process.env.SEASHELL_APPROVAL_KEYCHAIN = 'off';

// Naming, forgetting and private meetings change the voice library. Tests get their own, never the one in Application Support.
process.env.SEASHELL_VOICES_DIR ||= mkdtempSync(join(tmpdir(), 'seashell-test-voices-'));

// Vocabulary and briefs sit beside the real library by default. A test that names no library
// must never read the owner's words or write a brief there.
const scratch = mkdtempSync(join(tmpdir(), 'seashell-test-files-'));
process.env.SEASHELL_VOCABULARY_FILE ||= join(scratch, 'Vocabulary.txt');
process.env.SEASHELL_BRIEFS_DIR ||= join(scratch, 'Briefs');

// `seashell note` leaves its notes beside the recorder's command file, and every watch poll
// reads and deletes them. A test's watch must never take a note typed during a real call.
process.env.SEASHELL_MEETING_COMMAND_PATH ||= join(scratch, 'meeting-command.json');

// Live text pauses when the Mac is overloaded. A test's recording must not change with how busy this Mac is.
process.env.SEASHELL_LOAD_PER_CORE ||= '0';

// The recorder publishes its phase in ~/Library/Caches/seashell for other tools, which act on it. No test may write there.
process.env.SEASHELL_RECORDING_STATE_PATH ||= join(scratch, 'recording-state.json');

// A window that reopens to give back memory notes it in a log beside the recorder's. A test's never goes there.
process.env.SEASHELL_WINDOW_LOG ||= join(scratch, 'window.jsonl');
process.env.SEASHELL_LAUNCH_AGENTS_DIR ||= join(scratch, 'LaunchAgents');

// Bun.spawn and spawnSync given no env hand the child the environment bun started with, not process.env as this file
// leaves it, so every fixture a test spawned ran without the isolation above: the real runtime folder, recording state
// and launch agents. A spawn that names no env of its own now gets process.env.
const inherit = <T extends unknown[]>(args: T): T => {
  if (Array.isArray(args[0])) {
    const [command, options] = args as unknown as [string[], Record<string, unknown> | undefined];
    return [command, { ...options, env: options?.env ?? { ...process.env } }] as unknown as T;
  }
  const [options] = args as unknown as [Record<string, unknown>];
  return [{ ...options, env: options.env ?? { ...process.env } }] as unknown as T;
};
const spawn = Bun.spawn;
const spawnSync = Bun.spawnSync;
Object.assign(Bun, {
  spawn: (...args: Parameters<typeof Bun.spawn>) => spawn(...inherit(args)),
  spawnSync: (...args: Parameters<typeof Bun.spawnSync>) => spawnSync(...inherit(args)),
});
