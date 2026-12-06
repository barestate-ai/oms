import { isAbsolute, relative, resolve } from 'node:path';
import type { SessionUpdate, ToolCallContent, ToolCallLocation, ToolKind } from '@agentclientprotocol/sdk';

export interface EventMapperOptions {
  root: string;
  emit: (update: SessionUpdate) => void;
  clean: (text: string) => string;
  readFile?: (absPath: string) => Promise<string | undefined>;
  terminalFor?: (toolCallId: string) => string | undefined;
}

type RecordValue = Record<string, unknown>;

const isRecord = (value: unknown): value is RecordValue =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const bounded = (text: string, limit = 8192): string => (text.length > limit ? text.slice(-limit) : text);

const asString = (value: unknown): string => (typeof value === 'string' ? value : '');

const objectArgs = (value: unknown): RecordValue => (isRecord(value) ? value : {});

const absolutePath = (root: string, path: string): string => (isAbsolute(path) ? path : resolve(root, path));

const pathArg = (args: RecordValue): string => asString(args.path ?? args.file_path ?? args.filePath);

const fileLocation = (toolName: string, args: RecordValue, root: string): ToolCallLocation[] => {
  if (toolName !== 'read' && toolName !== 'edit' && toolName !== 'write') return [];
  const path = pathArg(args);
  if (!path) return [];
  const location: ToolCallLocation = { path: absolutePath(root, path) };
  if (toolName === 'read' && typeof args.offset === 'number' && Number.isFinite(args.offset))
    location.line = args.offset;
  return [location];
};

const firstLine = (text: string): string => text.split('\n', 1)[0]?.trim() ?? '';

