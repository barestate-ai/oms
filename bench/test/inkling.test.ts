import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { inklingEndpoint, INKLING_MODEL, INKLING_PROVIDER, registerInklingProvider } from '../src/inkling.ts';
import { parseContender } from '../src/matrix.ts';

test('the Inkling cell parses as an online OMS cell', () => {
  assert.deepEqual(parseContender('oms3-web:inkling-2-mini'), {
    harness: 'oms3',
    modelKey: 'inkling-2-mini',
    online: 'web + Solana MCP',
  });
});

test('the Inkling endpoint requires HTTPS and a bearer key, and normalizes the OpenAI path', () => {
  assert.throws(() => inklingEndpoint({}), /TINKER_API_KEY/);
  assert.throws(() => inklingEndpoint({ INKLING_BASE_URL: 'https://example.modal.direct' }), /INKLING_API_KEY/);
  assert.throws(
    () => inklingEndpoint({ INKLING_BASE_URL: 'http://example.modal.direct', INKLING_API_KEY: 'k' }),
    /https/,
  );
  assert.deepEqual(inklingEndpoint({ INKLING_BASE_URL: 'https://example.modal.direct', INKLING_API_KEY: 'k' }), {
    baseUrl: 'https://example.modal.direct/v1',
    apiKey: 'k',
  });
  assert.equal(
    inklingEndpoint({ INKLING_BASE_URL: 'https://example.modal.direct/v1/', INKLING_API_KEY: 'k' }).baseUrl,
    'https://example.modal.direct/v1',
  );
  assert.equal(
    inklingEndpoint({ INKLING_BASE_URL: 'http://127.0.0.1:8000', INKLING_API_KEY: 'k' }).baseUrl,
    'http://127.0.0.1:8000/v1',
  );
  assert.equal(
    inklingEndpoint({ INKLING_BASE_URL: 'http://[::1]:8000', INKLING_API_KEY: 'k' }).baseUrl,
    'http://[::1]:8000/v1',
  );
});

test('the Inkling provider registers one OpenAI-compatible chat model', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oms-inkling-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runtime = await ModelRuntime.create({
    authPath: join(dir, 'auth.json'),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  registerInklingProvider(runtime, { INKLING_BASE_URL: 'https://example.modal.direct', INKLING_API_KEY: 'k' });
  const model = runtime.getModel(INKLING_PROVIDER, INKLING_MODEL.id);
  assert.equal(model?.api, 'openai-completions');
  assert.equal(model?.baseUrl, 'https://example.modal.direct/v1');
  assert.equal(model?.contextWindow, INKLING_MODEL.contextWindow);
  assert.equal(model?.maxTokens, INKLING_MODEL.maxTokens);
  assert.equal((model?.compat as { maxTokensField?: string } | undefined)?.maxTokensField, 'max_tokens');
});
