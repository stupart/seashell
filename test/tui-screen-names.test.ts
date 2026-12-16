import { test, expect } from 'bun:test';
import { fileURLToPath } from 'url';
for (const size of ['wide', 'narrow']) test(`names from the screen read as names, are marked in the picker, and have a switch (${size})`, async () => {
  const child = Bun.spawn([process.execPath, fileURLToPath(new URL('./fixtures/tui-screen-names.tsx', import.meta.url)), size], { stdout: 'pipe', stderr: 'pipe' });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 45_000);
  try {
    const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`Screen names fixture: ${error}`);
    expect(JSON.parse(out.trim().split('\n').at(-1)!)).toEqual({ passed: true });
  } finally { clearTimeout(timeout); child.kill(); }
}, 50_000);
