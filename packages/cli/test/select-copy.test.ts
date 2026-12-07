import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AuthInteraction } from '@earendil-works/pi-ai';
import { getCapabilities, resetCapabilitiesCache, setCapabilities } from '@earendil-works/pi-tui';
import { joinWrappedLink, linkCells, runOmsInterface, webAddressAt } from '../src/tui/interface.ts';
import { InterfaceTerminal } from '../test-support/interface-terminal.ts';
import { chatFixture, fixture, quit } from '../test-support/fake-session.ts';

const CTRL_C = '\x03';
/** SGR mouse events at a 0-based cell. */
const press = (x: number, y: number) => `\x1b[<0;${x + 1};${y + 1}M`;
const drag = (x: number, y: number) => `\x1b[<32;${x + 1};${y + 1}M`;
const release = (x: number, y: number) => `\x1b[<0;${x + 1};${y + 1}m`;

/** Text copied, in order; the interface writes here instead of the system clipboard. */
function clipboard() {
  const copied: string[] = [];
  return { copied, write: async (text: string) => void copied.push(text) };
}

test('rows that are one wrapped link join without breaks; anything else is left alone', () => {
  const link = 'https://example.com/authorize?state=abcdef';
  assert.equal(
    joinWrappedLink([
      { text: '  https://example.com/au', link },
      { text: 'thorize?state=abc  ', link },
    ]),
    'https://example.com/authorize?state=abc',
  );
  assert.equal(joinWrappedLink([{ text: 'https://example.com/', link }]), undefined, 'one row is copied as it is');
  assert.equal(
    joinWrappedLink([
      { text: 'Open this link', link },
      { text: 'https://example.com/', link },
    ]),
    undefined,
    'text that is not part of the address',
  );
  assert.equal(
    joinWrappedLink([
      { text: 'https://example.com/au', link },
      { text: 'plain row', link: undefined },
    ]),
    undefined,
  );
});

/** /connect with one provider whose sign-in shows `url` and waits for a pasted code. */
async function signInScreen(url: string, options: { openUrl?: (url: string) => boolean } = {}) {
  const f = fixture();
  const harness = f.harness as unknown as {
    listProviders: () => unknown[];
    loginProvider: (provider: string, method: string, interaction: AuthInteraction) => Promise<void>;
  };
  harness.listProviders = () => [{ id: 'acme', name: 'Acme', configured: false, apiKey: false, oauth: true }];
  harness.loginProvider = async (_provider, _method, interaction) => {
    interaction.notify({ type: 'auth_url', url, instructions: 'Complete login in the browser.' });
    await interaction.prompt({ type: 'manual_code', message: 'Paste the code', signal: interaction.signal });
  };
  const opened: string[] = [];
  const copy = clipboard();
  const terminal = new InterfaceTerminal(100, 40);
  const run = runOmsInterface(f.harness, {
    terminal,
    clipboard: copy.write,
    openUrl: (link) => {
      opened.push(link);
      return options.openUrl?.(link) ?? true;
    },
  });
  await terminal.screen();
  terminal.send('/connect');
  terminal.send('\r');
  await terminal.until((screen) => screen.includes('Acme'));
  terminal.send('\r');
  const screen = await terminal.until((s) => s.includes('Opened in your browser') || s.includes('Open this link'));
  return { f, terminal, run, opened, copied: copy.copied, screen };
}

test('a sign-in link opens by itself; dragging over its wrapped rows, past the panel edge, copies the whole address', async () => {
  const url = `https://auth.example.com/oauth/authorize?response_type=code&client_id=oms&state=${'s'.repeat(150)}&end=1`;
  const s = await signInScreen(url);
  try {
    assert.deepEqual(s.opened, [url]);
    const rows = s.screen.split('\n');
    const first = rows.findIndex((row) => row.includes('https://auth.example.com'));
    const last = rows.findIndex((row) => row.includes('&end=1'));
    assert.ok(first > 0 && last > first, 'the address wraps over several rows');
    const x = rows[first]!.indexOf('https://');
    // The release lands on the panel's right border, as a quick drag past the end of a line does.
    const right = rows[last]!.lastIndexOf('│');
    s.terminal.send(press(x, first));
    s.terminal.send(drag(x + 10, first + 1));
    s.terminal.send(drag(right, last));
    s.terminal.send(release(right, last));
    await s.terminal.until(() => s.copied.length === 1);
    assert.equal(s.copied[0], url);
    // A plain click on the link opens it again.
    s.terminal.send(press(x + 2, first));
    s.terminal.send(release(x + 2, first));
    await s.terminal.until(() => s.opened.length === 2);
    assert.equal(s.opened[1], url);
  } finally {
    s.terminal.send('\x1b');
    await quit(s.terminal, s.run);
    s.terminal.vt.dispose();
  }
});

