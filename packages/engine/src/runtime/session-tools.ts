import { join } from 'node:path';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { createOmsExtensions } from '../oms-extension.ts';
import { createChatExtensions } from './chat-extensions.ts';
import { checkToolchain } from '../toolchain/check.ts';
import { readProject } from '../toolchain/project.ts';
import { createEdgeCheck } from './edge-check.ts';
import {
  accountKnowledgeSource,
  BENCHMARK_KNOWLEDGE_TOOL_NAMES,
  createKnowledgeExtension,
  createKnowledgeVisibility,
  type KnowledgeConfig,
} from './knowledge-service.ts';
import type { OmsAccountControls } from './oms-account.ts';
import {
  createProgramReferenceExtension,
  installedProgramClients,
  programReferenceExtension,
} from './program-reference.ts';
import { validateChainRpcUrl } from './chain-rpc.ts';
import { backendFor, type ExecutionBackend } from './execution-backend.ts';
import { createSandboxTools } from './sandbox-tools.ts';
import type { SessionHooks } from './session-hooks.ts';
import type { SessionLifecycle } from './session-lifecycle.ts';
import type { RuntimeEnvironment } from './session-environment.ts';
import type { CommonSessionOptions } from './session-types.ts';
import { createDiagnosisExtension } from './solana-diagnosis.ts';
import { createWeb } from './web.ts';
import { staticCommitAttribution, warnGitIdentityFallback, workspaceGitIdentity } from './git-identity.ts';

/** The task's tools: sandbox commands, toolchain report, optional web, the knowledge source and the optional edge check. */
export interface SessionTools {
  /** The task root as the agent and the guards see it: the real checkout on host, /work in a container. */
  taskRoot: string;
  backend: ExecutionBackend;
  sandboxTools: ReturnType<typeof createSandboxTools>;
  toolchainReadiness(): ReturnType<typeof checkToolchain> | { status: string; error: string };
  toolchainSummary: string;
  web: ReturnType<typeof createWeb> | undefined;
  /** Read on every call, never cached: a /login or /logout takes effect on the next call. */
  knowledgeSource: () => KnowledgeConfig | undefined;
  edgeCheck: ReturnType<typeof createEdgeCheck> | undefined;
  chainRpcUrl: string;
  diagnosisRpcUrl: string;
}

export function createSessionTools(
  options: CommonSessionOptions,
  life: SessionLifecycle,
  env: RuntimeEnvironment,
  account: OmsAccountControls,
  edge?: { changedPaths: () => string[] },
): SessionTools {
  const { environment } = options;
  const { root } = env;
  const backend = backendFor(environment);
  const taskRoot = backend.taskRoot(root.codeRoot);
  const gitIdentity = workspaceGitIdentity(root.codeRoot);
  warnGitIdentityFallback(gitIdentity, root.forbidden.stateDir);
  const configuredChainRpcUrl = options.chainRpcUrl ? validateChainRpcUrl(options.chainRpcUrl) : undefined;
  const chainRpcUrl = configuredChainRpcUrl ?? backend.rpcUrl(env.surfnetPort);
  const diagnosisRpcUrl = configuredChainRpcUrl ?? `http://127.0.0.1:${env.surfnetPort}`;
  const sandboxTools = createSandboxTools({
    onSpawn: life.processes!.onSpawn,
    backend,
    approvalPolicy: options.hostApprovalPolicy,
    hostTrust: options.hostTrust,
    writeDetails: options.hostTrust !== undefined,
    sharedSource: options.hostTrust !== undefined,
    protectedPaths: env.protectedFiles.map((file) => join(taskRoot, file)),
    taskName: root.taskName,
    mounts: env.mounts,
    leaseDir: root.leaseDir,
    sourceControlDir: root.sourceControlDir,
    surfnetPort: env.surfnetPort,
    rpcUrl: chainRpcUrl,
    signal: life.controller.signal,
    surfpool: backend.surfpoolPath(environment),
    commitAttribution: options.commitAttribution ?? staticCommitAttribution(gitIdentity),
    outputMode: options.outputMode,
    clientIo: options.clientIo,
    benchmarkPace: options.cappedWorkRules === 'benchmark',
    buildProfile: environment.buildProfile,
    remainingWallClockMs: () => env.budget.snapshot().remaining.wallClockMs,
  });
  life.taskTools = sandboxTools;
  const toolchainReadiness: SessionTools['toolchainReadiness'] = () => {
    try {
      return checkToolchain(readProject(root.codeRoot));
    } catch {
      return {
        status: 'proposed, not verified',
        error: 'Toolchain scan unavailable: invalid/oversized manifests or Python >=3.11 missing',
      };
    }
  };
  const initialToolchain = toolchainReadiness();
  const installedClients = installedProgramClients([
    root.codeRoot,
    ...(environment.dependencies ? [environment.dependencies] : []),
  ]);
  const benchmarkMode = options.cappedWorkRules === 'benchmark';
  const toolchainSummary =
    ('findings' in initialToolchain
      ? `Compatibility rule findings: ${[...new Set(initialToolchain.findings.map((finding) => finding.rule))].join(', ') || 'none'}${benchmarkMode ? '' : '; use toolchain_check for details'}. Build not verified.`
      : `Toolchain scan unavailable${benchmarkMode ? '' : '; use toolchain_check for details'}. Build not verified.`) +
    (installedClients.length ? ` Installed official program clients: ${installedClients.join(', ')}.` : '');
  const web = options.web
    ? createWeb({
        agentRoot: root.agentRoot,
        sourcesDir: env.sourcesDir,
        ...options.web,
      })
    : undefined;
  // Precedence: host option, env pair, account.
  const knowledgeSource = accountKnowledgeSource({
    pinned: options.knowledge,
    account: () => account.searchCredential(),
  });
  const edgeCheck = edge ? createEdgeCheck(edge) : undefined;
  return {
    taskRoot,
    backend,
    sandboxTools,
    toolchainReadiness,
    toolchainSummary,
    web,
    knowledgeSource,
    edgeCheck,
    chainRpcUrl,
    diagnosisRpcUrl,
  };
}

