#!/usr/bin/env bun
/**
 * The window's memory over hours, in minutes: the real App rendered by Ink into a fake terminal, as it runs
 * for days beside the background recorder, over a made-up library of about 60 meetings.
 *
 *   nice -n 15 bun scripts/window-memory-soak.ts [--scenario cycle] [--minutes 10] [--speed 1] [--sample 10] [--snapshot] [--screen]
 *
 * React loads as src/cli.tsx loads it: its production build, unless NODE_ENV says otherwise. NODE_ENV=development
 * shows the window as rc38 and earlier ran it.
 *
 * Scenarios, each idle the way Tyler's window sat for a week:
 *   list       the list of meetings open, the recorder watching for calls
 *   meeting    a long meeting's transcript open
 *   notes      a meeting's notes open
 *   elsewhere  another meeting open while the recorder records a call: "Another call is recording ● mm:ss"
 *   following  the recorder's call open, its live transcript growing
 *   cycle      all of these in turn, with a call noticed, recorded and saved, again and again
 *
 * --minutes is how long the soak runs; --speed how many times faster than that the window lives: every interval it sets
 * fires that much sooner and its clock moves that much further, so each tick is still a second of its life, and rates
 * are per hour of its life.
 *
 * Every few seconds it collects garbage and samples heapStats(), the physical footprint (what Activity Monitor
 * shows) and the performance timeline; at the end it fits the growth per hour, extrapolates it over the 185 hours
 * Tyler's window ran, and lists the object types that grew. --snapshot also writes heap snapshots at the start and
 * the end. Nothing here reads or writes the real library, runtime folder, command file
 * or recording state: everything lives in a temporary folder, and no microphone, calendar or helper opens.
 */
import { mock } from 'bun:test';
import { gcAndSweep, heapStats } from 'bun:jsc';
import { PassThrough, Writable } from 'stream';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parseArgs, stripVTControlCharacters } from 'util';

const { values: args } = parseArgs({
  options: {
    scenario: { type: 'string', default: 'cycle' },
    minutes: { type: 'string', default: '10' },
    sample: { type: 'string', default: '10' },
    warmup: { type: 'string', default: '30' },
    meetings: { type: 'string', default: '60' },
    columns: { type: 'string', default: '120' },
    rows: { type: 'string', default: '40' },
    cycle: { type: 'string', default: '240' },
    speed: { type: 'string', default: '1' },
    snapshot: { type: 'boolean', default: false },
    screen: { type: 'boolean', default: false },
    out: { type: 'string' },
    keep: { type: 'boolean', default: false },
  },
});
const SCENARIOS = ['list', 'meeting', 'notes', 'elsewhere', 'following', 'cycle'] as const;
type Scenario = typeof SCENARIOS[number];
const scenario = args.scenario as Scenario;
if (!SCENARIOS.includes(scenario)) throw new Error(`--scenario is one of ${SCENARIOS.join(', ')}`);
const minutes = Number(args.minutes), sampleSeconds = Number(args.sample), warmupSeconds = Number(args.warmup);
const meetingCount = Number(args.meetings), columns = Number(args.columns), rows = Number(args.rows);
const cycleSeconds = Number(args.cycle), speed = Number(args.speed);

// As src/cli.tsx does, before anything loads React.
process.env.NODE_ENV ||= 'production';

// Everything the window touches, in a folder of its own, as test/preload.ts and the TUI fixtures do.
const root = mkdtempSync(join(tmpdir(), 'seashell-window-soak-'));
const library = join(root, 'library');
const out = args.out ?? join(tmpdir(), `seashell-window-soak-${scenario}-${Date.now()}.jsonl`);
Object.assign(process.env, {
  SEASHELL_CONFIG: join(root, 'config.json'),
  SEASHELL_LIBRARY_DIR: library,
  SEASHELL_RUNTIME_DIR: join(root, 'runtime'),
  SEASHELL_MEETING_COMMAND_PATH: join(root, 'meeting-command.json'),
  SEASHELL_RECORDING_STATE_PATH: join(root, 'recording-state.json'),
  SEASHELL_VOICES_DIR: join(root, 'Voices'),
  SEASHELL_VOCABULARY_FILE: join(root, 'Vocabulary.txt'),
  SEASHELL_BRIEFS_DIR: join(root, 'Briefs'),
  SEASHELL_TEMPLATES_DIR: join(root, 'Templates'),
  SEASHELL_WINDOW_LOG: join(root, 'window.jsonl'),
  SEASHELL_APPROVAL_KEYCHAIN: 'off',
  SEASHELL_LOAD_PER_CORE: '0',
});
// Never a Homebrew window: it must not look for a newer install or step aside for one.
for (const name of ['SEASHELL_MANAGED_BY', 'SEASHELL_PACKAGE_ROOT', 'SEASHELL_RESUME_FILE', 'SEASHELL_RESUME',
  'SEASHELL_DISABLE_LISTENER', 'SEASHELL_DISABLE_SYSTEM_AUDIO', 'CI']) delete process.env[name];
