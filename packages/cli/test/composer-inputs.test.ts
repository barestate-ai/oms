import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HarnessSession } from '@oms/engine';
import { cleanPaste, LineInput, oneLine } from '../src/tui/line-input.ts';
import { createFileEditorPane } from '../src/tui/file-editor.ts';
import { runOmsInterface } from '../src/tui/interface.ts';
import { InterfaceTerminal } from '../test-support/interface-terminal.ts';
import { chatFixture, fixture, quit } from '../test-support/fake-session.ts';

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;
/** The composer row, without its prompt glyph. */
const composerText = (screen: string) =>
  screen
    .split('\n')
    .find((row) => row.startsWith('❯ '))
    ?.slice(2)
    .trimEnd();

test('a paste into a one-line field loses terminal codes, and its lines are joined by spaces', () => {
  assert.equal(oneLine('  one\r\ntwo\tthree\x1b[31m red\x1b[0m\n'), 'one two three red');
  assert.equal(cleanPaste(paste('a\nb')), paste('a b'));
  assert.equal(cleanPaste('x'), 'x');
  const field = new LineInput({ prompt: '> ' });
  field.handleInput(paste('zz\x1b[31mRED\x1b[0m\nnext'));
  assert.equal(field.getValue(), 'zzRED next');
});

test('the composer drops copied terminal colors from a paste and keeps the rest; a code editor keeps it exact', () => {
  const composer = createFileEditorPane('', () => {}, { wrap: true });
  composer.focus.handleInput?.(paste('one\r\ntwo \x1b[31mred\x1b[0m'));
  assert.equal(composer.document.text, 'one\r\ntwo red');
  const editor = createFileEditorPane('', () => {});
  editor.focus.handleInput?.(paste('one\r\ntwo'));
  assert.equal(editor.document.text, 'one\r\ntwo');
});

test('Ctrl+Z in the composer takes back a word, not one character', () => {
  const composer = createFileEditorPane('', () => {}, { wrap: true });
  for (const character of 'hello world') composer.focus.handleInput?.(character);
  composer.focus.handleInput?.('\x1a');
  assert.equal(composer.document.text, 'hello');
});

test('Ctrl+X cuts a composer selection to the clipboard; with nothing selected it does nothing', async () => {
  const copied: string[] = [];
  const composer = createFileEditorPane('', () => {}, {
    wrap: true,
    copyOnSelect: (text) => {
      copied.push(text);
      return true;
    },
  });
  for (const character of 'keep cut') composer.focus.handleInput?.(character);
  composer.focus.handleInput?.('\x18');
  assert.equal(composer.document.text, 'keep cut');
  composer.focus.handleInput?.('\x1b[1;2D');
  composer.focus.handleInput?.('\x1b[1;2D');
  composer.focus.handleInput?.('\x1b[1;2D');
  composer.focus.handleInput?.('\x18');
  assert.deepEqual(copied, ['cut']);
  await Promise.resolve();
  assert.equal(composer.document.text, 'keep ');
});

test('Ctrl+X removes the selected text before a pending clipboard write can delay submission', async () => {
  const f = chatFixture();
  const terminal = new InterfaceTerminal(100, 30);
  const { promise, resolve } = Promise.withResolvers<void>();
  const copied: string[] = [];
  const run = runOmsInterface(f.harness, {
    terminal,
    clipboard: (text) => {
      copied.push(text);
      return promise;
    },
  });
  try {
    await terminal.screen();
    terminal.send('keep cut');
    await terminal.until((s) => composerText(s) === 'keep cut');
    terminal.send('\x1b[1;2D');
    terminal.send('\x1b[1;2D');
    terminal.send('\x1b[1;2D');
    terminal.send('\x18');
    terminal.send('\r');
    await terminal.until(() => f.prompts.length === 1);
    assert.deepEqual(f.prompts, ['keep ']);
    assert.deepEqual(copied, ['cut']);
  } finally {
    resolve();
    f.abortGate.resolve();
    f.promptGate.resolve();
    await quit(terminal, run);
    terminal.vt.dispose();
  }
});

test('Ctrl+X keeps the composer selection when the clipboard write fails', async () => {
  const f = chatFixture();
  const terminal = new InterfaceTerminal(100, 30);
  const attempts: string[] = [];
  const run = runOmsInterface(f.harness, {
    terminal,
    clipboard: async (text) => {
      attempts.push(text);
      if (attempts.length === 1) throw new Error('Clipboard unavailable (test)');
    },
  });
  try {
    await terminal.screen();
    terminal.send('keep cut');
    await terminal.until((s) => composerText(s) === 'keep cut');
    terminal.send('\x01');
    terminal.send('\x18');
    const screen = await terminal.until((s) => s.includes('Clipboard unavailable (test)'));
    assert.equal(composerText(screen), 'keep cut');
    terminal.send('\x18');
    await terminal.until((s) => s.includes('Copied!') && composerText(s) !== 'keep cut');
    assert.deepEqual(attempts, ['keep cut', 'keep cut']);
  } finally {
    await quit(terminal, run);
    terminal.vt.dispose();
  }
});

