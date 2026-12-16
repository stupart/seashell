import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { loadConfig, resolveMeetingRoute, speakerNamesFromScreen, updateMeetingConfig, updateSpeakerEngine, updateSpeakersConfig } from '../src/config.ts';
import { DEFAULT_MEETING_VIDEO } from '../src/video-recording.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test('role-specific routes override the shared fallback without inventing a model', () => {
  const root = mkdtempSync(join(tmpdir(), 'seashell-config-routes-'));
  roots.push(root);
  const path = join(root, 'config.json');
  const config = updateMeetingConfig({
    backend: 'codex',
    model: 'shared-model',
    routes: {
      observer: { backend: 'openrouter', model: 'cheap-observer' },
      reconciliation: { backend: 'claude-code', model: 'strong-reconciler' },
    },
  }, path);

  expect(resolveMeetingRoute(config.meeting, 'observer')).toMatchObject({
    backend: 'openrouter', model: 'cheap-observer',
  });
  expect(resolveMeetingRoute(config.meeting, 'reconciliation')).toMatchObject({
    backend: 'claude-code', model: 'strong-reconciler',
  });
  expect(resolveMeetingRoute(config.meeting, 'chat')).toMatchObject({
    backend: 'codex', model: 'shared-model',
  });
  expect(() => resolveMeetingRoute({ backend: 'codex' }, 'chat'))
    .toThrow('requires both backend and model');
  expect(() => resolveMeetingRoute(config.meeting, 'observer', { backend: 'codex' }))
    .toThrow('requires both backend and model');
  expect(resolveMeetingRoute(config.meeting, 'observer', {
    backend: 'codex', model: 'one-off-model',
  })).toMatchObject({ backend: 'codex', model: 'one-off-model' });
});

test('meeting setup preserves unrelated config and stores route metadata without secrets', () => {
  const root = mkdtempSync(join(tmpdir(), 'seashell-config-test-'));
  roots.push(root);
  const path = join(root, 'config.json');
  writeFileSync(path, JSON.stringify({ libraryDir: './library', futureSetting: true }));
  const config = updateMeetingConfig({
    backend: 'openrouter',
    model: 'test/cheap',
    mode: 'hybrid',
    contextFiles: ['/tmp/blueprint.md'],
    calendar: { enabled: true, policy: 'ask' },
    automation: {
      enabled: true,
      mode: 'automatic',
      browserWithoutCalendar: 'ask',
      confirmationPolls: 2,
      endGraceSeconds: 20,
      launchAtLogin: false,
    },
  }, path);
  expect(config.meeting).toMatchObject({
    backend: 'openrouter',
    model: 'test/cheap',
    mode: 'hybrid',
    contextFiles: ['/tmp/blueprint.md'],
    automation: {
      enabled: true,
      mode: 'automatic',
      browserWithoutCalendar: 'ask',
      confirmationPolls: 2,
      endGraceSeconds: 20,
      launchAtLogin: false,
    },
  });
  expect(loadConfig(path).libraryDir).toBe('./library');
  const raw = readFileSync(path, 'utf8');
  expect(raw).toContain('futureSetting');
  expect(raw).not.toContain('apiKey');
});

test('meeting context files are an explicit strict allow-list', () => {
  const root = mkdtempSync(join(tmpdir(), 'seashell-context-config-'));
  roots.push(root);
  const path = join(root, 'config.json');
  updateMeetingConfig({ contextFiles: ['/tmp/company.md'] }, path);
  expect(loadConfig(path).meeting?.contextFiles).toEqual(['/tmp/company.md']);
  writeFileSync(path, JSON.stringify({ meeting: { contextFiles: [''] } }));
  expect(() => loadConfig(path)).toThrow('meeting.contextFiles');
});

test('meeting automation config is strict and preserves nested settings', () => {
  const root = mkdtempSync(join(tmpdir(), 'seashell-automation-config-'));
  roots.push(root);
  const path = join(root, 'config.json');
  updateMeetingConfig({
    automation: { enabled: true, mode: 'automatic', confirmationPolls: 2 },
  }, path);
  const config = updateMeetingConfig({
    automation: { launchAtLogin: true, browserWithoutCalendar: 'ask' },
  }, path);
  expect(config.meeting?.automation).toEqual({
    enabled: true,
    mode: 'automatic',
    browserWithoutCalendar: 'ask',
    confirmationPolls: 2,
    launchAtLogin: true,
  });
  writeFileSync(path, JSON.stringify({ meeting: { automation: { mode: 'surprise' } } }));
  expect(() => loadConfig(path)).toThrow('meeting.automation.mode is invalid');
});

test('transcription routing config requires an exact consent-bearing cloud route', () => {
  const directory = mkdtempSync(join(tmpdir(), 'seashell-transcription-config-'));
  const path = join(directory, 'config.json');
  writeFileSync(path, JSON.stringify({
    transcription: {
      mode: 'adaptive',
      canonicalFinal: 'local',
      adaptiveCloudQueueDepth: 3,
      cloud: {
        model: 'openai/whisper-large-v3-turbo',
        upstreamProvider: 'groq',
        maxCostMicrousd: 100000,
        uploadConsent: true,
      },
    },
  }));
  expect(loadConfig(path).transcription).toEqual({
    mode: 'adaptive',
    canonicalFinal: 'local',
    adaptiveCloudQueueDepth: 3,
    cloud: {
      model: 'openai/whisper-large-v3-turbo',
      upstreamProvider: 'groq',
      maxCostMicrousd: 100000,
      uploadConsent: true,
    },
  });
  writeFileSync(path, JSON.stringify({
    transcription: { mode: 'cloud', cloud: { model: 'model', uploadConsent: 'yes' } },
  }));
  expect(() => loadConfig(path)).toThrow('uploadConsent must be a boolean');
});

