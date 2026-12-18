import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { omsSystemPrompt, knowledgeHint } from '../src/runtime/session.ts';
import { WEB_PROMPT, WEB_PROMPT_NO_KNOWLEDGE } from '../src/runtime/web.ts';
import { KNOWLEDGE_RULE } from '../src/runtime/knowledge-service.ts';
import { programReferenceIndex } from '../src/runtime/program-reference.ts';
import { OMS_REFERENCE_PREFIX } from '../src/runtime/knowledge.ts';
import { BENCH_CAPPED_WORK, STANDARD_CAPPED_WORK, SOLANA_DEPLOYMENT_KNOWLEDGE } from '../src/runtime/system-prompt.ts';

// The model-facing prompt text was tuned through benchmark rounds and also keeps provider prompt caches warm.
// Any change here, including whitespace, must be a deliberate decision: re-measure, then update these hashes.
const config = { endpoint: 'https://example.invalid/mcp', token: 't' };
const locked: Record<string, { bytes: number; sha256: string; text: () => string }> = {
  solana_deployment_knowledge: {
    bytes: 2425,
    sha256: '31aebd58b409de6946a62ea62787c1cdfae54aaeba335dfb3e0ca0e06db247ca',
    text: () => SOLANA_DEPLOYMENT_KNOWLEDGE,
  },
  standard_capped_work: {
    bytes: 1158,
    sha256: 'f00d7b01902e2448f3a5caf40702ae2d606fd4d7a3322eef1e2624c8e97dfbf8',
    text: () => STANDARD_CAPPED_WORK,
  },
  bench_capped_work: {
    bytes: 4006,
    sha256: '2907aa640dac0bea68ad786ad4e055961bf3fbf855d1e50bc1195f9046291c50',
    text: () => BENCH_CAPPED_WORK,
  },
  system_plain: {
    bytes: 25482,
    sha256: '76490b0d49f112651f1ca1b8b5623add39eb9bd11be34ca3cb0a29ff6a6d41b8',
    text: () => omsSystemPrompt('/work', 'ok'),
  },
  system_bench: {
    bytes: 24705,
    sha256: 'd48c52cae7fa6823d67d6382e3c66aafd068f6f49dbaa22b09070e9eb6a5fad6',
    text: () => omsSystemPrompt('/work', 'ok', '', 'benchmark'),
  },
  system_tail: {
    bytes: 25509,
    sha256: '231bb0be2d398061d5c1f2678714ee065a5ab0fa6289b76dbc07f0c5f6ea34a9',
    text: () => omsSystemPrompt('/repo/task', 'toolchain: anchor 0.32.1', '\nTAIL'),
  },
  hint_on: {
    bytes: 356,
    sha256: 'e4323d2f40bd4b40b7b45d754f68261982c0d673af6ae463a146f2fa47859f02',
    text: () => knowledgeHint({ knowledgeHint: true }, config),
  },
  hint_off: {
    bytes: 0,
    sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    text: () => knowledgeHint({ knowledgeHint: false }, config),
  },
  hint_nocfg: {
    bytes: 0,
    sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    text: () => knowledgeHint({ knowledgeHint: true }, undefined),
  },
  web: {
    bytes: 484,
    sha256: 'a314fc09e52c375c967083faaf00fe197db6e344dcfba36bcfea0c32ae014c0c',
    text: () => WEB_PROMPT,
  },
  web_no_knowledge: {
    bytes: 464,
    sha256: '4db546295ca43beca4e8782071d5245925386497ae64868e0865cedea9d4fac5',
    text: () => WEB_PROMPT_NO_KNOWLEDGE,
  },
  knowledge_rule: {
    bytes: 384,
    sha256: '566c96424f838f8fc46804c4ed722f563bb6b17aeace8c393e213f033d01e6f3',
    text: () => KNOWLEDGE_RULE,
  },
  reference_prefix: {
    bytes: 4050,
    sha256: '4b810a440bcdffd01615b7b1617024d15f08dd4580307a07bb22910d61ccd78b',
    text: () => OMS_REFERENCE_PREFIX,
  },
  program_index: {
    bytes: 17194,
    sha256: 'dda01b0fcb574db475af449c405ababe331d0d56bf187ded8e3a8d3d431a5641',
    text: () => programReferenceIndex(),
  },
};

for (const [name, expected] of Object.entries(locked)) {
  test(`prompt lock: ${name} is byte-identical to the tuned text`, () => {
    const text = expected.text();
    assert.equal(Buffer.byteLength(text), expected.bytes);
    assert.equal(createHash('sha256').update(text).digest('hex'), expected.sha256);
  });
}
