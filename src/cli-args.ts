import { existsSync } from 'fs';
import type { DiarizeFileOptions } from './diarize.ts';
import type { TranscriptFormat } from './transcript-types.ts';
import type { HumainBackend } from './humain-client.ts';
import type { MeetingEnrichmentMode } from './meeting-artifact.ts';
import type { MeetingCapturePolicy } from './calendar.ts';
import type {
  BrowserMeetingPolicy,
  MeetingAutomationMode,
} from './meeting-automation.ts';
import type { MeetingVideoTarget, VideoChoice } from './video-recording.ts';

export interface TranscribeCommandOptions extends DiarizeFileOptions {
  format: TranscriptFormat;
  timestamps: boolean;
  speakers: boolean;
  output?: string;
  save?: boolean;
  libraryDir?: string;
  title?: string;
  speakerEvidencePath?: string;
  quiet: boolean;
}

export type MeetingCommand = {
  kind: 'meeting';
  action:
    | { kind: 'create'; id: string; eventJsonPath?: string; mode?: MeetingEnrichmentMode }
    | {
        kind: 'enrich';
        id: string;
        mode?: MeetingEnrichmentMode;
        backend?: HumainBackend;
        model?: string;
        contextPath?: string;
      }
    | {
        kind: 'chat';
        id: string;
        question: string;
        backend?: HumainBackend;
        model?: string;
      }
    | { kind: 'show'; id: string }
    | {
        kind: 'setup';
        mode?: MeetingEnrichmentMode;
        backend?: HumainBackend;
        model?: string;
        routes?: {
          observer?: { backend: HumainBackend; model: string };
          reconciliation?: { backend: HumainBackend; model: string };
          chat?: { backend: HumainBackend; model: string };
        };
        calendarPolicy?: MeetingCapturePolicy;
        automationMode?: MeetingAutomationMode;
        browserWithoutCalendar?: BrowserMeetingPolicy;
        contextFiles?: string[];
      }
    | { kind: 'calendar'; operation?: 'setup' | 'check' }
    | { kind: 'speakers'; browser: 'setup' | 'auto' | 'chrome' | 'safari' | 'off' | 'check' }
    | { kind: 'microphone'; operation: 'setup' | 'check' }
    | { kind: 'computer-audio'; operation: 'setup' | 'check' }
    | { kind: 'merge'; ids: string[]; auto: boolean; dryRun: boolean; maxGapMinutes?: number }
    | { kind: 'template'; id: string; template?: string }
    | { kind: 'note'; id: string; note?: string }
    | { kind: 'restore'; id: string; file?: string }
    | { kind: 'meeting-ai'; id: string; off?: boolean }
    | { kind: 'watch'; once: boolean }
    | { kind: 'consent'; decision: 'approve' | 'decline' }
    | { kind: 'apps'; app?: string; policy?: 'off' | 'ask' | 'automatic' }
    | { kind: 'autostart'; operation: 'enable' | 'disable' | 'status' }
    | MeetingVideoAction;
  libraryDir?: string;
  json: boolean;
};

/** `seashell meeting video …`: permission, settings, or one meeting's player page. */
export type MeetingVideoAction =
  | { kind: 'video'; operation: 'status' | 'setup' }
  | { kind: 'video'; operation: 'on' | 'off'; app?: string }
  /** `film screen` or `film window`: what calls film. */
  | { kind: 'video'; operation: 'film'; target: MeetingVideoTarget }
  | { kind: 'video'; operation: 'open'; id: string; atSeconds?: number };

export type LibraryAction =
  | { kind: 'list' }
  | { kind: 'show'; id: string }
  | { kind: 'search'; query: string }
  | { kind: 'export'; id: string }
  | { kind: 'speakers-identify'; id: string }
  | { kind: 'speakers-set'; id: string; speakerId: string; label: string }
  | { kind: 'open'; id?: string }
  | { kind: 'trash'; id: string; confirmed: boolean }
  | { kind: 'clean-phantoms'; ids: string[]; dryRun: boolean };

export interface LibraryCommand {
  kind: 'library';
  action: LibraryAction;
  json: boolean;
  format: TranscriptFormat;
  output?: string;
  timestamps: boolean;
  speakers: boolean;
  libraryDir?: string;
}

export interface CaptureCommand {
  kind: 'capture';
  action:
    | { kind: 'list' }
    | { kind: 'show'; id: string }
    | { kind: 'finalize'; id: string }
    | { kind: 'test'; seconds: number }
    | { kind: 'record'; seconds: number };
  libraryDir?: string;
  json: boolean;
}

/** Prompts, extractors, automations and cross-meeting queries: how the meeting AI is steered and asked. */
export type MeetingIntelligenceCommand =
  | { kind: 'prompts'; action: 'list'; json: boolean }
  | { kind: 'prompts'; action: 'reset'; name: string; json: boolean }
  | { kind: 'extractors'; json: boolean }
  | { kind: 'extract'; id: string; extractor: string; json: boolean }
  /** A note for the recording, or with --meeting for any meeting, at a moment when --at says. */
  | { kind: 'note'; text: string; meeting?: string; atSeconds?: number; json: boolean }
  /** The brief for the next meeting on the calendar, or for the meeting with this title. */
  | { kind: 'brief'; target: 'next' | { title: string }; json: boolean }
  | { kind: 'draft'; id: string; slack: boolean; ask?: string; json: boolean }
  | { kind: 'vocabulary'; json: boolean }
  | { kind: 'automations'; action: 'list'; json: boolean }
  | { kind: 'automations'; action: 'run'; id: string; name?: string; json: boolean }
  | {
      kind: 'query';
      noteKind?: string;
      person?: string;
      about?: string;
      meeting?: string;
      since?: string;
      until?: string;
      limit?: number;
      json: boolean;
    };

export type CliCommand =
  | { kind: 'ai'; action: 'install'; tarball: string; json: boolean }
  | { kind: 'ai'; action: 'status' | 'providers' | 'test'; json: boolean }
  | MeetingIntelligenceCommand
  | { kind: 'ai-setup' }
  | { kind: 'help' }
  | { kind: 'tui'; libraryDir?: string }
  | { kind: 'capabilities'; json: boolean }
  | { kind: 'doctor'; json: boolean }
  | { kind: 'status'; json: boolean }
  | { kind: 'mcp'; action: 'serve' | 'install'; json: boolean }
  | { kind: 'templates'; json: boolean }
  | { kind: 'record'; command: 'start' | 'stop'; json: boolean; video?: VideoChoice }
  | { kind: 'speaker-compare'; ids: string[]; last?: number; open: boolean; json: boolean }
  | { kind: 'speaker-use'; engine: 'auto' | 'native' | 'nemotron3'; json: boolean }
  | { kind: 'speaker-voices'; forget?: string; json: boolean }
  /** Names read off meetings' video: these meetings, or every one with video. */
  | { kind: 'speaker-from-screen'; ids: string[]; all: boolean; rewriteNotes: boolean; dryRun: boolean; noAi: boolean; json: boolean }
  | { kind: 'setup'; autostart: boolean; json: boolean }
  | { kind: 'speaker-setup'; login: boolean; check: boolean; json: boolean }
  | { kind: 'update'; check: boolean; json: boolean }
  | { kind: 'transcribe'; files: string[]; options: TranscribeCommandOptions }
  | CaptureCommand
  | MeetingCommand
  | LibraryCommand;

