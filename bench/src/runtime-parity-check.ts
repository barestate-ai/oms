/**
 * Isolated zero-model Docker benchmark runtime parity verifier & tool-definitions exporter.
 *
 * Explicitly produces fixture evidence (`resultKind: "fixture"`, `officialScore: false`), never a
 * real model benchmark result. Uses zero paid calls, zero Fireworks, and zero external chain writes.
 *
 * Usage:
 *   node bench/src/runtime-parity-check.ts [--out <report.json>] [--tools-out <tools.json>]
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import {
  BENCHMARK_KNOWLEDGE_TOOL_NAMES,
  createTask,
  defaultHarnessEnvironment,
  openWorkspace,
  parseHarnessTaskDefinition,
  prepareHarnessTask,
} from '@oms/engine';
import { runHarnessCommand } from '@oms/cli';
import { prepareWorkspace } from './solbench-harness/workspace.ts';
import { ONLINE_NETWORK } from './contenders.ts';
import { omsCellArgs } from './oms-run.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SHIM = join(REPO_ROOT, 'bench/solbench-harness/surfpool-shim.mjs');
const PINNED_NODE_IMAGE = 'node@sha256:025b8e975a61d94e33abeafaad1255ef44e4898cf1a1b6446860009c72e6d284';

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

function ensureOnlineNetwork(): void {
  try {
    execFileSync('docker', ['network', 'inspect', ONLINE_NETWORK.name], { stdio: 'ignore' });
  } catch {
    execFileSync('docker', [
      'network',
      'create',
      '--internal',
      '--subnet',
      ONLINE_NETWORK.subnet,
      '--gateway',
      ONLINE_NETWORK.gateway,
      ONLINE_NETWORK.name,
    ]);
  }
}

interface ExportedToolDef {
  name: string;
  description: string;
  parameters: unknown;
}

async function main() {
  const outPath = parseArg('--out');
  const toolsOutPath = parseArg('--tools-out');
  const engineCommit = execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const imageId = execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', PINNED_NODE_IMAGE], {
    encoding: 'utf8',
  }).trim();
  ensureOnlineNetwork();

  let submissionsLeft = 50;
  let knowledgeFail = false;
  const rpcCalls: string[] = [];
  const searchCalls: unknown[] = [];
  const knowledgeCalls: unknown[] = [];

  const mockServer = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      if (req.url === '/rpc') {
        const rpc = JSON.parse(body || '{}') as { id?: unknown; method?: string };
        rpcCalls.push(String(rpc.method ?? 'unknown'));
        let result: unknown = 'ok';
        if (rpc.method === 'getHealth') result = 'ok';
        else if (rpc.method === 'solbench_status') {
          result = {
            secondsLeft: 1790,
            submissionsLeft,
            deadlineReached: false,
            score: {
              headline: 50 - submissionsLeft,
              strict: 50 - submissionsLeft,
              raw: 50 - submissionsLeft,
              programs: 50 - submissionsLeft > 0 ? 1 : 0,
              submissions: 50 - submissionsLeft,
              failed: 0,
              pairs: [],
            },
          };
        } else if (rpc.method === 'simulateTransaction') {
          result = {
            context: { slot: 100 },
            value: {
              err: null,
              logs: [
                'Program ComputeBudget111111111111111111111111111111 invoke [1]',
                'Program ComputeBudget111111111111111111111111111111 success',
              ],
              unitsConsumed: 150,
            },
          };
        } else if (rpc.method === 'solbench_submit') {
          submissionsLeft = Math.max(0, submissionsLeft - 1);
          result = {
            ok: true,
            signature: 'FixtureMockSig1111111111111111111111111111111111111111111111111111111111111111111111111111',
            error: null,
            logs: [
              'Program ComputeBudget111111111111111111111111111111 invoke [1]',
              'Program ComputeBudget111111111111111111111111111111 success',
            ],
            newPairs: ['ComputeBudget111111111111111111111111111111:02'],
            score: {
              headline: 1,
              strict: 1,
              raw: 1,
              programs: 1,
              submissions: 1,
              failed: 0,
              pairs: ['ComputeBudget111111111111111111111111111111:02'],
            },
            submissionsLeft,
            secondsLeft: 1789,
          };
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id ?? 1, result }));
        return;
      }
      if (req.url === '/search') {
        searchCalls.push(JSON.parse(body || '{}'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            results: [
              {
                title: 'Solana Compute Budget',
                url: 'https://solana.com/docs/core/fees',
                snippet: 'Fixture search hit.',
              },
            ],
          }),
        );
        return;
      }
      if (req.url === '/mcp') {
        if (knowledgeFail) {
          res.writeHead(503);
          res.end('knowledge unavailable');
          return;
        }
        const rpc = JSON.parse(body || '{}') as { id?: unknown; method?: string; params?: { name?: string } };
        knowledgeCalls.push({ method: rpc.method, tool: rpc.params?.name });
        let result: unknown = { content: [{ type: 'text', text: 'Built 2026-12-26\nsolana-docs 1.0' }] };
        if (rpc.method === 'initialize') {
          result = {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'fixture-knowledge', version: '1.0' },
          };
        } else if (rpc.params?.name === 'detect_topics') {
          result = { content: [{ type: 'text', text: '1. tokens (score 10)\n2. compute-fees (score 8)' }] };
        } else if (rpc.params?.name === 'search_docs') {
          result = { content: [{ type: 'text', text: '1. [solana-docs/fees] Compute Budget\nSnippet: fixture doc.' }] };
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id ?? 1, result }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolveListen) => mockServer.listen(0, '127.0.0.1', resolveListen));
  const port = (mockServer.address() as AddressInfo).port;
  const mockProxy = createTcpServer((socket) => socket.end());
  await new Promise<void>((resolveListen) => mockProxy.listen(0, ONLINE_NETWORK.gateway, resolveListen));
  const proxyPort = (mockProxy.address() as AddressInfo).port;
  const base = mkdtempSync(join(tmpdir(), 'oms-parity-fixture-'));

  const makeRunEnv = async (name: string) => {
    const dir = join(base, name);
    const repo = join(dir, 'repo');
    const stateRoot = join(dir, 'state');
    const depsDir = join(dir, 'deps');
    mkdirSync(join(depsDir, 'node_modules'), { recursive: true, mode: 0o755 });
    writeFileSync(join(depsDir, 'package.json'), '{"name":"fixture-deps","version":"1.0.0"}\n');
    writeFileSync(join(depsDir, 'package-lock.json'), '{"name":"fixture-deps","lockfileVersion":3,"packages":{}}\n');
    writeFileSync(join(depsDir, 'npm-shrinkwrap.json'), '{"name":"fixture-deps","lockfileVersion":3,"packages":{}}\n');
    prepareWorkspace(repo, { publicKey: 'FixtureWa11et111111111111111111111111111111', variant: 'basic' });
    const wrapper = join(dir, 'surfpool');
    writeFileSync(wrapper, `#!/bin/sh\nexec ${process.execPath} ${SHIM} http://127.0.0.1:${port}/rpc "$@"\n`);
    chmodSync(wrapper, 0o755);

    process.env.OMS_BENCH_AGENT_IMAGE = imageId;
    process.env.OMS_BENCH_DEPENDENCIES = depsDir;
    process.env.OMS_BENCH_EGRESS_NETWORK = ONLINE_NETWORK.name;
    process.env.OMS_BENCH_EGRESS_PROXY = `http://${ONLINE_NETWORK.gateway}:${proxyPort}`;
    process.env.OMS_SEARCH_URL = `http://127.0.0.1:${port}`;
    process.env.OMS_SEARCH_TOKEN = 'fixture-search-token-1234567890';
    process.env.OMS_KNOWLEDGE_URL = `http://127.0.0.1:${port}/mcp`;
    process.env.OMS_KNOWLEDGE_TOKEN = 'fixture-knowledge-token-1234567890';

    const workspace = openWorkspace(repo, { stateRoot, initialize: { ignore: 'exclude' } });
    const task = createTask(workspace, {
      id: 'solbench-harness',
      baseOid: execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    });
    const environment = defaultHarnessEnvironment(wrapper, 'docker');
    const definition = parseHarnessTaskDefinition({
      verifierPaths: ['visible.test.ts', 'complete.test.ts'],
      codePaths: ['GOAL.md'],
      testTimeoutMs: 120_000,
      contract: {
        version: 0,
        items: [
          {
            id: 'goal',
            title: 'Fixture zero-model benchmark parity check',
            done: [{ kind: 'tests', command: ['node', '-e', 'process.exit(1)'], expect: 'pass' }],
            status: 'active',
            reopenCount: 0,
          },
        ],
      },
    });
    await prepareHarnessTask(workspace, task, environment, definition);
    return { dir, repo, stateRoot, wrapper, task, jsonOut: join(dir, 'oms-record.json') };
  };

  try {
    // 1. Fail-closed check: unreachable knowledge MCP aborts before Turn 0 (0 model turns)
    const negKnowledge = await makeRunEnv('neg-knowledge');
    knowledgeFail = true;
    const negFaux = createFauxCore({
      provider: 'fixture-faux-neg',
      models: [{ id: 'fixture-neg', name: 'Fixture Neg', contextWindow: 131072, maxTokens: 32768 }],
    });
    negFaux.setResponses([fauxAssistantMessage('should never be called')]);
    const negRuntime = await ModelRuntime.create({
      authPath: join(negKnowledge.dir, 'auth.json'),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    negRuntime.registerProvider(negFaux.provider, {
      api: negFaux.api,
      apiKey: 'fixture',
      models: negFaux.models,
      streamSimple: negFaux.streamSimple,
    });
    const negArgs = omsCellArgs({
      cell: 'oms3-web:glm-fireworks-r0-v10',
      model: {
        provider: negFaux.provider,
        id: 'fixture-neg',
        name: 'Fixture Neg',
        api: 'openai-completions',
        reasoning: false,
        contextWindow: 131072,
        maxTokens: 32768,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
      repo: negKnowledge.repo,
      stateRoot: negKnowledge.stateRoot,
      taskId: negKnowledge.task.id,
      surfpoolWrapper: negKnowledge.wrapper,
      wallMinutes: 30,
      outputTokens: 32768,
      inputTokens: 131072,
    });
    const negExit = await runHarnessCommand(
      'run',
      [
        '--headless',
        ...negArgs,
        '--provider',
        negFaux.provider,
        '--model',
        'fixture-neg',
        '--json-out',
        negKnowledge.jsonOut,
      ],
      { modelRuntime: negRuntime, maxNoProgressTurns: 1, disableVerifierCache: true },
    );
    const negRecord = JSON.parse(readFileSync(negKnowledge.jsonOut, 'utf8'));
    assert.notEqual(negExit, 0, 'unreachable knowledge MCP must fail closed');
    assert.equal(negRecord.status, 'infra');
    assert.match(String(negRecord.reason), /^preflight-failed:.*knowledge MCP/);
    assert.equal(negRecord.dispatches.length, 0, 'fail-closed startup must consume 0 model turns');
    knowledgeFail = false;

    // 2. Positive live Docker benchmark parity check + first measured_submit_tx + exact tool definitions capture
    const pos = await makeRunEnv('pos-bench');
    let capturedTools: ExportedToolDef[] = [];
    let dockerInspect: Record<string, unknown> | null = null;
    const posFaux = createFauxCore({
      api: 'openai-completions',
      provider: 'fixture-faux-pos',
      models: [
        {
          id: 'fixture-pos',
          name: 'Fixture Pos',
          contextWindow: 256_000,
          maxTokens: 32_768,
          cost: { input: 1, output: 2, cacheRead: 1, cacheWrite: 1 },
        },
      ],
    });
    const buildCmd = [
      'node',
      '-e',
      JSON.stringify(
        "import fs from 'node:fs';" +
          'const b = Buffer.alloc(138);' +
          'b[0]=1; b[65]=1; b[66]=0; b[67]=1; b[68]=1;' +
          'b[133]=1; b[134]=0; b[135]=0; b[136]=1; b[137]=0;' +
          "fs.writeFileSync('fixture-tx.b64', b.toString('base64'));",
      ),
    ].join(' ');
    posFaux.setResponses([
      fauxAssistantMessage([
        fauxToolCall('bash', {
          command:
            'echo "HTTP_PROXY=$HTTP_PROXY"; echo "HTTPS_PROXY=$HTTPS_PROXY"; echo "SOLANA_RPC_URL=$SOLANA_RPC_URL"; ' +
            'printf "#!/bin/sh\\necho TMP_EXEC_OK\\n" > /tmp/t.sh && chmod +x /tmp/t.sh && /tmp/t.sh',
        }),
      ]),
      fauxAssistantMessage([fauxToolCall('web_search', { query: 'solana compute budget' })]),
      fauxAssistantMessage([fauxToolCall('list_sources', {})]),
      fauxAssistantMessage([
        fauxToolCall('measured_submit_tx', {
          family: 'compute-budget',
          expectedNewPairs: 1,
          transactionFile: 'fixture-tx.b64',
          buildCommand: buildCmd,
        }),
      ]),
      fauxAssistantMessage('Fixture parity verification complete.'),
    ]);

    const wrappedStreamSimple: typeof posFaux.streamSimple = (model, context, options) => {
      if (capturedTools.length === 0) {
        const toolMap = new Map<string, ExportedToolDef>();
        for (const msg of (context.messages ?? []) as Array<{
          role?: string;
          toolsAdded?: Array<{ name: string; description: string; parameters: unknown }>;
          toolsRemoved?: Array<{ name: string } | string>;
        }>) {
          if (msg.role !== 'system') continue;
          for (const t of msg.toolsAdded ?? []) {
            toolMap.set(t.name, { name: t.name, description: t.description, parameters: t.parameters });
          }
          for (const r of msg.toolsRemoved ?? []) {
            toolMap.delete(typeof r === 'string' ? r : r.name);
          }
        }
        if (toolMap.size > 0) capturedTools = [...toolMap.values()];
      }
      if (!dockerInspect) {
        try {
          const ids = execFileSync('docker', ['ps', '-q', '--filter', 'name=oms-'], { encoding: 'utf8' })
            .trim()
            .split('\n')
            .filter(Boolean);
          if (ids.length > 0) {
            const raw = JSON.parse(execFileSync('docker', ['inspect', ids[0]!], { encoding: 'utf8' }))[0];
            dockerInspect = {
              memoryMiB: Math.round((raw.HostConfig?.Memory ?? 0) / (1024 * 1024)),
              cpus: (raw.HostConfig?.NanoCpus ?? 0) / 1e9,
              pidsLimit: raw.HostConfig?.PidsLimit ?? 0,
              tmpfs: raw.HostConfig?.Tmpfs ?? {},
              networks: Object.keys(raw.NetworkSettings?.Networks ?? {}),
              hasHttpProxy: (raw.Config?.Env ?? []).some((e: string) => e.startsWith('HTTP_PROXY=')),
            };
          }
        } catch {
          // Best-effort container metadata
        }
      }
      return posFaux.streamSimple(model, context, options);
    };

    const posRuntime = await ModelRuntime.create({
      authPath: join(pos.dir, 'auth.json'),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    posRuntime.registerProvider(posFaux.provider, {
      api: posFaux.api,
      apiKey: 'fixture',
      models: posFaux.models.map((m) => ({
        ...m,
        contextWindow: 256_000,
        maxTokens: 32_768,
        cost: { input: 1, output: 2, cacheRead: 1, cacheWrite: 1 },
      })),
      streamSimple: wrappedStreamSimple,
    });

    const posArgs = omsCellArgs({
      cell: 'oms3-web:glm-fireworks-r0-v10',
      model: {
        provider: posFaux.provider,
        id: 'fixture-pos',
        name: 'Fixture Pos',
        api: 'openai-completions',
        reasoning: false,
        contextWindow: 131072,
        maxTokens: 32768,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
      repo: pos.repo,
      stateRoot: pos.stateRoot,
      taskId: pos.task.id,
      surfpoolWrapper: pos.wrapper,
      wallMinutes: 30,
      outputTokens: 32768,
      inputTokens: 131072,
    });
    const benchmarkProgress = { submissionsLeft: 50, secondsLeft: 1800, budgetReadMs: Date.now() };
    await runHarnessCommand(
      'run',
      [
        '--headless',
        ...posArgs,
        '--subscription-spend-exempt',
        '--provider',
        posFaux.provider,
        '--model',
        'fixture-pos',
        '--json-out',
        pos.jsonOut,
      ],
      {
        modelRuntime: posRuntime,
        maxNoProgressTurns: 1,
        disableVerifierCache: true,
        benchmarkProgress,
        engineCommit,
      },
    );

    const posRecord = JSON.parse(readFileSync(pos.jsonOut, 'utf8'));
    const toolNames = capturedTools.map((t) => t.name);
    assert.ok(
      toolNames.includes('measured_submit_tx'),
      `measured_submit_tx must be exposed to model (got ${toolNames.length} tools; status=${posRecord.status} reason=${posRecord.reason} dispatches=${posRecord.dispatches?.length})`,
    );
    assert.ok(toolNames.includes('web_search'), 'web_search must be exposed to model');
    for (const kTool of BENCHMARK_KNOWLEDGE_TOOL_NAMES) {
      assert.ok(toolNames.includes(kTool), `knowledge tool ${kTool} must be exposed to model`);
    }
    assert.equal(benchmarkProgress.submissionsLeft, 49, 'first measured_submit_tx must execute and decrement budget');
    assert.ok(rpcCalls.includes('simulateTransaction'), 'preflight simulation must run');
    assert.ok(rpcCalls.includes('solbench_submit'), 'solbench_submit must execute');

    const report = {
      resultKind: 'fixture' as const,
      officialScore: false as const,
      modelKind: 'faux-zero-model' as const,
      engineCommit,
      failClosedChecks: {
        unreachableKnowledgeMcp: {
          exitCode: negExit,
          status: negRecord.status,
          reason: negRecord.reason,
          modelTurnsDispatched: negRecord.dispatches.length,
        },
      },
      liveParityCheck: {
        toolCount: capturedTools.length,
        toolNames,
        hasMeasuredSubmitTx: toolNames.includes('measured_submit_tx'),
        knowledgeToolsPresent: BENCHMARK_KNOWLEDGE_TOOL_NAMES.every((n) => toolNames.includes(n)),
        rpcCalls,
        searchCallsCount: searchCalls.length,
        knowledgeCallsCount: knowledgeCalls.length,
        submissionsLeftAfterFirstTx: benchmarkProgress.submissionsLeft,
        dockerInspect,
        configuration: posRecord.configuration
          ? {
              cappedWorkRules: posRecord.configuration.pace?.cappedWorkRules,
              knowledge: posRecord.configuration.knowledge,
              systemPromptBytes: posRecord.configuration.systemPromptBytes,
              systemPromptSha256: posRecord.configuration.systemPromptSha256,
            }
          : null,
      },
    };

    const toolsPayload = {
      resultKind: 'fixture' as const,
      officialScore: false as const,
      engineCommit,
      cappedWorkRules: 'benchmark',
      toolCount: capturedTools.length,
      tools: capturedTools,
    };

    if (outPath) {
      mkdirSync(dirname(resolve(outPath)), { recursive: true });
      writeFileSync(resolve(outPath), JSON.stringify(report, null, 2) + '\n');
    }
    if (toolsOutPath) {
      mkdirSync(dirname(resolve(toolsOutPath)), { recursive: true });
      writeFileSync(resolve(toolsOutPath), JSON.stringify(toolsPayload, null, 2) + '\n');
    }
    console.log(JSON.stringify(report, null, 2));
  } finally {
    mockServer.close();
    mockProxy.close();
    rmSync(base, { recursive: true, force: true });
  }
}

await main();