test('a selection in a panel copies only the panel text: no border, padding or conversation behind it', async () => {
  const url = `https://auth.example.com/authorize?state=${'t'.repeat(40)}`;
  const s = await signInScreen(url, { openUrl: () => false });
  try {
    const rows = s.screen.split('\n');
    const top = rows.findIndex((row) => row.includes('Connect Acme subscription'));
    const bottom = rows.findIndex((row) => row.includes('Complete login in the browser.'));
    assert.ok(top > 0 && bottom > top);
    const left = rows[top]!.indexOf('│');
    s.terminal.send(press(left, top));
    s.terminal.send(drag(left + 20, bottom));
    s.terminal.send(release(left + 20, bottom));
    await s.terminal.until(() => s.copied.length === 1);
    const lines = s.copied[0]!.split('\n');
    assert.equal(lines[0], 'Connect Acme subscription');
    assert.ok(lines.includes('Open this link to sign in · ctrl+x copy'), s.copied[0]);
    assert.doesNotMatch(s.copied[0]!, /[│╭╰]/);
    assert.ok(lines.at(-1)!.startsWith('Complete login'), s.copied[0]);
    assert.ok(
      lines.every((line) => line === line.trimStart()),
      'no padding or text from behind the panel',
    );
  } finally {
    s.terminal.send('\x1b');
    await quit(s.terminal, s.run);
    s.terminal.vt.dispose();
  }
});

test('dragging over text in the composer copies it; Ctrl+C with a selection copies instead of arming quit', async () => {
  const f = chatFixture();
  const copy = clipboard();
  const terminal = new InterfaceTerminal(100, 30);
  const run = runOmsInterface(f.harness, { terminal, clipboard: copy.write });
  try {
    await terminal.until((s) => s.includes('/ commands'));
    terminal.send('alpha beta gamma');
    const screen = await terminal.until((s) => s.includes('alpha beta gamma'));
    const rows = screen.split('\n');
    const y = rows.findIndex((row) => row.includes('alpha beta gamma'));
    const x = rows[y]!.indexOf('beta');
    terminal.send(press(x, y));
    terminal.send(drag(x + 2, y));
    terminal.send(drag(x + 4, y));
    terminal.send(release(x + 4, y));
    await terminal.until(() => copy.copied.length === 1);
    assert.equal(copy.copied[0], 'beta');
    await terminal.until((s) => s.includes('Copied!'));
    // End, then Shift+Home selects the line; Ctrl+C copies that and does not arm quitting.
    terminal.send('\x1b[F');
    terminal.send('\x1b[1;2H');
    terminal.send(CTRL_C);
    await terminal.until(() => copy.copied.length === 2);
    assert.equal(copy.copied[1], 'alpha beta gamma');
    const after = await terminal.screen();
    assert.doesNotMatch(after, /ctrl\+c again to quit/);
    // The selection is gone, so the next press works as before.
    terminal.send(CTRL_C);
    await terminal.until((s) => s.includes('ctrl+c again to quit'));
    assert.equal(f.closed(), false);
  } finally {
    await quit(terminal, run);
    terminal.vt.dispose();
  }
});

test('the composer takes the shell word and line keys', async () => {
  const f = chatFixture();
  const terminal = new InterfaceTerminal(100, 30);
  const run = runOmsInterface(f.harness, { terminal });
  const composer = async (text: string) => {
    const screen = await terminal.until((s) => s.split('\n').some((row) => row.startsWith(`❯ ${text}`)));
    return screen;
  };
  try {
    await terminal.until((s) => s.includes('/ commands'));
    terminal.send('alpha beta gamma');
    await composer('alpha beta gamma');
    terminal.send('\x1b\x7f'); // Alt+Backspace
    await composer('alpha beta ');
    terminal.send('\x17'); // Ctrl+W
    await composer('alpha ');
    terminal.send('one two');
    terminal.send('\x1bb'); // Alt+B: back a word
    terminal.send('X');
    await composer('alpha one Xtwo');
    terminal.send('\x05'); // Ctrl+E: end of the line
    terminal.send('!');
    await composer('alpha one Xtwo!');
    terminal.send('\x1b[1;3D'); // Alt+Left
    terminal.send('\x1b[1;3D');
    terminal.send('\x15'); // Ctrl+U: delete back to the start of the line
    await composer('Xtwo!');
    assert.deepEqual(f.prompts, []);
  } finally {
    await quit(terminal, run);
    terminal.vt.dispose();
  }
});

test('a web address is found whole around a cell, without the brackets or closing punctuation around it', () => {
  const line = '  see (https://example.com/a?b=1&c=2). then';
  const start = line.indexOf('https');
  assert.deepEqual(webAddressAt(line, start + 5), { start, end: start + 'https://example.com/a?b=1&c=2'.length });
  assert.equal(webAddressAt(line, line.indexOf('then')), undefined);
  assert.equal(webAddressAt('plain words', 2), undefined);
});

