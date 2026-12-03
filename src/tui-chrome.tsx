import React from 'react';
import { Box, Text, useStdout } from 'ink';
import { COMPACT_TUI_COLUMNS, wrapWords } from './tui-state.ts';

export type Hint = readonly [key: string, label: string];
type Tone = 'red' | 'yellow' | 'green' | 'cyan';

const ALWAYS: readonly Hint[] = [[',', 'settings'], ['?', 'help']];
const width = (text: string) => Bun.stringWidth(text);

/** How many columns these hints take, two spaces apart. */
export function hintsWidth(hints: readonly Hint[]): number {
  return hints.reduce((total, [key, label]) => total + width(key) + width(label) + 1, 0) + Math.max(0, hints.length - 1) * 2;
}

/** The hints that fit, most useful first. Help is never dropped, so everything stays findable. */
export function fitHints(hints: readonly Hint[], columns: number, always: readonly Hint[] = ALWAYS): Hint[] {
  const pinned = always.slice(-1);
  const fitted: Hint[] = [];
  for (const hint of [...hints, ...always.slice(0, -1)]) {
    if ([...fitted, ...pinned].some(([key]) => key === hint[0])) continue;
    if (hintsWidth([...fitted, hint, ...pinned]) <= columns) fitted.push(hint);
  }
  return [...fitted, ...pinned];
}

function Hints(props: { hints: readonly Hint[] }) {
  return <>{props.hints.map(([key, label], index) => <React.Fragment key={key}>
    {index > 0 ? '  ' : ''}<Text bold>{key}</Text><Text dimColor> {label}</Text>
  </React.Fragment>)}</>;
}

/** The only key bar. Prompts and toasts take this row; nothing else adds one.
 * Without help, the way back is the hint that is never dropped. */
export function KeyBar(props: { hints: readonly Hint[]; columns: number; help?: boolean }) {
  const always = props.help === false ? props.hints.filter(([key]) => key === 'Esc') : ALWAYS;
  const hints = fitHints(props.hints, props.columns, always);
  return <Text key={shapeOf(hints)} wrap="truncate-end"><Hints hints={hints} /></Text>;
}

/**
 * Ink keeps a line's measured width when only the parts inside it change, then cuts
 * the longer line to the old width. A line keyed by its parts is measured afresh.
 */
const shapeOf = (hints: readonly Hint[]) => hints.map(([key, label]) => `${key} ${label}`).join('|');

/** Text cut to this many columns from its end, keeping the start. */
function cutEnd(text: string, columns: number): string {
  if (width(text) <= columns) return text;
  let cut = '';
  for (const character of text) {
    if (width(cut + character) > columns - 1) break;
    cut += character;
  }
  return `${cut}…`;
}

/** Text cut to this many columns from its start, keeping the end in view, as a typed line scrolls. */
function cutStart(text: string, columns: number): string {
  if (width(text) <= columns) return text;
  let cut = '';
  for (const character of [...text].reverse()) {
    if (width(character + cut) > columns - 1) break;
    cut = character + cut;
  }
  return `…${cut}`;
}

/** The first sentence of some text: "Copied." of "Copied. Paste it in Terminal." */
const firstSentence = (text: string) => text.match(/^.+?[.!?](?=\s|$)/u)?.[0];
/** The first clause of a sentence: "System audio unavailable" of "System audio unavailable; continuing…". */
const firstClause = (text: string) => text.match(/^(.+?)(?:[:;]| —)\s/u)?.[1];

/**
 * Text for the key bar's one row: whole when it fits, then its short form, then its first sentence,
 * then that sentence's first clause. Only words that fit none of those are cut, at the end.
 */
export function oneRow(text: string, columns: number, short?: string): string {
  const room = Math.max(1, columns);
  const candidates = [text, short, firstSentence(text), firstClause(firstSentence(text) ?? text)];
  return candidates.find((candidate) => candidate !== undefined && width(candidate) <= room) ?? cutEnd(short ?? firstSentence(text) ?? text, room);
}

/**
 * A question, a typed answer or work in progress, in the key bar's row. The keys
 * are never cut: a question gives way to its short form, then its first sentence,
 * and typed text scrolls behind its label, which always stays.
 */