test('a failed cut does not undo an intervening edit that leaves the same draft and caret', async () => {
  const { promise, reject } = Promise.withResolvers<boolean>();
  const composer = createFileEditorPane('keep cut', () => {}, { wrap: true, copyOnSelect: () => promise });
  composer.document.select(5, 8);
  composer.focus.handleInput?.('\x18');
  composer.focus.handleInput?.('x');
  composer.focus.handleInput?.('\x7f');
  reject(new Error('Clipboard unavailable (test)'));
  await Promise.resolve();
  assert.equal(composer.document.text, 'keep ');
  assert.equal(composer.document.cursor, 5);
});

test('a double click in the composer selects the word under it and copies it', () => {
  const copied: string[] = [];
  const composer = createFileEditorPane('alpha beta', () => {}, {
    wrap: true,
    copyOnSelect: (text) => {
      copied.push(text);
      return true;
    },
  });
  composer.view.render(40);
  const click = (type: 'press' | 'release' | 'click', clickCount?: number) =>
    composer.focus.handleMouse?.({
      type,
      button: 'left',
      x: 7,
      y: 0,
      screenX: 7,
      screenY: 0,
      width: 40,
      height: 1,
      shift: false,
      alt: false,
      ctrl: false,
      ...(clickCount ? { clickCount } : {}),
    });
  click('press');
  click('release');
  click('click', 1);
  assert.deepEqual(copied, [], 'a single click only moves the caret');
  click('press');
  click('release');
  click('click', 2);
  assert.equal(composer.document.selectedText, 'beta');
  assert.deepEqual(copied, ['beta']);
});

test('Ctrl+J starts a new line in the composer instead of sending', async () => {
  const f = chatFixture();
  const terminal = new InterfaceTerminal(100, 30);
  const run = runOmsInterface(f.harness, { terminal });
  try {
    await terminal.until((s) => s.includes('/ commands'));
    terminal.send('one');
    terminal.send('\n');
    terminal.send('two');
    await terminal.until((s) => s.includes('two'));
    assert.deepEqual(f.prompts, []);
    terminal.send('\r');
    await terminal.until(() => f.prompts.length === 1);
    assert.deepEqual(f.prompts, ['one\ntwo']);
  } finally {
    f.abortGate.resolve();
    f.promptGate.resolve();
    await quit(terminal, run);
    terminal.vt.dispose();
  }
});

test('a paste over 64 KiB into an empty composer says why nothing appeared', async () => {
  const f = chatFixture();
  const terminal = new InterfaceTerminal(100, 30);
  const run = runOmsInterface(f.harness, { terminal });
  try {
    await terminal.until((s) => s.includes('/ commands'));
    terminal.send(paste('x'.repeat(70 * 1024)));
    await terminal.until((s) => s.includes('That paste is over 64 KiB'));
  } finally {
    await quit(terminal, run);
    terminal.vt.dispose();
  }
});

test('in the command palette, Ctrl+C closes it like Esc instead of arming a hidden quit; Ctrl+Z undoes', async () => {
  const f = chatFixture();
  const terminal = new InterfaceTerminal(100, 30);
  const run = runOmsInterface(f.harness, { terminal });
  try {
    await terminal.until((s) => s.includes('/ commands'));
    terminal.send('\x0b');
    await terminal.until((s) => s.includes('commands · esc to close'));
    terminal.send(paste('mo\x1b[31mdel\x1b[0m'));
    await terminal.until((s) => s.includes('model'));
    assert.equal(
      terminal.output.includes('\x1b[31mdel'),
      false,
      'no color code from the clipboard reaches the terminal',
    );
    terminal.send(' x');
    await terminal.until((s) => s.includes('model x'));
    terminal.send('\x1a');
    await terminal.until((s) => !s.includes('model x'));
    terminal.send('\x03');
    await terminal.until((s) => !s.includes('commands · esc to close'));
    terminal.send('\x03');
    await terminal.until((s) => s.includes('ctrl+c again to quit'));
    assert.equal(f.closed(), false);
  } finally {
    await quit(terminal, run);
    terminal.vt.dispose();
  }
});

