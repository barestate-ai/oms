import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TaskFileAccess } from '@oms/engine';
import { WorkbenchPane } from '../src/tui/workbench.ts';
import { getTheme } from '../src/tui/theme.ts';

/** A workbench over one file in memory; nothing here writes. */
function workbench(text: string) {
  const files = {
    async list() {
      return [{ path: 'a.ts', kind: 'file' as const }];
    },
    async read() {
      return { bytes: Buffer.from(text), revision: 'r1' };
    },
  } as unknown as TaskFileAccess;
  const pane = new WorkbenchPane(
    { files },
    { theme: () => getTheme('gruvbox')!, render() {}, notice() {}, focusChanged() {}, rows: () => 24 },
  );
  pane.focus.focused = true;
  return pane;
}

const SHIFT_ENTER = '\x1b[13;2u';

test('the find prompt stays on one line: Shift+Enter is ignored and a multi-line paste becomes one line', async () => {
  const pane = workbench('alpha beta alpha');
  await pane.open('a.ts');
  pane.find();
  pane.handleInput('alpha');
  pane.handleInput(SHIFT_ENTER);
  pane.handleInput('\r');
  assert.equal(pane.message?.text, '1 of 2');
  pane.handleInput('\x1b');
  pane.find();
  pane.handleInput('\x1b[200~alpha\nbeta\x1b[201~');
  pane.handleInput('\r');
  assert.equal(pane.message?.text, '1 of 1');
});

test('a pasted file path ending in a newline opens a new file instead of being refused', () => {
  const pane = workbench('');
  pane.handleInput('\x0e');
  pane.handleInput('\x1b[200~notes/todo.md\n\x1b[201~');
  pane.handleInput(SHIFT_ENTER);
  pane.handleInput('\r');
  assert.equal(pane.active?.path, 'notes/todo.md');
  assert.match(pane.message!.text, /New file notes\/todo\.md/);
});

test('a pasted search keeps its tabs and spaces, so text copied from the file is found', async () => {
  const pane = workbench('if (x)\treturn y;\nif (x) return z;');
  await pane.open('a.ts');
  pane.find();
  pane.handleInput('\x1b[200~x)\treturn\x1b[201~');
  pane.handleInput('\r');
  assert.equal(pane.message?.text, '1 of 1');
});

test('Ctrl+W on unsaved changes asks first, and a letter typed on straight after it does not answer', async () => {
  const pane = workbench('alpha');
  await pane.open('a.ts');
  pane.handleInput('x');
  assert.equal(pane.dirty, true);
  pane.handleInput('\x17');
  pane.handleInput('d');
  assert.equal(pane.dirty, true, 'the run-on "d" is ignored');
  await new Promise((done) => setTimeout(done, 550));
  pane.handleInput('d');
  assert.equal(pane.dirty, false);
});