const FORMATS = new Set<TranscriptFormat>(['text', 'json', 'srt', 'vtt']);

function positiveInteger(flag: string, raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return value;
}

function nonNegativeInteger(flag: string, raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${flag} must be a non-negative integer`);
  }
  return value;
}

function formatValue(raw: string): TranscriptFormat {
  if (!FORMATS.has(raw as TranscriptFormat)) {
    throw new Error(`--format must be one of: ${[...FORMATS].join(', ')}`);
  }
  return raw as TranscriptFormat;
}

function takeValue(args: string[], index: number, flag: string): [string, number] {
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`);
  return [value, index + 1];
}

function parseTranscribe(rawArgs: string[], explicitCommand: boolean): CliCommand {
  const args = explicitCommand ? rawArgs.slice(1) : rawArgs;
  const files: string[] = [];
  const options: TranscribeCommandOptions = {
    format: 'text',
    timestamps: false,
    speakers: false,
    quiet: false,
  };
  let formatWasExplicit = false;
  let legacyDiarize = false;
  let positionalOnly = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (positionalOnly) {
      files.push(arg);
      continue;
    }
    if (arg === '--') {
      positionalOnly = true;
      continue;
    }

    const next = () => {
      const [value, consumedIndex] = takeValue(args, index, arg);
      index = consumedIndex;
      return value;
    };

    switch (arg) {
      case '--timestamps':
        options.timestamps = true;
        break;
      case '--speakers':
        options.speakers = true;
        break;
      case '--diarize':
        options.speakers = true;
        legacyDiarize = true;
        break;
      case '--format':
        options.format = formatValue(next());
        formatWasExplicit = true;
        break;
      case '--output':
        options.output = next();
        break;
      case '--save':
        options.save = true;
        break;
      case '--no-save':
        options.save = false;
        break;
      case '--library-dir':
        options.libraryDir = next();
        break;
      case '--title':
        options.title = next();
        break;
      case '--audio-stream':
        options.audioStreamIndex = nonNegativeInteger(arg, next());
        break;
      case '--channel-roles':
        options.channelRoles = next().split(',').map((role) => role.trim());
        options.speakers = true;
        break;
      case '--num-speakers':
        options.numSpeakers = positiveInteger(arg, next());
        options.speakers = true;
        break;
      case '--min-speakers':
        options.minSpeakers = positiveInteger(arg, next());
        options.speakers = true;
        break;
      case '--max-speakers':
        options.maxSpeakers = positiveInteger(arg, next());
        options.speakers = true;
        break;
      case '--diarization-model':
        options.model = next();
        options.speakers = true;
        break;
      case '--python':
        options.pythonPath = next();
        options.speakers = true;
        break;
      case '--speaker-evidence':
        options.speakerEvidencePath = next();
        options.speakers = true;
        break;
      case '--quiet':
        options.quiet = true;
        break;
      default:
        if (arg.startsWith('-')) throw new Error(`Unknown transcription option: ${arg}`);
        files.push(arg);
    }
  }

  if (legacyDiarize && !formatWasExplicit) options.format = 'json';
  if (files.length === 0) throw new Error('Transcription requires at least one input file');
  if (files.length > 1 && options.format !== 'text') {
    throw new Error('JSON and subtitle formats require exactly one input file');
  }
  if (files.length > 1 && options.output) {
    throw new Error('--output requires exactly one input file');
  }
  if (
    options.numSpeakers !== undefined &&
    (options.minSpeakers !== undefined || options.maxSpeakers !== undefined)
  ) {
    throw new Error('--num-speakers cannot be combined with speaker bounds');
  }
  if (
    options.minSpeakers !== undefined &&
    options.maxSpeakers !== undefined &&
    options.minSpeakers > options.maxSpeakers
  ) {
    throw new Error('--min-speakers cannot exceed --max-speakers');
  }

  return { kind: 'transcribe', files, options };
}

function parseLibrary(args: string[]): LibraryCommand {
  const actionName = args[1] ?? 'list';
  const positional: string[] = [];
  let json = false;
  let format: TranscriptFormat = 'text';
  let output: string | undefined;
  let timestamps = false;
  let speakers = false;
  let libraryDir: string | undefined;
  let confirmed = false;
  let dryRun = false;

  for (let index = 2; index < args.length; index += 1) {
    const arg = args[index]!;
    const next = () => {
      const [value, consumedIndex] = takeValue(args, index, arg);
      index = consumedIndex;
      return value;
    };
    switch (arg) {
      case '--json': json = true; break;
      case '--format': format = formatValue(next()); break;
      case '--output': output = next(); break;
      case '--timestamps': timestamps = true; break;
      case '--speakers': speakers = true; break;
      case '--library-dir': libraryDir = next(); break;
      case '--confirm': confirmed = true; break;
      case '--dry-run': dryRun = true; break;
      default:
        if (arg.startsWith('-')) throw new Error(`Unknown library option: ${arg}`);
        positional.push(arg);
    }
  }

  let action: LibraryAction;
  switch (actionName) {
    case 'list':
      action = { kind: 'list' };
      break;
    case 'show':
      if (!positional[0]) throw new Error('library show requires a transcript ID');
      action = { kind: 'show', id: positional[0] };
      break;
    case 'search':
      if (positional.length === 0) throw new Error('library search requires a query');
      action = { kind: 'search', query: positional.join(' ') };
      break;
    case 'export':
      if (!positional[0]) throw new Error('library export requires a transcript ID');
      action = { kind: 'export', id: positional[0] };
      break;
    case 'speakers':
      if (positional.length === 2 && positional[1] === 'identify') {
        action = { kind: 'speakers-identify', id: positional[0]! };
        break;
      }
      if (positional[1] !== 'set' || !positional[0] || !positional[2] || !positional[3]) {
        throw new Error('Usage: seashell library speakers <id> identify | set <speaker-id> <name>');
      }
      action = {
        kind: 'speakers-set',
        id: positional[0],
        speakerId: positional[2],
        label: positional.slice(3).join(' '),
      };
      break;
    case 'open':
      action = { kind: 'open', ...(positional[0] ? { id: positional[0] } : {}) };
      break;
    case 'trash':
      if (!positional[0]) throw new Error('library trash requires a transcript ID');
      action = { kind: 'trash', id: positional[0], confirmed };
      break;
    case 'clean-phantoms':
      action = { kind: 'clean-phantoms', ids: positional, dryRun };
      break;
    default:
      throw new Error(`Unknown library action: ${actionName}`);
  }
  if (dryRun && action.kind !== 'clean-phantoms') throw new Error('--dry-run only applies to library clean-phantoms');

  return {
    kind: 'library',
    action,
    json,
    format: action.kind === 'show' && json ? 'json' : format,
    ...(output ? { output } : {}),
    timestamps,
    speakers,
    ...(libraryDir ? { libraryDir } : {}),
  };
}