/** What the main chat and every helper read with: the program reference, the transaction diagnosis and the knowledge tools. */
export function readingExtensions(env: RuntimeEnvironment, tools: SessionTools): ExtensionFactory[] {
  return [
    programReferenceExtension,
    createDiagnosisExtension({
      codeRoot: env.root.codeRoot,
      rpcUrl: tools.diagnosisRpcUrl,
      knowledge: tools.knowledgeSource,
    }),
    ...[createKnowledgeExtension(tools.knowledgeSource)].filter((extension) => extension !== undefined),
  ];
}

/** Composes the pi extensions: proposal and verification when the session has them, guards, trace, budget, the sandbox tools, prompt hooks and knowledge. */
export function createSessionExtensions(
  options: CommonSessionOptions,
  life: SessionLifecycle,
  env: RuntimeEnvironment,
  tools: SessionTools,
  hooks: SessionHooks,
  initiallyKnown: boolean,
  endRunOnProposal?: boolean,
  helpers?: ExtensionFactory,
  injected: readonly ExtensionFactory[] = [],
): ExtensionFactory[] {
  const { taskRoot, knowledgeSource } = tools;
  const benchmarkMode = options.cappedWorkRules === 'benchmark';
  const writeBenchmarkRecipes = async (files: Array<{ name: string; content: string }>) => {
    for (const file of files) {
      if (!/^[A-Za-z0-9._-]+$/.test(file.name)) throw new Error(`unsafe recipe filename: ${file.name}`);
      const encoded = Buffer.from(file.content, 'utf8').toString('base64');
      const written = await tools.sandboxTools.execute(
        ['/bin/sh', '-c', `printf %s '${encoded}' | base64 -d > ${file.name}`],
        undefined,
        10_000,
      );
      if (written.exitCode !== 0) throw new Error(`could not write recipe file ${file.name}`);
    }
  };
  const extra: ExtensionFactory[] = [
    tools.sandboxTools.extension,
    hooks.policy,
    ...(benchmarkMode
      ? [
          createProgramReferenceExtension(writeBenchmarkRecipes),
          ...[createKnowledgeExtension(tools.knowledgeSource, BENCHMARK_KNOWLEDGE_TOOL_NAMES)].filter(
            (extension) => extension !== undefined,
          ),
        ]
      : readingExtensions(env, tools)),
    ...[
      createKnowledgeVisibility(
        knowledgeSource,
        hooks.promptFor,
        () => initiallyKnown,
        benchmarkMode ? BENCHMARK_KNOWLEDGE_TOOL_NAMES : undefined,
      ),
      tools.web?.extension,
      ...(benchmarkMode ? [] : [tools.edgeCheck?.extension]),
      helpers,
    ].filter((extension) => extension !== undefined),
    ...injected,
  ];
  const shared = {
    guards: {
      approveHostCommands: tools.backend.approvesCommands,
      ...(options.toolCallRepetition ? { repetition: options.toolCallRepetition } : {}),
      ...(options.benchmarkProgress
        ? {
            benchmarkProgress: options.benchmarkProgress,
            benchmarkStatus: async () => {
              try {
                const run = await tools.sandboxTools.execute(['./submit-tx', '--status'], undefined, 5_000);
                if (run.exitCode !== 0) return undefined;
                return JSON.parse(run.stdout) as {
                  submissionsLeft?: number;
                  secondsLeft?: number;
                  score?: { submissions?: number };
                };
              } catch {
                return undefined;
              }
            },
          }
        : {}),
    },
    cwd: taskRoot,
    trace: life.trace!,
    protectedPaths: env.protectedFiles.map((file) => join(taskRoot, file)),
    extra,
  };
  return env.contract
    ? createOmsExtensions({
        ...shared,
        budget: env.budget,
        proposer: env.contract.proposer,
        evaluator: env.contract.evaluator,
        endRunOnProposal,
        omitProposeDone: benchmarkMode,
      }).extensions
    : createChatExtensions(shared);
}
