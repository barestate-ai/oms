import { homedir } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';

const MAINNET_MARKER =
  /mainnet(?:-beta)?|api\.mainnet-beta\.solana\.com|mainnet\.helius-rpc\.com|(?:^|\s)-u\s*m(?:\s|$)|--(?:url|cluster)(?:\s+|=)(?:m|mainnet)(?:\s|$)|provider\.cluster(?:\s*=\s*|\s+)(?:m|mainnet)(?:\s|$)/i;

const CHAIN_CLI =
  /(?:^|[;&|\n"'`(])\s*(?:(?:\S*\/)?(?:env|sudo)(?:\s+-[^\s]+)*\s+)?(?:(?:[A-Za-z_][A-Za-z0-9_]*)=(?:\S+)\s+)*(?:\S*\/)?(solana|anchor|spl-token)(?:\s|$)/i;
const RPC_ENV =
  /(?:^|[\s;&|])(?:SOLANA_RPC_URL|ANCHOR_PROVIDER_URL|ANCHOR_PROVIDER_CLUSTER|RPC_URL)=|\$\{?(?:SOLANA_RPC_URL|ANCHOR_PROVIDER_URL|ANCHOR_PROVIDER_CLUSTER|RPC_URL)\}?/i;
const CONFIG_INDIRECTION = /(?:^|\s)(?:--config(?:\s+|=)|-c\s+)/i;
const SURFNET_OVERRIDE = /(?:^|[\s;&|])SURFNET_RPC_URL=/i;
const ENDPOINT_FLAGS = ['--url', '--cluster', '--provider.cluster'] as const;

function shellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: string | undefined;
  let escaped = false;
  for (const char of command) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === '\\' && quote !== "'") {
      current += char;
      escaped = true;
      continue;
    }
    if (quote) {
      current += char;
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") {
      current += char;
      quote = char;
      continue;
    }
    if (char === ';' || char === '&' || char === '|' || char === '\n') {
      if (current.trim()) segments.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current.trim()) segments.push(current);
  return segments;
}