mkdirSync(process.env.SEASHELL_RUNTIME_DIR!, { recursive: true });
writeFileSync(process.env.SEASHELL_CONFIG!, JSON.stringify({ meeting: { automation: { enabled: true } } }));
Object.defineProperty(process.stdout, 'columns', { value: columns });
Object.defineProperty(process.stdout, 'rows', { value: rows });

// The background recorder owns the watch, as on Tyler's Mac; nothing here may open a device or probe the system.
mock.module('../src/watch-lock.ts', () => ({ acquireMeetingWatchLock: () => undefined }));
const refuse = (what: string) => () => { throw new Error(`The soak must not open the ${what}`); };
const microphone = { ...await import('../src/live-microphone.ts') };
mock.module('../src/live-microphone.ts', () => ({ ...microphone, startMicrophoneCapture: refuse('microphone') }));
const system = { ...await import('../src/live-system-audio.ts') };
mock.module('../src/live-system-audio.ts', () => ({ ...system, startSystemAudioCapture: refuse('computer audio') }));
const features = { ...await import('../src/feature-status.ts') };
mock.module('../src/feature-status.ts', () => ({ ...features, readFeatureStatuses: async () => [] }));

const { createTranscriptRecord } = await import('../src/transcript-record.ts');
const { saveTranscriptRecord } = await import('../src/transcript-library.ts');
const { createMeetingArtifact, saveMeetingArtifact, loadMeetingArtifact } = await import('../src/meeting-artifact.ts');
const { writeBackgroundMeetingState } = await import('../src/background-meeting-status.ts');
const { writeBackgroundWatchStatus } = await import('../src/background-watch-status.ts');
const { writeNextMeeting } = await import('../src/briefs.ts');
const { CaptureHealthTracker } = await import('../src/capture-health.ts');
type TranscriptRecord = import('../src/transcript-types.ts').TranscriptRecord;

// A made-up library: fake people, a fake company, words from a small list. Seeded, so every run is the same.
let seed = 0x5eed;
const random = () => { seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff; return seed / 0x7fffffff; };
const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)]!;
const WORDS = `pilot rollout budget timeline security review onboarding pricing contract renewal roadmap launch feedback
  support team customer dashboard export integration calendar invoice migration latency retention hiring design sprint
  quarter forecast vendor approval questionnaire install training metrics churn backlog release staging sign-off`.split(/\s+/u).filter(Boolean);
const PEOPLE = ['Dana Whitfield', 'Marcus Okafor', 'Priya Raman', 'Tomás Ibarra', 'Lena Kowalczyk', 'Sam Achebe', 'Ines Duarte'];
const TITLES = ['Acme pilot sync', 'Roadmap review', 'Weekly design crit', 'Pricing workshop', 'Hiring loop debrief',
  'Customer call: Northwind', 'Security questionnaire', 'Quarterly planning', 'Support escalation', 'Vendor intro'];
const sentence = () => {
  const words = Array.from({ length: 6 + Math.floor(random() * 18) }, () => pick(WORDS));
  return `${words.join(' ').replace(/^./u, (first) => first.toUpperCase())}${pick(['.', '.', '?', '.'])}`;
};
const segmentId = (index: number) => `s${String(index + 1).padStart(6, '0')}`;
const transcriptOf = (lines: number, speakers: readonly string[], from = 0) => Array.from({ length: lines }, (_, index) => ({
  id: segmentId(from + index), start: (from + index) * 7, end: (from + index) * 7 + 6, speaker: pick(speakers), text: sentence(),
}));

