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

export function shellCommandCanSignOrSend(command: string): boolean {
  return CHAIN_CLI.test(command) || shellSegments(command).some(wrapsChainProgram);
}

export function shellCommandNeedsChainApproval(command: string): boolean {
  if (MAINNET_MARKER.test(command)) return true;
  if (!shellCommandCanSignOrSend(command)) return false;
  if (RPC_ENV.test(command) || SURFNET_OVERRIDE.test(command) || CONFIG_INDIRECTION.test(command)) return true;
  const segments = shellSegments(command).filter((segment) => shellCommandCanSignOrSend(segment));
  if (!segments.length) return true;
  for (const segment of segments) {
    const endpoints = endpointValues(segment);
    if (!endpoints.length) return true;
    if (endpoints.some((endpoint) => !safeLocalOrDevnetEndpoint(endpoint))) return true;
  }
  return false;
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
