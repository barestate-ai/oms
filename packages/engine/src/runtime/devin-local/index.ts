import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { OAuthCredentials } from '@earendil-works/pi-ai';
import { loginWithCli, readCredentials } from './credentials.ts';
import { loadCliCatalog, modelsFromCatalog, FALLBACK_MODELS } from './models.ts';
import { streamDevin } from './stream.ts';

export const DEVIN_PROVIDER = 'devin';

/** Devin Local uses the installed CLI's own sign-in and catalog; no Cognition API key is configured in OMS. */
export function registerDevinLocalProvider(modelRuntime: ModelRuntime): void {
  modelRuntime.registerProvider(DEVIN_PROVIDER, {
    name: 'Devin Local',
    api: 'devin-local',
    baseUrl: 'https://server.codeium.com',
    models: FALLBACK_MODELS,
    oauth: {
      name: 'Devin CLI',
      async login(): Promise<OAuthCredentials> {
        const creds = await loginWithCli();
        return {
          refresh: '',
          access: creds.apiKey,
          expires: Date.now() + 365 * 24 * 60 * 60 * 1000,
        };
      },
      async refreshToken(credentials: OAuthCredentials): Promise<OAuthCredentials> {
        const creds = readCredentials();
        if (!creds) return credentials;
        return {
          refresh: '',
          access: creds.apiKey,
          expires: Date.now() + 365 * 24 * 60 * 60 * 1000,
        };
      },
      getApiKey(credentials: OAuthCredentials): string {
        return readCredentials()?.apiKey || credentials.access;
      },
    },
    streamSimple: streamDevin,
    async refreshModels() {
      return modelsFromCatalog(await loadCliCatalog());
    },
  });
}
