// The window with the background recorder installed: it must never ask for the recorder's lock, even a free one.
import { mock } from 'bun:test';
import React from 'react';
import { render } from 'ink';
import { PassThrough, Writable } from 'stream';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const root = mkdtempSync(join(tmpdir(), 'seashell-recorder-lock-'));
process.env.SEASHELL_CONFIG = join(root, 'config.json');
process.env.SEASHELL_LIBRARY_DIR = join(root, 'library');
process.env.SEASHELL_MEETING_COMMAND_PATH = join(root, 'meeting-command.json');
process.env.SEASHELL_TEMPLATES_DIR = join(root, 'Templates');
process.env.SEASHELL_LAUNCH_AGENTS_DIR = join(root, 'LaunchAgents');
process.env.SEASHELL_DISABLE_SYSTEM_AUDIO = '1';
writeFileSync(process.env.SEASHELL_CONFIG, JSON.stringify({ meeting: { automation: { enabled: true } } }));
mkdirSync(process.env.SEASHELL_LAUNCH_AGENTS_DIR);
writeFileSync(join(process.env.SEASHELL_LAUNCH_AGENTS_DIR, 'com.humain.seashell.meeting-watch.plist'), '<plist/>');
let asked = 0;
// A free lock: only the window's own choice keeps it from taking it.
mock.module('../../src/watch-lock.ts', () => ({ acquireMeetingWatchLock: () => { asked += 1; return { release() {} }; } }));
delete process.env.SEASHELL_DISABLE_LISTENER;
const { default: App } = await import('../../src/app.tsx');
const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
let rendered = '';
const output = Object.assign(new Writable({ write(chunk, _enc, cb) { rendered += chunk.toString(); cb(); } }), { columns: 110, rows: 30 });
const app = render(<App />, { stdin: input as any, stdout: output as any, stderr: output as any, debug: true, patchConsole: false, exitOnCtrlC: false });
const deadline = Date.now() + 15_000;
while (!rendered.includes('? help') && Date.now() < deadline) await Bun.sleep(50);
await Bun.sleep(300);
app.unmount(); input.destroy(); rmSync(root, { recursive: true, force: true });
console.log(JSON.stringify({ drawn: rendered.includes('? help'), asked }));
process.exit(0);
