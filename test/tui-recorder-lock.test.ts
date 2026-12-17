import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { meetingLaunchAgentInstalled } from '../src/launch-at-login.ts';

test('with the background recorder installed, the window never takes its lock, even a free one', async () => {
  // rc43: an update restarted the recorder and reopened the window at once; the window took the free lock in between,
  // and the recorder, refused it every ten seconds, recorded nothing until the window closed.
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.CI;
  delete env.CONTINUOUS_INTEGRATION;
  const child = Bun.spawn([process.execPath, fileURLToPath(new URL('./fixtures/tui-recorder-lock.tsx', import.meta.url))],
    { env, stdout: 'pipe', stderr: 'pipe' });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 40_000);
  try {
    const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`Recorder lock fixture: ${error}`);
    expect(JSON.parse(out.trim().split('\n').at(-1)!)).toEqual({ drawn: true, asked: 0 });
  } finally { clearTimeout(timeout); child.kill(); }
}, 45_000);

test('the recorder counts as installed by its plist, in the folder SEASHELL_LAUNCH_AGENTS_DIR names', () => {
  const dir = mkdtempSync(join(tmpdir(), 'seashell-launch-agents-'));
  try {
    const environment = { SEASHELL_LAUNCH_AGENTS_DIR: dir };
    expect(meetingLaunchAgentInstalled({ environment })).toBe(false);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'com.humain.seashell.meeting-watch.plist'), '<plist/>');
    expect(meetingLaunchAgentInstalled({ environment })).toBe(true);
    // Tests never see the Mac's own recorder.
    expect(process.env.SEASHELL_LAUNCH_AGENTS_DIR).toBeTruthy();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
