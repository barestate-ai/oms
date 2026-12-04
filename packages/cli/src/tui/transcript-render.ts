import {
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  Markdown,
  type MarkdownTheme,
} from '@earendil-works/pi-tui';
import { highlightCode } from '@earendil-works/pi-coding-agent';
import { colorBg, colorText, type OmsTheme, type ThemeRole } from './theme.ts';
import { BENCHMARK_URL, dollars, type Receipt } from './savings.ts';

/** Presentation of the conversation body: pure functions from text and an OMS theme to terminal rows. */

/** The glyphs of the transcript, with ASCII stand-ins for terminals that cannot draw them. */
interface Glyphs {
  prompt: string;
  dot: string;
  ring: string;
  arm: string;
  thought: string;
  down: string;
  more: string;
  bullet: string;
  minus: string;
  arrow: string;
  check: string;
  cross: string;
  rule: string;
}
const UNICODE: Glyphs = {
  prompt: '❯',
  dot: '●',
  ring: '○',
  arm: '⎿',
  thought: '∴',
  down: '▼',
  more: '⋯',
  bullet: '•',
  minus: '−',
  arrow: '→',
  check: '✓',
  cross: '✗',
  rule: '─',
};
const ASCII: Glyphs = {
  prompt: '>',
  dot: '*',
  ring: 'o',
  arm: '`-',
  thought: '::',
  down: 'v',
  more: '...',
  bullet: '-',
  minus: '-',
  arrow: '->',
  check: 'ok',
  cross: 'x',
  rule: '-',
};
/** ASCII glyphs for TERM=linux or dumb, or OMS_ASCII=1. */
export function glyphsFor(env: Readonly<Record<string, string | undefined>> = process.env): Glyphs {
  return env.OMS_ASCII === '1' || /^(linux|dumb)$/.test(env.TERM ?? '') ? ASCII : UNICODE;
}
/** Whether the running-dot blink and other motion are off (NO_COLOR, TERM=dumb or OMS_REDUCED_MOTION=1). */
export function reducedMotion(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env.OMS_REDUCED_MOTION === '1' || !!env.NO_COLOR || env.TERM === 'dumb';
}

/** Where text starts under a glyph: the glyph, then one space. */
const INDENT = 2;
/** The width of '  ⎿  ': tool results and notes start here. */
export const ARM_WIDTH = 5;
export const HINT = '(ctrl+o to expand)';

/** Colors and attributes of the transcript. Hints, arms, rules and timestamps are the faint role; text a reader reads is muted. */
export class Style {
  readonly theme: OmsTheme;
  readonly g: Glyphs;
  constructor(theme: OmsTheme, g: Glyphs = UNICODE) {
    this.theme = theme;
    this.g = g;
  }
  fg = (role: ThemeRole, text: string): string => colorText(this.theme, role, text);
  muted = (text: string): string => this.fg('muted', text);
  faint = (text: string): string => this.fg('faint', text);
  accent = (text: string): string => this.fg('accent', text);
  success = (text: string): string => this.fg('success', text);
  warning = (text: string): string => this.fg('warning', text);
  error = (text: string): string => this.fg('error', text);
  bold = (text: string): string => `\x1b[1m${text}\x1b[22m`;
  italic = (text: string): string => `\x1b[3m${text}\x1b[23m`;
  strike = (text: string): string => `\x1b[9m${text}\x1b[29m`;
  /** Whether the terminal can show a painted background at all. */
  get paints(): boolean {
    return this.theme.sgr.bg.surface !== '49';
  }
  /** `text` on the surface color, cut or padded to `width`. */
  surface = (text: string, width: number): string => colorBg(this.theme, 'surface', text, width);
  /** '  ⎿  ': the result arm, as wide as ARM_WIDTH at either glyph set. */
  get arm(): string {
    return '  ' + this.faint(this.g.arm) + ' '.repeat(ARM_WIDTH - 2 - this.g.arm.length);
  }
}