function meetingMode(value: string): MeetingEnrichmentMode {
  if (value === 'streaming' || value === 'post-session' || value === 'hybrid') return value;
  throw new Error('--mode must be streaming, post-session, or hybrid');
}

function meetingBackend(value: string): HumainBackend {
  if (value === 'codex' || value === 'claude-code' || value === 'openrouter' || value === 'local-openai') return value;
  throw new Error('--backend must be codex, claude-code, openrouter, or local-openai');
}

function parseMeeting(args: string[]): MeetingCommand {
  const actionName = args[1];
  if (!actionName) {
    throw new Error('Meeting command requires setup, create, enrich, show, chat, calendar, watch, consent, autostart, speakers, microphone, computer-audio, or merge');
  }
  const positional: string[] = [];
  let libraryDir: string | undefined;
  let json = false;
  let eventJsonPath: string | undefined;
  let contextPath: string | undefined;
  let mode: MeetingEnrichmentMode | undefined;
  let backend: HumainBackend | undefined;
  let model: string | undefined;
  let observerBackend: HumainBackend | undefined;
  let observerModel: string | undefined;
  let reconciliationBackend: HumainBackend | undefined;
  let reconciliationModel: string | undefined;
  let chatBackend: HumainBackend | undefined;
  let chatModel: string | undefined;
  let calendarPolicy: MeetingCapturePolicy | undefined;
  let automationMode: MeetingAutomationMode | undefined;
  let browserWithoutCalendar: BrowserMeetingPolicy | undefined;
  const contextFiles: string[] = [];
  let contextFilesSpecified = false;
  let once = false;
  let auto = false;
  let dryRun = false;
  let list = false;
  let maxGapMinutes: number | undefined;

  for (let index = 2; index < args.length; index += 1) {
    const arg = args[index]!;
    const next = () => {
      const [value, consumedIndex] = takeValue(args, index, arg);
      index = consumedIndex;
      return value;
    };
    switch (arg) {
      case '--library-dir': libraryDir = next(); break;
      case '--json': json = true; break;
      case '--event-json': eventJsonPath = next(); break;
      case '--context': contextPath = next(); break;
      case '--mode': mode = meetingMode(next()); break;
      case '--backend': backend = meetingBackend(next()); break;
      case '--model': model = next(); break;
      case '--observer-backend': observerBackend = meetingBackend(next()); break;
      case '--observer-model': observerModel = next(); break;
      case '--reconciliation-backend': reconciliationBackend = meetingBackend(next()); break;
      case '--reconciliation-model': reconciliationModel = next(); break;
      case '--chat-backend': chatBackend = meetingBackend(next()); break;
      case '--chat-model': chatModel = next(); break;
      case '--calendar': {
        const value = next();
        if (value !== 'off' && value !== 'ask' && value !== 'selected-calendars' && value !== 'all') {
          throw new Error('--calendar must be off, ask, selected-calendars, or all');
        }
        calendarPolicy = value;
        break;
      }
      case '--automation': {
        const value = next();
        if (value !== 'off' && value !== 'ask' && value !== 'automatic') {
          throw new Error('--automation must be off, ask, or automatic');
        }
        automationMode = value;
        break;
      }
      case '--browser-without-calendar': {
        const value = next();
        if (value !== 'off' && value !== 'ask' && value !== 'automatic') {
          throw new Error('--browser-without-calendar must be off, ask, or automatic');
        }
        browserWithoutCalendar = value;
        break;
      }
      case '--context-file':
        if (contextFilesSpecified && contextFiles.length === 0) {
          throw new Error('--context-file cannot be combined with --clear-context-files');
        }
        contextFilesSpecified = true;
        contextFiles.push(next());
        break;
      case '--clear-context-files':
        if (contextFilesSpecified) {
          throw new Error('--clear-context-files cannot be combined with --context-file');
        }
        contextFilesSpecified = true;
        break;
      case '--once': once = true; break;
      case '--auto': auto = true; break;
      case '--dry-run': dryRun = true; break;
      case '--list': list = true; break;
      case '--max-gap-minutes': {
        const value = Number(next());
        if (!Number.isSafeInteger(value) || value < 1) throw new Error('--max-gap-minutes must be a positive integer');
        maxGapMinutes = value;
        break;
      }
      default:
        if (arg.startsWith('-')) throw new Error(`Unknown meeting option: ${arg}`);
        positional.push(arg);
    }
  }

  if (
    (actionName === 'enrich' || actionName === 'chat') &&
    (backend === undefined) !== (model === undefined)
  ) {
    throw new Error(`meeting ${actionName} requires --backend and --model together`);
  }

  let action: MeetingCommand['action'];
  switch (actionName) {
    case 'merge':
      if (auto === (positional.length > 0) || (!auto && positional.length < 2)) {
        throw new Error('Usage: seashell meeting merge <id> <id>... | --auto [--dry-run] [--max-gap-minutes N]');
      }
      action = { kind: 'merge', ids: positional, auto, dryRun, ...(maxGapMinutes === undefined ? {} : { maxGapMinutes }) };
      break;
    case 'template':
      if (!positional[0] || positional.length > 2) {
        throw new Error('Usage: seashell meeting template <id> [<template>|none|auto]');
      }
      action = { kind: 'template', id: positional[0], ...(positional[1] === undefined ? {} : { template: positional[1] }) };
      break;
    case 'ai':
      if (!positional[0] || positional.length > 2 || (positional[1] !== undefined && !['on', 'off'].includes(positional[1]))) {
        throw new Error('Usage: seashell meeting ai <id> [on|off]');
      }
      action = { kind: 'meeting-ai', id: positional[0], ...(positional[1] === undefined ? {} : { off: positional[1] === 'off' }) };
      break;
    case 'restore':
      // With no copy named, list them: as `meeting template <id>` shows the choice before changing it.
      if (!positional[0] || positional.length > 2 || (list && positional[1] !== undefined)) {
        throw new Error('Usage: seashell meeting restore <id> [<history file> | --list]');
      }
      action = { kind: 'restore', id: positional[0], ...(positional[1] === undefined ? {} : { file: positional[1] }) };
      break;
    case 'note':
      if (!positional[0]) throw new Error('Usage: seashell meeting note <id> [text] (an empty text clears it)');
      action = { kind: 'note', id: positional[0], ...(positional.length > 1 ? { note: positional.slice(1).join(' ') } : {}) };
      break;
    case 'microphone': {
      const operation = positional[0] ?? 'check';
      if (positional.length > 1 || !['setup', 'check'].includes(operation)) {
        throw new Error('Usage: seashell meeting microphone [setup|check]');
      }
      action = { kind: 'microphone', operation: operation as 'setup' | 'check' };
      break;
    }
    case 'computer-audio': {
      const operation = positional[0] ?? 'check';
      if (positional.length > 1 || !['setup', 'check'].includes(operation)) {
        throw new Error('Usage: seashell meeting computer-audio [setup|check]');
      }
      action = { kind: 'computer-audio', operation: operation as 'setup' | 'check' };
      break;
    }
    case 'speakers': {
      const browser = positional[0] ?? 'check';
      if (positional.length > 1 || !['setup', 'auto', 'chrome', 'safari', 'off', 'check'].includes(browser)) {
        throw new Error('Usage: seashell meeting speakers [setup|auto|chrome|safari|off|check]');
      }
      action = { kind: 'speakers', browser: browser as 'setup' | 'auto' | 'chrome' | 'safari' | 'off' | 'check' };
      break;
    }
    case 'create':
      if (!positional[0]) throw new Error('meeting create requires a transcript ID');
      if (positional.length > 1) throw new Error('meeting create accepts one transcript ID');
      action = {
        kind: 'create',
        id: positional[0],
        ...(eventJsonPath ? { eventJsonPath } : {}),
        ...(mode ? { mode } : {}),
      };
      break;
    case 'enrich':
      if (!positional[0]) throw new Error('meeting enrich requires a transcript ID');
      if (positional.length > 1) throw new Error('meeting enrich accepts one transcript ID');
      action = {
        kind: 'enrich',
        id: positional[0],
        ...(mode ? { mode } : {}),
        ...(backend ? { backend } : {}),
        ...(model ? { model } : {}),
        ...(contextPath ? { contextPath } : {}),
      };
      break;
    case 'show':
      if (!positional[0]) throw new Error('meeting show requires a transcript ID');
      if (positional.length > 1) throw new Error('meeting show accepts one transcript ID');
      action = { kind: 'show', id: positional[0] };
      break;
    case 'setup':
      if (positional.length > 0) throw new Error('meeting setup accepts no positional arguments');
      if ((backend === undefined) !== (model === undefined)) {
        throw new Error('meeting setup requires --backend and --model together');
      }
      for (const [role, roleBackend, roleModel] of [
        ['observer', observerBackend, observerModel],
        ['reconciliation', reconciliationBackend, reconciliationModel],
        ['chat', chatBackend, chatModel],
      ] as const) {
        if ((roleBackend === undefined) !== (roleModel === undefined)) {
          throw new Error(`meeting setup requires --${role}-backend and --${role}-model together`);
        }
      }
      const routes = {
        ...(observerBackend && observerModel
          ? { observer: { backend: observerBackend, model: observerModel } }
          : {}),
        ...(reconciliationBackend && reconciliationModel
          ? { reconciliation: { backend: reconciliationBackend, model: reconciliationModel } }
          : {}),
        ...(chatBackend && chatModel
          ? { chat: { backend: chatBackend, model: chatModel } }
          : {}),
      };
      if (!backend && !model && Object.keys(routes).length === 0 && !mode && !calendarPolicy &&
          !automationMode && !browserWithoutCalendar && !contextFilesSpecified) {
        throw new Error('meeting setup requires a route, mode, or calendar policy');
      }
      action = {
        kind: 'setup',
        ...(mode ? { mode } : {}),
        ...(backend ? { backend } : {}),
        ...(model ? { model } : {}),
        ...(Object.keys(routes).length === 0 ? {} : { routes }),
        ...(calendarPolicy ? { calendarPolicy } : {}),
        ...(automationMode ? { automationMode } : {}),
        ...(browserWithoutCalendar ? { browserWithoutCalendar } : {}),
        ...(contextFilesSpecified ? { contextFiles } : {}),
      };
      break;
    case 'chat':
      if (!positional[0] || positional.length < 2) {
        throw new Error('meeting chat requires a transcript ID and question');
      }
      action = {
        kind: 'chat',
        id: positional[0],
        question: positional.slice(1).join(' '),
        ...(backend ? { backend } : {}),
        ...(model ? { model } : {}),
      };
      break;
    case 'calendar': {
      const operation = positional[0];
      if (positional.length > 1 || (operation !== undefined && operation !== 'setup' && operation !== 'check')) {
        throw new Error('Usage: seashell meeting calendar [setup|check]');
      }
      action = { kind: 'calendar', ...(operation ? { operation } : {}) };
      break;
    }
    case 'watch':
      if (positional.length > 0) throw new Error('meeting watch accepts no positional arguments');
      action = { kind: 'watch', once };
      break;
    case 'apps': {
      if (positional.length === 0) { action = { kind: 'apps' }; break; }
      const value = positional[1];
      const policy = value === 'on' || value === 'auto' || value === 'automatic' ? 'automatic' as const
        : value === 'off' ? 'off' as const : value === 'ask' ? 'ask' as const : undefined;
      if (positional.length !== 2 || !policy) throw new Error('Usage: seashell meeting apps [<app> on|off|ask]');
      action = { kind: 'apps', app: positional[0]!.toLocaleLowerCase(), policy };
      break;
    }
    case 'consent': {
      const decision = positional[0];
      if (decision !== 'approve' && decision !== 'decline') {
        throw new Error('meeting consent requires approve or decline');
      }
      if (positional.length !== 1) throw new Error('meeting consent accepts one decision');
      action = { kind: 'consent', decision };
      break;
    }
    case 'autostart': {
      const operation = positional[0];
      if (operation !== 'enable' && operation !== 'disable' && operation !== 'status') {
        throw new Error('meeting autostart requires enable, disable, or status');
      }
      if (positional.length !== 1) throw new Error('meeting autostart accepts one operation');
      action = { kind: 'autostart', operation };
      break;
    }
    default:
      throw new Error(`Unknown meeting action: ${actionName}`);
  }
  const validForAction = action.kind === 'create'
      ? !backend && !model && !contextPath && !calendarPolicy && !automationMode && !browserWithoutCalendar && !once && !contextFilesSpecified &&
        !observerBackend && !observerModel && !reconciliationBackend && !reconciliationModel &&
        !chatBackend && !chatModel
      : action.kind === 'enrich'
      ? !eventJsonPath && !calendarPolicy && !automationMode && !browserWithoutCalendar && !once && !contextFilesSpecified &&
        !observerBackend && !observerModel && !reconciliationBackend && !reconciliationModel &&
        !chatBackend && !chatModel
      : action.kind === 'chat'
        ? !eventJsonPath && !contextPath && !mode && !calendarPolicy && !automationMode && !browserWithoutCalendar && !once && !contextFilesSpecified &&
          !observerBackend && !observerModel && !reconciliationBackend && !reconciliationModel &&
          !chatBackend && !chatModel
        : action.kind === 'setup'
          ? !eventJsonPath && !contextPath && !once
          : action.kind === 'watch'
            ? !eventJsonPath && !contextPath && !mode && !backend && !model && !calendarPolicy && !contextFilesSpecified &&
              !automationMode && !browserWithoutCalendar &&
              !observerBackend && !observerModel && !reconciliationBackend && !reconciliationModel &&
              !chatBackend && !chatModel
            : !eventJsonPath && !contextPath && !mode && !backend && !model && !calendarPolicy && !contextFilesSpecified &&
            !automationMode && !browserWithoutCalendar && !once &&
            !observerBackend && !observerModel && !reconciliationBackend && !reconciliationModel &&
            !chatBackend && !chatModel;
  if (!validForAction || (list && action.kind !== 'restore')) throw new Error(`One or more options do not apply to meeting ${action.kind}`);
  return { kind: 'meeting', action, ...(libraryDir ? { libraryDir } : {}), json };
}

