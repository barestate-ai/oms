import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { normalizeContext, Type, type Model, type Api } from '@earendil-works/pi-ai';
import { clearDevinBinCache, findDevinBin, runDevin } from '../src/runtime/devin-local/cli.ts';
import { modelsFromCatalog } from '../src/runtime/devin-local/models.ts';
import { streamDevin } from '../src/runtime/devin-local/stream.ts';

const model: Model<Api> = {
  id: 'swe-2-high',
  name: 'SWE-2',
  api: 'devin-local',
  provider: 'devin',
  baseUrl: 'devin-cli://local',
  reasoning: true,
  input: ['text'],
  cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 },
  contextWindow: 262000,
  maxTokens: 128000,
  thinkingLevelMap: { medium: 'swe-2-medium', high: 'swe-2-high', max: 'swe-2-max' },
};

function fakeCli(directory: string): void {
  const script = join(directory, 'devin');
  writeFileSync(
    script,
    `#!${process.execPath}
const fs=require('node:fs');const args=process.argv.slice(2),get=k=>args[args.indexOf(k)+1];
if(args[0]==='auth'){console.log('Logged in');process.exit(0)}
if(args[0]==='models'){console.log(JSON.stringify({version:'1',families:[]}));process.exit(0)}
const root=require('node:path').dirname(process.argv[1]);fs.writeFileSync(root+'/captured-args',JSON.stringify(args));
const prompt=fs.readFileSync(get('--prompt-file'),'utf8');fs.writeFileSync(root+'/captured-prompt',prompt);
fs.writeFileSync(get('--export'),JSON.stringify({agent:{model_name:'swe-2-high'},steps:[{source:'agent',metadata:{generation_model:'swe-2-high',metrics:{input_tokens:110,output_tokens:20,cache_creation_tokens:0,cache_read_tokens:10}}}]}));
console.log('noise\\n<<<OMS_REPLY_BEGIN>>>\\nI will inspect it.\\n<<<OMS_TOOL_CALL>>>\\n{"id":"call-1","name":"read","arguments":{"path":"src/main.ts"}}\\n<<<OMS_END_TOOL_CALL>>>\\n<<<OMS_REPLY_END>>>');`,
    { mode: 0o700 },
  );
  chmodSync(script, 0o700);
}

async function withFakeCli(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'oms-devin-cli-test-'));
  const originalPath = process.env.PATH;
  process.env.DEVIN_CLI = join(directory, 'devin');
  clearDevinBinCache();
  fakeCli(directory);
  try {
    await run(directory);
  } finally {
    delete process.env.DEVIN_CLI;
    process.env.PATH = originalPath;
    clearDevinBinCache();
    rmSync(directory, { recursive: true, force: true });
  }
}

test('workspace devin binaries are not trusted during PATH resolution', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'oms-workspace-'));
  const bin = join(workspace, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'devin'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}:${originalPath ?? ''}`;
  clearDevinBinCache();
  try {
    assert.notEqual(findDevinBin(workspace), join(bin, 'devin'));
  } finally {
    delete process.env.DEVIN_CLI;
    process.env.PATH = originalPath;
    clearDevinBinCache();
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('Devin CLI transport sends full context, returns text plus structured tool call, and parses usage', async () => {
  await withFakeCli(async (directory) => {
    const context = normalizeContext({
      systemPrompt: 'OMS trusted rules',
      tools: [{ name: 'read', description: 'Read a file', parameters: Type.Object({ path: Type.String() }) }],
      messages: [{ role: 'user', content: 'inspect the app', timestamp: 1 }],
    });
    const events = [];
    for await (const event of streamDevin(model, context, { reasoning: 'max' })) events.push(event);
    const done = events.find((event) => event.type === 'done');
    assert.equal(done?.reason, 'toolUse');
    if (done?.type !== 'done') throw new Error('missing done');
    const call = done.message.content.find((part) => part.type === 'toolCall');
    assert.equal(call?.name, 'read');
    assert.deepEqual(call?.arguments, { path: 'src/main.ts' });
    assert.equal(done.message.content.find((part) => part.type === 'text')?.text, 'I will inspect it.');
    assert.deepEqual(
      [
        done.message.usage.input,
        done.message.usage.output,
        done.message.usage.cacheRead,
        done.message.usage.cacheWrite,
      ],
      [100, 20, 10, 0],
    );
    assert.equal(JSON.parse(readFileSync(join(directory, 'captured-args'), 'utf8')).at(-7), 'swe-2-max');
    const prompt = readFileSync(join(directory, 'captured-prompt'), 'utf8');
    assert.match(prompt, /OMS trusted rules/);
    assert.match(prompt, /inspect the app/);
    assert.match(prompt, /"name": "read"/);
  });
});

test('an already-cancelled Devin request is never launched', async () => {
  await withFakeCli(async (directory) => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      runDevin(['--version'], { cwd: directory, timeoutMs: 1000, signal: controller.signal }),
      /cancelled/,
    );
    assert.equal(existsSync(join(directory, 'captured-args')), false);
  });
});

test('catalog pricing makes SWE variants budget-visible', () => {
  const models = modelsFromCatalog({
    families: [
      {
        family_label: 'SWE-2',
        family_uid: 'swe-2',
        slug: 'swe-2',
        label: 'SWE-2',
        variants: [
          {
            model_uid: 'swe-2-medium',
            label: 'medium',
            max_context_tokens: 262000,
            max_output_tokens: 128000,
            cost_summary: 'List pricing: $3.00 / MTok In, $15.00 / MTok Out',
          },
        ],
      },
    ],
  } as never);
  const listed = models[0];
  assert.ok(listed);
  assert.equal(listed.cost.input, 3);
  assert.equal(listed.cost.output, 15);
  assert.equal(listed.input.includes('image'), false);
});
