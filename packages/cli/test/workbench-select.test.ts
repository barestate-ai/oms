import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TaskFileAccess, TaskTerminal } from '@oms/engine';
import type { SandboxResult } from '@oms/sandbox';
import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from '@earendil-works/pi-tui';
import { dispatchMouseEvent, retargetMouseEvent } from '@earendil-works/pi-tui/dist/tui.js';
import { getLayoutBoxesAt, renderLayoutFrame } from '@earendil-works/pi-tui/dist/layout.js';
import { runOmsInterface } from '../src/tui/interface.ts';
import { WorkbenchPane } from '../src/tui/workbench.ts';
import { getTheme } from '../src/tui/theme.ts';
import { barrier, InterfaceTerminal } from '../test-support/interface-terminal.ts';
import { fixture, quit } from '../test-support/fake-session.ts';

/** SGR mouse events at a 0-based cell. */
const press = (x: number, y: number) => `\x1b[<0;${x + 1};${y + 1}M`;
const drag = (x: number, y: number) => `\x1b[<32;${x + 1};${y + 1}M`;
const release = (x: number, y: number) => `\x1b[<0;${x + 1};${y + 1}m`;
const SOURCE = Array.from({ length: 20 }, (_, n) => `line ${n + 1}`).join('\n');

/** The workbench on a fake session: a shell whose output `print` writes, files that all read as SOURCE, a fake clipboard. */
function workbench() {
  const f = fixture();
  const copied: string[] = [];
  const typed: string[] = [];
  const exit = barrier<SandboxResult>();
  let output: ((data: Uint8Array) => void | Promise<void>) | undefined;
  const shell: TaskTerminal = {
    write: (data) => void typed.push(Buffer.from(data).toString()),
    resize() {},
    subscribe: (listener) => {
      output = listener;
      return () => {};
    },
    exited: exit.promise,
    close: async () =>
      exit.resolve({ exitCode: 0, stdout: '', stderr: '', cancelled: false, timedOut: false, truncated: false }),
  };
  Object.assign(f.harness, {
    startTerminal: async () => shell,
    files: { list: async () => [], read: async () => ({ bytes: Buffer.from(SOURCE), revision: 'r1' }) },
  });
  const terminal = new InterfaceTerminal(120, 36);
  const run = runOmsInterface(f.harness, {
    terminal,
    view: 'workbench',
    clipboard: async (text) => void copied.push(text),
    openUrl: () => false,
  });
  return {
    f,
    terminal,
    copied,
    typed,
    started: () => !!output,
    print: (text: string) => void output?.(Buffer.from(text)),
    async close() {
      f.commandGate.resolve({
        exitCode: 0,
        stdout: '',
        stderr: '',
        cancelled: false,
        timedOut: false,
        truncated: false,
      });
      try {
        await quit(terminal, run);
      } finally {
        terminal.vt.dispose();
      }
    },
  };
}

/** The row holding `text` and the column it starts at. */
function find(screen: string, text: string): { x: number; y: number } {
  const rows = screen.split('\n');
  const y = rows.findIndex((row) => row.includes(text));
  assert.ok(y >= 0, `Missing ${text}`);
  return { x: rows[y]!.indexOf(text), y };
}

test('shell output can be dragged over and copied; a plain click on it focuses the shell', async () => {
  const w = workbench();
  try {
    await w.terminal.until((s) => s.includes('No file open'));
    w.terminal.send('\x1bj'); // Alt+J: the panel
    w.terminal.send('\r'); // Enter starts the shell
    await w.terminal.until(() => w.started());
    w.print('hello shell world\r\n');
    await w.terminal.until((s) => s.includes('hello shell world'));
    // F6 leaves the shell, then over to the composer, so it is clear the drag does not move focus.
    w.terminal.send('\x1b[17~');
    w.terminal.send('\x0c');
    w.terminal.send('draft');
    const screen = await w.terminal.until((s) => s.includes('draft') && s.includes('hello shell world'));
    const { x, y } = find(screen, 'shell world');
    w.terminal.send(press(x, y));
    // The selection takes the cell under the pointer: x to x + 4 is "shell".
    w.terminal.send(drag(x + 2, y));
    w.terminal.send(drag(x + 4, y));
    w.terminal.send(release(x + 4, y));
    await w.terminal.until(() => w.copied.length === 1);
    assert.equal(w.copied[0], 'shell');
    w.terminal.send(' kept');
    await w.terminal.until((s) => s.includes('draft kept'));
    assert.deepEqual(w.typed, [], 'the drag left the keys with the composer');
    // A click without a drag gives the shell the keyboard.
    w.terminal.send(press(x, y));
    w.terminal.send(release(x, y));
    w.terminal.send('z');
    await w.terminal.until(() => w.typed.join('') === 'z');
    assert.equal(w.copied.length, 1, 'a click copies nothing');
  } finally {
    await w.close();
  }
});