const dayMs = 86_400_000;
const started = Date.now();
const anonymous = new Set<number>();
for (let index = 0; index < meetingCount; index += 1) {
  // Most calls run half an hour to an hour; every tenth is a long one with thousands of lines.
  const lines = index % 10 === 3 ? 3_000 + Math.floor(random() * 3_000) : 150 + Math.floor(random() * 650);
  const remote = PEOPLE.slice(0, 1 + Math.floor(random() * 4));
  // Some meetings keep a voice nobody named, which the transcript says in one quiet line.
  const unnamed = index % 6 === 1;
  if (unnamed) anonymous.add(index);
  const speakers = [{ id: 'LOCAL', label: 'Microphone' }, ...remote.map((name, at) => ({ id: `REMOTE_${String(at).padStart(2, '0')}`,
    label: unnamed && at === 0 ? 'Remote speaker 1' : name }))];
  const record = createTranscriptRecord({ transcript: transcriptOf(lines, speakers.map((speaker) => speaker.id)), speakers }, {
    id: `soak-meeting-${String(index).padStart(3, '0')}`, title: `${pick(TITLES)} ${index + 1}`,
    now: new Date(started - (index + 1) * 1.5 * dayMs + random() * dayMs), source: { filename: 'Live capture session', duration: lines * 7 },
  });
  const saved = saveTranscriptRecord(library, record);
  const artifact = createMeetingArtifact(record, { attendees: remote.map((name) => ({ name, email: `${name.split(' ')[0]!.toLowerCase()}@example.com` })) });
  const cite = () => [segmentId(Math.floor(random() * lines))];
  const claims = Array.from({ length: 6 + Math.floor(random() * 10) }, (_, at) => ({ id: `c${at}`,
    type: pick(['decision', 'action_item', 'risk', 'open_question', 'follow_up', 'date', 'fact'] as const), text: sentence(), evidenceSegmentIds: cite(),
    confidence: 0.8, ...(random() > 0.5 ? { person: pick(['You', ...remote]), due: pick(['Fri', 'next week', 'Monday']) } : {}) }));
  saveMeetingArtifact(library, { ...artifact, status: 'ready', analysis: { final: true, runId: `run-${index}`, createdAt: record.createdAt,
    summary: Array.from({ length: 4 }, sentence).join(' '), claims,
    notes: ['Summary', 'Decisions', 'Next steps', 'Open questions'].map((heading) => ({ heading,
      items: Array.from({ length: 2 + Math.floor(random() * 4) }, () => ({ text: sentence(), evidenceSegmentIds: cite() })) })) },
    ...(index % 4 === 0 ? { ownerNotes: [{ id: 'n1', text: sentence(), at: 60, addedAt: record.createdAt }] } : {}),
    ...(index % 5 === 0 ? { insights: [{ extractor: 'Customer pains', createdAt: record.createdAt, runId: `x-${index}`,
      fields: [{ name: 'Pains', items: [{ text: sentence(), evidenceSegmentIds: cite() }] }] }] } : {}) });
  // Several were kept with their video, which the list marks ▶.
  if (index % 7 === 2) {
    const movie = join(saved.directory, 'meeting.mov');
    writeFileSync(movie, 'not a real movie');
    writeFileSync(join(saved.directory, 'video.json'), JSON.stringify({ file: movie, startOffsetSeconds: 0, durationSeconds: lines * 7 }));
  }
}

// The window's life, and the recorder's, sped up: intervals fire sooner and the clock moves further, by the same factor.
const realNow = Date.now.bind(Date);
if (speed !== 1) {
  const realSetInterval = globalThis.setInterval;
  const origin = realNow();
  Date.now = () => origin + (realNow() - origin) * speed;
  globalThis.setInterval = ((handler: (...args: unknown[]) => void, ms = 0, ...rest: unknown[]) =>
    realSetInterval(handler, Math.max(1, ms / speed), ...rest)) as typeof setInterval;
}

// The recorder, as the window sees it: its status every few seconds, a call it records, and what is coming up.
let phase: 'watching' | 'awaiting-consent' | 'recording' = 'watching';
let call: { record: TranscriptRecord; directory: string; health: InstanceType<typeof CaptureHealthTracker>; lines: number } | undefined;
let calls = 0;
const heartbeat = () => writeBackgroundWatchStatus(library, { phase,
  ...(phase === 'awaiting-consent' ? { candidate: { id: `noticed-${calls}`, title: 'Standup with Northwind', appName: 'Google Chrome' }, consentId: `consent-${calls}` } : {}),
  ...(phase === 'recording' && call ? { sessionId: call.record.id } : {}) });
