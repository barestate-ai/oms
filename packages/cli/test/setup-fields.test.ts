import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import type { AuthInteraction } from '@earendil-works/pi-ai';
import { SetupPane } from '../src/tui/setup.ts';
import { getTheme } from '../src/tui/theme.ts';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
/** Rows as they read: no colour, links or pi's cursor markers. */
const plain = (rows: readonly string[]) => stripVTControlCharacters(rows.join('\n')).replace(/\x1b_[^\x07]*\x07/g, '');
const KEY = {
  enter: '\r',
  left: '\x1b[D',
  right: '\x1b[C',
  home: '\x1b[H',
  end: '\x1b[F',
  delete: '\x1b[3~',
  ctrlA: '\x01',
  ctrlC: '\x03',
  ctrlK: '\x0b',
  ctrlU: '\x15',
  ctrlW: '\x17',
  ctrlX: '\x18',
  ctrlY: '\x19',
};
const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;

/** A promise the test settles by hand, to hold a sign-in between events. */
function gate() {
  let open!: () => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<void>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  return { promise, open, fail };
}

/** /connect with one provider whose sign-in runs `login`; Enter starts it. Nothing opens or reaches the clipboard. */
function connect(
  login: (interaction: AuthInteraction) => Promise<void>,
  provider: { id: string; name: string } = { id: 'acme', name: 'Acme' },
) {
  const copied: string[] = [];
  const opened: string[] = [];
  const notices: string[] = [];
  let closed = false;
  let signal: AbortSignal | undefined;
  const pane = new SetupPane(
    {
      listProviders: () => [{ ...provider, configured: false, apiKey: false, oauth: true }],
      listModels: () => [],
      async selectModel() {},
      loginProvider: async (_provider, _method, interaction) => {
        signal = interaction.signal;
        await login(interaction);
      },
      async importEnvironment() {
        throw new Error('not used');
      },
    },
    {
      mode: 'connect',
      theme: () => getTheme('gruvbox')!,
      rows: () => 30,
      render() {},
      close() {
        closed = true;
      },
      notice: (message) => notices.push(message),
      selectTheme: () => false,
      copyAuthUrl: async (text) => {
        copied.push(text);
      },
      openUrl: (url) => {
        opened.push(url);
        return false;
      },
    },
  );
  const type = (...keys: string[]) => keys.forEach((key) => pane.handleInput(key));
  return {
    pane,
    copied,
    opened,
    notices,
    type,
    closed: () => closed,
    signal: () => signal,
    body: () => plain(pane.body.render(200)),
    field: () => plain(pane.input.render(200)).trimEnd(),
    async start() {
      pane.handleInput(KEY.enter);
      await flush();
    },
  };
}

test('IN4: the sign-in field moves its caret, deletes forward and no longer hides a replace-all on Ctrl+A', async () => {
  const answers: string[] = [];
  const f = connect(async (interaction) => {
    answers.push(await interaction.prompt({ type: 'text', message: 'Account' }));
  });
  await f.start();
  f.type('helo', KEY.left, 'l');
  assert.equal(f.field(), 'Text: hello');
  f.type(KEY.home, KEY.delete);
  assert.equal(f.field(), 'Text: ello');
  // Ctrl+A goes to the start of the line, as in pi's field; typing then inserts rather than replacing everything.
  f.type(KEY.ctrlA, 'j');
  assert.equal(f.field(), 'Text: jello');
  // Spaces at the ends are not part of the answer.
  f.type(KEY.end, '  ', KEY.enter);
  await flush();
  assert.deepEqual(answers, ['jello']);
  f.pane.dispose();
});

test("IN4: the prompt's placeholder shows in an empty field; a secret is masked once typed and never shown", async () => {
  const answers: string[] = [];
  const f = connect(async (interaction) => {
    answers.push(await interaction.prompt({ type: 'text', message: 'Account', placeholder: 'your team name' }));
    answers.push(await interaction.prompt({ type: 'secret', message: 'Key', placeholder: 'Starts with key_' }));
  });
  await f.start();
  assert.equal(f.field(), 'Text: e.g. your team name');
  f.type('team', KEY.enter);
  await flush();
  assert.equal(f.field(), 'Secret: e.g. Starts with key_');
  f.type('key_private-value');
  assert.equal(f.field(), 'Secret: ••••••••');
  assert.doesNotMatch(f.field() + f.body(), /private-value|Starts with/);
  f.type(KEY.enter);
  await flush();
  assert.deepEqual(answers, ['team', 'key_private-value']);
  f.pane.dispose();
});

