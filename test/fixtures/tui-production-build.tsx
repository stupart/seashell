// The app as the launcher opens it: NODE_ENV=production from before bun starts, so bun's JSX and React's build agree.
import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import React from 'react';
import { render } from 'ink';
import { PassThrough, Writable } from 'stream';
import { stripVTControlCharacters } from 'util';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const root = mkdtempSync(join(tmpdir(), 'seashell-production-build-'));
process.env.SEASHELL_CONFIG = join(root, 'config.json');
process.env.SEASHELL_LIBRARY_DIR = join(root, 'library');
process.env.SEASHELL_MEETING_COMMAND_PATH = join(root, 'meeting-command.json');
process.env.SEASHELL_TEMPLATES_DIR = join(root, 'Templates');
process.env.SEASHELL_DISABLE_SYSTEM_AUDIO = '1';
process.env.SEASHELL_DISABLE_LISTENER = '1';
writeFileSync(process.env.SEASHELL_CONFIG, JSON.stringify({ meeting: { automation: { enabled: false } } }));
Object.defineProperty(process.stdout, 'columns', { value: 110 });
Object.defineProperty(process.stdout, 'rows', { value: 30 });
mock.module('../../src/watch-lock.ts', () => ({ acquireMeetingWatchLock: () => undefined }));

const { default: App } = await import('../../src/app.tsx');
const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
let rendered = '';
const output = Object.assign(new Writable({ write(chunk, _enc, cb) { rendered += chunk.toString(); cb(); } }), { columns: 110, rows: 30 });
const app = render(<App />, { stdin: input as any, stdout: output as any, stderr: output as any, debug: true, patchConsole: false, exitOnCtrlC: false });
try {
  const deadline = Date.now() + 20_000;
  while (!rendered.includes('? help') && Date.now() < deadline) await Bun.sleep(50);
  assert(rendered.includes('? help'), `the app never drew its home screen\n${stripVTControlCharacters(rendered).slice(-2_000)}`);
} finally { app.unmount(); input.destroy(); rmSync(root, { recursive: true, force: true }); }
const builds = Object.keys(require.cache).flatMap((path) => /[\\/]react[\\/]cjs[\\/]react\.(production|development)\.js$/u.exec(path)?.[1] ?? []);
console.log(JSON.stringify({ drawn: true, builds, nodeEnv: process.env.NODE_ENV ?? null }));
process.exit(0);