/** 12s, 1m 04s, 2h 05m. */
export function elapsed(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}
/** 999, 3.4k, 12k, 1.2M. */
export function compact(count: number): string {
  const trim = (value: number) => value.toFixed(1).replace(/\.0$/, '');
  if (count < 1000) return String(count);
  if (count < 10_000) return `${trim(count / 1000)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  return `${trim(count / 1_000_000)}M`;
}
export const plural = (count: number, word: string, many = `${word}s`): string =>
  `${count} ${count === 1 ? word : many}`;

/** `path` cut to `width` columns in the middle, keeping its first and last segments: programs/…/lib.rs. */
export function middleEllipsis(path: string, width: number): string {
  if (visibleWidth(path) <= width) return path;
  const parts = path.split('/');
  for (let keep = parts.length - 1; keep >= 1; keep--) {
    const shown = [parts[0]!, '…', ...parts.slice(parts.length - keep)].join('/');
    if (parts.length > keep + 1 && visibleWidth(shown) <= width) return shown;
  }
  return truncateToWidth(path, width, '…');
}

// ---------------------------------------------------------------- soft wraps

/**
 * The mark at the start of a row that continues the row above only because the text was wrapped: an empty OSC 8 link
 * close, which terminals ignore and which takes no columns. Copying joins such a row to the one above, with a space
 * where the wrap ate one and with nothing where it broke a word.
 */
export const WRAPPED_AT_SPACE = '\x1b]8;;\x1b\\';
export const WRAPPED_IN_WORD = '\x1b]8;;\x07';

/** How a row joins the row above: ' ' or '' when wrapping put it on a row of its own, undefined when it starts a line. */
export type Join = ' ' | '' | undefined;

/** How `row` joins the row above. The mark is the first thing in a row, but is also found past leading spaces and colors. */
export function continuationOf(row: string): Join {
  const found = /^(?:\x1b\[[\d;:]*m| )*\x1b\]8;;(\x07|\x1b\\)/.exec(row);
  return found ? (found[1] === '\x07' ? '' : ' ') : undefined;
}

/** `row` with the mark of a continuation when it is one. */
function mark(row: string, join: Join): string {
  return join === undefined ? row : (join ? WRAPPED_AT_SPACE : WRAPPED_IN_WORD) + row;
}

/**
 * How each of `rows` joins the row above, read off `lines` (the text before it was wrapped): ' ' where the wrap ate
 * whitespace, '' where it broke a word, undefined where a line starts. A continuation may start with an indent the
 * wrapper added (a list item's); one under a quote bar stays a line of its own, since the bar would be copied into the
 * joined text. Rows that do not read as the lines (a table laid out again for a narrower width) are left as lines of
 * their own up to the next blank row.
 */
export function wrapJoins(lines: readonly string[], rows: readonly string[]): Join[] {
  const text = lines.map((line) => stripTerminalSequences(line).trimEnd());
  let line = 0;
  // How far into text[line] the rows so far reach, or -1 before its first row.
  let at = -1;
  let lost = false;
  return rows.map((drawn) => {
    const row = stripTerminalSequences(drawn).trimEnd();
    const source = text[line];
    let join: Join;
    if (!lost && source !== undefined) {
      if (at < 0) {
        if (source.startsWith(row) && (row !== '' || source === '')) at = row.length;
        else lost = true;
      } else {
        const gap = source.length - at - source.slice(at).trimStart().length;
        const rest = source.slice(at + gap);
        // The widest indent in front of the row that leaves the rest of the line.
        let start = /^[ │]*/.exec(row)![0].length;
        while (start >= 0 && !(row.length > start && rest.startsWith(row.slice(start)))) start--;
        if (start < 0) lost = true;
        else {
          at += gap + row.length - start;
          if (!row.slice(0, start).trim()) join = gap ? ' ' : '';
        }
      }
      if (!lost && at >= source.length) {
        line++;
        at = -1;
      }
    }
    if (lost && !row.trim()) {
      const blank = text.findIndex((other, index) => index >= line && !other.trim());
      line = blank < 0 ? text.length : blank + 1;
      at = -1;
      lost = false;
    }
    return join;
  });
}

/** `line` wrapped to `width`, each row with how it joins the row above. */
function wrapLine(line: string, width: number): [string, Join][] {
  const rows = wrapTextWithAnsi(line, width);
  const joins = wrapJoins([line], rows);
  return rows.map((row, index) => [row, joins[index]]);
}

/**
 * Selected rows of the conversation as text. A row marked as a continuation (see continuationOf) joins the row above
 * without its indent; any other row starts a new line. `raw` is the row as drawn, `text` its selected part without
 * terminal sequences or trailing spaces.
 */
export function joinTranscriptRows(rows: ReadonlyArray<{ raw: string; text: string }>): string {
  return rows
    .map(({ raw, text }, index) => {
      const join = index ? continuationOf(raw) : undefined;
      if (join === undefined) return (index ? '\n' : '') + text;
      // A continuation never starts with a space of its own: the wrap ate it.
      const rest = text.trimStart();
      return rest ? join + rest : '';
    })
    .join('');
}

// ---------------------------------------------------------------- user turn

/** A prompt as a full-width surface band: ' ❯ ' in accent, then the text in bold. `pad` adds a row above and below. */
export function userBand(
  s: Style,
  text: string,
  width: number,
  options: { expanded: boolean; hint: boolean; pad: boolean; limit?: number },
): { lines: string[]; clipped: boolean } {
  const inner = Math.max(1, width - 3);
  const rows = text.split('\n').flatMap((line): [string, Join][] => (line ? wrapLine(line, inner) : [['', undefined]]));
  const limit = options.limit ?? 6;
  const clipped = !options.expanded && rows.length > limit + 1;
  const shown = clipped ? rows.slice(0, limit) : rows;
  const body = shown.map(([row], index) => ` ${index === 0 ? s.accent(s.g.prompt) : ' '} ${s.bold(row)}`);
  if (clipped)
    body.push(`   ${s.muted(`… +${rows.length - limit} lines${options.hint ? ' (ctrl+o to expand)' : ''}`)}`);
  const painted = body.map((row, index) => mark(s.paints ? s.surface(row, width) : row, shown[index]?.[1]));
  if (options.pad && s.paints) {
    painted.unshift(s.surface('', width));
    painted.push(s.surface('', width));
  }
  return { lines: painted, clipped };
}

// ---------------------------------------------------------------- assistant prose

const UNDERLINE = '\x1b[4m';
const UNDERLINE_OFF = '\x1b[24m';
/** A private-use mark in front of heading text, so the blank lines around headings can be set after wrapping. */
const HEADING = '\uE000';

/** Markdown elements in the OMS palette: bold headings (H1 in accent), muted bullets, accent code, OSC 8 links. */
function markdownTheme(s: Style): MarkdownTheme {
  return {
    // pi draws H1 as heading(bold(underline(text))) and the other levels as heading(bold(text)).
    heading: (text) =>
      HEADING +
      (text.startsWith(`\x1b[1m${UNDERLINE}`)
        ? s.accent(text.replace(UNDERLINE, '').replace(UNDERLINE_OFF, ''))
        : text),
    link: (text) => s.fg('info', text),
    linkUrl: s.faint,
    code: s.accent,
    codeBlock: (text) => text,
    codeBlockBorder: s.faint,
    quote: s.muted,
    quoteBorder: s.faint,
    hr: () => s.faint('───'),
    listBullet: (text) => s.muted(text.startsWith('- ') ? `${s.g.bullet} ` : text),
    bold: s.bold,
    italic: s.italic,
    strikethrough: (text) => `\x1b[9m${text}\x1b[29m`,
    underline: (text) => UNDERLINE + text + UNDERLINE_OFF,
  };
}

/**
 * Markdown rows for `text`, each with how it joins the row above: no trailing padding, one blank line before a heading
 * and none after it, never two blanks.
 */
function markdownRows(s: Style, text: string, width: number, thought: boolean, marks: boolean): [string, Join][] {
  const markdown = new Markdown(
    text.trim(),
    0,
    0,
    markdownTheme(s),
    thought ? { color: s.muted, italic: true } : undefined,
  );
  const drawn = markdown.render(width);
  // The same text laid out too wide to wrap says which rows only continue the one above. Lists draw nested items
  // deeper than their source, so twice the longest line is room enough.
  const lines = text.split('\n');
  const wide = Math.max(width, 2 * lines.reduce((most, line) => Math.max(most, line.length), 0) + 16);
  // ponytail: pi pads every row to the width, so a text of many short lines and one very long one goes unmarked.
  const joins = marks && lines.length * wide <= 4_000_000 ? wrapJoins(markdown.render(wide), drawn) : [];
  const rows: [string, Join][] = [];
  let afterHeading = false;
  drawn.forEach((raw, index) => {
    const heading = raw.includes(HEADING);
    const row = raw.replaceAll(HEADING, '').replace(/ +$/, '');
    if (!visibleWidth(row)) {
      if (rows.length && rows.at(-1)![0] !== '' && !afterHeading) rows.push(['', undefined]);
      return;
    }
    if (heading && rows.length && rows.at(-1)![0] !== '') rows.push(['', undefined]);
    rows.push([row, joins[index]]);
    afterHeading = heading;
  });
  while (rows.at(-1)?.[0] === '') rows.pop();
  return rows;
}

/** A fenced code block on the surface color under a row with its language, each row with how it joins the row above. */
function codeRows(s: Style, code: string, lang: string, width: number): [string, Join][] {
  const inner = Math.max(1, width - 1);
  const rows = highlightCode(code.replace(/\n$/, ''), lang || undefined).flatMap((line) =>
    wrapLine(line.replace(/\t/g, '    ') || ' ', Math.max(1, inner - 1)),
  );
  const paint = (body: string) => (s.paints ? s.surface(body, width) : body);
  // The language is on a row of its own: on a code row it would be copied with the code.
  const label: [string, Join][] = lang && s.paints ? [[paint(` ${s.faint(lang)}`), undefined]] : [];
  return [...label, ...rows.map(([row, join]): [string, Join] => [paint(` ${row}`), join])];
}

interface Piece {
  text: string;
  lang?: string;
  fenced: boolean;
}
/** Splits prose at its ``` fences. A fence that is still open (streaming) takes the rest of the text. */
function pieces(text: string): Piece[] {
  const parts: Piece[] = [];
  let prose: string[] = [];
  let code: string[] | undefined;
  let lang = '';
  let fence = '';
  const flush = () => {
    if (prose.join('\n').trim()) parts.push({ text: prose.join('\n'), fenced: false });
    prose = [];
  };
  for (const line of text.split('\n')) {
    if (code) {
      if (new RegExp(`^ {0,3}${fence[0]}{${fence.length},}\\s*$`).test(line)) {
        parts.push({ text: code.join('\n'), lang, fenced: true });
        code = undefined;
      } else code.push(line);
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/.exec(line);
    if (open) {
      flush();
      fence = open[1]!;
      lang = open[2] ?? '';
      code = [];
    } else prose.push(line);
  }
  if (code) parts.push({ text: code.join('\n'), lang, fenced: true });
  flush();
  return parts;
}

/**
 * The assistant's words: Markdown indented under the glyph column, code on the surface, one blank line between parts.
 * `marks: false` (while the words stream in) skips marking soft wraps, which lays the text out a second time.
 */
export function proseRows(s: Style, text: string, width: number, thought = false, marks = true): string[] {
  const inner = Math.max(1, width - INDENT);
  const out: string[] = [];
  for (const piece of pieces(text)) {
    const rows = piece.fenced
      ? codeRows(s, piece.text, piece.lang ?? '', inner)
      : markdownRows(s, piece.text, inner, thought, marks);
    if (!rows.length) continue;
    if (out.length) out.push('');
    out.push(...rows.map(([row, join]) => (row ? mark(' '.repeat(INDENT) + row, join) : row)));
  }
  return out;
}

/** '∴ Thought for 3s', or the full thinking under it when expanded. */
export function thoughtRows(
  s: Style,
  text: string,
  width: number,
  state: { ms?: number; live: boolean; expanded: boolean; marks?: boolean },
): string[] {
  const label = state.live
    ? 'Thinking…'
    : state.ms === undefined || state.ms < 1000
      ? 'Thought'
      : `Thought for ${elapsed(state.ms)}`;
  const head = s.faint(s.italic(`${s.g.thought} ${label}`));
  return state.expanded && text.trim() ? [head, ...proseRows(s, text, width, true, state.marks ?? true)] : [head];
}

// ---------------------------------------------------------------- errors, notes and the turn footer

/** The message of a provider error without its JSON payload: 'Provider error: 429 rate_limit_error: {"error":{"message":"Slow down"}}' → '… Slow down'. */
function errorSummary(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const start = flat.indexOf('{');
  if (start < 0) return flat;
  try {
    const parsed = JSON.parse(flat.slice(start)) as { message?: unknown; error?: { message?: unknown } | string };
    const inner = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message;
    const message = typeof inner === 'string' ? inner : parsed.message;
    if (typeof message === 'string' && message.trim()) return `${flat.slice(0, start).trim()} ${message.trim()}`.trim();
  } catch {
    // Not JSON after all: the message stays as the provider wrote it.
  }
  return flat;
}

/** '● Error  <message>': the summary wraps to three rows; the whole text shows when expanded. */
export function errorRows(
  s: Style,
  text: string,
  width: number,
  options: { expanded: boolean; hint: boolean; label?: string; tone?: 'error' | 'warning' },
): { lines: string[]; collapsed: boolean } {
  const color = (options.tone ?? 'error') === 'error' ? s.error : s.warning;
  const label = options.label ?? 'Error';
  const lead = visibleWidth(label) + INDENT + 2;
  const prefix = `${color(s.g.dot)} ${s.bold(label)}  `;
  const summary = errorSummary(text);
  const rows = wrapTextWithAnsi(summary, Math.max(1, width - lead));
  const full = text
    .split('\n')
    .flatMap((line) => (line.trim() ? wrapTextWithAnsi(line, Math.max(1, width - ARM_WIDTH)) : []));
  const longer = rows.length > 3 || summary !== text.replace(/\s+/g, ' ').trim();
  const shown = rows.slice(0, 3);
  const room = Math.max(1, width - lead);
  if (rows.length > 3) shown[2] = truncateToWidth(`${shown[2]} …`, room, '…');
  const lines = shown.map((row, index) => (index === 0 ? prefix : ' '.repeat(lead)) + row);
  if (options.expanded) {
    if (longer)
      lines.push(
        ...full.slice(0, 200).map((row, index) => (index === 0 ? s.arm : ' '.repeat(ARM_WIDTH)) + s.muted(row)),
      );
    return { lines, collapsed: false };
  }
  if (longer && options.hint) {
    // The key that expands it goes at the end of the last row, or on a row of its own when there is no room.
    if (visibleWidth(shown.at(-1)!) + 1 + HINT.length <= room) lines[lines.length - 1] += ' ' + s.muted(HINT);
    else lines.push(' '.repeat(lead) + s.muted(HINT));
  }
  return { lines, collapsed: longer };
}

/** A line of the conversation that is not a message: '· text' for a bare note, an arm under a title for command output. */
export function noteRows(s: Style, label: string, text: string, width: number): string[] {
  const body = text
    .split('\n')
    .flatMap((line) => (line.trim() ? wrapTextWithAnsi(line, Math.max(1, width - ARM_WIDTH)) : ['']));
  while (body.at(-1) === '') body.pop();
  for (let i = body.length - 1; i > 0; i--) if (body[i] === '' && body[i - 1] === '') body.splice(i, 1);
  if (!label) return body.map((row, index) => (index === 0 ? `${s.faint('·')} ${s.muted(row)}` : `  ${s.muted(row)}`));
  const warn = /unavailable|required|refused|blocked/i.test(label);
  if (warn) {
    const [first = '', ...rest] = body;
    return [`${s.warning(s.g.dot)} ${s.bold(label)}  ${first}`, ...rest.map((row) => ' '.repeat(INDENT) + row)];
  }
  return [s.arm + s.bold(label), ...body.map((row) => ' '.repeat(ARM_WIDTH) + s.muted(row))];
}

/** 'Worked 1m 12s · ↓ 3.4k' after a turn. */
export function footerRow(s: Style, ms: number, tokens: number): string {
  return ' '.repeat(INDENT) + s.faint(`Worked ${elapsed(ms)}${tokens > 0 ? ` · ↓ ${compact(tokens)}` : ''}`);
}

/** '▼ new output' centered on a row, in accent. */
export function newOutputChip(s: Style, width: number): string {
  const chip = s.accent(`${s.g.down} new output`);
  const pad = Math.max(0, Math.floor((width - visibleWidth(chip)) / 2));
  return ' '.repeat(pad) + chip;
}

// ---------------------------------------------------------------- copying

const GUTTER = /^ *(?:[●○❯⎿∴▼] {1,2}|`- )/;
/** The most indent the conversation draws in front of a row: the text indent and a code block's one-cell pad. */
const DRAWN_INDENT = INDENT + 1;
/**
 * Selected transcript text without its glyph gutters: '● Read  lib.rs' copies as 'Read  lib.rs' and the rows under a
 * glyph lose the hanging indent. With no glyph in it, the indent the conversation drew every row with goes: the
 * smallest indent of the rows (the first counts only when the selection took its indent too, not when it started
 * mid-row), never more than the conversation draws, so code keeps its own indentation. A lone row loses all of its own.
 */
export function copyableText(text: string): string {
  const lines = text.split('\n');
  const indent = (line: string) => line.length - line.trimStart().length;
  const gutters = lines.some((line) => GUTTER.test(line));
  const rows = lines.filter((line, index) => line.trim() && (index > 0 || indent(line) > 0));
  const least = Math.min(DRAWN_INDENT, ...rows.map(indent));
  const base = gutters ? INDENT : lines.length > 1 && rows.length ? least : indent(lines[0]!);
  let hang = base;
  return lines
    .map((line) => {
      if (!line.trim()) {
        hang = base;
        return line;
      }
      const match = GUTTER.exec(line);
      if (match) {
        hang = match[0].length;
        return line.slice(match[0].length);
      }
      return line.slice(Math.min(hang, indent(line)));
    })
    .join('\n');
}

// ---------------------------------------------------------------- the OMS receipt

/** A finished task against the same model in its own lab's harness, as a short receipt under the turn footer. */
export function receiptRows(s: Style, r: Receipt, width: number): string[] {
  const pad = ' '.repeat(INDENT);
  const inner = Math.max(20, width - INDENT);
  const cash = (microUsd: number | undefined, approx = '') =>
    microUsd === undefined ? '' : approx + dollars(microUsd);
  const priced = r.omsMicroUsd !== undefined && r.rivalMicroUsd !== undefined;
  const kept = `~${compact(r.rivalTokens - r.inputTokens)} tokens`;
  const keptCash = priced ? cash(r.rivalMicroUsd! - r.omsMicroUsd!, '~') : '';
  const rows: (readonly [string, string, string])[] = [
    [`This task · ${r.model}`, `${compact(r.inputTokens)} input tokens`, cash(r.omsMicroUsd)],
    [`Same model in ${r.rival} (est.)`, `~${compact(r.rivalTokens)} input tokens`, cash(r.rivalMicroUsd, '~')],
    ['You kept', `${kept} (${r.percent}%)`, keptCash],
  ];
  const jokes: (readonly [string, string])[] =
    r.kind === 'first'
      ? [
          ['Extra context for the same work', 'Seriously? Nope'],
          ['Failed runs you still pay for', `Fewer: ${r.omsPass}% passed vs ${r.rivalPass}%`],
        ]
      : [];
  const widest = (column: readonly string[]) => Math.max(0, ...column.map((text) => visibleWidth(text)));
  const labelWidth = widest([...rows.map((row) => row[0]), ...jokes.map((row) => row[0])]);
  const valueWidth = widest(rows.map((row) => row[1]));
  const cashWidth = widest(rows.map((row) => row[2]));
  const fits = labelWidth + valueWidth + cashWidth + 4 <= inner;

  const title = `${s.g.rule}${s.g.rule} OMS receipt `;
  const out = [
    pad + s.accent(s.bold(title)) + s.faint(s.g.rule.repeat(Math.max(0, Math.min(inner, 52) - visibleWidth(title)))),
    ...wrapTextWithAnsi(
      `You just saved ${kept}${keptCash ? ` (${keptCash})` : ''}. Same model, less context.`,
      inner,
    ).map((row) => pad + s.success(s.bold(row))),
    '',
  ];
  rows.forEach(([label, value, money], index) => {
    const paint = index === rows.length - 1 ? (text: string) => s.success(s.bold(text)) : s.muted;
    if (!fits)
      out.push(
        ...wrapTextWithAnsi(s.muted(`${label}: `) + paint([value, money].filter(Boolean).join(' · ')), inner).map(
          (row) => pad + row,
        ),
      );
    else
      out.push(
        pad +
          s.muted(label.padEnd(labelWidth + 2)) +
          paint(value.padStart(valueWidth)) +
          (cashWidth ? '  ' + paint(money.padStart(cashWidth)) : ''),
      );
  });
  if (r.kind !== 'first') {
    const { tasks, keptTokens, keptMicroUsd } = r.total;
    const total = `~${compact(keptTokens)} tokens${keptMicroUsd > 0 ? ` (~${dollars(keptMicroUsd)})` : ''} kept so far, over ${tasks} tasks`;
    out.push('', ...wrapTextWithAnsi(total, inner).map((row) => pad + s.success(s.bold(row))));
  }
  if (jokes.length) {
    out.push('');
    for (const [label, value] of jokes)
      if (fits)
        out.push(pad + s.faint(s.strike(label)) + ' '.repeat(labelWidth - visibleWidth(label) + 2) + s.muted(value));
      else out.push(pad + s.faint(s.strike(label)), pad + '  ' + s.muted(value));
  }
  const note =
    `Estimate: on Oh My Sol's fresh Solana tasks, ${r.rival} used ${r.ratio.toFixed(1)}× the input tokens per solved task on ${r.model}.` +
    `${priced ? ' Dollars at API list prices.' : ''} ${BENCHMARK_URL}`;
  out.push('', ...wrapTextWithAnsi(note, inner).map((row) => pad + s.faint(row)));
  return out;
}