function shellWords(command: string): string[] {
  return (command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((word) => word.replace(/^['"]|['"]$/g, ''));
}

function endpointValues(command: string): string[] {
  const words = shellWords(command);
  const values: string[] = [];
  for (let index = 0; index < words.length; index++) {
    const raw = words[index]!;
    const word = raw.toLowerCase();
    if (word === '-u') {
      values.push(words[index + 1] ?? '');
      continue;
    }
    if (word.startsWith('-u') && word.length > 2) {
      values.push(raw.slice(2));
      continue;
    }
    if ((ENDPOINT_FLAGS as readonly string[]).includes(word)) {
      values.push(words[index + 1] ?? '');
      continue;
    }
    for (const flag of ENDPOINT_FLAGS) {
      if (word.startsWith(`${flag}=`)) values.push(raw.slice(flag.length + 1));
    }
  }
  return values;
}

function safeLocalOrDevnetEndpoint(value: string): boolean {
  const raw = value.trim().replace(/^['"]|['"]$/g, '');
  if (raw === '$SURFNET_RPC_URL' || raw === '${SURFNET_RPC_URL}') return true;
  const endpoint = raw.toLowerCase();
  if (['l', 'localhost', 'localnet', 'd', 'devnet', 't', 'testnet'].includes(endpoint)) return true;
  try {
    const url = new URL(endpoint);
    if (
      url.hostname === 'localhost' ||
      url.hostname === '127.0.0.1' ||
      url.hostname === '::1' ||
      url.hostname === '[::1]'
    )
      return true;
    return [
      'api.devnet.solana.com',
      'api.testnet.solana.com',
      'devnet.helius-rpc.com',
      'testnet.helius-rpc.com',
    ].includes(url.hostname);
  } catch {
    return false;
  }
}

const CHAIN_PROGRAMS = new Set(['solana', 'anchor', 'spl-token', 'metaboss', 'sugar']);
/** Programs that run the next command. Anything after one of these within a few words may be the real program. */
const WRAPPERS = new Set([
  'env',
  'sudo',
  'doas',
  'command',
  'exec',
  'eval',
  'builtin',
  'time',
  'nohup',
  'nice',
  'timeout',
  'xargs',
  'stdbuf',
  'setsid',
  'npx',
  'bunx',
  'pnpx',
  'yarn',
  'sh',
  'bash',
  'zsh',
  'dash',
]);
/** `npm exec`, `pnpm dlx` and `bun x` run a package binary; `npm install anchor` does not. */
const PACKAGE_RUNNERS = new Set(['npm', 'pnpm', 'bun']);
const PACKAGE_RUN_VERBS = new Set(['exec', 'dlx', 'x', 'run']);
const YARN_NON_RUN_VERBS = new Set(['add', 'install', 'remove', 'upgrade', 'info', 'why', 'init', 'cache']);
const WRAPPER_WINDOW = 6;

function programName(word: string): string {
  return (
    word
      .replace(/^[('"`]+|[)'"`]+$/g, '')
      .split('/')
      .pop()
      ?.toLowerCase() ?? ''
  );
}

/** Whether a wrapper (npx, time, bash -c, sudo -u x, ...) or a computed command word reaches a chain program. */
function wrapsChainProgram(segment: string): boolean {
  const words = shellWords(segment);
  let index = 0;
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!)) index++;
  const first = words[index];
  if (first === undefined) return false;
  // A computed command word ($(which solana), `cmd`, $BIN) cannot be read, so any chain program in the segment counts.
  if (/^(?:\$|`|\()/.test(first))
    return /(?:^|[^a-z0-9_-])(?:solana|anchor|spl-token|metaboss|sugar)(?![a-z0-9_-])/i.test(segment);
  for (let at = index; at < words.length; at++) {
    const name = programName(words[at]!);
    const wrapper =
      (WRAPPERS.has(name) && !(name === 'yarn' && YARN_NON_RUN_VERBS.has(programName(words[at + 1] ?? '')))) ||
      (PACKAGE_RUNNERS.has(name) && PACKAGE_RUN_VERBS.has(programName(words[at + 1] ?? '')));
    if (!wrapper) continue;
    for (const word of words.slice(at + 1, at + 1 + WRAPPER_WINDOW))
      if (CHAIN_PROGRAMS.has(programName(word))) return true;
  }
  return CHAIN_PROGRAMS.has(programName(words[index]!));
}

/**
 * Chain CLI subcommands that only read: they never sign, send or spend, whatever cluster they point at. This is an
 * allowlist. A subcommand that is not on it, or that cannot be parsed, counts as signing, so a new or odd one asks.
 */
const READ_ONLY_SUBCOMMANDS: Record<string, readonly (readonly string[])[]> = {
  solana: [
    ['balance'],
    ['account'],
    ['config', 'get'],
    ['cluster-version'],
    ['block'],
    ['block-height'],
    ['block-time'],
    ['slot'],
    ['epoch'],
    ['epoch-info'],
    ['genesis-hash'],
    ['transaction-count'],
    ['transaction-history'],
    ['supply'],
    ['rent'],
    ['confirm'],
    ['address'],
    ['program', 'show'],
    ['program', 'dump'],
  ],
  'spl-token': [['accounts'], ['balance'], ['supply'], ['display'], ['address'], ['account-info']],
  anchor: [['build'], ['test'], ['idl', 'fetch'], ['keys', 'list']],
};
/** Global options before the subcommand. Any other option there makes the subcommand unreadable, which asks. */
const GLOBAL_OPTIONS: Record<string, { value: readonly string[]; flag: readonly string[] }> = {
  solana: {
    value: ['-u', '--url', '-k', '--keypair', '-C', '--config', '--commitment', '--output'],
    flag: ['-v', '--verbose', '--no-address-labels'],
  },
  'spl-token': {
    value: ['-u', '--url', '-C', '--config', '--fee-payer', '--owner', '--program-id', '--output'],
    flag: ['-v', '--verbose', '--program-2022'],
  },
  anchor: { value: ['--provider.cluster', '--provider.wallet'], flag: [] },
};
const SHORT_VALUE_OPTIONS = new Set(['-u', '-k', '-C']);
const INFO_OPTIONS = new Set(['-h', '--help', '-V', '--version']);
const LOOKUP_PROGRAMS = new Set(['which', 'type', 'whereis']);
const SHELL_PROGRAMS = new Set(['sh', 'bash', 'zsh', 'dash']);
const MAX_NESTING = 4;

/** One simple command: either not about a chain CLI, or a chain CLI (or lookup of one) that does or does not sign. */
interface ShellLeaf {
  text: string;
  chain: boolean;
  /** The program is proven to only read. Always false for a non-chain leaf. */
  readOnly: boolean;
  /** The chain subcommand that is not on the read-only list, for the prompt's reason. Unset when it could not be read. */
  command?: string;
  /** The subcommand is a known signing one, rather than merely unknown. */
  signs?: boolean;
}

const writeLeaf = (text: string, command?: string, signs?: boolean): ShellLeaf => ({
  text,
  chain: true,
  readOnly: false,
  ...(command ? { command } : {}),
  ...(signs ? { signs } : {}),
});

const SIGNING_VERB =
  /^(?:transfer|deploy|mint|burn|close|create|approve|revoke|wrap|unwrap|authorize|freeze|thaw|upgrade|migrate|publish|stake|delegate|withdraw|airdrop|init|initialize|set|write|sign|send|swap|vote|redeem|merge|split|deactivate|sync|gc|garbage)/;

/** The subcommand a chain CLI runs, after its global options. `undefined` when an option cannot be read. */
function chainSubcommand(program: string, args: string[]): { path: string[]; info: boolean } | undefined {
  const options = GLOBAL_OPTIONS[program] ?? { value: [], flag: [] };
  let info = false;
  for (let index = 0; index < args.length; index++) {
    const word = args[index]!;
    if (!word.startsWith('-')) {
      const next = args[index + 1];
      return {
        path: [word.toLowerCase(), ...(next !== undefined && !next.startsWith('-') ? [next.toLowerCase()] : [])],
        info,
      };
    }
    const name = word.split('=', 1)[0]!;
    if (options.value.includes(name)) {
      if (!word.includes('=')) index++;
    } else if (word.length > 2 && !word.startsWith('--') && SHORT_VALUE_OPTIONS.has(word.slice(0, 2))) {
      if (!options.value.includes(word.slice(0, 2))) return undefined;
    } else if (options.flag.includes(word)) {
      // A switch with no value.
    } else if (INFO_OPTIONS.has(word)) {
      info = true;
    } else return undefined;
  }
  return { path: [], info };
}

function chainLeaf(program: string, args: string[], text: string): ShellLeaf {
  const parsed = chainSubcommand(program, args);
  if (!parsed) return writeLeaf(text);
  if (!parsed.path.length) return parsed.info ? { text, chain: true, readOnly: true } : writeLeaf(text, program);
  const known = (READ_ONLY_SUBCOMMANDS[program] ?? []).some(
    (entry) => entry.length <= parsed.path.length && entry.every((word, at) => parsed.path[at] === word),
  );
  // `anchor test --skip-local-validator` runs against whatever cluster the config names, so it can send.
  const againstConfiguredCluster =
    program === 'anchor' && parsed.path[0] === 'test' && args.includes('--skip-local-validator');
  if (known && !againstConfiguredCluster) return { text, chain: true, readOnly: true };
  return writeLeaf(
    text,
    `${program} ${parsed.path.slice(0, 2).join(' ')}`,
    parsed.path.some((word) => SIGNING_VERB.test(word)),
  );
}

/** Splits `$(...)` and backtick substitutions out of a segment. `undefined` when they cannot be read. */
function substitutions(segment: string): { outer: string; inner: string[] } | undefined {
  if (/[<>]\(/.test(segment)) return undefined;
  const inner: string[] = [];
  let outer = '';
  for (let at = 0; at < segment.length; at++) {
    const char = segment[at]!;
    if (char === '`') {
      const close = segment.indexOf('`', at + 1);
      if (close < 0) return undefined;
      inner.push(segment.slice(at + 1, close));
      outer += 'x';
      at = close;
    } else if (char === '$' && segment[at + 1] === '(') {
      let depth = 1;
      let close = at + 2;
      for (; close < segment.length && depth; close++) {
        if (segment[close] === '(') depth++;
        else if (segment[close] === ')') depth--;
      }
      if (depth) return undefined;
      inner.push(segment.slice(at + 2, close - 1));
      outer += 'x';
      at = close - 1;
    } else outer += char;
  }
  return { outer, inner };
}

/** What the words of one segment run, following wrappers, `sh -c`, `eval` and lookups. `undefined` when it cannot be told. */
function classifyWords(words: string[], text: string, depth: number): ShellLeaf[] | undefined {
  let index = 0;
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!)) index++;
  let limit = index + 1;
  for (; index < Math.min(words.length, limit); index++) {
    const name = programName(words[index]!);
    if (CHAIN_PROGRAMS.has(name)) return [chainLeaf(name, words.slice(index + 1), text)];
    if (LOOKUP_PROGRAMS.has(name) || (name === 'command' && /^-[vV]$/.test(words[index + 1] ?? '')))
      return [{ text, chain: true, readOnly: true }];
    if (name === 'eval') return shellLeaves(words.slice(index + 1).join(' '), depth + 1);
    if (SHELL_PROGRAMS.has(name)) {
      const flag = words.findIndex((word, at) => at > index && /^-[A-Za-z]*c[A-Za-z]*$/.test(word));
      if (flag >= 0 && words[flag + 1] !== undefined) return shellLeaves(words[flag + 1]!, depth + 1);
    }
    const wrapper =
      (WRAPPERS.has(name) && !(name === 'yarn' && YARN_NON_RUN_VERBS.has(programName(words[index + 1] ?? '')))) ||
      (PACKAGE_RUNNERS.has(name) && PACKAGE_RUN_VERBS.has(programName(words[index + 1] ?? '')));
    if (wrapper) limit = index + 1 + WRAPPER_WINDOW;
  }
  return undefined;
}

function segmentLeaves(segment: string, depth: number): ShellLeaf[] {
  const involved = CHAIN_CLI.test(segment) || wrapsChainProgram(segment);
  const first = shellWords(segment).find((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
  // A computed command word ($(which solana), $BIN) cannot be read, so any chain program in the segment counts.
  if (involved && first !== undefined && /^(?:\$|`|\()/.test(first)) return [writeLeaf(segment)];
  const split = substitutions(segment);
  if (!split) return involved ? [writeLeaf(segment)] : [{ text: segment, chain: false, readOnly: false }];
  const nested = split.inner.flatMap((inner) => shellLeaves(inner, depth + 1));
  const outerInvolved = CHAIN_CLI.test(split.outer) || wrapsChainProgram(split.outer);
  if (!outerInvolved) return [...nested, { text: segment, chain: false, readOnly: false }];
  const leaves = classifyWords(shellWords(split.outer), segment, depth) ?? [writeLeaf(segment)];
  return [...nested, ...leaves];
}

function shellLeaves(command: string, depth = 0): ShellLeaf[] {
  if (depth > MAX_NESTING) return [writeLeaf(command)];
  return shellSegments(command).flatMap((segment) => segmentLeaves(segment, depth));
}

/** Whether the command can sign, send or spend: it runs a chain CLI that is not a known read-only subcommand. */
export function shellCommandCanSignOrSend(command: string): boolean {
  return shellLeaves(command).some((leaf) => leaf.chain && !leaf.readOnly);
}

function endpointLabel(value: string): string {
  const raw = value.trim().replace(/^['"]|['"]$/g, '');
  try {
    // Keep the host and drop the path and query, where API keys live.
    const url = new URL(raw);
    return url.origin === 'null' ? raw : url.origin;
  } catch {
    return raw;
  }
}

/** Why a command needs approval, or `undefined` when it does not: nothing in it signs or sends, or the cluster is provably local or devnet. */
export function shellChainApproval(command: string): { reason: string } | undefined {
  const leaves = shellLeaves(command);
  for (const leaf of leaves) {
    if (leaf.chain) continue;
    const match = MAINNET_MARKER.exec(leaf.text);
    if (match) return { reason: `touches Solana mainnet (${match[0].trim()})` };
  }
  const writes = leaves.filter((leaf) => leaf.chain && !leaf.readOnly);
  if (!writes.length) return undefined;
  const action = (leaf: ShellLeaf) =>
    leaf.signs
      ? 'signs or sends a transaction'
      : leaf.command
        ? `runs "${leaf.command}", which is not a known read-only subcommand, so it may sign or send a transaction`
        : 'runs a chain command that cannot be read, so it may sign or send a transaction';
  const environment = RPC_ENV.test(command) || SURFNET_OVERRIDE.test(command);
  for (const leaf of writes) {
    const endpoints = endpointValues(leaf.text);
    const marker = MAINNET_MARKER.test(leaf.text);
    if (marker) {
      const where = endpoints[0] ? endpointLabel(endpoints[0]) : 'mainnet';
      return { reason: `${action(leaf)} on Solana mainnet: ${where}` };
    }
    if (environment || CONFIG_INDIRECTION.test(command)) {
      const where = environment ? 'the RPC URL set in the environment' : 'the cluster set in a config file';
      return { reason: `${action(leaf)} on a possibly-mainnet cluster: ${where}` };
    }
    const unsafe = endpoints.find((endpoint) => !safeLocalOrDevnetEndpoint(endpoint));
    if (unsafe !== undefined)
      return {
        reason: `${action(leaf)} on a possibly-mainnet cluster: ${endpointLabel(unsafe) || 'an empty endpoint'}`,
      };
    if (!endpoints.length)
      return {
        reason: `${action(leaf)} on a possibly-mainnet cluster: none given, so the CLI's configured cluster is used`,
      };
  }
  return undefined;
}

export function shellCommandNeedsChainApproval(command: string): boolean {
  return shellChainApproval(command) !== undefined;
}

export type HostApprovalPolicy = 'deny' | 'allow';
export interface HostApprovalRequest {
  command: string;
  reasons: string[];
  /** The helper asking, when it is not the main chat. */
  requester?: string;
}
/** `'session'` allows this exact command for the rest of the session. */
export type HostApprovalAnswer = boolean | 'session';
export type HostApproval = (request: HostApprovalRequest, signal?: AbortSignal) => Promise<HostApprovalAnswer>;

/** How much a chat trusts its commands. The sandbox is the protection where there is one, and YOLO is the user's opt-out. */
export interface HostTrust {
  yolo: boolean;
  /** Commands allowed for the rest of this session. */
  readonly allowed: Set<string>;
}

/** These are disclosures, not a shell security boundary. Host execution is unsandboxed. */
export function hostCommandRisks(command: string, root: string, home = homedir()): string[] {
  const reasons = new Set<string>();
  const expanded = command.replace(/\$\{HOME\}|\$HOME|~(?=\/)/g, home);
  if (/(?:^|[\s;&|])sudo(?:\s|$)/.test(command)) reasons.add('sudo');
  if (/(?:\.ssh|\.aws|\.config\/solana|keychains?|wallet[^\s;|]*|id_rsa|id_ed25519)/i.test(expanded))
    reasons.add('credential or wallet files');
  if (/\b(?:curl|wget)\b[^\n]*\|\s*(?:\/\S*\/)?(?:ba|z|da)?sh\b/.test(command)) reasons.add('download piped to shell');
  const outside = (name: string) => {
    const rel = relative(root, resolve(root, name));
    return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  };
  for (const match of expanded.matchAll(/(?:^|[\s'"=<>])((?:\/|\.\.\/)[^\s'";&|<>]*)/g)) {
    if (outside(match[1]!)) reasons.add('path outside project folder');
  }
  if (/\brm\s+[^\n;]*-[a-zA-Z]*r[a-zA-Z]*f|\brm\s+[^\n;]*-[a-zA-Z]*f[a-zA-Z]*r|\brm\s+[^\n;]*--recursive/.test(command))
    reasons.add('recursive removal');
  if (/(?:>|\b(?:tee|cp|mv|install|mkdir|touch)\b)/.test(command) && reasons.has('path outside project folder'))
    reasons.add('write outside project folder');
  // Shell syntax and arbitrary programs can conceal reads/writes. Approval is
  // required for all model shell invocations, even when no pattern is visible.
  if (!reasons.size) reasons.add('unsandboxed command can access host files and network');
  return [...reasons];
}

export async function approveHostCommand(
  command: string,
  root: string,
  options: {
    policy?: HostApprovalPolicy;
    approve?: HostApproval;
    signal?: AbortSignal;
    allowed?: Set<string>;
    requester?: string;
  },
): Promise<void> {
  options.signal?.throwIfAborted();
  const chainApprovalEveryTime = shellCommandCanSignOrSend(command);
  if (!chainApprovalEveryTime && options.allowed?.has(command)) return;
  const request = {
    command,
    reasons: hostCommandRisks(command, root),
    ...(options.requester ? { requester: options.requester } : {}),
  };
  const answer = options.approve ? await options.approve(request, options.signal) : options.policy === 'allow';
  options.signal?.throwIfAborted();
  if (!answer) throw new Error(`Host command denied: ${request.reasons.join(', ')}`);
  if (answer === 'session' && !chainApprovalEveryTime) options.allowed?.add(command);
}

/**
 * Asks one question at a time, in arrival order. The terminal can show a single prompt, and a second request that arrives
 * while one is open is refused there, so helpers asking together would otherwise deny each other.
 */
export function serialized(approve: HostApproval): HostApproval {
  let tail: Promise<unknown> = Promise.resolve();
  return (request, signal) => {
    const turn = tail.then(() => {
      signal?.throwIfAborted();
      return approve(request, signal);
    });
    tail = turn.catch(() => {});
    if (!signal) return turn;
    // A request cancelled while it waits its turn stops waiting at once; its turn is skipped when it comes.
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason ?? new Error('Cancelled'));
      if (signal.aborted) return abort();
      signal.addEventListener('abort', abort, { once: true });
      turn.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
  };
}
