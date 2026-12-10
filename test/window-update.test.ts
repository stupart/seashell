import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';
import {
  compareVersions, idleForUpdate, installVersion, launcherReopens, leavePlace, logWindowEvent, MEMORY_LIMIT_BYTES,
  newerInstall, QUIET_BEFORE_UPDATE_MS, takeResumedPlace, windowLogPath, type WindowActivity,
} from '../src/window-update.ts';

let root = '';
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'seashell-window-update-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A pretend Homebrew: Cellar folders for these versions, and opt pointing at the newest. */
function homebrew(versions: string[], linked = versions.at(-1)!) {
  for (const version of versions) {
    mkdirSync(join(root, 'Cellar', 'seashell', version, 'libexec'), { recursive: true });
    mkdirSync(join(root, 'Cellar', 'seashell', version, 'bin'), { recursive: true });
    // Every release candidate's package.json says the same version.
    writeFileSync(join(root, 'Cellar', 'seashell', version, 'libexec', 'package.json'), JSON.stringify({ version: '1.1.0' }));
    writeFileSync(join(root, 'Cellar', 'seashell', version, 'bin', 'seashell'), '#!/bin/bash\n', { mode: 0o755 });
  }
  mkdirSync(join(root, 'opt'), { recursive: true });
  symlinkSync(join('..', 'Cellar', 'seashell', linked), join(root, 'opt', 'seashell'));
  return {
    running: (version: string) => join(root, 'Cellar', 'seashell', version, 'libexec'),
    env: { SEASHELL_MANAGED_BY: 'homebrew', SEASHELL_PACKAGE_ROOT: join(root, 'opt', 'seashell', 'libexec'),
      SEASHELL_RESUME_FILE: join(root, 'place.json') } as NodeJS.ProcessEnv,
  };
}

test('versions compare as Homebrew names them: release candidates by number, a release after them, revisions last', () => {
  expect(compareVersions('1.1.0-rc37', '1.1.0-rc36')).toBe(1);
  expect(compareVersions('1.1.0-rc36', '1.1.0-rc37')).toBe(-1);
  expect(compareVersions('1.1.0-rc10', '1.1.0-rc9')).toBe(1);
  expect(compareVersions('1.1.0', '1.1.0-rc37')).toBe(1);
  expect(compareVersions('1.2.0-rc1', '1.1.9')).toBe(1);
  expect(compareVersions('1.1.0-rc36_1', '1.1.0-rc36')).toBe(1);
  expect(compareVersions('1.1.0-rc36', '1.1.0-rc36')).toBe(0);
  expect(compareVersions('1.1', '1.1.0')).toBe(0);
  // What cannot be read is never newer.
  expect(compareVersions('HEAD', '1.1.0')).toBe(0);
});

test('an install\'s version is its Cellar folder\'s, since package.json says 1.1.0 for every release candidate', () => {
  const brew = homebrew(['1.1.0-rc36', '1.1.0-rc37']);
  expect(installVersion(brew.running('1.1.0-rc36'))).toBe('1.1.0-rc36');
  // The opt path follows the upgrade.
  expect(installVersion(brew.env.SEASHELL_PACKAGE_ROOT!)).toBe('1.1.0-rc37');
  // A checkout has only its package.json.
  mkdirSync(join(root, 'checkout'));
  writeFileSync(join(root, 'checkout', 'package.json'), JSON.stringify({ version: '1.1.0' }));
  expect(installVersion(join(root, 'checkout'))).toBe('1.1.0');
  expect(installVersion(join(root, 'gone'))).toBeUndefined();
});

test('a window moves only onto a newer Homebrew install its launcher can open', () => {
  const brew = homebrew(['1.1.0-rc36', '1.1.0-rc37']);
  const running = installVersion(brew.running('1.1.0-rc36'));
  expect(newerInstall(running, brew.env)).toBe('1.1.0-rc37');
  // The newest already: nothing to do.
  expect(newerInstall('1.1.0-rc37', brew.env)).toBeUndefined();
  // A dev checkout, or a window its launcher will not reopen, never steps aside.
  expect(newerInstall(running, { ...brew.env, SEASHELL_MANAGED_BY: undefined })).toBeUndefined();
  expect(newerInstall(running, { ...brew.env, SEASHELL_RESUME_FILE: undefined })).toBeUndefined();
  expect(newerInstall(running, { ...brew.env, SEASHELL_PACKAGE_ROOT: undefined })).toBeUndefined();
  // Mid-install, before the newer launcher is there, it waits.
  rmSync(join(root, 'Cellar', 'seashell', '1.1.0-rc37', 'bin', 'seashell'));
  expect(newerInstall(running, brew.env)).toBeUndefined();
});