const comingUp = () => writeNextMeeting(library, {
  upcoming: { title: 'Roadmap review 2', startsAt: new Date(Date.now() + 3 * 3_600_000).toISOString(), eventId: 'roadmap-series',
    attendees: [{ name: 'Dana Whitfield', email: 'dana@example.com' }] }, history: 3,
  later: [{ upcoming: { title: 'Lunch with Sam', startsAt: new Date(Date.now() + 20 * 3_600_000).toISOString(), eventId: 'lunch', attendees: [] }, history: 0 }],
});
const startCall = () => {
  calls += 1;
  const speakers = [{ id: 'LOCAL', label: 'Microphone' }, { id: 'REMOTE_00', label: 'Remote speaker 1' }];
  const record = createTranscriptRecord({ transcript: [], speakers }, { id: `soak-call-${String(calls).padStart(3, '0')}`,
    title: `Standup with Northwind ${calls}`, source: { filename: 'Live capture session' } });
  const saved = saveTranscriptRecord(library, record, { provisional: true });
  saveMeetingArtifact(library, createMeetingArtifact(record));
  const health = new CaptureHealthTracker();
  health.state('microphone', { state: 'active' });
  health.state('systemAudio', { state: 'active' });
  call = { record, directory: saved.directory, health, lines: 0 };
  phase = 'recording';
  writeBackgroundMeetingState(saved.directory, 'recording', { captureHealth: health.snapshot, audioSavedThroughMs: 0,
    draftStatus: { stage: 'live', detail: 'Live draft', queueDepth: 0 } });
  heartbeat();
};
/** A few seconds of the call: what was said, the audio saved so far, the levels it heard. */
const continueCall = () => {
  if (!call) return;
  const added = transcriptOf(1 + Math.floor(random() * 2), ['LOCAL', 'REMOTE_00'], call.lines);
  call.lines += added.length;
  call.record = { ...call.record, updatedAt: new Date().toISOString(), transcript: [...call.record.transcript, ...added] };
  saveTranscriptRecord(library, call.record, { provisional: true });
  call.health.pcm('microphone', { peak: 4000, rms: 900, rmsDbfs: -31 });
  call.health.pcm('systemAudio', { peak: 6000, rms: 1500, rmsDbfs: -27 });
  writeBackgroundMeetingState(call.directory, 'recording', { captureHealth: call.health.snapshot,
    audioSavedThroughMs: Date.now() - Date.parse(call.record.createdAt), draftStatus: { stage: 'live', detail: 'Live draft', queueDepth: 0 } });
};
const finishCall = () => {
  if (!call) return;
  const { record, directory, health } = call;
  writeBackgroundMeetingState(directory, 'ready', { captureHealth: health.stop() });
  saveTranscriptRecord(library, record);
  const artifact = loadMeetingArtifact(library, record.id) ?? createMeetingArtifact(record);
  saveMeetingArtifact(library, { ...artifact, status: 'ready', analysis: { final: true, runId: `call-${calls}`, createdAt: record.createdAt,
    summary: sentence(), claims: [] } });
  call = undefined;
  phase = 'watching';
  heartbeat();
};

const { default: App } = await import('../src/app.tsx');
const { render } = await import('ink');
// Ink's text caches, which patches/ink@6.5.1.patch bounds and exports; an unpatched Ink keeps them to itself.
const inkCaches = [await import('../node_modules/ink/build/measure-text.js'), await import('../node_modules/ink/build/wrap-text.js')]
  .map((module) => Object.values(module).find((value): value is Map<string, unknown> => value instanceof Map));
const React = await import('react');
const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
let written = 0, frame = '';
const output = Object.assign(new Writable({ write(chunk, _encoding, callback) {
  written += chunk.length;
  const text = chunk.toString();
  if (text.includes('🐚')) frame = text;
  callback();
} }), { columns, rows, isTTY: true });
/** What the window shows now, without its escapes, for --screen. */
const screen = () => stripVTControlCharacters(frame.slice(frame.lastIndexOf('🐚')));
heartbeat();
comingUp();
if (scenario === 'elsewhere' || scenario === 'following') startCall();
// As cli.tsx renders it: not in debug mode, so Ink keeps only what it last wrote.
const app = render(React.createElement(App), {
  stdin: input as unknown as NodeJS.ReadStream,
  stdout: output as unknown as NodeJS.WriteStream,
  stderr: output as unknown as NodeJS.WriteStream,
  patchConsole: false, exitOnCtrlC: false,
});
const type = async (...keys: string[]) => { for (const key of keys) { input.write(key); await Bun.sleep(300); } };
const DOWN = '\x1b[B';
/** Waits for the window to show something; a scenario that cannot get there says so and carries on. */
const until = async (what: string, check: (shown: string) => boolean) => {
  const deadline = realNow() + 15_000;
  while (!check(screen()) && realNow() < deadline) await Bun.sleep(100);
  if (!check(screen())) process.stderr.write(`The window did not show ${what}:\n${screen()}\n`);
};