/** `90`, `1:30` or `1:02:03`, in seconds. */
export function clockSeconds(flag: string, raw: string): number {
  const parts = raw.trim().split(':');
  if (parts.length > 3 || parts.some((part) => !/^\d+(\.\d+)?$/u.test(part))) {
    throw new Error(`${flag} takes a time like 12:34 or 1:02:03`);
  }
  return parts.reduce((total, part) => total * 60 + Number(part), 0);
}

function parseMeetingVideo(args: string[]): MeetingCommand {
  const usage = 'Usage: seashell meeting video [setup | --status | on | off | <app> on|off | film screen|window | <id> [--at 12:34]] [--json]';
  const positional: string[] = [];
  let libraryDir: string | undefined;
  let atSeconds: number | undefined;
  let status = false;
  let json = false;
  for (let index = 2; index < args.length; index += 1) {
    const arg = args[index]!;
    const next = () => {
      const [value, consumedIndex] = takeValue(args, index, arg);
      index = consumedIndex;
      return value;
    };
    if (arg === '--json') json = true;
    else if (arg === '--status') status = true;
    else if (arg === '--library-dir') libraryDir = next();
    else if (arg === '--at') atSeconds = clockSeconds(arg, next());
    else if (arg.startsWith('-')) throw new Error(`Unknown meeting video option: ${arg}`);
    else positional.push(arg);
  }
  const [first, second] = positional;
  let action: MeetingVideoAction;
  if (positional.length === 0 || (positional.length === 1 && (first === 'check' || first === 'status'))) {
    action = { kind: 'video', operation: 'status' };
  } else if (positional.length === 1 && (first === 'setup' || first === 'on' || first === 'off')) {
    action = { kind: 'video', operation: first };
  } else if (first === 'film') {
    // The whole screen, or only the call's window.
    if (positional.length !== 2 || (second !== 'screen' && second !== 'window')) throw new Error(usage);
    action = { kind: 'video', operation: 'film', target: second === 'screen' ? 'screen' : 'call-window' };
  } else if (positional.length === 2 && (second === 'on' || second === 'off')) {
    action = { kind: 'video', operation: second, app: first!.toLocaleLowerCase() };
  } else if (positional.length === 1) {
    action = { kind: 'video', operation: 'open', id: first!, ...(atSeconds === undefined ? {} : { atSeconds }) };
  } else throw new Error(usage);
  if ((status && action.operation !== 'status') || (atSeconds !== undefined && action.operation !== 'open')) throw new Error(usage);
  return { kind: 'meeting', action, ...(libraryDir ? { libraryDir } : {}), json };
}

