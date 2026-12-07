import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { TINKER_INKLING_FREE_ROUTE } from '@oms/core/usage';
import type { ContenderModel } from './contenders.ts';

export const { provider: INKLING_PROVIDER, id: INKLING_MODEL_ID, baseUrl: TINKER_BASE_URL } = TINKER_INKLING_FREE_ROUTE;
export const INKLING_CELL = 'oms3-web:inkling-2-mini';

export const INKLING_MODEL: ContenderModel = {
  provider: INKLING_PROVIDER,
  id: INKLING_MODEL_ID,
  name: 'Inkling 2 Mini (Tinker free tier)',
  api: TINKER_INKLING_FREE_ROUTE.api,
  reasoning: true,
  compat: {
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsReasoningEffort: false,
    maxTokensField: 'max_completion_tokens',
    supportsLongCacheRetention: false,
  },
  contextWindow: 65_536,
  maxTokens: 32_768,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

export function inklingEndpoint(env: NodeJS.ProcessEnv = process.env): { baseUrl: string; apiKey: string } {
  const override = env.INKLING_BASE_URL?.trim();
  let url: URL;
  try {
    url = new URL(override || TINKER_BASE_URL);
  } catch {
    throw new Error('INKLING_BASE_URL must be a valid URL');
  }
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(url.hostname.replace(/^\[|\]$/g, ''));
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
    throw new Error('INKLING_BASE_URL must use https, except on loopback');
  if (url.username || url.password) throw new Error('INKLING_BASE_URL must not contain userinfo');
  const keyVariable = override ? 'INKLING_API_KEY' : 'TINKER_API_KEY';
  const apiKey = env[keyVariable]?.trim();
  if (!apiKey) throw new Error(`${keyVariable} is required`);
  const path = url.pathname.replace(/\/+$/, '');
  if (!path.endsWith('/v1')) url.pathname = `${path}/v1`;
  url.hash = '';
  url.search = '';
  return { baseUrl: url.href.replace(/\/$/, ''), apiKey };
}

export function registerInklingProvider(runtime: ModelRuntime, env: NodeJS.ProcessEnv = process.env): void {
  const endpoint = inklingEndpoint(env);
  const official = endpoint.baseUrl === TINKER_BASE_URL;
  runtime.registerProvider(INKLING_PROVIDER, {
    name: INKLING_MODEL.name,
    baseUrl: endpoint.baseUrl,
    apiKey: endpoint.apiKey,
    authHeader: true,
    api: INKLING_MODEL.api,
    models: [
      {
        type: 'chat',
        id: INKLING_MODEL.id,
        name: INKLING_MODEL.name,
        api: INKLING_MODEL.api,
        reasoning: INKLING_MODEL.reasoning,
        ...(INKLING_MODEL.thinkingLevelMap ? { thinkingLevelMap: INKLING_MODEL.thinkingLevelMap } : {}),
        compat: official ? INKLING_MODEL.compat : { ...INKLING_MODEL.compat, maxTokensField: 'max_tokens' },
        input: ['text'],
        cost: official ? INKLING_MODEL.cost : { input: 0.001, output: 0.001, cacheRead: 0.0001, cacheWrite: 0.001 },
        contextWindow: INKLING_MODEL.contextWindow,
        maxTokens: INKLING_MODEL.maxTokens,
      },
    ],
  });
}

export const isInklingModel = (model: { provider: string; id: string }) =>
  model.provider === INKLING_PROVIDER && model.id === INKLING_MODEL_ID;