const shorten = (text: string, limit = 120): string =>
  text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1))}…`;

const displayPath = (root: string, path: string): string => {
  const absolute = absolutePath(root, path);
  const rel = relative(root, absolute);
  return rel || path;
};

export function toolKind(toolName: string): ToolKind {
  if (toolName.startsWith('mcp__')) return 'other';
  switch (toolName) {
    case 'read':
    case 'read_log':
      return 'read';
    case 'edit':
    case 'write':
      return 'edit';
    case 'bash':
    case 'deps_fetch':
    case 'solana_rpc':
    case 'toolchain_check':
    case 'review':
      return 'execute';
    case 'web_search':
    case 'search_docs':
    case 'solana_docs_search':
    case 'list_topics':
    case 'detect_topics':
    case 'api_lookup':
    case 'idl_lookup':
    case 'list_sources':
    case 'find':
    case 'grep':
    case 'ls':
      return 'search';
    case 'web_fetch':
    case 'source_fetch':
    case 'read_doc':
    case 'get_topic':
    case 'solana_get_documentation':
    case 'solana_list_sections':
    case 'solana_ask':
    case 'decode_error':
      return 'fetch';
    case 'agent':
    case 'update_plan':
      return 'think';
    default:
      return 'other';
  }
}

export function toolTitle(toolName: string, args: unknown, root: string): string {
  const input = objectArgs(args);
  if (toolName === 'bash') {
    return shorten(firstLine(asString(input.command ?? input.cmd)) || 'bash');
  }
  if (toolName === 'read' || toolName === 'edit' || toolName === 'write') {
    const path = pathArg(input);
    const verb = toolName[0]?.toUpperCase() + toolName.slice(1);
    return path ? `${verb} ${displayPath(root, path)}` : verb;
  }
  if (toolName === 'solana_rpc') {
    const action = asString(input.action);
    const cluster = asString(input.cluster);
    return action && cluster ? `Solana RPC: ${action} on ${cluster}` : 'Solana RPC';
  }
  if (toolName === 'web_search') {
    const query = asString(input.query);
    return query ? `Search the web: ${query}` : 'Search the web';
  }
  if (toolName === 'web_fetch') {
    const url = asString(input.url);
    return url ? `Fetch ${url}` : 'Fetch';
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(toolName);
  if (mcp) return `${mcp[1]!}: ${mcp[2]!.replace(/_/g, ' ')}`;
  return toolName.replace(/_/g, ' ');
}

const resultText = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => (isRecord(part) && part.type === 'text' ? asString(part.text) : ''))
      .filter(Boolean)
      .join('\n');
  }
  if (!isRecord(value)) return '';
  if (typeof value.text === 'string') return value.text;
  if (!Array.isArray(value.content)) return '';
  return value.content
    .map((part) => (isRecord(part) && part.type === 'text' ? asString(part.text) : ''))
    .filter(Boolean)
    .join('\n');
};

/** Tool input as the editor sees it: secret-shaped text masked like every other field; dropped if masking breaks it. */
const safeRaw = (value: unknown, clean: (text: string) => string): unknown => {
  try {
    return JSON.parse(clean(JSON.stringify(value)));
  } catch {
    return undefined;
  }
};

interface ToolSnapshot {
  toolName: string;
  args: RecordValue;
  path?: string;
  oldText?: string;
}

export function createEventMapper(o: EventMapperOptions): {
  handle(event: unknown): void;
  /** A command started in the editor's terminal: show it in the tool call while it runs. */
  terminal(toolCallId: string, terminalId: string): void;
  flush(): Promise<void>;
} {
  // One queue for every update: a tool call that waits to snapshot its file still reaches the editor before text the
  // model wrote after it.
  let chain: Promise<void> = Promise.resolve();
  const snapshots = new Map<string, ToolSnapshot>();

  const enqueue = (_toolCallId: string, work: () => Promise<void> | void): void => {
    chain = chain.then(work).catch(() => undefined);
  };

  const emitText = (sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk', text: string): void => {
    enqueue('', () => {
      const cleaned = o.clean(text);
      if (!cleaned) return;
      o.emit({ sessionUpdate, content: { type: 'text', text: cleaned } } as SessionUpdate);
    });
  };

  const handle = (event: unknown): void => {
    if (!isRecord(event)) return;
    if (event.type === 'message_update') {
      const assistantEvent = isRecord(event.assistantMessageEvent) ? event.assistantMessageEvent : undefined;
      if (!assistantEvent) return;
      if (assistantEvent.type === 'text_delta') emitText('agent_message_chunk', asString(assistantEvent.delta));
      else if (assistantEvent.type === 'thinking_delta')
        emitText('agent_thought_chunk', asString(assistantEvent.delta));
      return;
    }

    if (event.type === 'tool_execution_start') {
      const toolCallId = asString(event.toolCallId);
      const toolName = asString(event.toolName);
      if (!toolCallId || !toolName || toolName === 'update_plan') return;
      const args = objectArgs(event.args);
      enqueue(toolCallId, async () => {
        const locations = fileLocation(toolName, args, o.root);
        const path = locations[0]?.path;
        const snapshot: ToolSnapshot = { toolName, args, ...(path ? { path } : {}) };
        if ((toolName === 'edit' || toolName === 'write') && path && o.readFile) {
          try {
            snapshot.oldText = await o.readFile(path);
          } catch {
            snapshot.oldText = undefined;
          }
        }
        snapshots.set(toolCallId, snapshot);
        const baseTitle = toolTitle(toolName, args, o.root);
        const title = firstLine(o.clean(baseTitle)) || baseTitle;
        o.emit({
          sessionUpdate: 'tool_call',
          toolCallId,
          title,
          name: toolName,
          kind: toolKind(toolName),
          status: 'in_progress',
          rawInput: safeRaw(args, o.clean),
          ...(locations.length ? { locations } : {}),
        } as SessionUpdate);
      });
      return;
    }

    if (event.type === 'tool_execution_update') {
      const toolCallId = asString(event.toolCallId);
      if (!toolCallId || asString(event.toolName) === 'update_plan') return;
      enqueue(toolCallId, () => {
        const text = o.clean(bounded(resultText(event.partialResult ?? event.result)));
        o.emit({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: 'in_progress',
          ...(text ? { content: [{ type: 'content', content: { type: 'text', text } }] } : {}),
        } as SessionUpdate);
      });
      return;
    }

    if (event.type === 'tool_execution_end') {
      const toolCallId = asString(event.toolCallId);
      const toolName = asString(event.toolName);
      if (!toolCallId || toolName === 'update_plan') return;
      enqueue(toolCallId, async () => {
        const snapshot = snapshots.get(toolCallId);
        const content: ToolCallContent[] = [];
        if ((toolName === 'edit' || toolName === 'write') && snapshot?.path) {
          let newText: string | undefined;
          if (o.readFile) {
            try {
              newText = await o.readFile(snapshot.path);
            } catch {
              newText = undefined;
            }
          }
          if (newText === undefined && toolName === 'write') newText = asString(snapshot.args.content);
          if (newText !== undefined) {
            content.push({
              type: 'diff',
              path: snapshot.path,
              ...(snapshot.oldText !== undefined ? { oldText: snapshot.oldText } : {}),
              newText,
            });
          }
        }
        if (!content.length) {
          const terminalId = o.terminalFor?.(toolCallId);
          if (terminalId) content.push({ type: 'terminal', terminalId });
          else {
            const text = o.clean(bounded(resultText(event.result)));
            if (text) content.push({ type: 'content', content: { type: 'text', text } });
          }
        }
        o.emit({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: event.isError === true ? 'failed' : 'completed',
          ...(content.length ? { content } : {}),
        } as SessionUpdate);
        snapshots.delete(toolCallId);
      });
    }
  };

  return {
    handle,
    terminal(toolCallId, terminalId) {
      enqueue(toolCallId, () => {
        o.emit({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: 'in_progress',
          content: [{ type: 'terminal', terminalId }],
        } as SessionUpdate);
      });
    },
    async flush() {
      await chain;
    },
  };
}

const replayText = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (isRecord(part) && part.type === 'text' ? asString(part.text) : ''))
    .filter(Boolean)
    .join('\n');
};

export function replayMessages(
  messages: readonly unknown[],
  o: Pick<EventMapperOptions, 'root' | 'clean'>,
): SessionUpdate[] {
  const updates: SessionUpdate[] = [];
  const toolResults = new Map<string, RecordValue>();
  for (const message of messages) {
    if (isRecord(message) && message.role === 'toolResult') toolResults.set(asString(message.toolCallId), message);
  }

  const chunk = (
    sessionUpdate: 'user_message_chunk' | 'agent_message_chunk' | 'agent_thought_chunk',
    text: string,
  ): void => {
    const cleaned = o.clean(text);
    if (!cleaned) return;
    updates.push({ sessionUpdate, content: { type: 'text', text: cleaned } } as SessionUpdate);
  };

  for (const message of messages) {
    if (!isRecord(message)) continue;
    if (message.role === 'user') {
      chunk('user_message_chunk', replayText(message.content));
      continue;
    }
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (!isRecord(part)) continue;
      if (part.type === 'text') chunk('agent_message_chunk', asString(part.text));
      else if (part.type === 'thinking') chunk('agent_thought_chunk', asString(part.thinking ?? part.text));
      else if (part.type === 'toolCall') {
        const toolName = asString(part.name);
        if (toolName === 'update_plan') continue;
        const args = objectArgs(part.arguments);
        const id = asString(part.id);
        const result = toolResults.get(id);
        const text = result ? o.clean(bounded(resultText(result.content ?? result))) : '';
        const locations = fileLocation(toolName, args, o.root);
        const baseTitle = toolTitle(toolName, args, o.root);
        updates.push({
          sessionUpdate: 'tool_call',
          toolCallId: id,
          title: firstLine(o.clean(baseTitle)) || baseTitle,
          name: toolName,
          kind: toolKind(toolName),
          status: result?.isError === true ? 'failed' : 'completed',
          rawInput: safeRaw(args, o.clean),
          ...(locations.length ? { locations } : {}),
          ...(text ? { content: [{ type: 'content', content: { type: 'text', text } }] } : {}),
        } as SessionUpdate);
      }
    }
  }
  return updates;
}
