import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { AuthInteraction } from '@earendil-works/pi-ai';
import { browserReachable, openInBrowser } from '../src/tui/open-url.ts';
import { Panel } from '../src/tui/panel.ts';
import { SetupPane } from '../src/tui/setup.ts';
import { getTheme } from '../src/tui/theme.ts';
import { glyphsFor } from '../src/tui/glyphs.ts';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A spawn that records each launcher and lets the test end it. */
function fakeSpawn() {
  const calls: Array<{ command: string; args: string[]; child: EventEmitter & { unref(): void } }> = [];
  const spawn = (command: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), { unref() {} });
    calls.push({ command, args, child });
    return child;
  };
  return { calls, spawn };
}

test('a browser is in front of the person locally, on WSL and with a Linux display, but not over SSH', () => {
  assert.equal(browserReachable({}, 'darwin'), true);
  assert.equal(browserReachable({}, 'win32'), true);
  assert.equal(browserReachable({ DISPLAY: ':0' }, 'linux'), true);
  assert.equal(browserReachable({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux'), true);
  assert.equal(browserReachable({ WSL_DISTRO_NAME: 'Ubuntu' }, 'linux'), true);
  assert.equal(browserReachable({}, 'linux'), false);
  assert.equal(browserReachable({ SSH_CONNECTION: '10.0.0.1 22 10.0.0.2 5000' }, 'darwin'), false);
  assert.equal(browserReachable({ SSH_TTY: '/dev/ttys001', DISPLAY: ':0' }, 'linux'), false);
});

test('only plain http and https addresses are opened, each as one argument and never through a shell', () => {
  const { calls, spawn } = fakeSpawn();
  const open = (url: string, env: NodeJS.ProcessEnv = {}) => openInBrowser(url, { env, platform: 'darwin', spawn });
  for (const refused of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://user:secret@example.com/',
    'https://example.com/a b',
    'not a url',
  ])
    assert.equal(open(refused), false, refused);
  assert.equal(open('https://example.com/x', { SSH_CLIENT: '1 2 3' }), false);
  assert.equal(calls.length, 0);
  const url = 'https://example.com/authorize?a=1&b=$(id)|c;d`e`';
  assert.equal(open(url), true);
  assert.deepEqual(
    calls.map((call) => [call.command, call.args]),
    [['open', [url]]],
  );
});

test('each platform has its own launcher; on WSL a missing wslview falls back to the Windows one', () => {
  const url = 'https://example.com/';
  const linux = fakeSpawn();
  openInBrowser(url, { env: { DISPLAY: ':0' }, platform: 'linux', spawn: linux.spawn });
  assert.deepEqual(linux.calls[0]!.command, 'xdg-open');
  const windows = fakeSpawn();
  openInBrowser(url, { env: {}, platform: 'win32', spawn: windows.spawn });
  assert.deepEqual(
    [windows.calls[0]!.command, windows.calls[0]!.args],
    ['rundll32', ['url.dll,FileProtocolHandler', url]],
  );
  const wsl = fakeSpawn();
  let failed = 0;
  openInBrowser(url, {
    env: { WSL_DISTRO_NAME: 'Ubuntu' },
    platform: 'linux',
    spawn: wsl.spawn,
    failed: () => failed++,
  });
  assert.equal(wsl.calls[0]!.command, 'wslview');
  wsl.calls[0]!.child.emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' }));
  assert.equal(wsl.calls[1]!.command, 'rundll32.exe');
  assert.equal(failed, 0);
  wsl.calls[1]!.child.emit('exit', 1);
  assert.equal(failed, 1, 'every launcher failed');
  wsl.calls[1]!.child.emit('error', new Error('late'));
  assert.equal(failed, 1, 'a launcher fails once');
});

/** A connect screen whose one provider signs in with `login`. */
function connect(
  login: (interaction: AuthInteraction) => Promise<void>,
  openUrl?: (url: string, failed: () => void) => boolean,
) {
  const copied: string[] = [];
  let rendered = 0;
  const pane = new SetupPane(
    {
      listProviders: () => [{ id: 'acme', name: 'Acme', configured: false, apiKey: false, oauth: true }],
      listModels: () => [],
      async selectModel() {},
      loginProvider: async (_provider, _method, interaction) => login(interaction),
      async importEnvironment() {
        throw new Error('not used');
      },
    },
    {
      mode: 'connect',
      theme: () => getTheme('gruvbox')!,
      rows: () => 30,
      render: () => rendered++,
      close() {},
      notice() {},
      selectTheme: () => false,
      copyAuthUrl: async (text) => {
        copied.push(text);
      },
      ...(openUrl ? { openUrl } : {}),
    },
  );
  const screen = () => [...pane.body.render(200), ...pane.input.render(200)].join('\n');
  return { pane, copied, screen, rendered: () => rendered };
}

test('a provider sign-in link opens in the browser once, and the screen says so', async () => {
  const url = 'https://auth.example.com/authorize?state=one';
  const opened: string[] = [];
  const f = connect(
    async (interaction) => {
      interaction.notify({
        type: 'auth_url',
        url,
        instructions: 'A browser window should open. Complete login to finish.',
      });
      interaction.notify({
        type: 'auth_url',
        url,
        instructions: 'A browser window should open. Complete login to finish.',
      });
      await interaction.prompt({ type: 'manual_code', message: 'Paste the code' });
    },
    (link) => {
      opened.push(link);
      return true;
    },
  );
  f.pane.handleInput('\r');
  await flush();
  assert.deepEqual(opened, [url]);
  assert.match(f.screen(), /Opened in your browser/);
  assert.match(f.screen(), /A browser window should open/);
  assert.match(f.pane.hint, /ctrl\+x copy link/);
  f.pane.handleInput('\x18');
  await flush();
  assert.deepEqual(f.copied, [url]);
  f.pane.dispose();
  await flush();
});

test('where no browser can open, the link stays to open by hand and the promise of a browser window is dropped', async () => {
  const url = 'https://auth.example.com/authorize?state=two';
  const f = connect(
    async (interaction) => {
      interaction.notify({
        type: 'auth_url',
        url,
        instructions: 'A browser window should open. Complete login to finish.',
      });
      await interaction.prompt({ type: 'manual_code', message: 'Paste the code' });
    },
    () => false,
  );
  f.pane.handleInput('\r');
  await flush();
  assert.match(f.screen(), /Open this link to sign in · ctrl\+x copy/);
  assert.doesNotMatch(f.screen(), /browser window should open/);
  assert.ok(f.screen().includes(url));
  f.pane.dispose();
  await flush();
});

test('a browser that fails to start turns the screen back to the link and says what to do', async () => {
  let fail: (() => void) | undefined;
  const f = connect(
    async (interaction) => {
      interaction.notify({ type: 'auth_url', url: 'https://auth.example.com/a' });
      await interaction.prompt({ type: 'manual_code', message: 'Paste the code' });
    },
    (_url, failed) => {
      fail = failed;
      return true;
    },
  );
  f.pane.handleInput('\r');
  await flush();
  assert.match(f.screen(), /Opened in your browser/);
  fail!();
  assert.match(f.screen(), /Couldn't open a browser · open the link yourself/);
  assert.match(f.screen(), /Open this link to sign in/);
  f.pane.dispose();
  await flush();
});

test('a device code sign-in opens the verification page and Ctrl+X copies the code', async () => {
  const opened: string[] = [];
  const f = connect(
    async (interaction) => {
      interaction.notify({ type: 'device_code', userCode: 'ABCD-1234', verificationUri: 'https://example.com/device' });
      await interaction.prompt({ type: 'manual_code', message: 'Wait for approval' });
    },
    (url) => {
      opened.push(url);
      return true;
    },
  );
  f.pane.handleInput('\r');
  await flush();
  assert.deepEqual(opened, ['https://example.com/device']);
  assert.match(f.pane.hint, /ctrl\+x copy code/);
  f.pane.handleInput('\x18');
  await flush();
  assert.deepEqual(f.copied, ['ABCD-1234']);
  assert.match(f.screen(), /Code copied/);
  f.pane.dispose();
  await flush();
});

test('a pasted key or code loses the line break and spaces copied with it', async () => {
  let answer: string | undefined;
  const f = connect(async (interaction) => {
    answer = await interaction.prompt({ type: 'secret', message: 'Paste the key' });
  });
  f.pane.handleInput('\r');
  await flush();
  f.pane.handleInput('\x1b[200~  sk-synthetic-key\r\n\x1b[201~');
  f.pane.handleInput('\r');
  await flush();
  assert.equal(answer, 'sk-synthetic-key');
  f.pane.dispose();
  await flush();
});

test("a panel's border and padding let a text selection through instead of swallowing it", () => {
  const events: string[] = [];
  const panel = new Panel({
    theme: () => getTheme('gruvbox')!,
    glyphs: glyphsFor(),
    title: () => 'Title',
    hint: () => '',
    body: {
      invalidate() {},
      render: () => ['body'],
      handleMouse: (event) => {
        events.push(`${event.type}@${event.x},${event.y}`);
        return undefined;
      },
    },
    maxRows: () => 10,
  });
  const at = (type: 'press' | 'drag' | 'release', x: number, y: number) =>
    panel.handleMouse({
      type,
      button: 'left',
      x,
      y,
      screenX: x,
      screenY: y,
      width: 40,
      height: 10,
      shift: false,
      alt: false,
      ctrl: false,
    });
  assert.equal(at('press', 1, 2), undefined, 'padding');
  assert.equal(at('drag', 0, 0), undefined, 'border');
  assert.equal(at('release', 39, 5), undefined, 'right padding');
  assert.deepEqual(events, []);
  at('press', 3, 2);
  assert.deepEqual(events, ['press@0,0']);
});

test('inside tmux, a session attached over SSH counts as SSH even when the pane has no SSH variables', () => {
  assert.equal(
    browserReachable({ TMUX: '/tmp/tmux-1/default,1,0' }, 'darwin', () => true),
    false,
  );
  assert.equal(
    browserReachable({ TMUX: '/tmp/tmux-1/default,1,0' }, 'darwin', () => false),
    true,
  );
  assert.equal(
    browserReachable({}, 'darwin', () => true),
    true,
    'the check runs only inside tmux',
  );
});

test('the wheel over a panel border scrolls nothing behind the panel', () => {
  const panel = new Panel({
    theme: () => getTheme('gruvbox')!,
    glyphs: glyphsFor(),
    title: () => 'Title',
    hint: () => '',
    body: { invalidate() {}, render: () => ['body'], handleMouse: () => undefined },
    maxRows: () => 10,
  });
  const result = panel.handleMouse({
    type: 'wheel',
    button: 'none',
    x: 0,
    y: 3,
    screenX: 0,
    screenY: 3,
    width: 40,
    height: 10,
    shift: false,
    alt: false,
    ctrl: false,
    wheelDelta: 1,
  });
  assert.deepEqual(result, { handled: true, focus: false });
});
