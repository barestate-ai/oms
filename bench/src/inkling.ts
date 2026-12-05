import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { ContenderModel } from './contenders.ts';

export const INKLING_PROVIDER = 'tinker-inkling';
export const INKLING_MODEL_ID = 'thinkingmachines/Inkling-2-Mini:peft:65536:free';
export const TINKER_BASE_URL = 'https://tinker.thinkingmachines.dev/services/tinker-prod/oai/api/v1';
export const INKLING_CELL = 'oms3-web:inkling-2-mini';

/** A 24 GB L4/A10 can serve the 20 GB checkpoint only with a reduced, FP8-KV context. */
export const INKLING_MODEL: ContenderModel = {
  provider: INKLING_PROVIDER,
  id: INKLING_MODEL_ID,
  name: 'Inkling 2 Mini (Tinker free tier)',
  api: 'openai-completions',
  reasoning: true,
  compat: {
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsReasoningEffort: false,
    maxTokensField: 'max_tokens',
    supportsLongCacheRetention: false,
  },
  contextWindow: 65_536,
  maxTokens: 32_768,
  // Tinkering free-tier usage is rate limited rather than token billed; these minimal positive rates only keep OMS accounting well-formed.
  cost: { input: 0.001, output: 0.001, cacheRead: 0.0001, cacheWrite: 0.001 },
};

export function inklingEndpoint(env: NodeJS.ProcessEnv = process.env): { baseUrl: string; apiKey: string } {
  const raw = env.INKLING_BASE_URL?.trim() || TINKER_BASE_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('INKLING_BASE_URL must be a valid URL');
  }
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
    throw new Error('INKLING_BASE_URL must use https, except on loopback');
  const apiKey = env.INKLING_API_KEY?.trim() || env.TINKER_API_KEY?.trim();
  if (!apiKey) throw new Error('TINKER_API_KEY is required (or INKLING_API_KEY for a self-hosted endpoint)');
  const path = url.pathname.replace(/\/+$/, '');
  if (!path.endsWith('/v1')) url.pathname = `${path}/v1`;
  url.hash = '';
  url.search = '';
  return { baseUrl: url.href.replace(/\/$/, ''), apiKey };
}

export function registerInklingProvider(runtime: ModelRuntime, env: NodeJS.ProcessEnv = process.env): void {
  const endpoint = inklingEndpoint(env);
  runtime.registerProvider(INKLING_PROVIDER, {
    name: INKLING_MODEL.name,
    baseUrl: endpoint.baseUrl,
    apiKey: endpoint.apiKey,
    authHeader: true,
    api: 'openai-completions',
    models: [
      {
        type: 'chat',
        id: INKLING_MODEL.id,
        name: INKLING_MODEL.name,
        api: INKLING_MODEL.api,
        reasoning: INKLING_MODEL.reasoning,
        ...(INKLING_MODEL.thinkingLevelMap ? { thinkingLevelMap: INKLING_MODEL.thinkingLevelMap } : {}),
        ...(INKLING_MODEL.compat ? { compat: INKLING_MODEL.compat } : {}),
        input: ['text'],
        cost: INKLING_MODEL.cost,
        contextWindow: INKLING_MODEL.contextWindow,
        maxTokens: INKLING_MODEL.maxTokens,
      },
    ],
  });
}

export const isInklingModel = (model: { provider: string }) => model.provider === INKLING_PROVIDER;