function parseCapture(args: string[]): CaptureCommand {
  const actionName = args[1] ?? 'list';
  const positional: string[] = [];
  let libraryDir: string | undefined;
  let json = false;
  let seconds = 5;
  let secondsProvided = false;
  for (let index = 2; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === '--json') {
      json = true;
    } else if (arg === '--library-dir') {
      const [value, consumedIndex] = takeValue(args, index, arg);
      libraryDir = value;
      index = consumedIndex;
    } else if (arg === '--seconds') {
      const [value, consumedIndex] = takeValue(args, index, arg);
      seconds = positiveInteger(arg, value);
      secondsProvided = true;
      index = consumedIndex;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown capture option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (actionName === 'list') {
    if (positional.length > 0) throw new Error('capture list accepts no session ID');
    if (secondsProvided) throw new Error('--seconds only applies to capture test or record');
    return { kind: 'capture', action: { kind: 'list' }, ...(libraryDir ? { libraryDir } : {}), json };
  }
  if (actionName === 'test') {
    if (positional.length > 0) throw new Error('capture test accepts no session ID');
    if (seconds < 2 || seconds > 30) throw new Error('--seconds must be from 2 to 30');
    return {
      kind: 'capture', action: { kind: 'test', seconds },
      ...(libraryDir ? { libraryDir } : {}), json,
    };
  }
  if (actionName === 'record') {
    if (positional.length > 0) throw new Error('capture record accepts no session ID');
    if (!secondsProvided) throw new Error('capture record requires --seconds');
    if (seconds < 2 || seconds > 14_400) throw new Error('--seconds must be from 2 to 14400');
    return {
      kind: 'capture', action: { kind: 'record', seconds },
      ...(libraryDir ? { libraryDir } : {}), json,
    };
  }
  if (actionName !== 'show' && actionName !== 'finalize') {
    throw new Error(`Unknown capture action: ${actionName}`);
  }
  if (secondsProvided) throw new Error('--seconds only applies to capture test or record');
  if (!positional[0] || positional.length !== 1) {
    throw new Error(`capture ${actionName} requires one session ID`);
  }
  return {
    kind: 'capture',
    action: { kind: actionName, id: positional[0] },
    ...(libraryDir ? { libraryDir } : {}),
    json,
  };
}

function parseMeetingIntelligence(args: string[]): MeetingIntelligenceCommand {
  const json = args.includes('--json');
  const rest = args.slice(1).filter((arg) => arg !== '--json');
  switch (args[0]) {
    case 'note': {
      const usage = 'Usage: seashell note "<text>" [--meeting <id>] [--at 12:34] [--json]';
      const words: string[] = [];
      let meeting: string | undefined;
      let atSeconds: number | undefined;
      for (let index = 0; index < rest.length; index += 1) {
        const arg = rest[index]!;
        if (arg === '--meeting') [meeting, index] = takeValue(rest, index, arg);
        else if (arg === '--at') {
          const [value, consumed] = takeValue(rest, index, arg);
          atSeconds = clockSeconds(arg, value);
          index = consumed;
        } else if (arg.startsWith('--')) throw new Error(usage);
        else words.push(arg);
      }
      if (!words.join(' ').trim() || (atSeconds !== undefined && meeting === undefined)) throw new Error(usage);
      return { kind: 'note', text: words.join(' '), ...(meeting ? { meeting } : {}), ...(atSeconds === undefined ? {} : { atSeconds }), json };
    }
    case 'brief':
      if (rest.some((arg) => arg.startsWith('-'))) throw new Error('Usage: seashell brief [next | <meeting title>] [--json]');
      return { kind: 'brief', target: !rest.length || (rest.length === 1 && rest[0] === 'next') ? 'next' : { title: rest.join(' ') }, json };
    case 'draft': {
      const usage = 'Usage: seashell draft <meeting-id> [--slack] [--ask "keep it to three bullets"] [--json]';
      const positional: string[] = [];
      let ask: string | undefined;
      let slack = false;
      for (let index = 0; index < rest.length; index += 1) {
        const arg = rest[index]!;
        if (arg === '--slack') slack = true;
        else if (arg === '--email') slack = false;
        else if (arg === '--ask') [ask, index] = takeValue(rest, index, arg);
        else if (arg.startsWith('-')) throw new Error(usage);
        else positional.push(arg);
      }
      if (positional.length !== 1) throw new Error(usage);
      return { kind: 'draft', id: positional[0]!, slack, ...(ask?.trim() ? { ask: ask.trim() } : {}), json };
    }
    case 'vocabulary':
      if (rest.length) throw new Error('Usage: seashell vocabulary [--json]');
      return { kind: 'vocabulary', json };
    case 'prompts':
      if (rest.length === 0) return { kind: 'prompts', action: 'list', json };
      if (rest[0] === 'reset' && rest.length === 2) return { kind: 'prompts', action: 'reset', name: rest[1]!, json };
      throw new Error('Usage: seashell prompts [reset <live|notes|chat>] [--json]');
    case 'extractors':
      if (rest.length) throw new Error('Usage: seashell extractors [--json]');
      return { kind: 'extractors', json };
    case 'extract':
      if (rest.length < 2 || rest.some((arg) => arg.startsWith('-'))) throw new Error('Usage: seashell extract <meeting-id> <extractor> [--json]');
      return { kind: 'extract', id: rest[0]!, extractor: rest.slice(1).join(' '), json };
    case 'automations':
      if (rest.length === 0) return { kind: 'automations', action: 'list', json };
      if (rest[0] === 'run' && rest[1] && !rest.slice(1).some((arg) => arg.startsWith('-'))) {
        return { kind: 'automations', action: 'run', id: rest[1], ...(rest.length > 2 ? { name: rest.slice(2).join(' ') } : {}), json };
      }
      throw new Error('Usage: seashell automations [run <meeting-id> [<name>]] [--json]');
    default: {
      const usage = 'Usage: seashell query [decisions|actions|risks|questions|follow-ups] [--person <name>] [--about <words>] [--meeting <title words>] [--since <date>] [--until <date>] [--limit <n>] [--json]';
      const command: Extract<MeetingIntelligenceCommand, { kind: 'query' }> = { kind: 'query', json };
      for (let index = 0; index < rest.length; index += 1) {
        const arg = rest[index]!;
        const next = () => {
          const [value, consumedIndex] = takeValue(rest, index, arg);
          index = consumedIndex;
          return value;
        };
        switch (arg) {
          case '--person': command.person = next(); break;
          case '--about': command.about = next(); break;
          case '--meeting': command.meeting = next(); break;
          case '--since': command.since = next(); break;
          case '--until': command.until = next(); break;
          case '--limit': command.limit = positiveInteger(arg, next()); break;
          default:
            if (arg.startsWith('-') || command.noteKind) throw new Error(usage);
            if (arg !== 'all') command.noteKind = arg;
        }
      }
      return command;
    }
  }
}

export function parseCliArgs(args: string[]): CliCommand {
  if (args.length === 0) return { kind: 'tui' };
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    return { kind: 'help' };
  }
  if (args[0] === 'tui') {
    if (args.length === 1) return { kind: 'tui' };
    if (args[1] === '--library-dir' && args[2] && args.length === 3) {
      return { kind: 'tui', libraryDir: args[2] };
    }
    throw new Error('Usage: seashell tui [--library-dir <path>]');
  }
  if (args[0] === 'ai') {
    const rest = args.slice(1).filter((arg) => arg !== '--json');
    if (rest[0] === 'setup' && rest.length === 1 && !args.includes('--json')) return { kind: 'ai-setup' };
    if ((rest[0] === 'status' || rest[0] === 'providers' || rest[0] === 'test') && rest.length === 1) return { kind: 'ai', action: rest[0], json: args.includes('--json') };
    if (rest[0] === 'install' && rest.length === 2 && !rest[1]!.startsWith('-')) {
      return { kind: 'ai', action: 'install', tarball: rest[1]!, json: args.includes('--json') };
    }
    throw new Error('Usage: seashell ai install <trusted-package.tgz> | seashell ai setup | status | providers | test [--json]');
  }
  if (args[0] === 'mcp') {
    const rest = args.slice(1).filter((arg) => arg !== '--json');
    if (rest.length > 1 || (rest[0] !== undefined && rest[0] !== 'install')) throw new Error('Usage: seashell mcp [install] [--json]');
    return { kind: 'mcp', action: rest[0] === 'install' ? 'install' : 'serve', json: args.includes('--json') };
  }
  if (args[0] === 'templates') {
    const unknown = args.slice(1).filter((arg) => arg !== '--json');
    if (unknown.length) throw new Error('Usage: seashell templates [--json]');
    return { kind: 'templates', json: args.includes('--json') };
  }
  if (args[0] === 'record') {
    const usage = 'Usage: seashell record [stop] [--json] | seashell record --video [--window <app name> | --display <n>] [--json]';
    const rest: string[] = [];
    let video = false;
    let window: string | undefined;
    let display: number | undefined;
    for (let index = 1; index < args.length; index += 1) {
      const arg = args[index]!;
      if (arg === '--json') continue;
      if (arg === '--video') video = true;
      else if (arg === '--window') [window, index] = takeValue(args, index, arg);
      else if (arg === '--display') {
        const [value, consumedIndex] = takeValue(args, index, arg);
        display = positiveInteger(arg, value);
        index = consumedIndex;
      } else rest.push(arg);
    }
    // Naming a window or a display asks for video too.
    video ||= window !== undefined || display !== undefined;
    if (rest.length > 1 || (rest[0] !== undefined && rest[0] !== 'stop' && rest[0] !== 'start') ||
        (window !== undefined && display !== undefined) || (video && rest[0] === 'stop')) {
      throw new Error(usage);
    }
    return {
      kind: 'record', command: rest[0] === 'stop' ? 'stop' : 'start', json: args.includes('--json'),
      ...(video ? { video: { ...(window === undefined ? {} : { window }), ...(display === undefined ? {} : { display }) } } : {}),
    };
  }
  if (args[0] === 'speakers') {
    const usage = 'Usage: seashell speakers compare [<id> ...] [--last <n>] [--open] [--json] | seashell speakers use <auto|nemotron3|community-1> [--json] | seashell speakers voices [forget <name>] [--json] | seashell speakers from-screen [<id> ... | --all-with-video] [--rewrite-notes] [--dry-run [--no-ai]] [--json]';
    const json = args.includes('--json');
    const rest = args.slice(1).filter((arg) => arg !== '--json');
    if (rest[0] === 'from-screen') {
      const flags = new Set(['--all-with-video', '--rewrite-notes', '--dry-run', '--no-ai']);
      const ids = rest.slice(1).filter((arg) => !flags.has(arg));
      if (ids.some((arg) => arg.startsWith('-'))) throw new Error(`Unknown option: ${ids.find((arg) => arg.startsWith('-'))}\n${usage}`);
      const all = rest.includes('--all-with-video');
      const dryRun = rest.includes('--dry-run');
      const noAi = rest.includes('--no-ai');
      const rewriteNotes = rest.includes('--rewrite-notes');
      if (all === (ids.length > 0)) throw new Error('Name one or more meetings, or --all-with-video');
      if (noAi && !dryRun) throw new Error('--no-ai only applies with --dry-run');
      if (rewriteNotes && dryRun) throw new Error('--rewrite-notes changes the notes, so it cannot be a dry run');
      return { kind: 'speaker-from-screen', ids, all, rewriteNotes, dryRun, noAi, json };
    }
    if (rest[0] === 'use' && rest.length === 2) {
      if (rest[1] === 'auto') return { kind: 'speaker-use', engine: 'auto', json };
      if (rest[1] === 'nemotron3') return { kind: 'speaker-use', engine: 'nemotron3', json };
      if (rest[1] === 'community-1') return { kind: 'speaker-use', engine: 'native', json };
      throw new Error(usage);
    }
    if (rest[0] === 'voices') {
      if (rest.length === 1) return { kind: 'speaker-voices', json };
      if (rest[1] === 'forget' && rest.length > 2) return { kind: 'speaker-voices', forget: rest.slice(2).join(' '), json };
      throw new Error(usage);
    }
    if (rest[0] !== 'compare') throw new Error(usage);
    const ids: string[] = [];
    let last: number | undefined;
    let open = false;
    for (let index = 1; index < rest.length; index += 1) {
      const argument = rest[index]!;
      if (argument === '--open') open = true;
      else if (argument === '--last') {
        last = Number(rest[index += 1]);
        if (!Number.isSafeInteger(last) || last < 1) throw new Error(usage);
      } else if (argument.startsWith('-')) throw new Error(usage);
      else ids.push(argument);
    }
    return { kind: 'speaker-compare', ids, ...(last === undefined ? {} : { last }), open, json };
  }
  if (args[0] === 'status') {
    const unknown = args.slice(1).filter((arg) => arg !== '--json');
    if (unknown.length) throw new Error(`Unknown status option: ${unknown[0]}`);
    return { kind: 'status', json: args.includes('--json') };
  }
  if (args[0] === 'doctor') {
    const unknown = args.slice(1).filter((arg) => arg !== '--json');
    if (unknown.length) throw new Error(`Unknown doctor option: ${unknown[0]}`);
    return { kind: 'doctor', json: args.includes('--json') };
  }
  if (args[0] === 'setup') {
    if (args.includes('--speakers')) {
      const unknown = args.slice(1).filter((arg) => !['--speakers', '--login', '--check', '--json'].includes(arg));
      if (unknown.length) throw new Error(`Unknown speaker setup option: ${unknown[0]}`);
      if (args.includes('--login') && (args.includes('--json') || args.includes('--check'))) {
        throw new Error('--login cannot be combined with --json or --check');
      }
      return { kind: 'speaker-setup', login: args.includes('--login'), check: args.includes('--check'), json: args.includes('--json') };
    }
    const unknown = args.slice(1).filter((arg) => arg !== '--no-autostart' && arg !== '--json');
    if (unknown.length) throw new Error(`Unknown setup option: ${unknown[0]}`);
    return {
      kind: 'setup',
      autostart: !args.includes('--no-autostart'),
      json: args.includes('--json'),
    };
  }
  if (args[0] === 'capabilities') {
    const unknown = args.slice(1).filter((arg) => arg !== '--json');
    if (unknown.length) throw new Error(`Unknown capabilities option: ${unknown[0]}`);
    return { kind: 'capabilities', json: args.includes('--json') };
  }
  if (args[0] === 'update') {
    const unknown = args.slice(1).filter((arg) => arg !== '--check' && arg !== '--json');
    if (unknown.length) throw new Error(`Unknown update option: ${unknown[0]}`);
    return { kind: 'update', check: args.includes('--check'), json: args.includes('--json') };
  }
  if (['prompts', 'extractors', 'extract', 'automations', 'query', 'note', 'brief', 'draft', 'vocabulary'].includes(args[0]!)) return parseMeetingIntelligence(args);
  if (args[0] === 'capture') return parseCapture(args);
  if (args[0] === 'meeting' && args[1] === 'video') return parseMeetingVideo(args);
  if (args[0] === 'meeting') return parseMeeting(args);
  if (args[0] === 'library') return parseLibrary(args);
  // A bare word that names no file is a command mistyped or misremembered ("seashell list"), not a recording to transcribe.
  if (args[0] !== 'transcribe' && /^[\p{L}][\p{L}\p{N}-]*$/u.test(args[0]!) && !existsSync(args[0]!)) {
    throw new Error(`Unknown command: ${args[0]}. See seashell --help`);
  }
  return parseTranscribe(args, args[0] === 'transcribe');
}

