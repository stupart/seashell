import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CaptureHealthTracker } from '../src/capture-health.ts';
import { startMicrophoneCapture, type MicrophoneStateUpdate } from '../src/live-microphone.ts';
import type { PcmSignalLevel, SystemAudioStateUpdate } from '../src/live-system-audio.ts';

const until = async (check: () => boolean) => {
  const end = Date.now() + 2500;
  while (!check() && Date.now() < end) await Bun.sleep(10);
  expect(check()).toBe(true);
};

test('levels carry the loudest sample of everything heard between them, even one sample split across two writes', async () => {
  const levels: PcmSignalLevel[] = [];
  // A tenth of a second of digital silence, one sample of 777, then a floor of 5, written in odd-sized
  // pieces: the 777's two bytes arrive in separate writes, and every write after starts mid-sample.
  const capture = startMicrophoneCapture({ sessionStartedAtUnixMs: Date.now(),
    command: process.execPath, commandArgs: ['-e', `
const samples=new Int16Array(48000).fill(5);samples.fill(0,0,1600);samples[1600]=777;
const bytes=Buffer.from(samples.buffer);const sizes=[3201,1,3199];let at=0,i=0;
const timer=setInterval(()=>{const size=sizes[i++%3];process.stdout.write(bytes.subarray(at,at+size));at+=size;if(at>=bytes.length)clearInterval(timer)},20);
setInterval(()=>{},1000);
`], maxRestarts: 0, stalledTimeoutMs: 2000, chunkMilliseconds: 100, minimumChunkMilliseconds: 20,
    onState: () => {}, onChunk: (chunk) => rmSync(chunk.path), onLevel: (level) => levels.push(level),
  });
  try {
    await until(() => levels.length >= 2);
  } finally { capture.stop(); await capture.done; }
  // One write in many held it, split at that, yet a level said so; and no sample was misread.
  expect(levels.filter((level) => level.peak === 777)).toHaveLength(1);
  expect(levels.every((level) => [0, 5, 777].includes(level.peak))).toBe(true);
});

test('stalled capture retries within a bound and preserves a fresh clock for each attempt', async () => {
  const states: SystemAudioStateUpdate[] = [];
  const origins: number[] = [];
  const capture = startMicrophoneCapture({ sessionStartedAtUnixMs: Date.now(),
    command: process.execPath, commandArgs: ['-e', 'process.stdout.write(Buffer.alloc(3200,1));setInterval(()=>{},1000)'],
    maxRestarts: 1, restartDelayMs: 10, stalledTimeoutMs: 70,
    chunkMilliseconds: 100, minimumChunkMilliseconds: 20,
    onState: (state) => states.push(state),
    onChunk: (chunk) => { origins.push(chunk.clock.originUnixMs); rmSync(chunk.path); },
  });
  try {
    await capture.done;
    expect(states.filter((s) => s.code === 'microphone_reconnecting')).toHaveLength(1);
    expect(states.at(-1)?.state).toBe('unavailable');
    expect(origins).toHaveLength(2);
    expect(origins[1]!).toBeGreaterThan(origins[0]!);
  } finally { capture.stop(); await capture.done; }
}, 5000);

test('stopping during reconnect prevents a late microphone process', async () => {
  const states: SystemAudioStateUpdate[] = [];
  const capture = startMicrophoneCapture({ sessionStartedAtUnixMs: Date.now(),
    command: process.execPath, commandArgs: ['-e', 'process.exit(1)'],
    restartDelayMs: 500,
    onState: (state) => states.push(state), onChunk: (chunk) => rmSync(chunk.path),
  });
  await until(() => states.some((s) => s.code === 'microphone_reconnecting'));
  const first = capture.process;
  capture.stop(); await capture.done;
  expect(capture.process).toBe(first);
  expect(states.at(-1)?.state).toBe('stopped');
});

