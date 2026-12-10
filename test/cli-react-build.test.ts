import { expect, test } from 'bun:test';
import { fileURLToPath } from 'url';

const probe = fileURLToPath(new URL('./fixtures/cli-react-build.ts', import.meta.url));
const run = (nodeEnv: string | undefined) => {
  const env = { ...process.env };
  if (nodeEnv === undefined) delete env.NODE_ENV;
  else env.NODE_ENV = nodeEnv;
  const result = Bun.spawnSync([process.execPath, probe], { env, stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return JSON.parse(result.stdout.toString().trim().split('\n').at(-1)!) as { builds: string[]; nodeEnv: string | null };
};

test("run directly, the app keeps the NODE_ENV it was given: only the launcher, before bun starts, may choose", () => {
  // Setting NODE_ENV inside the app is too late for bun's JSX transform: production React then lacks the jsxDEV the
  // app's JSX calls, and rc39 crashed on open. The launcher sets it (test/launcher.test.ts).
  expect(run(undefined)).toEqual({ builds: ['development'], nodeEnv: null });
  expect(run('production')).toEqual({ builds: ['production'], nodeEnv: 'production' });
  expect(run('development')).toEqual({ builds: ['development'], nodeEnv: 'development' });
}, 30_000);