test('a window steps aside only when nothing is being done in it and nobody has pressed a key for a while', () => {
  const now = Date.now();
  const idle: WindowActivity = { recording: false, typing: false, open: false, working: false, recordingInView: false,
    lastKeyUnixMs: now - QUIET_BEFORE_UPDATE_MS, nowUnixMs: now };
  expect(idleForUpdate(idle)).toBe(true);
  for (const busy of ['recording', 'typing', 'open', 'working', 'recordingInView'] as const) {
    expect(idleForUpdate({ ...idle, [busy]: true })).toBe(false);
  }
  // Someone who just scrolled may be reading.
  expect(idleForUpdate({ ...idle, lastKeyUnixMs: now - 5_000 })).toBe(false);
});

test('the place a window leaves comes back once, in the newer window, and nothing it starts sees it', () => {
  const env: NodeJS.ProcessEnv = { SEASHELL_RESUME_FILE: join(root, 'place.json') };
  expect(leavePlace({ meetingId: 'acme-call', tab: 'chat', history: true, from: '1.1.0-rc36' }, env)).toBe(true);
  const resumed: NodeJS.ProcessEnv = { SEASHELL_RESUME: readFileSync(join(root, 'place.json'), 'utf8') };
  expect(takeResumedPlace(resumed)).toEqual({ meetingId: 'acme-call', tab: 'chat', history: true, from: '1.1.0-rc36' });
  expect(resumed.SEASHELL_RESUME).toBeUndefined();
  expect(takeResumedPlace(resumed)).toBeUndefined();
  // Whatever else is there is left out.
  expect(takeResumedPlace({ SEASHELL_RESUME: '{"tab":"settings","meetingId":7}' })).toEqual({});
  expect(takeResumedPlace({ SEASHELL_RESUME: 'not json' })).toBeUndefined();
  expect(leavePlace({}, {})).toBe(false);
  // A window that stepped aside to give back memory says how much, for the next one to say.
  expect(takeResumedPlace({ SEASHELL_RESUME: JSON.stringify({ meetingId: 'acme-call', from: '1.1.0-rc38', memory: 1_700_000_000 }) }))
    .toEqual({ meetingId: 'acme-call', from: '1.1.0-rc38', memory: 1_700_000_000 });
  expect(takeResumedPlace({ SEASHELL_RESUME: '{"memory":"a lot"}' })).toEqual({});
  expect(takeResumedPlace({ SEASHELL_RESUME: '{"memory":-1}' })).toEqual({});
});

test('only a window its launcher reopens can step aside, for a newer Seashell or to give back memory', () => {
  const brew = homebrew(['1.1.0-rc38']);
  expect(launcherReopens(brew.env)).toBe(true);
  expect(launcherReopens({ ...brew.env, SEASHELL_MANAGED_BY: undefined })).toBe(false);
  expect(launcherReopens({ ...brew.env, SEASHELL_RESUME_FILE: undefined })).toBe(false);
  expect(launcherReopens({ ...brew.env, SEASHELL_PACKAGE_ROOT: undefined })).toBe(false);
  rmSync(join(root, 'Cellar', 'seashell', '1.1.0-rc38', 'bin', 'seashell'));
  expect(launcherReopens(brew.env)).toBe(false);
});

test("a window weighs itself as macOS does: everything it holds, compressed and swapped out too", () => {
  const child = Bun.spawnSync([process.execPath, fileURLToPath(new URL('./fixtures/memory-footprint.ts', import.meta.url))], { stdout: 'pipe', stderr: 'pipe' });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  const { before, after, held } = JSON.parse(child.stdout.toString().trim().split('\n').at(-1)!) as { before: number; after: number; held: number };
  expect(before).toBeGreaterThan(0);
  // A fresh process is nowhere near the limit.
  expect(before).toBeLessThan(MEMORY_LIMIT_BYTES);
  // Memory it fills is counted at once.
  expect(held).toBe(96 * 1024 ** 2);
  expect(after - before).toBeGreaterThan(64 * 1024 ** 2);
}, 30_000);

test('the window log is beside the recorder\'s, and tests keep their own', () => {
  expect(windowLogPath({})).toEndWith(join('Library', 'Application Support', 'Sea Shell', 'Logs', 'window.jsonl'));
  const env: NodeJS.ProcessEnv = { SEASHELL_WINDOW_LOG: join(root, 'Logs', 'window.jsonl') };
  logWindowEvent({ event: 'reopened-to-free-memory', footprintBytes: 1_700_000_000 }, env);
  logWindowEvent({ event: 'reopened-to-free-memory', footprintBytes: 1_800_000_000 }, env);
  const lines = readFileSync(join(root, 'Logs', 'window.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  expect(lines.map((line) => [line.event, line.footprintBytes, line.pid])).toEqual([
    ['reopened-to-free-memory', 1_700_000_000, process.pid], ['reopened-to-free-memory', 1_800_000_000, process.pid]]);
  expect(Number.isNaN(Date.parse(lines[0].at))).toBe(false);
  // Nowhere to write it: the window carries on.
  expect(() => logWindowEvent({ event: 'x' }, { SEASHELL_WINDOW_LOG: '/dev/null/window.jsonl' })).not.toThrow();
});