test('IN4: an oversized paste is refused with a message, and the field keeps what it had', async () => {
  let answer = '';
  const f = connect(async (interaction) => {
    answer = await interaction.prompt({ type: 'secret', message: 'Key' });
  });
  await f.start();
  f.type('abc', paste('k'.repeat(16_382)));
  assert.match(f.body(), /That is too long for this field/);
  f.type(paste('k'.repeat(16_381)));
  assert.doesNotMatch(f.body(), /too long/, 'a change that fits clears the message');
  f.type(KEY.enter);
  await flush();
  assert.equal(answer, `abc${'k'.repeat(16_381)}`);
  f.pane.dispose();
});

test('a refused replacement paste keeps an existing masked key', async () => {
  const answers: string[] = [];
  const f = connect(async (interaction) => {
    answers.push(await interaction.prompt({ type: 'secret', message: 'Key' }));
  });
  try {
    await f.start();
    f.type('existing-key', KEY.ctrlA, paste('k'.repeat(16_385)));
    assert.match(f.body(), /That is too long for this field/);
    assert.equal(f.field(), 'Secret: ••••••••');
    f.type(KEY.enter);
    await flush();
    assert.deepEqual(answers, ['existing-key']);
  } finally {
    f.pane.dispose();
  }
});

test('IN4: Ctrl+U clears the whole field wherever the caret is; a secret needs a value but text may be empty', async () => {
  const answers: string[] = [];
  const f = connect(async (interaction) => {
    answers.push(await interaction.prompt({ type: 'secret', message: 'Key' }));
    answers.push(await interaction.prompt({ type: 'text', message: 'Press Enter to continue' }));
  });
  await f.start();
  f.type('abcdef', KEY.left, KEY.left, KEY.ctrlU);
  assert.equal(f.field(), 'Secret:');
  f.type(KEY.enter, '   ', KEY.enter);
  await flush();
  assert.deepEqual(answers, [], 'an empty or blank secret is not sent');
  f.type(KEY.ctrlU, 'z', KEY.enter);
  await flush();
  f.type(KEY.enter);
  await flush();
  assert.deepEqual(answers, ['z', '']);
  f.pane.dispose();
});

test("IN4: one prompt's kill ring does not reach the next prompt", async () => {
  const answers: string[] = [];
  const f = connect(async (interaction) => {
    answers.push(await interaction.prompt({ type: 'text', message: 'First' }));
    answers.push(await interaction.prompt({ type: 'text', message: 'Second' }));
  });
  await f.start();
  f.type('oldvalue', KEY.ctrlW, KEY.ctrlY, KEY.ctrlW, 'x', KEY.enter);
  await flush();
  f.type(KEY.ctrlY, KEY.enter);
  await flush();
  assert.deepEqual(answers, ['x', '']);
  f.pane.dispose();
});

test('IN5: the hint offers copy only when there is something to copy, and Ctrl+U clear in a field', async () => {
  const hold = gate();
  const f = connect(async (interaction) => {
    await interaction.prompt({ type: 'select', message: 'Choose login', options: [{ id: 'key', label: 'API key' }] });
    await interaction.prompt({ type: 'secret', message: 'Key' });
    interaction.notify({ type: 'auth_url', url: 'https://auth.example.com/authorize?state=x' });
    await interaction.prompt({ type: 'manual_code', message: 'Paste the code' });
    await hold.promise;
  });
  await f.start();
  assert.equal(f.pane.hint, '↑↓ choose · enter select · esc cancel');
  f.type(KEY.enter);
  await flush();
  assert.equal(f.pane.hint, 'enter submit · ctrl+u clear · pgup/pgdn scroll · esc cancel');
  f.type(KEY.ctrlX);
  await flush();
  assert.deepEqual(f.copied, [], 'nothing to copy');
  f.type('key', KEY.enter);
  await flush();
  assert.equal(f.pane.hint, 'enter submit · ctrl+x copy link · pgup/pgdn scroll · esc cancel');
  f.type('code', KEY.enter);
  await flush();
  assert.equal(f.pane.hint, 'ctrl+x copy link · pgup/pgdn scroll · esc cancel');
  hold.open();
  await flush();
  f.pane.dispose();
});