export const CLI_HELP = `Sea Shell — local-first media transcription

Usage:
  seashell                                  Open the live + transcript library TUI
  seashell <file> ...                       Backward-compatible plain-text transcription
  seashell transcribe <file> [options]      Transcribe audio or video
  seashell library <action> [options]       Browse and manage saved transcripts
  seashell capture <action> [options]       Inspect or finalize recoverable live capture
  seashell meeting <action> [options]       Create, enrich, browse, or chat with meetings
  seashell ai install <package.tgz>        Install a compatible Humain engine package
  seashell ai status [--json]             Check engine and Node readiness
  seashell ai setup                       Choose meeting AI interactively
  seashell ai providers [--json]          Discover providers and login/setup steps
  seashell ai test [--json]               Send one tiny fixed prompt through each AI route in use
  seashell setup [--no-autostart] [--json]  Safe defaults on a first install, then a guided setup
                                            that hears your mic (in a terminal)
  seashell library speakers <id> identify   Separate saved voices into a review copy
  seashell setup --speakers [--login]       Set up optional local speaker identification
  seashell setup --speakers --check [--json] Verify the cached speaker model offline
  seashell status [--json]                  What works, what is off, and the next step for each
  seashell mcp                              Meetings server for Claude Code/Codex (stdio)
  seashell mcp install [--json]             Add that server and its skill to Claude Code and Codex
  seashell templates [--json]               Your notes templates and "About me", in an editable folder
  seashell prompts [--json]                 What each meeting AI role is told, as files you can edit
  seashell prompts reset <live|notes|chat>  Put one prompt back the way it shipped
  seashell query [decisions|actions|risks|questions|follow-ups] [--person <name>] [--about <words>] [--since <date>]
                                            Notes across all meetings, each with its source
  seashell extractors [--json]              Your insight extractors, in an editable folder
  seashell extract <id> <extractor>         Run one extractor on one meeting
  seashell automations [--json]             What runs when a meeting is ready, and its recent runs
  seashell automations run <id> [<name>]    Run automations for one meeting now
  seashell vocabulary [--json]              Names and words to spell right, in a file you edit
  seashell note "<text>" [--meeting <id> [--at 12:34]]  A note for the recording, or for a meeting
  seashell brief [next | <title>] [--json]  A brief for your next meeting from past ones, saved in Briefs
  seashell draft <id> [--slack] [--ask "…"] Draft a follow-up email or Slack message; nothing is sent
  seashell record [stop]                    Record now, by hand, or stop the recording
  seashell record --video [--window <app> | --display <n>]  Record by hand with video of the call's window, an app, or a whole display
  seashell meeting video <id> [--at 12:34]  Watch a meeting's video beside its transcript
  seashell meeting video on|off             Record video with each call (or: <app> on|off)
  seashell meeting video film screen|window Film your whole screen during calls, without asking, or only the call's window
  seashell meeting apps [<app> on|off|ask]  Which apps record by themselves, ask first, or never
  seashell speakers compare [--last <n>]    Try Nemotron 3 on past calls and listen where the engines disagree
  seashell speakers use <engine>            Separate voices with auto (both), nemotron3 or community-1
  seashell speakers voices [forget <name>]  People Sea Shell knows by voice, or forget one
  seashell speakers from-screen <id> | --all-with-video [--rewrite-notes] [--dry-run [--no-ai]]
                                            Suggest names read off a meeting's video by your meeting AI
  seashell doctor [--json]                  Check dependencies and models
  seashell capabilities [--json]            Describe optional engine capabilities
  seashell update [--check] [--json]        Update Sea Shell or show package-manager guidance

Transcription options:
  --timestamps                 Include aligned timestamps in text output
  --speakers                   Run local speaker diarization and include speaker labels
  --format text|json|srt|vtt   Output format (default: text)
  --output <path>              Write the selected rendering to a file
  --save / --no-save           Override transcript-library persistence
  --library-dir <path>         Override the transcript library directory
  --audio-stream <index>       Select an ffprobe audio stream index
  --title <title>              Override the saved transcript title
  --quiet                      Suppress progress on stderr

Speaker options:
  --channel-roles <roles>      Comma-separated channel roles, e.g. local,remote
  --num-speakers <n>           Exact speaker count
  --min-speakers <n>           Minimum speaker count
  --max-speakers <n>           Maximum speaker count
  --diarization-model <id>     Override the pyannote model
  --python <path>              Override the diarization Python executable
  --speaker-evidence <json>    External roster + timestamped active-speaker evidence
  --diarize                    Legacy alias for --speakers --format json

Library actions:
  library list [--json]
  library show <id> [--format text|json|srt|vtt] [--timestamps] [--speakers]
  library search <query> [--json]
  library export <id> --format text|json|srt|vtt [--output <path>]
  library speakers <id> set <speaker-id> <name> [--json]
  library open [id]
  library trash <id> --confirm
  library clean-phantoms [<id>...] [--dry-run] [--json]  Remove lines Whisper heard in silence

Capture actions:
  capture test [--seconds 5] [--json]       Prove mic + system signal, then discard test audio
  capture record --seconds <n> [--json]     Run a bounded durable provider capture
  capture list [--json]
  capture show <session-id> [--json]
  capture finalize <session-id> [--json]

Meeting actions:
  meeting setup --backend <backend> --model <exact-model> [--mode <mode>]
                [--calendar off|ask|selected-calendars|all]
                [--automation off|ask|automatic]
                [--browser-without-calendar off|ask|automatic]
                [--context-file <path>]...
                [--clear-context-files]
                [--observer-backend <backend> --observer-model <model>]
                [--reconciliation-backend <backend> --reconciliation-model <model>]
                [--chat-backend <backend> --chat-model <model>]
  meeting speakers setup [--json]           Enable Meet names and open Accessibility setup
  meeting speakers [auto|chrome|safari|off|check] [--json]  Configure/check without permission prompts
  meeting microphone setup [--json]         Ask macOS once for background microphone access
  meeting microphone [check] [--json]       Check background microphone access without a prompt
  meeting computer-audio setup [--json]     At your Mac: play a sound and allow computer audio for Seashell System Audio
  meeting computer-audio [check] [--json]   Which permission meetings record computer audio with, without a prompt
  meeting video setup [--json]              Ask macOS once for Screen Recording, for meeting video
  meeting video [--status] [--json]         Check Screen Recording access and video settings without a prompt
  meeting merge <id> <id>... [--json]       Join pieces of one meeting into one entry (pieces go to _Trash)
  meeting merge --auto [--dry-run] [--max-gap-minutes 15]  Find and join split meetings
  meeting template <id> [<name>|none|auto]  Choose the notes template for one meeting (auto: from its title)
  meeting note <id> [text]                  Tell the AI what matters in this meeting ("" clears it)
  meeting restore <id> [<file> | --list]    Put back a transcript kept in the meeting's history; the notes stay
  meeting ai <id> [on|off]                  No AI for one meeting: no notes or chat, hidden from agents
  meeting create <id> [--event-json <path>] [--mode streaming|post-session|hybrid]
  meeting enrich <id> [--mode <mode>] [--backend <backend>] [--model <exact-model>]
                      [--context <json>]
  meeting show <id> [--json]
  meeting chat <id> <question> [--backend <backend>] [--model <exact-model>]
  meeting calendar setup [--json]           Name meetings after calendar events (macOS asks once)
  meeting calendar check [--json]           Check calendar access without a prompt
  meeting calendar [--json]
  meeting watch [--once] [--json]             Watch cheaply and record detected meetings
  meeting consent approve|decline             Answer a background browser-capture request
  meeting autostart enable|disable|status      Manage the macOS login agent

Configuration precedence:
  CLI flag > SEASHELL_LIBRARY_DIR > config.json > ~/Documents/Sea Shell/Transcripts

Machine use:
  stdout contains results only; progress and errors use stderr. Library, doctor,
  and update commands support JSON. Read-only status commands never prompt. The
  explicit meeting speakers/microphone setup actions can open macOS permission UI.
`;
