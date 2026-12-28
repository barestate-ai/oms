import { catalogThinking, type ContenderModel, type Rates } from './contenders.ts';

/**
 * The Solana Bench cells, each a whole harness as shipped, run online on a subscription login:
 * `oms3-web` (OMS on GPT-6.1 Sol through the Codex subscription, or on Claude Opus through Claude Code), `codex-web` (Codex CLI)
 * and `claude-code-web` (Claude Code).
 */
export const HARNESSES = ['oms3', 'codex', 'claude-code'] as const;
export type Harness = (typeof HARNESSES)[number];

const free: Rates = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const sub = (
  provider: string,
  id: string,
  contextWindow: number,
  api: ContenderModel['api'] = 'openai-responses',
): ContenderModel => ({
  provider,
  id,
  name: id,
  api,
  ...catalogThinking(provider, id),
  contextWindow,
  maxTokens: 128_000,
  cost: free,
});

/** Models served on a subscription login, by harness. Cost is reported as "subscription", with token counts from the CLI or run record. */
export const SUBSCRIPTION_MODELS: Record<Harness, Record<string, ContenderModel>> = {
  // OMS signs in to the ChatGPT subscription through pi's `openai-codex` provider.
  oms3: {
    'gpt-sol': sub('openai-codex', 'gpt-6.1-sol', 272_000),
    'gpt-luna': sub('openai-codex', 'gpt-6-luna', 272_000),
    'gpt-astra': {
      ...sub('openai-codex', 'gpt-6.3-astra', 272_000),
      ...catalogThinking('openai-codex', 'gpt-6.2-astra'),
    },
    // OMS drives the installed Claude Code CLI as its model (provider `claude-code`; `opus`/`sonnet` are the 5.5 aliases,
    // `opus56`/`sonnet56` pin Claude Opus/Sonnet 5.6). Subscription serves the standard 200k window.
    'opus-sub': sub('claude-code', 'opus', 200_000, 'anthropic-messages'),
    'opus-56-sub': sub('claude-code', 'opus56', 200_000, 'anthropic-messages'),
    'sonnet-56-sub': sub('claude-code', 'sonnet56', 200_000, 'anthropic-messages'),
  },
  codex: {
    'gpt-sol': sub('openai', 'gpt-6.1-sol', 272_000),
    'gpt-luna': sub('openai', 'gpt-6-luna', 272_000),
    'gpt-astra': {
      ...sub('openai', 'gpt-6.3-astra', 272_000),
      ...catalogThinking('openai', 'gpt-6.2-astra'),
    },
  },
  'claude-code': {
    'opus-sub': sub('anthropic', 'claude-opus-5-5', 1_000_000, 'anthropic-messages'),
    'opus-56-sub': sub('anthropic', 'claude-opus-5-6', 1_000_000, 'anthropic-messages'),
    'sonnet-56-sub': sub('anthropic', 'claude-sonnet-5-6', 1_000_000, 'anthropic-messages'),
  },
};

export type OnlineLabel = 'web + Solana MCP';
/** Every published cell is online: its own web search and fetch plus the official Solana MCP. */
const ONLINE: Record<string, OnlineLabel> = {
  'codex-web:gpt-sol': 'web + Solana MCP',
  'codex-web:gpt-luna': 'web + Solana MCP',
  'codex-web:gpt-astra': 'web + Solana MCP',
  'oms3-web:gpt-sol': 'web + Solana MCP',
  'oms3-web:gpt-luna': 'web + Solana MCP',
  'oms3-web:gpt-astra': 'web + Solana MCP',
  'oms3-web:opus-sub': 'web + Solana MCP',
  'oms3-web:opus-56-sub': 'web + Solana MCP',
  'oms3-web:sonnet-56-sub': 'web + Solana MCP',
  'oms3-web:inkling-2-mini': 'web + Solana MCP',
  'claude-code-web:opus-sub': 'web + Solana MCP',
  'claude-code-web:opus-56-sub': 'web + Solana MCP',
  'claude-code-web:sonnet-56-sub': 'web + Solana MCP',
};

/** `oms3-web:gpt-sol` -> harness `oms3`, model key `gpt-sol`, online label. Anything else is not a cell. */
export function parseContender(id: string): { harness: Harness; modelKey: string; online: OnlineLabel } | null {
  const online = ONLINE[id];
  if (!online) return null;
  const at = id.indexOf(':');
  return { harness: id.slice(0, at).replace(/-web$/, '') as Harness, modelKey: id.slice(at + 1), online };
}