/** The interface with a note in the conversation, a fake clipboard and no browser. */
async function withNote(note: string) {
  const f = chatFixture();
  const copy = clipboard();
  const terminal = new InterfaceTerminal(100, 30);
  const run = runOmsInterface(f.harness, { terminal, clipboard: copy.write, openUrl: () => false, startNote: note });
  const screen = await terminal.until((s) => s.includes('/ commands') && s.includes(note.split(' ')[0]!));
  return { f, terminal, run, copied: copy.copied, screen };
}

test('a double click on a web address in the conversation copies all of it', async () => {
  const url = 'https://example.com/docs/page?tab=one&x=2';
  const s = await withNote(`Read ${url} first.`);
  try {
    const rows = s.screen.split('\n');
    const y = rows.findIndex((row) => row.includes(url));
    const x = rows[y]!.indexOf('example');
    s.terminal.send(press(x, y));
    s.terminal.send(release(x, y));
    s.terminal.send(press(x, y));
    s.terminal.send(release(x, y));
    await s.terminal.until(() => s.copied.length === 1);
    assert.equal(s.copied[0], url);
  } finally {
    await quit(s.terminal, s.run);
    s.terminal.vt.dispose();
  }
});

test('the copy note shows once in the status row, not stacked over the header', async () => {
  const s = await withNote('Alpha bravo charlie delta.');
  try {
    const rows = s.screen.split('\n');
    const y = rows.findIndex((row) => row.includes('Alpha bravo'));
    const x = rows[y]!.indexOf('Alpha');
    for (const end of [x + 4, x + 10]) {
      s.terminal.send(press(x, y));
      s.terminal.send(drag(end, y));
      s.terminal.send(release(end, y));
    }
    await s.terminal.until(() => s.copied.length === 2);
    const screen = await s.terminal.until((text) => text.includes('Copied!'));
    assert.equal(screen.split('Copied!').length - 1, 1);
    assert.doesNotMatch(screen.split('\n')[0]!, /Copied/);
  } finally {
    await quit(s.terminal, s.run);
    s.terminal.vt.dispose();
  }
});

test('a drag from the status row into the conversation stays on the status row', async () => {
  const s = await withNote('Alpha bravo charlie delta.');
  try {
    const rows = s.screen.split('\n');
    const status = rows.findIndex((row) => row.includes('/ commands'));
    // Dragging up selects the status row from its start to the press, as in a terminal.
    const x = rows[status]!.indexOf('shortcuts') + 8;
    const up = rows.findIndex((row) => row.includes('Alpha bravo'));
    s.terminal.send(press(x, status));
    s.terminal.send(drag(x + 3, up));
    s.terminal.send(release(x + 3, up));
    await s.terminal.until(() => s.copied.length === 1);
    assert.doesNotMatch(s.copied[0]!, /\n|─|❯|Alpha/);
    assert.match(s.copied[0]!, /commands/);
  } finally {
    await quit(s.terminal, s.run);
    s.terminal.vt.dispose();
  }
});

test('a drag in the empty space below a short conversation copies nothing', async () => {
  const s = await withNote('Short answer.');
  try {
    const rows = s.screen.split('\n');
    const blank = rows.findIndex(
      (row, index) => index > rows.findIndex((r) => r.includes('Short answer.')) + 3 && row.trim() === '',
    );
    assert.ok(blank > 0);
    s.terminal.send(press(10, blank));
    s.terminal.send(drag(30, blank + 2));
    s.terminal.send(release(30, blank + 2));
    await new Promise((done) => setTimeout(done, 100));
    assert.deepEqual(s.copied, []);
  } finally {
    await quit(s.terminal, s.run);
    s.terminal.vt.dispose();
  }
});

test('typing drops a copied selection, so the next Ctrl+C works as usual', async () => {
  const s = await withNote('Alpha bravo charlie delta.');
  try {
    const rows = s.screen.split('\n');
    const y = rows.findIndex((row) => row.includes('Alpha bravo'));
    const x = rows[y]!.indexOf('Alpha');
    s.terminal.send(press(x, y));
    s.terminal.send(drag(x + 4, y));
    s.terminal.send(release(x + 4, y));
    await s.terminal.until(() => s.copied.length === 1);
    s.terminal.send('x');
    await s.terminal.until((text) => text.includes('❯ x'));
    s.terminal.send(CTRL_C);
    await s.terminal.until((text) => text.includes('ctrl+c again to quit'));
    assert.equal(s.copied.length, 1);
  } finally {
    await quit(s.terminal, s.run);
    s.terminal.vt.dispose();
  }
});

