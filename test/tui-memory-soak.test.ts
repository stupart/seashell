import { expect, test } from 'bun:test';
import { fileURLToPath } from 'url';

interface Weighed { ticks: number; objects: number; heapBytes: number; measures: number }

test('a window left open beside a recording keeps what it holds however long its clock ticks', async () => {
  // About twelve minutes of the window's life, sped up: a call recorded elsewhere, its clock in the title, a long meeting open.
  // Under CI (local CI sets CI=1), Ink writes nothing until the app exits. The window draws as it does in a terminal,
  // frame by frame, so its fixture runs without it.
  const env = { ...process.env };
  delete env.CI;
  delete env.CONTINUOUS_INTEGRATION;
  const child = Bun.spawn([process.execPath, fileURLToPath(new URL('./fixtures/tui-memory-soak.tsx', import.meta.url))], { env, stdout: 'pipe', stderr: 'pipe' });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 110_000);
  try {
    const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`Memory soak fixture: ${error}`);
    const { samples } = JSON.parse(out.trim().split('\n').at(-1)!) as { samples: Weighed[] };
    const [warm, middle, end] = samples as [Weighed, Weighed, Weighed];
    expect(end.ticks - middle.ticks).toBeGreaterThanOrEqual(250);
    // React's development build times every render into the performance timeline, outside the JS heap. Kept, that was
    // dozens of entries a second here, and tens of gigabytes over Tyler's week; the window keeps at most a second's.
    for (const sample of samples) expect(sample.measures).toBeLessThan(1_000);
    // What the window keeps in its JS heap does not grow with its clock: the second stretch adds no more than noise.
    expect(end.heapBytes - middle.heapBytes).toBeLessThan(2 * 1024 ** 2);
    expect(end.heapBytes - warm.heapBytes).toBeLessThan(4 * 1024 ** 2);
  } finally { clearTimeout(timeout); child.kill(); }
}, 120_000);