test('problem text can be dragged over and copied; a plain click on the row opens the problem', async () => {
  const w = workbench();
  try {
    await w.terminal.until((s) => s.includes('No file open'));
    w.terminal.send('\x0b');
    w.terminal.send('run cargo build');
    w.terminal.send('\r');
    await w.terminal.until(() => w.f.commands.length === 1);
    w.f.commandGate.resolve({
      exitCode: 101,
      stdout: '',
      stderr: 'error[E0433]: failed to resolve: use of undeclared type `VaultError`\n --> src/lib.rs:9:38\n',
      cancelled: false,
      timedOut: false,
      truncated: false,
    });
    // A failed command shows its output; the problems tab holds the error.
    const tabs = await w.terminal.until((s) => s.includes('problems 1'));
    const tab = find(tabs, 'problems 1');
    w.terminal.send(press(tab.x + 1, tab.y));
    w.terminal.send(release(tab.x + 1, tab.y));
    const screen = await w.terminal.until((s) => /× src\/lib\.rs:9:38 +E0433 failed to resolve/.test(s));
    const { x, y } = find(screen, 'failed to resolve');
    const end = x + 'failed to resolve'.length - 1;
    w.terminal.send(press(x, y));
    w.terminal.send(drag(x + 4, y));
    w.terminal.send(drag(end, y));
    w.terminal.send(release(end, y));
    await w.terminal.until(() => w.copied.length === 1);
    assert.equal(w.copied[0], 'failed to resolve');
    assert.doesNotMatch(await w.terminal.screen(), /Ln 9, Col/, 'a drag does not open the problem');
    w.terminal.send(press(x, y));
    w.terminal.send(release(x, y));
    // The fixture's line 9 is short, so the column stops at its end.
    await w.terminal.until((s) => s.includes('Ln 9, Col'));
    assert.equal(w.copied.length, 1, 'a click copies nothing');
  } finally {
    await w.close();
  }
});

test('a drag in the code editor hands the selected text to copyOnSelect', async () => {
  const copied: string[] = [];
  const files = {
    list: async () => [],
    read: async () => ({ bytes: Buffer.from('alpha beta\ngamma'), revision: 'r1' }),
  } as unknown as TaskFileAccess;
  const pane = new WorkbenchPane(
    { files },
    {
      theme: () => getTheme('gruvbox')!,
      render() {},
      notice() {},
      focusChanged() {},
      copyOnSelect: (text) => {
        copied.push(text);
        return true;
      },
    },
  );
  pane.focus.focused = true;
  try {
    await pane.open('a.ts');
    const frame = renderLayoutFrame(pane.body, 100, 24, () => {});
    const lines = frame.lines.map((line) => stripTerminalSequences(line));
    const y = lines.findIndex((line) => line.includes('alpha beta'));
    const x = visibleWidth(lines[y]!.slice(0, lines[y]!.indexOf('beta')));
    const event = (type: TuiMouseEvent['type'], at: number): TuiMouseEvent => ({
      type,
      button: 'left',
      x: at,
      y,
      screenX: at,
      screenY: y,
      width: 100,
      height: 24,
      shift: false,
      alt: false,
      ctrl: false,
    });
    // As the screen does: the press finds the editor, which then gets the drag and release.
    let target: { component: object; originX: number; originY: number; width: number; height: number } | undefined;
    for (const box of getLayoutBoxesAt(frame, x, y)) {
      const at = event('press', x);
      const result = dispatchMouseEvent(box.component, {
        ...at,
        x: x - box.rect.x,
        y: y - box.rect.y,
        width: box.rect.width,
        height: box.rect.height,
      });
      if (result) {
        target = result.target;
        break;
      }
    }
    assert.ok(target, 'the editor takes the press');
    for (const type of ['drag', 'release'] as const)
      dispatchMouseEvent(target.component as never, retargetMouseEvent(event(type, x + 4), target as never));
    assert.deepEqual(copied, ['beta']);
  } finally {
    pane.dispose();
  }
});
