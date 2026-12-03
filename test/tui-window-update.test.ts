import { test, expect } from 'bun:test';
import { fileURLToPath } from 'url';
test('an idle window steps aside for a newer Seashell, and the newer one reopens where it was', async () => {
  const child = Bun.spawn([process.execPath, fileURLToPath(new URL('./fixtures/tui-window-update.tsx', import.meta.url))], { stdout: 'pipe', stderr: 'pipe' });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 30_000);
  try {
    const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`Window update fixture: ${error}`);
    expect(JSON.parse(out.trim().split('\n').at(-1)!)).toEqual({ passed: true });
  } finally { clearTimeout(timeout); child.kill(); }
}, 35_000);
