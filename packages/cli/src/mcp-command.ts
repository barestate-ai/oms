import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { resolve } from 'node:path';
import {
  accountKnowledgeSource,
  callKnowledgeTool,
  checkToolchain,
  decodeProgramError,
  diagnose,
  lookupProgramReference,
  omsReleaseVersion,
  parseErrorCode,
  readLocalIdls,
  readProject,
  verifyProject,
  wrapUntrusted,
  type OmsAccountControls,
} from '@oms/engine';
import { z } from 'zod';
import { accountControls } from './account-command.ts';

const text = (value: string, isError = false) => ({ content: [{ type: 'text' as const, text: value }], isError });
const json = (value: unknown, isError = false) => text(JSON.stringify(value), isError);
const localRead = { readOnlyHint: true, openWorldHint: false };
const hostedRead = { readOnlyHint: true, openWorldHint: true };
const project = z.string().optional().describe('Project directory; defaults to the MCP server working directory');
const limit = z.number().int().min(1).max(20).optional();
const hosted = {
  search_docs: [
    'Search the hosted, versioned Solana documentation.',
    { query: z.string(), source: z.string().optional(), topic: z.string().optional(), limit },
  ],
  api_lookup: ['Look up a Solana API signature.', { name: z.string(), package: z.string().optional(), limit }],
  idl_lookup: ['Look up a core program IDL or an item in it.', { program: z.string(), item: z.string().optional() }],
  get_topic: ['Read a Solana topic card.', { topic: z.string() }],
} as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

export async function runMcp(folder: string, stateRoot: string): Promise<void> {
  const stop = new AbortController();
  const server = new McpServer({ name: 'oh-my-sol', version: omsReleaseVersion() });
  let account: OmsAccountControls | undefined;
  const controls = () =>
    (account ??= accountControls(stateRoot, stop.signal, {
      clientId: 'oms-mcp',
      openBrowser: async () => {},
    }));
  const knowledge = accountKnowledgeSource({ account: () => controls().searchCredential() });
  const root = (dir?: string) => resolve(folder, dir ?? '.');
  let loginPending = false;
  let loginError: string | undefined;

  server.registerTool(
    'verify',
    {
      description:
        'Build, deploy and test a Solana project on a fresh local Surfpool chain. Runs project code and can fetch build dependencies.',
      inputSchema: { project, minutes: z.number().positive().optional() },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async ({ project, minutes }, { signal }) => {
      const timeoutMs = minutes === undefined ? undefined : Math.round(minutes * 60_000);
      if (timeoutMs !== undefined && !(timeoutMs >= 1 && timeoutMs <= 2_147_483_647))
        return text('Invalid verification timeout.', true);
      const result = await verifyProject({
        project: root(project),
        timeoutMs,
        signal: AbortSignal.any([stop.signal, signal]),
      });
      return json(result, result.status === 'fail');
    },
  );
  server.registerTool(
    'toolchain_check',
    {
      description: 'Read the Solana build toolchain and check project compatibility.',
      inputSchema: { project },
      annotations: localRead,
    },
    async ({ project }) => json(checkToolchain(readProject(root(project)))),
  );
  server.registerTool(
    'decode_error',
    {
      description: 'Decode a decimal, hex, or logged program error using built-in tables and local IDLs.',
      inputSchema: { code: z.string(), program: z.string().optional(), project },
      annotations: localRead,
    },
    async ({ code, program, project }) => {
      const parsed = parseErrorCode(code);
      if (parsed === undefined) return text('Supply a decimal or hexadecimal custom program error code.', true);
      return json(decodeProgramError(parsed, program, readLocalIdls(root(project))));
    },
  );
  server.registerTool(
    'diagnose',
    {
      description: 'Explain failing Solana command output offline using the local project IDLs.',
      inputSchema: { output: z.string(), project },
      annotations: localRead,
    },
    async ({ output, project }) => text((await diagnose(output, { idls: () => readLocalIdls(root(project)) })) ?? ''),
  );
  server.registerTool(
    'program_reference',
    {
      description: 'Look up a bundled Solana program or instruction reference.',
      inputSchema: { program: z.string(), instruction: z.string().optional() },
      annotations: localRead,
    },
    async ({ program, instruction }) => text(lookupProgramReference(program, instruction)),
  );

  for (const [name, [description, inputSchema]] of Object.entries(hosted)) {
    server.registerTool(
      name,
      { description, inputSchema, annotations: hostedRead },
      async (args: unknown, { signal }: { signal: AbortSignal }) => {
        const config = knowledge();
        if (!config) return text('Sign in with the sign_in tool to use the hosted Solana knowledge service.', true);
        return text(
          wrapUntrusted(name, await callKnowledgeTool(config, name, args, AbortSignal.any([stop.signal, signal]))),
        );
      },
    );
  }

  server.registerTool(
    'sign_in',
    {
      description: 'Start OMS device sign-in. Open the returned URL, enter the code, then check account_status.',
      inputSchema: {},
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async () => {
      if (loginPending) return text('An OMS sign-in is already pending.', true);
      const account = controls();
      const grant = deferred<Parameters<Parameters<OmsAccountControls['login']>[0]['showDevice']>[0]>();
      loginPending = true;
      loginError = undefined;
      void account
        .login({ showDevice: grant.resolve, notice: () => {} }, stop.signal)
        .catch((error: unknown) => {
          loginError = error instanceof Error ? error.message : 'OMS sign-in failed.';
          grant.reject(new Error(loginError));
        })
        .finally(() => {
          loginPending = false;
        });
      return json(await grant.promise);
    },
  );
  server.registerTool(
    'account_status',
    {
      description: 'Report the current OMS account state and email, if signed in.',
      inputSchema: {},
      annotations: hostedRead,
    },
    async (_args, { signal }) => {
      const account = controls();
      if (loginPending) return json({ state: 'sign-in-pending' });
      await account.refresh(signal).catch(() => {});
      const { state, email, message } = account.snapshot();
      return json({ state, email, message: message ?? loginError });
    },
  );

  const transport = new StdioServerTransport();
  const closed = deferred<void>();
  const close = () => {
    stop.abort();
    closed.resolve();
  };
  server.server.onclose = close;
  process.stdin.once('end', close);
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  try {
    await server.connect(transport);
    await closed.promise;
  } finally {
    close();
    process.stdin.off('end', close);
    process.off('SIGINT', close);
    process.off('SIGTERM', close);
    await server.close();
  }
}