test('U6: while the sign-in runs with no prompt the field row says it is waiting, and stops once it has failed', async () => {
  const hold = gate();
  const f = connect(() => hold.promise);
  await f.start();
  assert.equal(f.field(), 'Waiting for the sign-in to finish…');
  assert.equal(f.pane.hint, 'pgup/pgdn scroll · esc cancel');
  f.type('ignored');
  assert.equal(f.field(), 'Waiting for the sign-in to finish…');
  hold.fail(new Error('denied'));
  await flush();
  assert.match(f.body(), /Setup incomplete/);
  assert.equal(f.field(), '');
  f.pane.dispose();
});

test('U5: a note link shows its address, Ctrl+X copies it, and nothing opens or claims to be a sign-in page', async () => {
  const hold = gate();
  const f = connect(async (interaction) => {
    interaction.notify({
      type: 'info',
      message: 'Install the Acme CLI first.',
      links: [
        { label: 'Install Acme CLI', url: 'https://acme.example.com/install' },
        { url: 'https://acme.example.com/docs' },
      ],
    });
    await hold.promise;
  });
  await f.start();
  assert.ok(f.body().includes('Install Acme CLI: https://acme.example.com/install'), f.body());
  assert.ok(f.body().includes('https://acme.example.com/docs'));
  assert.ok(f.pane.body.render(200).join('\n').includes('\x1b]8;;https://acme.example.com/install'), 'still a link');
  assert.doesNotMatch(f.body(), /Open this link to sign in|Opened in your browser/);
  assert.deepEqual(f.opened, []);
  assert.equal(f.pane.hint, 'ctrl+x copy link · pgup/pgdn scroll · esc cancel');
  f.type(KEY.ctrlX);
  await flush();
  assert.deepEqual(f.copied, ['https://acme.example.com/install']);
  assert.match(f.body(), /Link copied/);
  hold.open();
  await flush();
  f.pane.dispose();
});

test('U5: an unsafe note link is still refused and leaves nothing to copy', async () => {
  const hold = gate();
  let refused: unknown;
  const f = connect(async (interaction) => {
    try {
      interaction.notify({ type: 'info', message: 'See', links: [{ label: 'Run', url: 'javascript:alert(1)' }] });
    } catch (error) {
      refused = error;
    }
    await hold.promise;
  });
  await f.start();
  assert.match(String(refused), /Invalid provider information URL/);
  assert.doesNotMatch(f.pane.hint, /ctrl\+x/);
  assert.doesNotMatch(f.body(), /javascript/);
  hold.open();
  await flush();
  f.pane.dispose();
});

test('U11: the latest progress line shows under the code without erasing it, and goes when the sign-in ends', async () => {
  const hold = gate();
  const f = connect(async (interaction) => {
    interaction.notify({
      type: 'device_code',
      userCode: 'WXYZ-9876',
      verificationUri: 'https://acme.example.com/device',
    });
    interaction.notify({ type: 'progress', message: 'Waiting for approval' });
    interaction.notify({ type: 'progress', message: 'Still waiting · 2 minutes left' });
    await hold.promise;
  });
  await f.start();
  const body = f.body();
  assert.ok(body.includes('https://acme.example.com/device'));
  assert.ok(body.indexOf('WXYZ-9876') < body.indexOf('Still waiting · 2 minutes left'), body);
  assert.doesNotMatch(body, /Waiting for approval/);
  hold.open();
  await flush();
  assert.match(f.body(), /Choose a model/);
  assert.doesNotMatch(f.body(), /Still waiting|WXYZ-9876/);
  f.pane.dispose();
});

