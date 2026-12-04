import assert from 'node:assert/strict';
import { test } from 'node:test';
import xterm from '@xterm/headless';
import {
  getOsc8LinkAtColumn,
  hyperlink,
  stripTerminalSequences,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui';
import { runOmsInterface } from '../src/tui/interface.ts';
import { getTheme } from '../src/tui/theme.ts';
import { wrapJoins } from '../src/tui/transcript-render.ts';
import {
  continuationOf,
  Conversation,
  copyableText,
  joinTranscriptRows,
  WRAPPED_AT_SPACE,
  WRAPPED_IN_WORD,
} from '../src/tui/transcript.ts';
import { chatFixture, quit } from '../test-support/fake-session.ts';
import { InterfaceTerminal } from '../test-support/interface-terminal.ts';

const PARAGRAPH =
  'Alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec.';
const COMMAND = 'anchor deploy --provider.cluster https://api.devnet.solana.com --program-name escrow --verbose';
const WORD = `echo ${'a'.repeat(70)}`;

const assistant = (text: string) => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  stopReason: 'stop',
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, total: 0 } },
  api: 'x',
  provider: 'p',
  model: 'm',
  timestamp: 2,
});

/** The conversation's rows for `messages`, drawn in gruvbox at `width`. */
function rows(messages: unknown[], width = 50): string[] {
  const conversation = new Conversation(messages, undefined, { cwd: '/work' });
  conversation.applyTheme(getTheme('gruvbox')!);
  return conversation.render(width);
}

/** What copying rows `from`..`to` gives, the first row selected from column `column`, as interface.ts copies it. */
function copied(lines: string[], from: number, to = lines.length - 1, column = 0): string {
  const selected = lines.slice(from, to + 1).map((raw, index) => {
    const text = stripTerminalSequences(raw).trimEnd();
    return { raw, text: index === 0 ? text.slice(column) : text };
  });
  return copyableText(joinTranscriptRows(selected));
}

const marks = (lines: string[]) => lines.map((line) => continuationOf(line));

test('the wrap marks take no columns, open no link and are found past leading spaces and colors', () => {
  for (const mark of [WRAPPED_AT_SPACE, WRAPPED_IN_WORD]) {
    assert.equal(visibleWidth(mark + 'x'), 1);
    assert.equal(stripTerminalSequences(mark + 'x'), 'x');
  }
  assert.equal(continuationOf(WRAPPED_AT_SPACE + '  hotel'), ' ');
  assert.equal(continuationOf(WRAPPED_IN_WORD + '   aaaa'), '');
  assert.equal(continuationOf('  \x1b[1m' + WRAPPED_IN_WORD + 'aaaa'), '', 'past spaces and colors put in front');
  assert.equal(continuationOf('  Alpha'), undefined);
  const link = hyperlink('the docs', 'https://solana.com/docs');
  assert.equal(continuationOf('  ' + link), undefined, 'a real link is not a mark');
  const marked = WRAPPED_AT_SPACE + '  see ' + link;
  assert.equal(getOsc8LinkAtColumn(marked, 0), undefined, 'the mark is not a link');
  assert.equal(getOsc8LinkAtColumn(marked, 7), 'https://solana.com/docs', 'and leaves the real one alone');
});

test('wrapJoins reads off the source where a wrap ate a space and where it broke a word', () => {
  assert.deepEqual(wrapJoins(['alpha bravo  charlie'], ['alpha', 'bravo', 'charlie']), [undefined, ' ', ' ']);
  assert.deepEqual(wrapJoins(['abcdefgh'], ['abcd', 'efgh']), [undefined, '']);
  assert.deepEqual(wrapJoins([WORD], wrapTextWithAnsi(WORD, 30)), [undefined, ' ', '', '']);
  assert.deepEqual(
    wrapJoins(['• one two three', '', 'next'], ['• one two', '  three', '', 'next']),
    [undefined, ' ', undefined, undefined],
    'past the indent a list item wraps under',
  );
  assert.deepEqual(
    wrapJoins(['│ one two three'], ['│ one two', '│ three']),
    [undefined, undefined],
    'a row under a quote bar stays its own line',
  );
  assert.deepEqual(
    wrapJoins(['┌───┬───┐', '│ a │ b │', '', 'para one two'], ['┌─┬─┐', '│a│b│', '', 'para one', 'two']),
    [undefined, undefined, undefined, undefined, ' '],
    'a table laid out again is left alone up to the next blank line',
  );
});

test('a wrapped paragraph and wrapped commands copy as the lines they were, real breaks stay breaks', () => {
  const text = `${PARAGRAPH}\nSecond line.\n\n\`\`\`sh\n${COMMAND}\n${WORD}\nls\n\`\`\``;
  const lines = rows([assistant(text)]);
  const plain = lines.map((line) => stripTerminalSequences(line).trimEnd());
  assert.ok(plain.length > 9, 'the paragraph and both commands wrap');
  assert.deepEqual(
    plain.flatMap((row, index) => (continuationOf(lines[index]!) === undefined ? [] : [row.trim().split(' ')[0]])),
    ['hotel', 'papa', 'https://api.devnet.solana.com', 'escrow', 'a'.repeat(46), 'a'.repeat(24)],
    'only the rows wrapping made are marked',
  );
  assert.deepEqual(
    marks(lines).filter((join) => join !== undefined),
    [' ', ' ', ' ', ' ', ' ', ''],
  );
  // Prose and code together lose the indent they share; the code keeps the one column its surface is padded with.
  assert.equal(copied(lines, 0), `${PARAGRAPH}\nSecond line.\n\n sh\n ${COMMAND}\n ${WORD}\n ls`);
  const code = plain.findIndex((row) => row.includes('anchor deploy'));
  assert.equal(copied(lines, code, code + 2), COMMAND, 'a command wrapped at a space pastes as one command');
  assert.equal(copied(lines, code + 3, code + 5), WORD, 'and one wrapped inside a word');
  assert.equal(copied(lines, 0, 2, plain[0]!.indexOf('charlie')), PARAGRAPH.slice(PARAGRAPH.indexOf('charlie')));
});