/** Where the window should be for this scenario: what Tyler had open while it sat. */
async function arrange(view: Exclude<Scenario, 'cycle'>) {
  // Esc twice closes anything open. On a loaded Mac a key can land before the last one's screen, so each step waits for it.
  await type('\x1b', '\x1b');
  const listOpen = (shown = screen()) => /Meetings\s+│/u.test(shown);
  const title = () => screen().split('\n')[0] ?? '';
  // A call that starts opens by itself unless another meeting was chosen; either way the window says it.
  if (call) await until('the call', (shown) => shown.includes('● Recording') || shown.includes('Another call is recording'));
  if (view === 'following') {
    // l goes to the call; a window busy with a long meeting can take a moment to hear it, so it is said again.
    for (let attempt = 0; attempt < 3 && !title().includes('● Recording'); attempt += 1) {
      await type('l');
      const asked = realNow();
      while (!title().includes('● Recording') && realNow() - asked < 5_000) await Bun.sleep(100);
    }
    if (listOpen()) await type('h');
    await type('2');
    await until('the call', (shown) => shown.includes('● Recording') && !listOpen(shown));
    return;
  }
  if (!listOpen()) { await type('h'); await until('the list', listOpen); }
  if (view === 'list') return;
  // A meeting other than the newest, or the call: down the list, then Enter.
  for (let step = 0; step < 3; step += 1) await type(DOWN);
  await type('\r');
  await until('a meeting', (shown) => !listOpen(shown) && !(shown.split('\n')[0] ?? '').includes('● Recording'));
  await type(view === 'notes' ? '1' : '2');
  if (call) await until('another call recording', (shown) => shown.includes('Another call is recording'));
}

const totalMs = minutes * 60_000;
/** t: seconds of the window's life. */
type Sample = { t: number; heapSize: number; objectCount: number; rss: number; footprint: number; measures: number; extra: number;
  /** Texts in Ink's two caches, where it can be seen. */
  inkTexts?: number };
const samples: Sample[] = [];
let firstCounts: Record<string, number> | undefined;
const snapshot = (name: string) => {
  const path = out.replace(/\.jsonl$/u, `.${name}.heapsnapshot`);
  writeFileSync(path, JSON.stringify(Bun.generateHeapSnapshot()));
  return path;
};
/** macOS's physical footprint, the number Activity Monitor and the force-quit warning go by, in bytes. */
const footprint = () => {
  const said = Bun.spawnSync(['footprint', String(process.pid)]).stdout.toString();
  const match = /Footprint:\s+([\d.]+)\s+(KB|MB|GB)/u.exec(said);
  return match ? Number(match[1]) * { KB: 1e3, MB: 1e6, GB: 1e9 }[match[2] as 'KB' | 'MB' | 'GB'] : NaN;
};
const sample = (elapsedMs: number) => {
  gcAndSweep();
  const stats = heapStats();
  const memory = process.memoryUsage();
  // React's development build leaves a performance.measure() entry per changed render, outside the JS heap.
  const measures = performance.getEntriesByType('measure').length;
  const point: Sample = { t: (Date.now() - born) / 1000, heapSize: stats.heapSize, objectCount: stats.objectCount, rss: memory.rss,
    footprint: footprint(), measures, extra: stats.extraMemorySize,
    ...(inkCaches.every(Boolean) ? { inkTexts: inkCaches.reduce((total, cache) => total + cache!.size, 0) } : {}) };
  if (elapsedMs >= warmupSeconds * 1000) {
    samples.push(point);
    if (!firstCounts) {
      firstCounts = { ...stats.objectTypeCounts };
      if (args.snapshot) process.stderr.write(`snapshot ${snapshot('start')}\n`);
    }
  }
  appendFileSync(out, `${JSON.stringify({ ...point, phase, scenario, written })}\n`);
  if (args.screen) process.stderr.write(`${screen()}\n`);
  process.stderr.write(`${(elapsedMs / 1000).toFixed(0).padStart(5)}s (${(point.t / 3600).toFixed(2)} h lived)  heap ${(stats.heapSize / 1e6).toFixed(1).padStart(7)} MB  objects ${String(stats.objectCount).padStart(8)}  rss ${(memory.rss / 1e6).toFixed(0).padStart(5)} MB  footprint ${(point.footprint / 1e6).toFixed(0).padStart(5)} MB  measures ${String(measures).padStart(8)}${point.inkTexts === undefined ? '' : `  ink texts ${point.inkTexts}`}  ${phase}\n`);
  return stats;
};

