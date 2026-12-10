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

test("the app runs React's production build, which keeps no timeline of its renders, unless NODE_ENV asks for another", () => {
  // React's development build adds a performance entry for every changed render, and nothing clears them: a window
  // open for a week grew by tens of gigabytes.
  expect(run(undefined)).toEqual({ builds: ['production'], nodeEnv: 'production' });
  expect(run('')).toEqual({ builds: ['production'], nodeEnv: 'production' });
  expect(run('development')).toEqual({ builds: ['development'], nodeEnv: 'development' });
}, 30_000);
