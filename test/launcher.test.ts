import { afterEach, beforeEach, expect, test } from 'bun:test';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';

/**
 * The launcher (the repository's `seashell` script) with a pretend bun and a pretend newer
 * Seashell. Nothing here runs the real app or touches the real Homebrew install.
 */
const LAUNCHER = fileURLToPath(new URL('../seashell', import.meta.url));

let root = '';
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'seashell-launcher-'));
  // The installed launcher, beside the src/cli.tsx it runs.
  mkdirSync(join(root, 'old', 'libexec', 'src'), { recursive: true });
  copyFileSync(LAUNCHER, join(root, 'old', 'libexec', 'seashell'));
  chmodSync(join(root, 'old', 'libexec', 'seashell'), 0o755);
  // A bun that says what it was asked and with what, leaves a place, and exits as told.
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'bin', 'bun'), `#!/bin/bash
printf '%s\\n' "bun $*" >> "$LOG"
printf '%s\\n' "resume-file=\${SEASHELL_RESUME_FILE:-none}" >> "$LOG"
printf '%s\\n' "node-env=\${NODE_ENV:-unset}" >> "$LOG"
[ -n "$SEASHELL_RESUME_FILE" ] && [ -n "$PLACE" ] && printf '%s' "$PLACE" > "$SEASHELL_RESUME_FILE"
exit "\${BUN_EXIT:-0}"
`, { mode: 0o755 });
  // The newer Seashell Homebrew installed: its opt libexec, and the wrapper beside it.
  mkdirSync(join(root, 'opt', 'libexec'), { recursive: true });
  mkdirSync(join(root, 'opt', 'bin'));
  writeFileSync(join(root, 'opt', 'bin', 'seashell'), `#!/bin/bash
printf '%s\\n' "newer $# resume=\${SEASHELL_RESUME:-none} file=\${SEASHELL_RESUME_FILE:-none}" >> "$LOG"
exit 0
`, { mode: 0o755 });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function launch(args: string[], env: Record<string, string> = {}) {
  const log = join(root, 'log');
  writeFileSync(log, '');
  const result = Bun.spawnSync(['/bin/bash', join(root, 'old', 'libexec', 'seashell'), ...args], {
    env: { PATH: `${join(root, 'bin')}:/usr/bin:/bin`, HOME: root, TMPDIR: root, LOG: log,
      SEASHELL_MANAGED_BY: 'homebrew', SEASHELL_PACKAGE_ROOT: join(root, 'opt', 'libexec'), ...env },
    stdout: 'pipe', stderr: 'pipe',
  });
  const lines = readFileSync(log, 'utf8').trim().split('\n');
  const file = lines.find((line) => line.startsWith('resume-file='))?.slice('resume-file='.length);
  return { code: result.exitCode, lines, file };
}

test('the app that steps aside opens the newer Seashell in its place, with its place, and leaves no file behind', () => {
  const { code, lines, file } = launch([], { BUN_EXIT: '75', PLACE: '{"meetingId":"acme-call","tab":"transcript"}' });
  expect(code).toBe(0);
  expect(lines[0]).toBe('bun run src/cli.tsx');
  expect(file).not.toBe('none');
  expect(lines.at(-1)).toBe('newer 0 resume={"meetingId":"acme-call","tab":"transcript"} file=none');
  expect(existsSync(file!)).toBe(false);
});

test('an app that quits, or fails, leaves with its own status and nothing else opens', () => {
  for (const status of ['0', '3']) {
    const { code, lines, file } = launch([], { BUN_EXIT: status });
    expect(code).toBe(Number(status));
    expect(lines.some((line) => line.startsWith('newer'))).toBe(false);
    expect(existsSync(file!)).toBe(false);
  }
});

test('with no newer Seashell to open, 75 is only a status', () => {
  rmSync(join(root, 'opt', 'bin', 'seashell'));
  const { code, lines } = launch([], { BUN_EXIT: '75' });
  expect(code).toBe(75);
  expect(lines.some((line) => line.startsWith('newer'))).toBe(false);
});

test('a command, or an app not opened from Homebrew, runs as bun itself and is never reopened', () => {
  const command = launch(['meeting', 'watch', 'status'], { BUN_EXIT: '75' });
  expect(command.code).toBe(75);
  expect(command.lines).toEqual(['bun run src/cli.tsx meeting watch status', 'resume-file=none', 'node-env=production']);
  const checkout = launch([], { BUN_EXIT: '75', SEASHELL_MANAGED_BY: '' });
  expect(checkout.code).toBe(75);
  expect(checkout.lines).toEqual(['bun run src/cli.tsx', 'resume-file=none', 'node-env=production']);
});

test("the launcher opens Seashell on React's production build, chosen before bun starts, unless NODE_ENV says otherwise", () => {
  for (const args of [[], ['status']]) {
    expect(launch(args).lines).toContain('node-env=production');
    expect(launch(args, { NODE_ENV: 'development' }).lines).toContain('node-env=development');
  }
});