test('never-PCM attempts release startup, exhaust only the configured retries, and retain each cause', async () => {
  const states: MicrophoneStateUpdate[] = [];
  const capture = startMicrophoneCapture({ sessionStartedAtUnixMs: Date.now(),
    command: process.execPath, commandArgs: ['-e', 'setInterval(()=>{},1000)'],
    startupTimeoutMs: 70, maxRestarts: 2, restartDelayMs: 10,
    onState: state => states.push(state), onChunk: chunk => rmSync(chunk.path),
  });
  try {
    await capture.startup;
    expect(states.some(state => state.code === 'microphone_no_audio')).toBe(true);
    await capture.done;
    const failures = states.filter(state => state.diagnostic);
    expect(failures.map(state => state.diagnostic!.attempt)).toEqual([1, 2, 3]);
    expect(failures.every(state => state.diagnostic!.reason === 'startup-timeout')).toBe(true);
    expect(failures.map(state => state.state)).toEqual(['starting', 'starting', 'unavailable']);
    expect(failures.slice(0, 2).every(state => state.code === 'microphone_reconnecting')).toBe(true);
    expect(failures.at(-1)?.code).toBe('microphone_no_audio');
    expect(capture.process.exitCode !== null || capture.process.signalCode !== null).toBe(true);
  } finally { capture.stop(); await capture.done; }
}, 5000);

test('recorder warnings cannot hide exit codes or erase earlier retry diagnostics', async () => {
  const states: MicrophoneStateUpdate[] = [];
  const capture = startMicrophoneCapture({ sessionStartedAtUnixMs: Date.now(),
    command: process.execPath,
    commandArgs: ['-e', 'process.stderr.write("x".repeat(5000)+" recorder overrun warning",()=>process.exit(42))'],
    maxRestarts: 1, restartDelayMs: 10,
    onState: state => states.push(state), onChunk: chunk => rmSync(chunk.path),
  });
  try {
    await capture.done;
    const failures = states.filter(state => state.diagnostic);
    expect(failures).toHaveLength(2);
    for (const [index, state] of failures.entries()) {
      expect(state.diagnostic).toMatchObject({ attempt: index + 1, reason: 'process-exit', exitCode: 42, signal: null });
      expect(state.diagnostic!.pid).toBeGreaterThan(0);
      expect(state.diagnostic!.stderr!.length).toBeLessThanOrEqual(2000);
      expect(state.message).toContain(`Attempt ${index + 1}: exit 42`);
      expect(state.message).toContain('recorder overrun warning');
    }
    expect(failures[0]?.code).toBe('microphone_reconnecting');
    expect(failures[1]?.code).toBe('microphone_stopped');
  } finally { capture.stop(); await capture.done; }
});

test('unexpected signal termination remains explicit even with recorder stderr', async () => {
  const states: MicrophoneStateUpdate[] = [];
  const capture = startMicrophoneCapture({ sessionStartedAtUnixMs: Date.now(),
    command: process.execPath,
    commandArgs: ['-e', 'process.stderr.write("earlier warning",()=>process.kill(process.pid,"SIGKILL"))'],
    maxRestarts: 0, onState: state => states.push(state), onChunk: chunk => rmSync(chunk.path),
  });
  try {
    await capture.done;
    expect(states.at(-1)?.diagnostic).toMatchObject({ reason: 'process-exit', exitCode: null, signal: 'SIGKILL' });
    expect(states.at(-1)?.message).toContain('signal SIGKILL');
    expect(states.at(-1)?.message).toContain('earlier warning');
  } finally { capture.stop(); await capture.done; }
});

test('silent PCM that keeps arriving is neither a stall nor a restart; what it says is judged from its levels', async () => {
  const states: MicrophoneStateUpdate[] = [];
  const health = new CaptureHealthTracker({ systemAudio: false });
  const capture = startMicrophoneCapture({ sessionStartedAtUnixMs: Date.now(),
    command: process.execPath, commandArgs: ['-e', 'setInterval(()=>process.stdout.write(Buffer.alloc(3200)),20)'],
    maxRestarts: 2, stalledTimeoutMs: 300,
    chunkMilliseconds: 100, minimumChunkMilliseconds: 20,
    onState: state => { states.push(state); health.state('microphone', state); },
    onLevel: level => health.pcm('microphone', level), onChunk: chunk => rmSync(chunk.path),
  });
  try {
    await until(() => states.some(state => state.state === 'active'));
    const child = capture.process;
    await Bun.sleep(900);
    expect(capture.process).toBe(child);
    expect(states.every(state => state.code === undefined && !state.diagnostic)).toBe(true);
    // Under a second of digital silence is no warning yet (SILENT_FROM_START_MS), but its level is known.
    expect(health.snapshot.microphone).toMatchObject({ state: 'receiving', warnings: [] });
  } finally { capture.stop(); await capture.done; }
});