test('U13: the panel names the provider as the row that was picked, then by its cleaned display name, not its id', async () => {
  const hold = gate();
  const f = connect(() => hold.promise, { id: 'acme-cloud', name: 'Acme\x1b[31m\nCloud' });
  await f.start();
  assert.equal(f.pane.label, 'Acme Cloud subscription');
  assert.equal(f.body().split('\n')[0], 'Connect Acme Cloud subscription');
  assert.doesNotMatch(f.body(), /acme-cloud/);
  hold.open();
  await flush();
  assert.equal(f.pane.label, 'Acme Cloud');
  assert.deepEqual(f.notices, ['Connected to Acme Cloud · pick a model']);
  f.pane.dispose();
});

test('IN2: typing is true only while a text, secret or code field is open, and Ctrl+K edits that field', async () => {
  const hold = gate();
  let answer = '';
  const f = connect(async (interaction) => {
    await interaction.prompt({ type: 'select', message: 'Choose login', options: [{ id: 'key', label: 'API key' }] });
    answer = await interaction.prompt({ type: 'text', message: 'Account' });
    await hold.promise;
  });
  assert.equal(f.pane.typing, false, 'provider list');
  await f.start();
  assert.equal(f.pane.typing, false, 'select prompt');
  f.type(KEY.enter);
  await flush();
  assert.equal(f.pane.typing, true, 'text prompt');
  f.type('abcdef', KEY.home, KEY.right, KEY.right, KEY.ctrlK, KEY.enter);
  await flush();
  assert.equal(answer, 'ab');
  assert.equal(f.pane.typing, false, 'waiting with no prompt');
  hold.open();
  await flush();
  f.pane.dispose();
});

test('IN3: Ctrl+C closes the provider list and cancels a sign-in like Escape', async () => {
  const list = connect(async () => {});
  list.type(KEY.ctrlC);
  assert.equal(list.closed(), true);
  list.pane.dispose();

  const f = connect(async (interaction) => {
    await interaction.prompt({ type: 'secret', message: 'Key' });
  });
  await f.start();
  f.type('private-value', KEY.ctrlC);
  await flush();
  assert.equal(f.signal()?.aborted, true);
  assert.equal(f.closed(), true);
  assert.equal(f.pane.typing, false);
  assert.doesNotMatch(f.field() + f.body(), /private-value/);
  f.pane.dispose();
});

test('8: a paste into the provider filter loses terminal codes and the line break copied with it', () => {
  // Two providers, so the filter has something to leave out.
  const pane = new SetupPane(
    {
      listProviders: () => [
        { id: 'acme', name: 'Acme', configured: false, apiKey: true, oauth: false },
        { id: 'zenith', name: 'Zenith', configured: false, apiKey: true, oauth: false },
      ],
      listModels: () => [],
      async selectModel() {},
      async loginProvider() {},
      async importEnvironment() {
        throw new Error('not used');
      },
    },
    {
      mode: 'connect',
      theme: () => getTheme('gruvbox')!,
      rows: () => 30,
      render() {},
      close() {},
      notice() {},
      selectTheme: () => false,
    },
  );
  pane.handleInput(paste('\x1b[31mzenith\r\n'));
  const screen = plain([...pane.body.render(120), ...pane.input.render(120)]);
  assert.match(screen, /Zenith API key/);
  assert.doesNotMatch(screen, /Acme API key|No matches/);
  assert.match(screen, /Filter: zenith\s*$/);
  pane.dispose();
});

test('a masked key or code keeps its caret at the end: moving keys do nothing, Ctrl+A then a paste replaces it', async () => {
  const answers: string[] = [];
  const f = connect(async (interaction) => {
    answers.push(await interaction.prompt({ type: 'secret', message: 'Paste the key' }));
    answers.push(await interaction.prompt({ type: 'secret', message: 'Paste the key' }));
  });
  await f.start();
  f.type('sk-wrong', KEY.ctrlA, '\x1b[200~sk-right\x1b[201~', KEY.enter);
  await flush();
  f.type('abc', KEY.left, KEY.home, 'd', KEY.enter);
  await flush();
  assert.deepEqual(answers, ['sk-right', 'abcd']);
  f.pane.dispose();
});