export function Prompt(props: {
  /** The question, or the label in front of typed text. */
  text: string;
  /** The question, or the label, for a window too narrow for the whole of it. */
  short?: string;
  /** What has been typed so far; the label stays and this scrolls. */
  input?: string;
  hints?: readonly Hint[];
  columns: number;
  color?: Tone;
  /** Work in progress ("◐ Working…") is dim: it is neither a question nor anyone's colour. */
  dimColor?: boolean;
}) {
  const hints = props.hints ?? [];
  const room = Math.max(4, props.columns - (hints.length ? hintsWidth(hints) + 2 : 0));
  // Typed text keeps at least a few words in view: a long label gives way to its short form first.
  const label = props.input !== undefined && props.short && room - width(props.text) - 1 < 16 ? props.short : props.text;
  const typed = props.input === undefined ? undefined : cutStart(`${props.input}█`, Math.max(2, room - width(label) - 1));
  const text = typed !== undefined ? label : oneRow(props.text, room, props.short);
  return <Text key={shapeOf(hints)} wrap="truncate-end">
    <Text {...(props.color ? { color: props.color } : {})} dimColor={props.dimColor ?? false}>{text}</Text>
    {typed !== undefined ? ` ${typed}` : ''}
    {hints.length ? <>{'  '}<Hints hints={hints} /></> : null}
  </Text>;
}

/** What just happened, in the key bar's row until the next key: green when it worked, yellow to look at, red when it failed.
 * It keeps to that one row, as every screen's key bar does: too long for it, its first sentence says enough. */
export function Toast(props: { text: string; columns: number; color?: Tone }) {
  return <Text key={props.text} color={props.color ?? 'green'} wrap="truncate-end">{oneRow(props.text, props.columns)}</Text>;
}

/** The status slot at the right of the title line: what needs the person, or what Seashell is doing. */
export interface TitleStatus {
  /** The problem or the state alone, never a key: "Mic silent", not "Mic silent · i help". */
  text: string;
  /** For a narrow window, where the whole of text would push the title off its line. */
  short?: string;
  color?: Tone;
  /** The key that fixes it, which leads the key bar. */
  fix?: Hint;
}

/** The key that fixes what the title says goes first in the key bar; the same key later in it gives way. */
export function withFix(hints: readonly Hint[], status?: TitleStatus): Hint[] {
  return status?.fix ? [status.fix, ...hints.filter(([key]) => key !== status.fix![0])] : [...hints];
}

/**
 * A recording's ● is red wherever it leads a line; the words after it keep the line's own colour,
 * except a calm part, in dim: what the person chose, such as filming their screen.
 */
function Marked(props: { text: string; calm?: string }) {
  const at = props.calm ? props.text.indexOf(props.calm) : -1;
  if (at > 0) return <><Marked text={props.text.slice(0, at)} /><Text dimColor>{props.calm}</Text>{props.text.slice(at + props.calm!.length)}</>;
  return /^●(?: |$)/u.test(props.text) ? <><Text color="red">●</Text>{props.text.slice(1)}</> : <>{props.text}</>;
}

/** Space's recording at the end of the title line, quiet: dim, but for a recording's red ●. */
function Recorder(props: { text: string }) {
  return /^●(?: |$)/u.test(props.text) ? <><Text color="red">●</Text><Text dimColor>{props.text.slice(1)}</Text></>
    : <Text dimColor>{props.text}</Text>;
}

/** What Space does, for the title line's right end. */
export interface RecorderHint {
  /** Whole first, then what a narrower window has room for. */
  forms: readonly string[];
  /** A recording's ● holds its place whatever else the line says; a key alone gives way to a warning. */
  firm: boolean;
}

/**
 * What Space does on this screen: record by hand, or stop the recording, with its clock while it runs.
 * Where Space types or a sheet has it, only the recording is said; where the title already says the
 * recording, only the key.
 */
export function recorderHint(state: { recording?: { clock: string } | undefined; key: boolean; inTitle?: boolean }): RecorderHint {
  if (!state.recording) return { forms: state.key ? ['space record'] : [], firm: false };
  if (state.inTitle) return { forms: state.key ? ['space stop'] : [], firm: false };
  const { clock } = state.recording;
  return { forms: state.key ? [`● ${clock} · space stop`, `● ${clock}`, '●'] : [`● ${clock}`, '●'], firm: true };
}

