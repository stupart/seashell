import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { startMicrophoneCapture, type MicrophoneChunk } from '../src/live-microphone.ts';
import type { PcmSignalLevel } from '../src/live-system-audio.ts';

test('a microphone that produces no PCM releases optional capture startup and exits', async () => {
  const states: Array<{ state: string; code?: string; message?: string }> = [];
  let optionalCaptureStarted = false;
  const handle = startMicrophoneCapture({
    sessionStartedAtUnixMs: Date.now(), startupTimeoutMs: 70, maxRestarts: 0,
    command: process.execPath,
    commandArgs: ['-e', 'setInterval(()=>{},1000)'],
    onState: (state) => states.push(state), onChunk: (chunk) => { void Bun.file(chunk.path).delete(); },
  });
  try {
    await Promise.race([
      handle.startup!.then(() => { optionalCaptureStarted = true; }),
      Bun.sleep(1000),
    ]);
    expect(optionalCaptureStarted).toBe(true);
    expect(states.map((state) => state.code)).toContain('microphone_no_audio');
    expect(states.find((state) => state.code)?.message).toContain('selected input');
    await handle.done;
    expect(states.at(-1)?.state).toBe('unavailable');
    expect(handle.process.exitCode !== null || handle.process.signalCode !== null).toBe(true);
  } finally { handle.stop(); await handle.done; }
});

test('a Mac too busy to run the recorder on time does not kill a microphone whose first samples come just after', async () => {
  const states: Array<{ state: string; code?: string }> = [];
  const chunks: string[] = [];
  const handle = startMicrophoneCapture({
    sessionStartedAtUnixMs: Date.now(), startupTimeoutMs: 1_000, maxRestarts: 0,
    chunkMilliseconds: 100, minimumChunkMilliseconds: 50,
    command: process.execPath,
    // A healthy helper, slow to open its input on the same busy Mac.
    commandArgs: ['-e', 'setTimeout(() => setInterval(() => process.stdout.write(Buffer.alloc(3200, 1)), 100), 2_700)'],
    onState: (state) => states.push(state), onChunk: (chunk) => chunks.push(chunk.path),
  });
  try {
    // The recorder itself is not scheduled for well past the startup deadline.
    const until = Date.now() + 2_500;
    while (Date.now() < until) { /* busy */ }
    const deadline = Date.now() + 4_000;
    while (!states.some((state) => state.state === 'active' || state.code === 'microphone_no_audio') && Date.now() < deadline) await Bun.sleep(10);
    expect(states.map((state) => state.code)).not.toContain('microphone_no_audio');
    expect(states.some((state) => state.state === 'active')).toBe(true);
    expect(handle.process.exitCode).toBeNull();
  } finally {
    handle.stop(); await handle.done;
    for (const path of chunks) rmSync(path, { force: true });
  }
}, 15_000);

