import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

/** The fixture under bun, as the launcher opens it: NODE_ENV=production from before bun starts. */
async function draw(args: string[]) {
  const env: Record<string, string | undefined> = { ...process.env, NODE_ENV: 'production' };
  delete env.CI;
  delete env.CONTINUOUS_INTEGRATION;
  const child = Bun.spawn([process.execPath, ...args, fileURLToPath(new URL('./fixtures/tui-production-build.tsx', import.meta.url))],
    { env, stdout: 'pipe', stderr: 'pipe' });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 40_000);
  try {
    const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`Production build fixture: ${error}`);
    return JSON.parse(out.trim().split('\n').at(-1)!);
  } finally { clearTimeout(timeout); child.kill(); }
}

test('the app draws its home screen on React\'s production build, as the launcher opens it, with or without tsconfig', async () => {
  // rc39 set NODE_ENV inside the app, after bun had chosen its JSX transform. Homebrew installed no tsconfig.json, so
  // bun chose jsxDEV, which production React lacks: the window crashed on open, while every test here, run beside the
  // repository's tsconfig ("jsx": "react-jsx"), passed. So this draws both ways: as in the repository, and with a
  // tsconfig that says nothing about JSX, as an install without one.
  const expected = { drawn: true, builds: ['production'], nodeEnv: 'production' };
  expect(await draw([])).toEqual(expected);
  const bare = join(mkdtempSync(join(tmpdir(), 'seashell-bare-tsconfig-')), 'tsconfig.json');
  writeFileSync(bare, '{}');
  try { expect(await draw([`--tsconfig-override=${bare}`])).toEqual(expected); } finally { rmSync(dirname(bare), { recursive: true, force: true }); }
}, 90_000);
