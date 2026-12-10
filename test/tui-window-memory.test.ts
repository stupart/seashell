import { test, expect } from 'bun:test';
import { fileURLToPath } from 'url';
test('an idle window that holds far too much memory reopens itself where it was, says so, and notes it in the window log', async () => {
  const child = Bun.spawn([process.execPath, fileURLToPath(new URL('./fixtures/tui-window-memory.tsx', import.meta.url))], { stdout: 'pipe', stderr: 'pipe' });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 30_000);
  try {
    const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`Window memory fixture: ${error}`);
    expect(JSON.parse(out.trim().split('\n').at(-1)!)).toEqual({ passed: true });
  } finally { clearTimeout(timeout); child.kill(); }
}, 35_000);