test('a microphone that disappears is said at once, as stopped, then reconnecting', async () => {
  const states: MicrophoneStateUpdate[] = [];
  const health = new CaptureHealthTracker({ systemAudio: false });
  // Sends a noise floor, then nothing: the device was unplugged and its recorder hears no more.
  const capture = startMicrophoneCapture({ sessionStartedAtUnixMs: Date.now(),
    command: process.execPath, commandArgs: ['-e', `
let sent=0;const timer=setInterval(()=>{const pcm=Buffer.alloc(3200);for(let i=0;i<pcm.length;i+=2)pcm.writeInt16LE(i%8?6:-9,i);process.stdout.write(pcm);if(++sent===10)clearInterval(timer)},20);
setInterval(()=>{},1000);
`], maxRestarts: 1, restartDelayMs: 5_000, stalledTimeoutMs: 150, chunkMilliseconds: 100, minimumChunkMilliseconds: 20,
    onState: state => { states.push(state); health.state('microphone', state); },
    onLevel: level => health.pcm('microphone', level), onChunk: chunk => rmSync(chunk.path),
  });
  try {
    await until(() => states.some(state => state.code === 'microphone_reconnecting'));
    expect(states.find(state => state.code === 'microphone_reconnecting')?.message).toContain('Microphone stopped delivering audio');
    expect(health.snapshot.microphone.state).toBe('reconnecting');
    expect(health.snapshot.microphone.warnings).toEqual([expect.objectContaining({ kind: 'reconnecting', code: 'microphone_reconnecting' })]);
  } finally { capture.stop(); await capture.done; }
});

test('late PCM during timeout shutdown cannot turn the failed source active', async () => {
  const states: MicrophoneStateUpdate[] = [];
  let chunks = 0;
  const capture = startMicrophoneCapture({ sessionStartedAtUnixMs: Date.now(),
    command: process.execPath,
    commandArgs: ['-e', 'process.on("SIGTERM",()=>{process.stdout.write(Buffer.alloc(3200,1));setTimeout(()=>process.exit(0),20)});setInterval(()=>{},1000)'],
    startupTimeoutMs: 200, maxRestarts: 0, chunkMilliseconds: 100,
    onState: state => states.push(state), onChunk: chunk => { chunks++; rmSync(chunk.path); },
  });
  try {
    await capture.done;
    expect(states.some(state => state.state === 'active')).toBe(false);
    expect(chunks).toBe(0);
    expect(states.at(-1)?.diagnostic?.reason).toBe('startup-timeout');
  } finally { capture.stop(); await capture.done; }
});

test('a fresh attempt can recover after the initial startup deadline without blocking optional audio', async () => {
  const root = mkdtempSync(join(tmpdir(), 'seashell-mic-recovery-'));
  const marker = join(root, 'first-attempt');
  const states: MicrophoneStateUpdate[] = [];
  const script = `import { existsSync, writeFileSync } from 'node:fs';
const marker=${JSON.stringify(marker)};
if(existsSync(marker)) { process.stdout.write(Buffer.alloc(3200,1));setInterval(()=>process.stdout.write(Buffer.alloc(3200,1)),20); }
else { writeFileSync(marker,'opened');setInterval(()=>{},1000); }`;
  const capture = startMicrophoneCapture({ sessionStartedAtUnixMs: Date.now(),
    command: process.execPath, commandArgs: ['-e', script],
    startupTimeoutMs: 150, maxRestarts: 1, restartDelayMs: 10,
    chunkMilliseconds: 100, minimumChunkMilliseconds: 20,
    onState: state => states.push(state), onChunk: chunk => rmSync(chunk.path),
  });
  try {
    await capture.startup;
    expect(states.some(state => state.code === 'microphone_no_audio')).toBe(true);
    expect(states.some(state => state.state === 'active')).toBe(false);
    await until(() => states.some(state => state.state === 'active'));
    expect(states.filter(state => state.diagnostic)).toHaveLength(1);
    expect(states.find(state => state.diagnostic)?.diagnostic?.reason).toBe('startup-timeout');
    expect(states.some(state => state.state === 'unavailable')).toBe(false);
  } finally {
    capture.stop(); await capture.done;
    rmSync(root, { recursive: true, force: true });
  }
});

