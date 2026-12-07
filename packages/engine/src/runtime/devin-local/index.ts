import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { Provider } from '@earendil-works/pi-ai';
import { getDevinCliStatus } from './credentials.ts';
export { inspectDevinCli, ensureDevinCliAuth, getDevinCliStatus, type DevinCliStatus } from './credentials.ts';
import { currentDevinModels } from './models.ts';
import { streamDevin } from './stream.ts';

export const DEVIN_PROVIDER = 'devin';
export const DEVIN_LOCAL_API = 'devin-local';

/**
 * Devin CLI as a stateless model transport. The CLI owns sign-in; OMS never reads,
 * copies, or stores its credentials. Catalog discovery is explicit operator action,
 * never implicit startup execution.
 */
export function registerDevinLocalProvider(modelRuntime: ModelRuntime, workspace = process.cwd()): void {
  const models = () =>
    currentDevinModels().map((model) => ({
      ...model,
      provider: DEVIN_PROVIDER,
      api: DEVIN_LOCAL_API,
      baseUrl: 'devin-cli://local',
    }));
  modelRuntime.registerNativeProvider({
    id: DEVIN_PROVIDER,
    name: 'Devin Local (CLI)',
    baseUrl: 'devin-cli://local',
    auth: {
      apiKey: {
        name: 'Local Devin CLI login',
        async check() {
          const status = getDevinCliStatus();
          return status.configured ? { type: 'api_key', source: 'Local Devin CLI login' } : undefined;
        },
        async resolve() {
          const status = getDevinCliStatus();
          return status.configured ? { auth: {}, source: 'Local Devin CLI login' } : undefined;
        },
      },
    },
    getModels: models,
    stream: (model, context, options) => streamDevin(model, context, options as never, workspace),
    streamSimple: (model, context, options) => streamDevin(model, context, options as never, workspace),
  } as Provider);
}