test('meeting video settings are validated, and on/off keeps the rest', () => {
  const root = mkdtempSync(join(tmpdir(), 'seashell-config-video-'));
  roots.push(root);
  const path = join(root, 'config.json');
  writeFileSync(path, JSON.stringify({ meeting: { video: { enabled: true, apps: { zoom: false, chrome: true }, fps: 5, quality: 'low' } } }));
  expect(loadConfig(path).meeting?.video).toEqual({ enabled: true, apps: { zoom: false, chrome: true }, fps: 5, quality: 'low' });
  expect(updateMeetingConfig({ video: { enabled: false } }, path).meeting?.video)
    .toEqual({ enabled: false, apps: { zoom: false, chrome: true }, fps: 5, quality: 'low' });
  for (const [video, message] of [
    [{ fps: 0 }, 'meeting.video.fps must be a whole number from 1 to 30'],
    [{ fps: 31 }, 'meeting.video.fps must be a whole number from 1 to 30'],
    [{ fps: 2.5 }, 'meeting.video.fps must be a whole number from 1 to 30'],
    [{ quality: 'ultra' }, 'meeting.video.quality must be low, medium, high'],
    [{ enabled: 'yes' }, 'meeting.video.enabled must be a boolean'],
    [{ apps: { skype: false } }, 'meeting.video.apps maps'],
    [{ apps: { zoom: 'off' } }, 'meeting.video.apps maps'],
    [{ codec: 'hevc' }, 'meeting.video.codec is not supported'],
    [{ target: 'display' }, 'meeting.video.target must be call-window or screen'],
    [{ target: true }, 'meeting.video.target must be call-window or screen'],
    [[], 'meeting.video must be an object'],
  ] as const) {
    writeFileSync(path, JSON.stringify({ meeting: { video } }));
    expect(() => loadConfig(path)).toThrow(message);
  }
});

test('what calls film is the call window unless the whole screen is chosen, and choosing it keeps the rest', () => {
  const root = mkdtempSync(join(tmpdir(), 'seashell-config-video-target-'));
  roots.push(root);
  const path = join(root, 'config.json');
  writeFileSync(path, JSON.stringify({ meeting: { video: { apps: { facetime: false } } } }));
  // Nothing saved means the call's window: nobody's screen is filmed until they choose it.
  expect(loadConfig(path).meeting?.video?.target).toBeUndefined();
  expect(DEFAULT_MEETING_VIDEO.target).toBe('call-window');
  expect(updateMeetingConfig({ video: { target: 'screen' } }, path).meeting?.video).toEqual({ apps: { facetime: false }, target: 'screen' });
  expect(updateMeetingConfig({ video: { enabled: false } }, path).meeting?.video).toEqual({ apps: { facetime: false }, target: 'screen', enabled: false });
  expect(updateMeetingConfig({ video: { target: 'call-window' } }, path).meeting?.video?.target).toBe('call-window');
});

test('briefs before meetings are on unless turned off, and the setting is checked', async () => {
  const { briefsEnabled } = await import('../src/config.ts');
  const root = mkdtempSync(join(tmpdir(), 'seashell-config-briefs-'));
  try {
    const path = join(root, 'config.json');
    expect(briefsEnabled(loadConfig(path))).toBe(true);
    updateMeetingConfig({ briefs: { enabled: false } }, path);
    expect(loadConfig(path).meeting?.briefs).toEqual({ enabled: false });
    expect(briefsEnabled(loadConfig(path))).toBe(false);
    writeFileSync(path, JSON.stringify({ meeting: { briefs: { enabled: 'yes' } } }));
    expect(() => loadConfig(path)).toThrow('meeting.briefs.enabled must be a boolean');
    writeFileSync(path, JSON.stringify({ meeting: { briefs: { lead: 15 } } }));
    expect(() => loadConfig(path)).toThrow('meeting.briefs.lead is not supported');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('names from the screen are on unless turned off, and changing the engine keeps the choice', () => {
  const root = mkdtempSync(join(tmpdir(), 'seashell-config-screen-'));
  roots.push(root);
  const path = join(root, 'config.json');
  expect(speakerNamesFromScreen(loadConfig(path))).toBe(true);
  expect(updateSpeakersConfig({ fromScreen: 'off' }, path)).toEqual({ speakers: { fromScreen: 'off' } });
  expect(speakerNamesFromScreen(loadConfig(path))).toBe(false);
  updateSpeakerEngine('nemotron3', path);
  expect(loadConfig(path).speakers).toEqual({ engine: 'nemotron3', fromScreen: 'off' });
  updateSpeakersConfig({ fromScreen: 'ai' }, path);
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ speakers: { engine: 'nemotron3', fromScreen: 'ai' } });
  writeFileSync(path, JSON.stringify({ speakers: { fromScreen: 'yes' } }));
  expect(() => loadConfig(path)).toThrow('speakers.fromScreen must be ai or off');
});
