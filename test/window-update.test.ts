import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  compareVersions, idleForUpdate, installVersion, leavePlace, newerInstall, QUIET_BEFORE_UPDATE_MS, takeResumedPlace,
  type WindowActivity,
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
});