/**
 * The same two rows every screen starts with, which never give way to its content:
 * the mark and the screen's name, its status on the right, then a rule.
 */
export function ScreenTitle(props: { name: string; color?: Tone; bold?: boolean; detail?: string; status?: TitleStatus | undefined;
  /** How much of the name must stay in view, such as "Saved · audio needs review" before a meeting's title.
   * A screen's own name stays whole unless told otherwise; its status gives way instead. */
  keep?: number;
  /** The name for a line with no room for its detail, which keeps the detail's part that matters in place of the
   * meeting's title: "Call ended · writing notes…" for "Call ended · Design review  Audio saved · writing notes". */
  short?: string;
  /** Part of the name said calmly, in dim: " · filming your screen" in "● Recording 0:20 · filming your screen". */
  calm?: string;
  /** What Space does, at the line's right end: as much of it as fits. */
  recorder?: RecorderHint }) {
  const { stdout } = useStdout();
  const columns = stdout?.columns ?? 80;
  const room = columns - 2;
  // The name of the app is there on a wide window and never on a narrow one, so it does not come and go with the status.
  const brand = columns >= 72;
  const lead = 2 + (brand ? 9 : 0);
  const forms = props.recorder?.forms ?? [];
  const layout = (name: string, keep: number | undefined, withDetail: boolean) => {
    const nameWidth = name ? 2 + width(name) : 0;
    // One more column for the … that ends a cut name.
    const keptName = Math.min(nameWidth, 3 + (keep ?? width(name)));
    // A recording's least form keeps its place first: whatever else the line says leaves room for its ●.
    const least = forms.at(-1);
    const reserved = props.recorder?.firm && least !== undefined ? 2 + width(least) : 0;
    // A dim status only informs ("Watching for calls", "Another call is recording", whose key still leads the key bar):
    // it shows whole or not at all, never cuts the name, and gives way to Space. One in colour needs the person, and
    // comes before Space's key.
    const informs = !props.status?.color;
    // The status gives way to its short form, then to a short screen name: a long meeting title is cut before it.
    const fits = (text?: string): text is string => text !== undefined && lead + nameWidth + 2 + width(text) + reserved <= room;
    const statusRoom = room - lead - keptName - 2 - reserved;
    const said = !props.status || informs ? [] : [props.status.text, props.status.short].filter(fits);
    const alerts = said.length ? said : props.status && !informs && statusRoom >= 8 ? [cutEnd(props.status.short ?? props.status.text, statusRoom)] : [];
    // Then Space says as much as fits beside it and the part of the name that must stay: the name's tail gives way
    // to Space, as it does to a warning. Beside a warning, though, Space's key alone takes only the room the warning
    // leaves, and never cuts the name further; a recording's ● and clock may. A warning keeps its whole words unless
    // its short form lets a recording say more.
    const nameBeside = (alert?: string) => !alert || props.recorder?.firm ? keptName
      : Math.min(nameWidth, Math.max(keptName, room - lead - 2 - width(alert)));
    const fullest = (alert?: string) => forms.findIndex((form) => lead + nameBeside(alert) + (alert ? 2 + width(alert) : 0) + 2 + width(form) <= room);
    const rank = (alert?: string) => { const index = fullest(alert); return index < 0 ? forms.length : index; };
    const alert = alerts.reduce<string | undefined>((best, candidate) => best === undefined || rank(candidate) < rank(best) ? candidate : best, undefined);
    const alertWidth = alert ? 2 + width(alert) : 0;
    const recorder = forms[fullest(alert)];
    const recorderWidth = recorder === undefined ? 0 : 2 + width(recorder);
    const informing = props.status && informs ? [props.status.text, props.status.short]
      .find((text) => text !== undefined && lead + nameWidth + 2 + width(text) + recorderWidth <= room) : undefined;
    const statusText = alert ?? informing;
    const statusWidth = statusText ? 2 + width(statusText) : 0;
    const detail = withDetail && props.detail && lead + nameWidth + 2 + width(props.detail) + statusWidth + recorderWidth <= room ? props.detail : undefined;
    return { name, statusText, recorder, detail };
  };
  const whole = layout(props.name, props.keep, true);
  // No room for the detail: the short name says its part that matters instead of the meeting's title.
  const { name, statusText, recorder, detail } = props.short && props.detail && !whole.detail ? layout(props.short, undefined, false) : whole;
  return <Box flexDirection="column" flexShrink={0}>
    <Box justifyContent="space-between">
      {/* Keyed by its shape, as the key bar is, so a longer title is measured afresh. */}
      <Text key={`${brand}-${Boolean(detail)}-${name === props.name}`} wrap="truncate-end">🐚{brand ? <Text> <Text bold color="cyan">Seashell</Text></Text> : ''}{name ? '  ' : ''}
        <Text bold={props.bold ?? true} {...(props.color ? { color: props.color } : {})}><Marked text={name} {...(props.calm ? { calm: props.calm } : {})} /></Text>
        {detail ? <Text dimColor>  {detail}</Text> : null}
      </Text>
      {(statusText || recorder) && <Box key={`${statusText ?? ''}|${recorder === undefined ? '' : width(recorder)}`} flexShrink={0} marginLeft={2}>
        {statusText && <Text {...(props.status?.color ? { color: props.status.color } : { dimColor: true })}><Marked text={statusText} /></Text>}
        {statusText && recorder ? <Text>  </Text> : null}
        {recorder && <Text><Recorder text={recorder} /></Text>}
      </Box>}
    </Box>
    <Text dimColor wrap="truncate-end">{'─'.repeat(Math.max(1, room))}</Text>
  </Box>;
}