test('a never-PCM child ignoring normal termination is forcibly bounded', async () => {
  const states: MicrophoneStateUpdate[] = [];
  const capture = startMicrophoneCapture({ sessionStartedAtUnixMs: Date.now(),
    command: process.execPath,
    commandArgs: ['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'],
    startupTimeoutMs: 200, maxRestarts: 0,
    onState: state => states.push(state), onChunk: chunk => rmSync(chunk.path),
  });
  try {
    await capture.startup;
    expect(capture.process.exitCode).toBeNull();
    await capture.done;
    expect(states.at(-1)?.diagnostic).toMatchObject({ reason: 'startup-timeout', signal: 'SIGKILL' });
  } finally { capture.stop(); await capture.done; }
}, 12_000);

test('a recorder that fails on the input it was asked for retries on the default input, and says so once', async () => {
  let fallbacks = 0;
  const failing = startMicrophoneCapture({ sessionStartedAtUnixMs: Date.now(), deviceUid: 'Made-Up-Mic:1',
    command: process.execPath, commandArgs: ['-e', 'process.exit(1)'], maxRestarts: 2, restartDelayMs: 10,
    onState: () => {}, onChunk: chunk => rmSync(chunk.path), onDeviceFallback: () => { fallbacks++; } });
  await failing.done;
  expect(fallbacks).toBe(1);
  // macOS refusing the microphone is the helper's permission, not the device's.
  let refusedFallbacks = 0;
  const states: MicrophoneStateUpdate[] = [];
  const refused = startMicrophoneCapture({ sessionStartedAtUnixMs: Date.now(), deviceUid: 'Made-Up-Mic:1',
    command: process.execPath, commandArgs: ['-e', 'process.exit(77)'], permissionRecheckMs: 10,
    onState: state => states.push(state), onChunk: chunk => rmSync(chunk.path), onDeviceFallback: () => { refusedFallbacks++; } });
  try {
    await until(() => states.some(state => state.code === 'microphone_permission'));
    await Bun.sleep(100);
    expect(refusedFallbacks).toBe(0);
  } finally { refused.stop(); await refused.done; }
});

test('a quiet microphone\'s raised room is never sent to live text, and its levels say voiced only while a voice stands out', async () => {
  // Made-up: a voice peaking at 200 in syllables for a second, then three seconds of a room within ±3, written a tenth of a second at a time.
  const levels: PcmSignalLevel[] = [];
  const chunks: Array<{ audible: boolean; gainDb?: number; peak: number }> = [];
  const capture = startMicrophoneCapture({ sessionStartedAtUnixMs: Date.now(),
    command: process.execPath, commandArgs: ['-e', `
const samples=new Int16Array(64000);for(let i=0;i<samples.length;i++){samples[i]=(i*7919)%7-3+(i<16000&&i%4000<2000?Math.round(200*Math.sin(2*Math.PI*300*i/16000)):0)}
const bytes=Buffer.from(samples.buffer);let at=0;
const timer=setInterval(()=>{process.stdout.write(bytes.subarray(at,at+3200));at+=3200;if(at>=bytes.length)clearInterval(timer)},100);
setInterval(()=>{},1000);
`], maxRestarts: 0, stalledTimeoutMs: 3000, chunkMilliseconds: 1_000, minimumChunkMilliseconds: 500,
    onState: () => {}, onLevel: (level) => levels.push(level),
    onChunk: (chunk) => { chunks.push({ audible: chunk.audible, ...(chunk.gainDb === undefined ? {} : { gainDb: chunk.gainDb }), peak: chunk.level.peak }); rmSync(chunk.path); },
  });
  try {
    const deadline = Date.now() + 10_000;
    while (chunks.length < 4 && Date.now() < deadline) await Bun.sleep(20);
  } finally { capture.stop(); await capture.done; }
  // The voice was raised and sent; the room after it was raised too, and never sent.
  expect(chunks.slice(0, 4).map((chunk) => [chunk.audible, chunk.gainDb])).toEqual([[true, 30], [false, 30], [false, 30], [false, 30]]);
  // What the microphone sent stays its level, for health.
  expect(chunks.every((chunk) => chunk.peak <= 203)).toBe(true);
  // Levels: voiced while the voice lasted (the first second), not for the room after it.
  expect(levels.some((level) => level.voiced === true && level.peak > 100)).toBe(true);
  expect(levels.filter((level) => level.peak <= 3).every((level) => level.voiced === false)).toBe(true);
  expect(levels.filter((level) => level.peak <= 3).length).toBeGreaterThanOrEqual(3);
}, 15_000);