/** Least-squares slope, in units per hour. */
const perHour = (key: 'heapSize' | 'objectCount' | 'rss' | 'footprint' | 'measures') => {
  const points = samples.filter((point) => Number.isFinite(point[key]));
  if (points.length < 2) return 0;
  const n = points.length, mx = points.reduce((s, p) => s + p.t, 0) / n, my = points.reduce((s, p) => s + p[key], 0) / n;
  const slope = points.reduce((s, p) => s + (p.t - mx) * (p[key] - my), 0) / points.reduce((s, p) => s + (p.t - mx) ** 2, 0);
  return slope * 3600;
};

const begin = realNow(), born = Date.now();
let lastSample = -Infinity;
/** One cycle, each stage its share of --cycle seconds of the window's life: idle on the list, a call noticed, recorded
 * while another meeting is open, then followed, saved, and read. Every stage happens, however long arranging it takes. */
const STAGES = [['list', 0.15], ['noticed', 0.05], ['elsewhere', 0.25], ['following', 0.15], ['notes', 0.2], ['meeting', 0.2]] as const;
let stage = -1, stageEnds = 0;
// The recorder runs on its own clock, whatever the window is doing: its status every 5 s, a few words of the call every 3 s.
const recorder = [setInterval(heartbeat, 5_000), setInterval(() => { if (call) continueCall(); }, 3_000), setInterval(comingUp, 5 * 60_000)];
try {
  await Bun.sleep(1500);
  if (scenario !== 'cycle') await arrange(scenario);
  while (realNow() - begin < totalMs) {
    const elapsed = realNow() - begin;
    if (scenario === 'cycle' && Date.now() >= stageEnds) {
      stage = (stage + 1) % STAGES.length;
      const [next, share] = STAGES[stage]!;
      if (next === 'noticed') phase = 'awaiting-consent';
      if (next === 'elsewhere') startCall();
      if (next === 'notes') finishCall();
      heartbeat();
      if (next !== 'noticed') await arrange(next);
      stageEnds = Date.now() + share * cycleSeconds * 1000;
    }
    if (elapsed - lastSample >= sampleSeconds * 1000) { sample(elapsed); lastSample = elapsed; }
    await Bun.sleep(250);
  }
  const last = sample(realNow() - begin);
  if (args.snapshot) process.stderr.write(`snapshot ${snapshot('end')}\n`);
  // Tyler's window ran 7 days 17 hours.
  const hours = 185;
  const mb = (bytes: number) => +(bytes / 1e6).toFixed(2);
  const report = {
    scenario, minutes, speed, windowHours: +((Date.now() - born) / 3_600_000).toFixed(2), meetings: meetingCount, columns, rows, samples: samples.length, react: process.env.NODE_ENV === 'production' ? 'production' : 'development',
    footprintMBPerHour: mb(perHour('footprint')),
    rssMBPerHour: mb(perHour('rss')),
    heapMBPerHour: mb(perHour('heapSize')),
    objectsPerHour: Math.round(perHour('objectCount')),
    measuresPerHour: Math.round(perHour('measures')),
    footprintGBOver185Hours: +((perHour('footprint') * hours) / 1e9).toFixed(2),
    heapGBOver185Hours: +((perHour('heapSize') * hours) / 1e9).toFixed(2),
    grew: Object.entries(last.objectTypeCounts).map(([type, count]) => [type, count - (firstCounts?.[type] ?? 0)] as const)
      .filter(([, delta]) => delta !== 0).toSorted((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 20),
    out,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} finally {
  for (const timer of recorder) clearInterval(timer);
  app.unmount();
  input.destroy();
  output.destroy();
  if (!args.keep) rmSync(root, { recursive: true, force: true });
  else process.stderr.write(`library kept at ${root}\n`);
}
process.exit(0);