test('an approval card that comes up while you type holds off its letter keys; Esc still denies', async () => {
  const f = fixture();
  const terminal = new InterfaceTerminal(100, 30);
  let approve: Parameters<NonNullable<HarnessSession['setHostApproval']>>[0];
  f.harness.setHostApproval = (handler) => {
    approve = handler;
  };
  const run = runOmsInterface(f.harness, { terminal });
  try {
    await terminal.until((s) => s.includes('❯'));
    terminal.send('first request');
    terminal.send('\r');
    await terminal.until(() => f.prompts.length === 1);
    // The turn runs; the person starts their next message.
    terminal.send('ca');
    await terminal.until((s) => composerText(s) === 'ca');
    let answer: unknown = 'pending';
    void approve!({ command: 'sudo true', reasons: ['sudo'] }).then((value) => (answer = value));
    await terminal.until((s) => s.includes('Allow host command?') && s.includes('Allow once'));
    terminal.send('n you');
    terminal.send('y');
    await wait(50);
    assert.equal(answer, 'pending', 'letters typed on into the card answer nothing');
    await wait(750);
    terminal.send('y');
    await terminal.until(() => answer !== 'pending');
    assert.equal(answer, true);
  } finally {
    f.abortGate.resolve();
    f.promptGate.resolve();
    await quit(terminal, run);
    terminal.vt.dispose();
  }
});

test('a card that comes up with no typing under way answers its keys at once', async () => {
  const f = fixture();
  const terminal = new InterfaceTerminal(100, 30);
  let approve: Parameters<NonNullable<HarnessSession['setHostApproval']>>[0];
  f.harness.setHostApproval = (handler) => {
    approve = handler;
  };
  const run = runOmsInterface(f.harness, { terminal });
  try {
    await terminal.until((s) => s.includes('❯'));
    const pending = approve!({ command: 'sudo true', reasons: ['sudo'] });
    await terminal.until((s) => s.includes('Allow host command?') && s.includes('Allow once'));
    terminal.send('n');
    assert.equal(await pending, false);
  } finally {
    await quit(terminal, run);
    terminal.vt.dispose();
  }
});

test('a card that came up mid-typing keeps holding its keys while the typing goes on', async () => {
  const f = fixture();
  const terminal = new InterfaceTerminal(100, 30);
  let approve: Parameters<NonNullable<HarnessSession['setHostApproval']>>[0];
  f.harness.setHostApproval = (handler) => {
    approve = handler;
  };
  const run = runOmsInterface(f.harness, { terminal });
  try {
    await terminal.until((s) => s.includes('❯'));
    terminal.send('first request');
    terminal.send('\r');
    await terminal.until(() => f.prompts.length === 1);
    terminal.send('ca');
    await terminal.until((s) => composerText(s) === 'ca');
    let answer: unknown = 'pending';
    void approve!({ command: 'sudo true', reasons: ['sudo'] }).then((value) => (answer = value));
    await terminal.until((s) => s.includes('Allow host command?'));
    // Typing on for longer than the guard, a key every 300 ms: the "y" in "why" still answers nothing.
    for (const key of 'n you check why') {
      terminal.send(key);
      await wait(300);
    }
    assert.equal(answer, 'pending');
    await wait(750);
    terminal.send('n');
    await terminal.until(() => answer !== 'pending');
    assert.equal(answer, false);
  } finally {
    f.abortGate.resolve();
    f.promptGate.resolve();
    await quit(terminal, run);
    terminal.vt.dispose();
  }
});

test('with work running, Ctrl+C in the command palette stops the work and closes the palette', async () => {
  const f = chatFixture();
  const terminal = new InterfaceTerminal(100, 30);
  const run = runOmsInterface(f.harness, { terminal });
  try {
    await terminal.until((s) => s.includes('/ commands'));
    terminal.send('long request');
    terminal.send('\r');
    await terminal.until(() => f.prompts.length === 1);
    terminal.send('\x0b');
    await terminal.until((s) => s.includes('commands · esc to close'));
    terminal.send('\x03');
    await terminal.until(() => f.abortRequested());
    await terminal.until((s) => !s.includes('commands · esc to close'));
  } finally {
    f.abortGate.resolve();
    f.promptGate.resolve();
    await quit(terminal, run);
    terminal.vt.dispose();
  }
});

test('Ctrl+J sent the kitty way is a new line too', async () => {
  const f = chatFixture();
  const terminal = new InterfaceTerminal(100, 30);
  const run = runOmsInterface(f.harness, { terminal });
  try {
    await terminal.until((s) => s.includes('/ commands'));
    terminal.send('one');
    terminal.send('\x1b[106;5u');
    terminal.send('two');
    await terminal.until((s) => s.includes('two'));
    terminal.send('\r');
    await terminal.until(() => f.prompts.length === 1);
    assert.deepEqual(f.prompts, ['one\ntwo']);
  } finally {
    f.abortGate.resolve();
    f.promptGate.resolve();
    await quit(terminal, run);
    terminal.vt.dispose();
  }
});