/** How far a sheet sits in from the frame: where the reader's notes start, a column in on a wide window. */
export function sheetInset(columns: number): number {
  return columns >= COMPACT_TUI_COLUMNS ? 1 : 0;
}

/** Help, audio help, notes setup and speaker naming take the body instead of pushing it around, starting
 * in the column the body they cover starts in. The sheet's name goes on the title line, as every screen's does. */
export function Sheet(props: { children: React.ReactNode }) {
  const { stdout } = useStdout();
  return <Box flexDirection="column" flexGrow={1} overflow="hidden" paddingLeft={sheetInset(stdout?.columns ?? 80)}>
    {props.children}
  </Box>;
}

/** Wraps under its own column a whole item at a time, so nothing is lost on a narrow window. */
export function HelpRow(props: { group: string; keys: string }) {
  return <Box flexShrink={0}>
    <Box width={12} flexShrink={0}><Text bold>{props.group}</Text></Box>
    <Box flexGrow={1} minWidth={0} flexWrap="wrap" columnGap={2}>
      {props.keys.split(' · ').map((item) => <Text key={item}>{item}</Text>)}
    </Box>
  </Box>;
}

/** Text wrapped at word breaks with no stray space starting a line, which Ink's own wrapping leaves,
 * and no word alone on its last line. */
export function Paragraph(props: { text: string; width: number; color?: Tone; dimColor?: boolean; bold?: boolean }) {
  const { text, width: columns, ...style } = props;
  return <Box flexDirection="column" flexShrink={0}>
    {wrapWords(text, Math.max(8, columns)).map((line, index) => <Text key={index} {...style}>{line || ' '}</Text>)}
  </Box>;
}

export const HELP_ROWS: ReadonlyArray<readonly [string, string]> = [
  ['Go', 'Enter read · h meetings · / search · ↑↓ move · Esc back · q quit, recording carries on'],
  ['Meeting', '1 notes · 2 transcript · 3 chat · ←→ switch tabs · a ask · + add a note · u draft a follow-up · g write notes, with a template · r name speakers · w watch video · c copy · e export · o open folder · d move to Trash'],
  ['Transcript', 't show/hide times · s show/hide speakers · l latest words · n next match'],
  ['When asked', 'y record · n ignore'],
  ['Recording', 'starts and stops with the call · + note this moment · a catch up: "What did I miss?" · space record or stop by hand, from any screen · V record with video · i audio help'],
  ['Next', 'b meetings coming up, and their briefs'],
  // Each of these keeps to one row of a 56-column window, so help and both of its marks fit 24 rows.
  ['Add', 'f import · F import and separate speakers'],
  ['Setup', ', settings: speakers, AI, vocabulary'],
];

/** What ✎ means, said once in help rather than beside every point. */
export const FROM_YOUR_NOTES_HELP = '✎ marks a point from your own notes.';
/** What "source removed" in a point's time column means, said beside what ✎ means, in one row of a narrow window. */
export const SOURCE_REMOVED_HELP = '"source removed" marks a point whose line is gone.';