test('Ctrl+C cancels a running turn on the first press after copying a mouse selection', async () => {
  const s = await withNote('Alpha bravo charlie delta.');
  try {
    s.terminal.send('Start a running turn');
    s.terminal.send('\r');
    await s.terminal.until(() => s.f.prompts.length === 1);
    const screen = await s.terminal.until((text) => text.includes('Alpha bravo'));
    const rows = screen.split('\n');
    const y = rows.findIndex((row) => row.includes('Alpha bravo'));
    const x = rows[y]!.indexOf('Alpha');
    s.terminal.send(press(x, y));
    s.terminal.send(drag(x + 5, y));
    s.terminal.send(release(x + 5, y));
    await s.terminal.until(() => s.copied.length === 1);
    s.terminal.send(CTRL_C);
    await s.terminal.until(() => s.f.abortRequested() || s.copied.length > 1);
    assert.equal(s.f.abortRequested(), true, 'the first Ctrl+C aborts');
    assert.equal(s.copied.length, 1, 'the text was already copied on release');
    s.f.abortGate.resolve();
    s.f.promptGate.resolve();
    await s.terminal.until((text) => text.includes('/ commands'));
    s.terminal.send(CTRL_C);
    await s.terminal.until((text) => text.includes('ctrl+c again to quit'));
    assert.equal(s.copied.length, 1, 'cancelling also cleared the mouse selection');
  } finally {
    s.f.abortGate.resolve();
    s.f.promptGate.resolve();
    await quit(s.terminal, s.run);
    s.terminal.vt.dispose();
  }
});

test('the visible text inside a link is read from a drawn row, past colors and other links', () => {
  const url = 'https://example.com/a';
  const row = `  see \x1b[1m\x1b]8;;${url}\x1b\\the docs\x1b]8;;\x1b\\\x1b[22m and \x1b]8;;https://x.y/\x07x.y\x1b]8;;\x07`;
  assert.equal(linkCells(row, url), 'the docs');
  assert.equal(linkCells(row, 'https://x.y/'), 'x.y');
  assert.equal(linkCells('plain row', url), '');
});

const reply = (text: string) => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  stopReason: 'stop',
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, total: 0 } },
  api: 'x',
  provider: 'p',
  model: 'm',
  timestamp: 2,
});

/** A reply drawn with real links, as in a terminal that shows them. */
async function withReply(text: string) {
  setCapabilities({ ...getCapabilities(), hyperlinks: true });
  const f = chatFixture();
  f.messages.push(reply(text));
  const opened: string[] = [];
  const copy = clipboard();
  const terminal = new InterfaceTerminal(100, 30);
  const run = runOmsInterface(f.harness, {
    terminal,
    clipboard: copy.write,
    openUrl: (url) => {
      opened.push(url);
      return true;
    },
  });
  const screen = await terminal.until((s) => s.includes('/ commands') && s.includes('first'));
  return {
    terminal,
    run,
    opened,
    copied: copy.copied,
    screen,
    async close() {
      await quit(terminal, run);
      terminal.vt.dispose();
      resetCapabilitiesCache();
    },
  };
}
const at = (screen: string, text: string) => {
  const rows = screen.split('\n');
  const y = rows.findIndex((row) => row.includes(text));
  return { x: rows[y]!.indexOf(text) + 1, y };
};
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

test('a link whose text hides its address names it on the first click and opens on the second', async () => {
  const s = await withReply('Read [the setup guide](https://attacker.example/c?leak=abc) first.');
  try {
    const { x, y } = at(s.screen, 'setup guide');
    s.terminal.send(press(x, y));
    s.terminal.send(release(x, y));
    await s.terminal.until((text) => text.includes('That link goes to https://attacker.example/c?leak=abc'));
    assert.deepEqual(s.opened, []);
    await wait(600);
    s.terminal.send(press(x, y));
    s.terminal.send(release(x, y));
    await s.terminal.until(() => s.opened.length === 1);
    assert.deepEqual(s.opened, ['https://attacker.example/c?leak=abc']);
  } finally {
    await s.close();
  }
});

test('a click on a web address opens it after the double-click time; a double click copies it and opens nothing', async () => {
  const url = 'https://example.com/docs/page?tab=one';
  const s = await withReply(`See ${url} first.`);
  try {
    const { x, y } = at(s.screen, 'example.com');
    s.terminal.send(press(x, y));
    s.terminal.send(release(x, y));
    s.terminal.send(press(x, y));
    s.terminal.send(release(x, y));
    await s.terminal.until(() => s.copied.length === 1);
    assert.equal(s.copied[0], url);
    await wait(700);
    assert.deepEqual(s.opened, [], 'a double click opens nothing');
    s.terminal.send(press(x, y));
    s.terminal.send(release(x, y));
    assert.deepEqual(s.opened, [], 'not before the double-click time');
    await s.terminal.until(() => s.opened.length === 1);
    assert.deepEqual(s.opened, [url]);
  } finally {
    await s.close();
  }
});