test('microphone controller exposes a stoppable continuous capture lifecycle', async () => {
  const states: string[] = [];
  const chunks: string[] = [];
  const startedAt = Date.now();
  const handle = startMicrophoneCapture({
    sessionStartedAtUnixMs: startedAt,
    maxRestarts: 0,
    chunkMilliseconds: 100,
    minimumChunkMilliseconds: 50,
    command: process.execPath,
    commandArgs: [
      '-e',
      'process.stdout.write(Buffer.alloc(6400, 1)); setTimeout(() => process.exit(0), 1000)',
    ],
    onState: (state) => states.push(state.state),
    onChunk: (chunk) => {
      chunks.push(chunk.path);
      expect(chunk.clock.kind).toBe('process-start-estimate');
      expect(chunk.clock.originUnixMs).toBeGreaterThanOrEqual(startedAt);
      expect(readFileSync(chunk.path).subarray(0, 4).toString()).toBe('RIFF');
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 250));
  handle.stop();
  await handle.done;
  expect(states[0]).toBe('starting');
  expect(states.at(-1)).toBe('stopped');
  for (const path of chunks) await Bun.file(path).delete();
});

test('a microphone that opens says so, and that its helper names no device, transport, rate or buffer', async () => {
  const opened: unknown[] = [];
  const chunks: string[] = [];
  const handle = startMicrophoneCapture({
    sessionStartedAtUnixMs: Date.now(), maxRestarts: 0, chunkMilliseconds: 100, minimumChunkMilliseconds: 50,
    command: process.execPath, commandArgs: ['-e', 'setInterval(() => process.stdout.write(Buffer.alloc(3200, 1)), 50)'],
    onState() {}, onChunk: (chunk) => chunks.push(chunk.path), onOpened: (source) => opened.push(source),
  });
  try {
    const deadline = Date.now() + 3_000;
    while (!opened.length && Date.now() < deadline) await Bun.sleep(10);
    expect(opened).toEqual([{ reason: 'start', missing: ['deviceId', 'transport', 'sampleRate', 'bufferFrames'] }]);
  } finally {
    handle.stop(); await handle.done;
    for (const path of chunks) rmSync(path, { force: true });
  }
});

test('microphone sample clock is anchored before delayed stdout delivery', async () => {
  const startedAt = Date.now();
  let firstStart: number | undefined;
  let path: string | undefined;
  const handle = startMicrophoneCapture({
    sessionStartedAtUnixMs: startedAt,
    maxRestarts: 0,
    chunkMilliseconds: 100,
    minimumChunkMilliseconds: 50,
    command: process.execPath,
    commandArgs: ['-e', 'setTimeout(()=>process.stdout.write(Buffer.alloc(3200,1)),250); setTimeout(()=>process.exit(0),400)'],
    onState() {},
    onChunk: (chunk) => {
      firstStart ??= chunk.startSeconds;
      path = chunk.path;
    },
  });
  await handle.done;
  expect(firstStart).toBeLessThan(0.1);
  if (path) await Bun.file(path).delete();
});

test('a microphone that opens during a pause keeps and hears nothing from before the resume, though its first sound arrives after it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'seashell-microphone-resume-'));
  const go = join(root, 'go');
  // It records from its launch, in step with the clock, but sends nothing until told: then all of it at once, and
  // on in step. What it heard before the moment it is told is loud, and quiet from then on.
  const helper = join(root, 'mic.ts');
  writeFileSync(helper, `import { existsSync, readFileSync } from 'fs';
const origin = Number(process.argv[2]);
let sent = 0;
setInterval(() => {
  if (!existsSync(${JSON.stringify(go)})) return;
  const quietFrom = Number(readFileSync(${JSON.stringify(go)}, 'utf8'));
  const due = Math.floor((Date.now() - origin) * 16);
  if (due <= sent) return;
  const pcm = Buffer.alloc((due - sent) * 2);
  for (let frame = sent; frame < due; frame++) pcm.writeInt16LE(origin + frame / 16 < quietFrom ? 20000 : 100, (frame - sent) * 2);
  process.stdout.write(pcm);
  sent = due;
}, 20);`);
  const startedAt = Date.now();
  const chunks: MicrophoneChunk[] = [];
  const levels: PcmSignalLevel[] = [];
  let launchedAt = 0;
  const handle = startMicrophoneCapture({
    sessionStartedAtUnixMs: startedAt, maxRestarts: 0, chunkMilliseconds: 100, minimumChunkMilliseconds: 20,
    command: process.execPath, commandArgs: [helper, String(launchedAt = Date.now())],
    onState() {}, onChunk: (chunk) => chunks.push(chunk), onLevel: (level) => levels.push(level),
  });
  // When it heard a saved moment: its reader starts the clock a moment after the launch.
  const heardAt = (chunk: MicrophoneChunk, seconds: number) => startedAt + seconds * 1_000 - (chunk.clock.originUnixMs - launchedAt);
  try {
    handle.pause!();
    await Bun.sleep(300);
    const resumingAt = Date.now();
    handle.resume!();
    const resumedAt = Date.now();
    writeFileSync(`${go}.partial`, String(resumingAt - 50));
    renameSync(`${go}.partial`, go);
    while (chunks.length < 4 && Date.now() < resumedAt + 5_000) await Bun.sleep(20);
    // Nothing from before the resume: no read came before it, so the first one after it shows where it fell.
    expect(heardAt(chunks[0]!, chunks[0]!.startSeconds)).toBeGreaterThanOrEqual(resumingAt - 50);
    expect(chunks.filter((chunk) => chunk.level.peak >= 20_000)).toEqual([]);
    expect(levels.length).toBeGreaterThan(0);
    expect(levels.filter((level) => level.peak >= 20_000)).toEqual([]);
    // And nothing after it is lost.
    expect(heardAt(chunks[0]!, chunks[0]!.startSeconds)).toBeLessThanOrEqual(resumedAt + 5);
    expect(chunks.slice(1).filter((chunk, index) => chunk.startSeconds !== chunks[index]!.endSeconds)).toEqual([]);
  } finally {
    handle.stop();
    await handle.done;
    for (const chunk of chunks) await Bun.file(chunk.path).delete();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a microphone macOS has not allowed is said once, rechecked for the whole recording, and recorded once allowed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'seashell-mic-permission-'));
  const allowed = join(root, 'allowed');
  const launches = join(root, 'launches');
  writeFileSync(launches, '');
  // Like the helper: exit 77 while access is off; PCM once it is on.
  const helper = join(root, 'helper.ts');
  writeFileSync(helper, `
import { appendFileSync, existsSync } from 'fs';
appendFileSync(${JSON.stringify(launches)}, 'x');
if (!existsSync(${JSON.stringify(allowed)})) { process.stderr.write('Microphone access is off for Seashell Microphone.'); process.exit(77); }
setInterval(() => process.stdout.write(Buffer.alloc(3200, 1)), 100);
`);
  const states: Array<{ state: string; code?: string; message?: string }> = [];
  const chunks: string[] = [];
  const handle = startMicrophoneCapture({
    sessionStartedAtUnixMs: Date.now(), permissionRecheckMs: 50, maxRestarts: 0,
    chunkMilliseconds: 200, minimumChunkMilliseconds: 50,
    command: process.execPath, commandArgs: [helper],
    onState: (state) => states.push(state), onChunk: (chunk) => chunks.push(chunk.path),
  });
  let settled = false;
  void handle.done.then(() => { settled = true; });
  try {
    const deadline = Date.now() + 8_000;
    while (readFileSync(launches, 'utf8').length < 4 && Date.now() < deadline) await Bun.sleep(10);
    // Still trying, with no restart budget at all, and said exactly once.
    expect(readFileSync(launches, 'utf8').length).toBeGreaterThanOrEqual(4);
    expect(settled).toBe(false);
    const said = states.filter((state) => state.code === 'microphone_permission');
    expect(said).toHaveLength(1);
    expect(said[0]).toMatchObject({ state: 'unavailable', message: 'Microphone access is off for Seashell Microphone.' });
    expect(states.filter((state) => state.state === 'starting' && state.message === 'Opening microphone…')).toHaveLength(1);
    // Allowed mid-call: the next recheck records.
    writeFileSync(allowed, '');
    while (chunks.length < 2 && Date.now() < deadline) await Bun.sleep(10);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(states.at(-1)?.state).toBe('active');
  } finally {
    handle.stop();
    await handle.done;
    for (const path of chunks) rmSync(path, { force: true });
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

test('a recorder that keeps exiting is retried for the whole meeting, not twice', async () => {
  let attempts = 0;
  const handle = startMicrophoneCapture({
    sessionStartedAtUnixMs: Date.now(), restartDelayMs: 1, restartDelayMaxMs: 2,
    command: process.execPath,
    commandArgs: ['-e', 'process.exit(0)'],
    onState: (state) => { if (state.message === 'Opening microphone…') attempts++; },
    onChunk: (chunk) => { void Bun.file(chunk.path).delete(); },
  });
  const deadline = Date.now() + 10_000;
  while (attempts < 6 && Date.now() < deadline) await Bun.sleep(10);
  handle.stop();
  await handle.done;
  expect(attempts).toBeGreaterThanOrEqual(6);
});

test.skipIf(process.platform !== 'darwin' || !Bun.file(`${import.meta.dir}/../native/bin/seashell-microphone`).size)(
  'every input shape, from AirPods to aggregate devices, comes out as sound on the meeting timeline', () => {
    // Int16, Int32 and Float32, interleaved or not, mono to 8 channels
    // (spatial, discrete and partly silent), 8 to 192 kHz: 336 cases.
    // Then the handoff out of the tap: the ring with nothing reading it, stdout with nothing reading it, and the
    // whole consumer through both stalls and an engine rebuild.
    const result = Bun.spawnSync([`${import.meta.dir}/../native/bin/seashell-microphone`, '--mix-check'], { timeout: 60_000 });
    const report = JSON.parse(result.stdout.toString());
    expect(report.failures).toEqual([]);
    expect(report.cases).toBe(336);
    expect(report.peak).toBeGreaterThan(7_000);
    expect(report.handoff.ring.seconds).toBeGreaterThanOrEqual(4);
    expect(report.handoff.stdout.nonblocking).toBe(true);
    expect(report.handoff.pipeline.silentFrames).toBe(report.handoff.pipeline.droppedSilenceFrames + report.handoff.pipeline.replacedFrames);
    expect(result.exitCode).toBe(0);
  }, 90_000);