test('a streaming answer is marked once it ends', () => {
  const conversation = new Conversation([], undefined, { cwd: '/work' });
  const accept = (event: unknown) => conversation.accept(event as never);
  accept({ type: 'message_start', message: assistant(PARAGRAPH) });
  accept({ type: 'message_update', message: assistant(PARAGRAPH) });
  const live = conversation.render(50);
  assert.ok(live.length > 2, 'the paragraph wraps');
  assert.deepEqual(
    marks(live).filter((join) => join !== undefined),
    [],
    'no marks while it streams',
  );
  accept({ type: 'message_end', message: assistant(PARAGRAPH) });
  assert.deepEqual(
    marks(conversation.render(50)).filter((join) => join !== undefined),
    [' ', ' '],
  );
});

test('a wrapped prompt copies as one line', () => {
  const prompt = 'please add a withdraw instruction with a signer check and a test for the failing path';
  const lines = rows([{ role: 'user', content: prompt, timestamp: 1 }]);
  assert.ok(lines.length > 1);
  assert.equal(copied(lines, 0), prompt);
});

test('tool output and rows that start a line carry no mark', () => {
  const output = Array.from({ length: 4 }, (_, i) => `row ${i} ${'x'.repeat(80)}`).join('\n');
  const lines = rows([
    assistant('One.\nTwo.\n\n- a\n- b'),
    { role: 'bashExecution', command: `echo ${'y'.repeat(80)}`, output, exitCode: 0, cancelled: false },
  ]);
  assert.deepEqual(
    marks(lines),
    lines.map(() => undefined),
  );
});

test('the marks change nothing the terminal shows', async () => {
  const lines = rows([
    { role: 'user', content: PARAGRAPH, timestamp: 1 },
    assistant(`${PARAGRAPH}\n\n\`\`\`sh\n${COMMAND}\n${WORD}\n\`\`\``),
  ]);
  assert.ok(marks(lines).some((join) => join !== undefined));
  const unmarked = lines.map((line) => line.replace(/^\x1b\]8;;(?:\x07|\x1b\\)/, ''));
  const screen = async (rows: string[]) => {
    const vt = new xterm.Terminal({ cols: 50, rows: rows.length + 1, allowProposedApi: true });
    await new Promise<void>((done) => vt.write(rows.join('\r\n'), done));
    const cells = [];
    for (let y = 0; y < rows.length; y++)
      for (let x = 0; x < 50; x++) {
        const cell = vt.buffer.active.getLine(y)!.getCell(x)!;
        cells.push([cell.getChars(), cell.getFgColor(), cell.getBgColor(), cell.isBold(), cell.isItalic()].join(','));
      }
    vt.dispose();
    return cells;
  };
  assert.deepEqual(await screen(lines), await screen(unmarked));
});

test('in the interface, wrapped rows sit where they did, with nothing in front of them', async () => {
  const f = chatFixture();
  f.messages.push(assistant(`${PARAGRAPH} ${PARAGRAPH}\n\n\`\`\`sh\n${COMMAND} ${COMMAND}\n\`\`\``));
  const terminal = new InterfaceTerminal(100, 30);
  const run = runOmsInterface(f.harness, { terminal, clipboard: async () => {}, openUrl: () => false });
  try {
    const screen = (await terminal.until((s) => s.includes('quebec.') && s.includes('escrow'))).split('\n');
    /** The rows from the one holding `text` to the next blank one; each must start in the same column. */
    const block = (text: string) => {
      const start = screen.findIndex((row) => row.includes(text));
      const end = screen.findIndex((row, index) => index > start && !row.trim());
      const found = screen.slice(start, end);
      assert.ok(found.length > 1, `${text} wraps`);
      for (const row of found) assert.equal(row.indexOf(row.trim()), screen[start]!.indexOf(text), row);
      return found.map((row) => row.trim()).join(' ');
    };
    assert.equal(block('Alpha bravo'), `${PARAGRAPH} ${PARAGRAPH}`);
    assert.equal(block('anchor deploy'), `${COMMAND} ${COMMAND}`);
    assert.doesNotMatch(screen.join('\n'), /\]8;|\\/, 'no piece of a mark is drawn');
  } finally {
    await quit(terminal, run);
    terminal.vt.dispose();
  }
});

test('copying code keeps its own indentation, even when the first selected row is the least indented', () => {
  // A Python block selected from "def" (mid-row) to the end of its body: the body keeps its four spaces.
  assert.equal(copyableText('def f():\n       return 1'), 'def f():\n    return 1');
  // YAML selected from the left edge, with the code block's drawn indent of three.
  assert.equal(copyableText('   server:\n     port: 80\n     host: x'), 'server:\n  port: 80\n  host: x');
  // A nested list keeps its nesting.
  assert.equal(copyableText('  • one\n    • two'), '• one\n  • two');
});
