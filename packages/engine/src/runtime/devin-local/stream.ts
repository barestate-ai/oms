import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  calculateCost,
  collapseSystemMessages,
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  withoutInitialSystemMessage,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { runDevin } from './cli.ts';
import { resolveModelUid } from './models.ts';

const REPLY_BEGIN = '<<<OMS_REPLY_BEGIN>>>';
const REPLY_END = '<<<OMS_REPLY_END>>>';
const TOOL_BEGIN = '<<<OMS_TOOL_CALL>>>';
const TOOL_END = '<<<OMS_END_TOOL_CALL>>>';
/** Devin CLI permission matchers: tool names plus path/MCP scopes, so no native capability stays auto-approved. */
export const DEVIN_DENIED_TOOLS = [
  'exec',
  'read',
  'write',
  'edit',
  'grep',
  'glob',
  'fetch',
  'browser',
  'mcp',
  'mcp__*',
  'Read(/**)',
  'Read(**)',
  'Write(/**)',
  'Write(**)',
];
const ansi = /\x1b(?:\[[0-9;?]*[a-zA-Z]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

interface ToolSpec {
  name: string;
  description: string;
  parameters: unknown;
}

function textOf(content: Message['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (part.type === 'text') return part.text;
      if (part.type === 'image') return '[image omitted: the Devin CLI transport is text-only]';
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function stripFraming(text: string): string {
  return text.replaceAll(REPLY_BEGIN, '').replaceAll(REPLY_END, '');
}

function toolCallText(call: { id: string; name: string; arguments: unknown }): string {
  return `${TOOL_BEGIN}\n${JSON.stringify({ id: call.id, name: call.name, arguments: call.arguments ?? {} })}\n${TOOL_END}`;
}

function flatten(context: TranscriptContext): { prompt: string; tools: ToolSpec[] } {
  const transcript = collapseSystemMessages(context);
  const system = getCurrentSystemPrompt(transcript.messages);
  const tools = getCurrentTools(transcript.messages).map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));
  const parts: string[] = [];
  for (const message of withoutInitialSystemMessage(transcript.messages)) {
    if (message.role === 'user') parts.push(`User:\n${textOf(message.content)}`);
    else if (message.role === 'assistant') {
      const text: string[] = [];
      const calls: string[] = [];
      for (const part of message.content) {
        if (part.type === 'text') text.push(part.text);
        if (part.type === 'toolCall') calls.push(toolCallText(part));
      }
      parts.push(`Assistant:\n${[text.join('\n'), ...calls].filter(Boolean).join('\n')}`);
    } else if (message.role === 'toolResult') {
      parts.push(`Tool result for ${message.toolCallId}:\n${textOf(message.content)}`);
    }
  }
  const preamble = `OMS, a separate coding-agent harness, is relaying its full conversation to you through the Devin CLI. Write only the assistant's next reply.

Rules:
- Do not use your own native tools, files, shell, browser, subagents, or workspace capabilities. This is a stateless model transport in an empty directory.
- OMS owns all tool execution. Its available tools are declared below as JSON schemas. When the next step is a tool call, emit one block per call in exactly this form:
${TOOL_BEGIN}
{"id":"call_1","name":"tool_name","arguments":{}}
${TOOL_END}
- Arguments must be one JSON object valid for that tool schema. Put any ordinary assistant text outside tool-call blocks.
- Wrap the entire completion, including any tool-call blocks, between exact lines ${REPLY_BEGIN} and ${REPLY_END}.
- Do not mention or explain this transport framing.

System instructions:
${system ?? '(none)'}

Tool declarations:
${tools.length ? JSON.stringify(tools, null, 2) : '[]'}

Conversation:
${parts.join('\n\n')}`;
  return { prompt: preamble, tools };
}

function extractReply(stdout: string): string {
  const clean = stdout.replace(ansi, '');
  const at = clean.lastIndexOf(REPLY_BEGIN);
  if (at === -1) return stripFraming(clean).trim();
  const rest = clean.slice(at + REPLY_BEGIN.length);
  const end = rest.indexOf(REPLY_END);
  return stripFraming(end === -1 ? rest : rest.slice(0, end)).trim();
}

interface ParsedCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

const TOOL_CALL_ID_MAX = 64;

function normalizeToolCallId(value: unknown, sequence: number, used: Set<string>): string {
  const normalized =
    typeof value === 'string'
      ? value
          .trim()
          .replace(/[^A-Za-z0-9_-]+/g, '_')
          .replace(/^_+|_+$/g, '')
          .slice(0, TOOL_CALL_ID_MAX)
      : '';
  const base = normalized || `devin_call_${sequence}`;
  let id = base;
  for (let suffix = 2; used.has(id); suffix += 1) {
    const end = `_${suffix}`;
    id = `${base.slice(0, TOOL_CALL_ID_MAX - end.length)}${end}`;
  }
  used.add(id);
  return id;
}

function priorToolCallIds(context: TranscriptContext): Set<string> {
  const used = new Set<string>();
  for (const message of context.messages) {
    if (message.role !== 'assistant') continue;
    for (const part of message.content) {
      if (part.type === 'toolCall') used.add(part.id);
    }
  }
  return used;
}

function parseCompletion(
  reply: string,
  tools: ToolSpec[],
  usedIds: Set<string>,
): { text: string; calls: ParsedCall[] } {
  const names = new Set(tools.map((tool) => tool.name));
  const calls: ParsedCall[] = [];
  let text = '';
  let cursor = 0;
  let sequence = 0;
  while (true) {
    const begin = reply.indexOf(TOOL_BEGIN, cursor);
    if (begin === -1) {
      text += reply.slice(cursor);
      break;
    }
    text += reply.slice(cursor, begin);
    const end = reply.indexOf(TOOL_END, begin + TOOL_BEGIN.length);
    if (end === -1) {
      text += reply.slice(begin);
      break;
    }
    const raw = reply.slice(begin + TOOL_BEGIN.length, end).trim();
    try {
      const parsed = JSON.parse(raw) as Partial<ParsedCall>;
      if (
        typeof parsed.name === 'string' &&
        names.has(parsed.name) &&
        parsed.arguments &&
        typeof parsed.arguments === 'object' &&
        !Array.isArray(parsed.arguments)
      ) {
        calls.push({
          id: normalizeToolCallId(parsed.id, ++sequence, usedIds),
          name: parsed.name,
          arguments: parsed.arguments as Record<string, unknown>,
        });
      } else {
        text += raw;
      }
    } catch {
      text += raw;
    }
    cursor = end + TOOL_END.length;
  }
  return { text: text.trim(), calls };
}

function numberField(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Lowercase alphanumerics only, so `SWE-2 High` and `swe-2-high` compare equal. */
function identity(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** `swe-2-high` -> `swe-2`: the model family a reasoning/speed variant belongs to. */
function familyStem(uid: string): string {
  return uid
    .replace(/-(none|minimal|low|medium|high|xhigh|max)(-(priority|fast))?$/i, '')
    .replace(/-thinking(-1m)?$/i, '');
}

/**
 * Returns the first trajectory model that is not the requested variant or a sibling variant of its family
 * (same family rates), or `undefined` when every charged generation is verified. A charged generation with no
 * model identity cannot be verified and counts as a substitution.
 */
export function unverifiedGenerationModel(
  usedModels: readonly string[],
  requestedUid: string,
  model: Pick<Model<Api>, 'id' | 'thinkingLevelMap'>,
): string | undefined {
  const uids = [
    requestedUid,
    model.id,
    ...Object.values(model.thinkingLevelMap ?? {}).filter((v) => typeof v === 'string'),
  ];
  const allowed = new Set(uids.flatMap((uid) => [identity(uid), identity(familyStem(uid))]));
  for (const used of usedModels) {
    if (!used) return 'unknown';
    if (!allowed.has(identity(used))) return used;
  }
  return undefined;
}

/** Parse the subset of ATIF usage exported by the CLI. Missing usage is zero; zero is then fail-closed in metering. */
function parseUsage(raw: string): {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Every distinct model that generated a charged step ('' when a charged step names none). */
  models: string[];
} {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  const models = new Set<string>();
  try {
    const doc = JSON.parse(raw) as { agent?: unknown; steps?: unknown };
    const agentModel = typeof record(doc.agent).model_name === 'string' ? String(record(doc.agent).model_name) : '';
    for (const item of Array.isArray(doc.steps) ? doc.steps : []) {
      const step = record(item);
      const metadata = record(step.metadata);
      if (metadata.is_user_input === true || step.source === 'user') continue;
      const native = record(metadata.metrics);
      const standard = record(step.metrics);
      // Per step: native `generation_model`, then the ATIF `step.model_name`, then the trajectory default.
      const stepModel = [metadata.generation_model, step.model_name, agentModel].find(
        (candidate): candidate is string => typeof candidate === 'string' && candidate.trim() !== '',
      );
      if (Object.keys(native).length || Object.keys(standard).length) models.add(stepModel ?? '');
      if (Object.keys(native).length) {
        const model = (stepModel ?? '').toLowerCase();
        const additive = model.includes('claude') || model.includes('fable') || model.includes('anthropic');
        const stepInput = numberField(native.input_tokens);
        const stepOutput = numberField(native.output_tokens);
        const stepWrite = numberField(native.cache_creation_tokens);
        const stepRead = numberField(native.cache_read_tokens);
        input += additive ? stepInput : Math.max(0, stepInput - stepRead - stepWrite);
        output += stepOutput;
        cacheRead += stepRead;
        cacheWrite += stepWrite;
      } else if (Object.keys(standard).length) {
        const prompt = numberField(standard.prompt_tokens);
        const extra = record(standard.extra);
        const read = Math.max(numberField(standard.cached_tokens), numberField(extra.cache_read_input_tokens));
        const write = numberField(extra.cache_creation_input_tokens);
        input += Math.max(0, prompt - read - write);
        output += numberField(standard.completion_tokens);
        cacheRead += read;
        cacheWrite += write;
      }
    }
  } catch {}
  return { input, output, cacheRead, cacheWrite, models: [...models] };
}

async function executePrompt(
  prompt: string,
  modelUid: string,
  signal: AbortSignal | undefined,
  workspace: string,
  onLaunch?: () => void,
): Promise<{ reply: string; usage: ReturnType<typeof parseUsage>; stderr: string }> {
  if (signal?.aborted) throw new Error('Devin request cancelled');
  const dir = await mkdtemp(join(tmpdir(), 'oms-devin-turn-'));
  try {
    const promptPath = join(dir, 'prompt.txt');
    const exportPath = join(dir, 'trajectory.json');
    await mkdir(join(dir, '.devin'), { recursive: true });
    await writeFile(
      join(dir, '.devin/config.json'),
      JSON.stringify({
        // Every native tool is denied: `normal` mode auto-approves read-only tools (read, grep, glob), which
        // would otherwise search host paths outside OMS's filesystem controls. OMS tools reach the model only
        // through the structured tool-call protocol in the prompt.
        permissions: { deny: DEVIN_DENIED_TOOLS, ask: [], allow: [] },
      }),
      { mode: 0o600 },
    );
    await writeFile(promptPath, prompt, { mode: 0o600 });
    const result = await runDevin(
      [
        '-p',
        '--prompt-file',
        promptPath,
        '--model',
        modelUid,
        '--export',
        exportPath,
        '--permission-mode',
        'normal',
        '--respect-workspace-trust',
        'false',
      ],
      { cwd: dir, timeoutMs: 10 * 60_000, signal, workspace, onLaunch },
    );
    if (result.code !== 0)
      throw new Error((result.stderr || result.stdout).trim().slice(0, 800) || `devin exited ${result.code}`);
    let exported = '';
    try {
      exported = await import('node:fs/promises').then((fs) => fs.readFile(exportPath, 'utf8'));
    } catch {}
    return { reply: extractReply(result.stdout), usage: parseUsage(exported), stderr: result.stderr };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export function streamDevin(
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions & { onDevinLaunch?: () => void },
  workspace = process.cwd(),
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  void (async () => {
    const output: AssistantMessage = {
      role: 'assistant',
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: Date.now(),
    };
    try {
      stream.push({ type: 'start', partial: output });
      const { prompt, tools } = flatten(context);
      const modelUid = resolveModelUid(model.id, model.thinkingLevelMap, options?.reasoning);
      const result = await executePrompt(prompt, modelUid, options?.signal, workspace, options?.onDevinLaunch);
      if (!result.reply) throw new Error('Devin returned an empty response');
      const parsed = parseCompletion(result.reply, tools, priorToolCallIds(context));
      if (parsed.text) {
        output.content.push({ type: 'text', text: parsed.text });
        stream.push({ type: 'text_start', contentIndex: 0, partial: output });
        stream.push({ type: 'text_delta', contentIndex: 0, delta: parsed.text, partial: output });
        stream.push({ type: 'text_end', contentIndex: 0, content: parsed.text, partial: output });
      }
      for (const call of parsed.calls) {
        output.content.push({ type: 'toolCall', id: call.id, name: call.name, arguments: call.arguments as never });
        const contentIndex = output.content.length - 1;
        stream.push({ type: 'toolcall_start', contentIndex, partial: output });
        stream.push({
          type: 'toolcall_end',
          contentIndex,
          toolCall: { type: 'toolCall', id: call.id, name: call.name, arguments: call.arguments as never },
          partial: output,
        });
      }
      output.stopReason = parsed.calls.length ? 'toolUse' : 'stop';
      // Tokens are priced at the requested family's rates, so a trajectory generated by any other model must
      // not settle as known usage. Naming it as the response model makes metered settlement refuse the charge.
      const substituted = unverifiedGenerationModel(result.usage.models, modelUid, model);
      if (substituted !== undefined) output.responseModel = substituted;
      output.usage.input = result.usage.input;
      output.usage.output = result.usage.output;
      output.usage.cacheRead = result.usage.cacheRead;
      output.usage.cacheWrite = result.usage.cacheWrite;
      output.usage.totalTokens =
        result.usage.input + result.usage.output + result.usage.cacheRead + result.usage.cacheWrite;
      calculateCost(model, output.usage);
      stream.push({ type: 'done', reason: output.stopReason as 'stop' | 'toolUse', message: output });
      stream.end();
    } catch (error) {
      output.stopReason = options?.signal?.aborted ? 'aborted' : 'error';
      output.errorMessage = error instanceof Error ? error.message : String(error);
      stream.push({ type: 'error', reason: output.stopReason as 'aborted' | 'error', error: output });
      stream.end();
    }
  })();
  return stream;
}
