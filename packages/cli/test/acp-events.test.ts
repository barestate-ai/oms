import assert from 'node:assert/strict';
import { mkdtemp, readFile as readFileFromDisk, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PlanEntry, SessionUpdate } from '@agentclientprotocol/sdk';
import { createEventMapper, replayMessages, toolKind, toolTitle, type EventMapperOptions } from '../src/acp/events.ts';
import { createPlanExtension, PLAN_TOOL_NAME } from '../src/acp/plan-tool.ts';

const cleanTestOutput = (text: string): string => text.replace(/sk-[A-Za-z0-9]+/g, '[secret]');

const collect = (root: string, options: Partial<EventMapperOptions> = {}) => {
  const updates: SessionUpdate[] = [];
  const mapper = createEventMapper({
    root,
    emit: (update) => updates.push(update),
    clean: cleanTestOutput,
    ...options,
  });
  return { mapper, updates };
};

const updatesOfType = (updates: SessionUpdate[], sessionUpdate: string) =>
  updates.filter((update) => update.sessionUpdate === sessionUpdate);

test('acp events map text and thinking deltas to streamed chunks', async () => {
  const { mapper, updates } = collect('/tmp');
  mapper.handle({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'hello' },
  });
  mapper.handle({
    type: 'message_update',
    assistantMessageEvent: { type: 'thinking_delta', contentIndex: 1, delta: 'considering' },
  });
  await mapper.flush();

  assert.deepEqual(
    updates.map((update) => update.sessionUpdate),
    ['agent_message_chunk', 'agent_thought_chunk'],
  );
  assert.equal((updates[0]! as { content: { text: string } }).content.text, 'hello');
  assert.equal((updates[1] as { content: { text: string } }).content.text, 'considering');
});

test('acp events map a bash tool to execute and complete with text', async () => {
  const { mapper, updates } = collect('/tmp');
  mapper.handle({
    type: 'tool_execution_start',
    toolCallId: 'bash-1',
    toolName: 'bash',
    args: { command: 'echo hi\npwd' },
  });
  mapper.handle({
    type: 'tool_execution_update',
    toolCallId: 'bash-1',
    toolName: 'bash',
    args: { command: 'echo hi' },
    partialResult: { content: [{ type: 'text', text: 'working' }] },
  });
  mapper.handle({
    type: 'tool_execution_end',
    toolCallId: 'bash-1',
    toolName: 'bash',
    result: { content: [{ type: 'text', text: 'done' }] },
    isError: false,
  });
  await mapper.flush();

  const start = updatesOfType(updates, 'tool_call')[0]! as Record<string, unknown>;
  assert.equal(start.kind, 'execute');
  assert.equal(start.title, 'echo hi');
  assert.equal(start.status, 'in_progress');

  const end = updatesOfType(updates, 'tool_call_update').at(-1) as Record<string, unknown>;
  assert.equal(end.status, 'completed');
  assert.equal(end.rawOutput, undefined, 'raw tool output never reaches the editor unmasked');
  assert.equal(((end.content as never[])[0]! as { content: { text: string } }).content.text, 'done');
});

test('acp events suppress update_plan as a normal tool call', async () => {
  const { mapper, updates } = collect('/tmp');
  mapper.handle({ type: 'tool_execution_start', toolCallId: 'plan-1', toolName: 'update_plan', args: { entries: [] } });
  mapper.handle({
    type: 'tool_execution_end',
    toolCallId: 'plan-1',
    toolName: 'update_plan',
    result: {},
    isError: false,
  });
  await mapper.flush();
  assert.equal(updates.length, 0);
});

test('acp events edit produces a diff with new text and a location', async () => {
  const root = await mkdtemp(join(tmpdir(), 'acp-events-'));
  try {
    const file = join(root, 'file.txt');
    await writeFile(file, 'old\n');
    const readFile = async (path: string) => {
      try {
        return await readFileFromDisk(path, 'utf8');
      } catch {
        return undefined;
      }
    };
    const { mapper, updates } = collect(root, { readFile });

    mapper.handle({ type: 'tool_execution_start', toolCallId: 'edit-1', toolName: 'edit', args: { path: 'file.txt' } });
    await mapper.flush();
    await writeFile(file, 'new\n');
    mapper.handle({
      type: 'tool_execution_end',
      toolCallId: 'edit-1',
      toolName: 'edit',
      result: { content: [{ type: 'text', text: 'edited' }], details: { diff: 'diff' } },
      isError: false,
    });
    await mapper.flush();

    const start = updatesOfType(updates, 'tool_call')[0]! as Record<string, unknown>;
    assert.equal(start.kind, 'edit');
    assert.equal(start.title, 'Edit file.txt');
    assert.deepEqual(start.locations, [{ path: file }]);

    const end = updatesOfType(updates, 'tool_call_update')[0]! as Record<string, unknown>;
    const diff = (end.content as never[])[0]! as Record<string, unknown>;
    assert.equal(diff.type, 'diff');
    assert.equal(diff.path, file);
    assert.equal(diff.oldText, 'old\n');
    assert.equal(diff.newText, 'new\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('acp events write creating a file produces a diff without old text', async () => {
  const root = await mkdtemp(join(tmpdir(), 'acp-events-'));
  try {
    const file = join(root, 'created.txt');
    const readFile = async (path: string) => {
      try {
        return await readFileFromDisk(path, 'utf8');
      } catch {
        return undefined;
      }
    };
    const { mapper, updates } = collect(root, { readFile });

    mapper.handle({
      type: 'tool_execution_start',
      toolCallId: 'write-1',
      toolName: 'write',
      args: { path: 'created.txt', content: 'created\n' },
    });
    await mapper.flush();
    await writeFile(file, 'created\n');
    mapper.handle({
      type: 'tool_execution_end',
      toolCallId: 'write-1',
      toolName: 'write',
      result: { content: [{ type: 'text', text: 'written' }], details: { created: true } },
      isError: false,
    });
    await mapper.flush();

    const end = updatesOfType(updates, 'tool_call_update')[0]! as Record<string, unknown>;
    const diff = (end.content as never[])[0]! as Record<string, unknown>;
    assert.equal(diff.type, 'diff');
    assert.equal(diff.path, file);
    assert.equal('oldText' in diff, false);
    assert.equal(diff.newText, 'created\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('acp events failed tools end with failed status', async () => {
  const { mapper, updates } = collect('/tmp');
  mapper.handle({ type: 'tool_execution_start', toolCallId: 'grep-1', toolName: 'grep', args: { pattern: 'x' } });
  mapper.handle({
    type: 'tool_execution_end',
    toolCallId: 'grep-1',
    toolName: 'grep',
    result: { content: [{ type: 'text', text: 'no matches' }] },
    isError: true,
  });
  await mapper.flush();
  const end = updatesOfType(updates, 'tool_call_update')[0]! as Record<string, unknown>;
  assert.equal(end.status, 'failed');
});

test('acp events use terminal content when terminalFor has a terminal', async () => {
  const { mapper, updates } = collect('/tmp', { terminalFor: (id) => (id === 'bash-term' ? 'terminal-1' : undefined) });
  mapper.handle({
    type: 'tool_execution_start',
    toolCallId: 'bash-term',
    toolName: 'bash',
    args: { command: 'npm test' },
  });
  mapper.handle({
    type: 'tool_execution_end',
    toolCallId: 'bash-term',
    toolName: 'bash',
    result: { content: [{ type: 'text', text: 'ok' }] },
    isError: false,
  });
  await mapper.flush();
  const end = updatesOfType(updates, 'tool_call_update')[0]! as Record<string, unknown>;
  assert.deepEqual(end.content, [{ type: 'terminal', terminalId: 'terminal-1' }]);
});

test('acp event helpers classify solana rpc and format mcp titles', () => {
  assert.equal(toolKind('solana_rpc'), 'execute');
  assert.equal(toolKind('web_fetch'), 'fetch');
  assert.equal(toolTitle('mcp__github__create_issue', {}, '/tmp'), 'github: create issue');
});

test('acp events run output through clean before emission', async () => {
  const { mapper, updates } = collect('/tmp');
  mapper.handle({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'token sk-12345' },
  });
  mapper.handle({
    type: 'tool_execution_start',
    toolCallId: 'bash-clean',
    toolName: 'bash',
    args: { command: 'echo hi' },
  });
  mapper.handle({
    type: 'tool_execution_end',
    toolCallId: 'bash-clean',
    toolName: 'bash',
    result: { content: [{ type: 'text', text: 'leak sk-abcdef' }] },
    isError: false,
  });
  await mapper.flush();

  const chunk = updatesOfType(updates, 'agent_message_chunk')[0]! as { content: { text: string } };
  assert.equal(chunk.content.text, 'token [secret]');
  const end = updatesOfType(updates, 'tool_call_update')[0]! as Record<string, unknown>;
  assert.equal(((end.content as never[])[0]! as { content: { text: string } }).content.text, 'leak [secret]');
});

test('acp events buffer split secrets before masking streamed text', async () => {
  const { mapper, updates } = collect('/tmp');
  mapper.handle({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'token sk-ab' },
  });
  mapper.handle({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'cdef' },
  });
  mapper.handle({ type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 0 } });
  await mapper.flush();
  const chunks = updatesOfType(updates, 'agent_message_chunk') as Array<{ content: { text: string } }>;
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0]!.content.text, 'token [secret]');
  assert.equal(JSON.stringify(chunks).includes('sk-ab'), false);
});

test('acp events mask env assignments in diffs and omit diffs for failed writes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'acp-events-env-'));
  try {
    const file = join(root, '.env');
    const content = 'PUBLIC=value\nTOKEN=secret\n';
    const { mapper, updates } = collect(root, { readFile: async () => content });
    mapper.handle({
      type: 'tool_execution_start',
      toolCallId: 'write-env',
      toolName: 'write',
      args: { path: '.env', content },
    });
    mapper.handle({
      type: 'tool_execution_end',
      toolCallId: 'write-env',
      toolName: 'write',
      result: { content: [{ type: 'text', text: 'written' }] },
      isError: false,
    });
    mapper.handle({
      type: 'tool_execution_start',
      toolCallId: 'write-failed',
      toolName: 'write',
      args: { path: 'created.txt', content: 'never saved' },
    });
    mapper.handle({
      type: 'tool_execution_end',
      toolCallId: 'write-failed',
      toolName: 'write',
      result: { content: [{ type: 'text', text: 'denied' }] },
      isError: true,
    });
    await mapper.flush();

    const start = updatesOfType(updates, 'tool_call')[0]! as Record<string, unknown>;
    assert.equal(JSON.stringify(start.rawInput).includes('value'), false);
    const first = updatesOfType(updates, 'tool_call_update')[0]! as Record<string, unknown>;
    const diff = (first.content as never[])[0]! as Record<string, unknown>;
    assert.equal(diff.type, 'diff');
    assert.equal(String(diff.newText).includes('value'), false);
    assert.match(String(diff.newText), /PUBLIC=••••/);
    const failed = updatesOfType(updates, 'tool_call_update')[1]! as Record<string, unknown>;
    assert.equal(failed.status, 'failed');
    assert.equal(((failed.content as never[])[0]! as Record<string, unknown>).type, 'content');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('acp replayMessages replays text, thinking and completed tool calls', () => {
  const updates = replayMessages(
    [
      { role: 'user', content: 'please inspect', timestamp: 1 },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'I will inspect it' },
          { type: 'thinking', thinking: 'first read the file' },
          { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'ls' } },
        ],
        timestamp: 2,
      },
      {
        role: 'toolResult',
        toolCallId: 'call-1',
        toolName: 'bash',
        content: [{ type: 'text', text: 'missing' }],
        isError: true,
        timestamp: 3,
      },
    ],
    { root: '/tmp', clean: cleanTestOutput },
  );

  assert.deepEqual(
    updates.map((update) => update.sessionUpdate),
    ['user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk', 'tool_call'],
  );
  const call = updates[3]! as Record<string, unknown>;
  assert.equal(call.toolCallId, 'call-1');
  assert.equal(call.kind, 'execute');
  assert.equal(call.status, 'failed');
  assert.equal(((call.content as never[])[0]! as { content: { text: string } }).content.text, 'missing');
});

test('acp plan extension invokes onPlan and defaults priority', async () => {
  let registered: any;
  let planned: PlanEntry[] = [];
  const extension = createPlanExtension((entries) => {
    planned = entries;
  });
  extension({
    registerTool: (tool: unknown) => {
      registered = tool;
    },
  } as never);

  assert.equal(registered?.name, PLAN_TOOL_NAME);
  const result = await registered?.execute(
    'plan-call',
    { entries: [{ content: 'implement mapper', status: 'in_progress' }] },
    undefined,
    undefined,
    {},
  );

  assert.equal(planned.length, 1);
  assert.deepEqual(planned[0], { content: 'implement mapper', status: 'in_progress', priority: 'medium' });
  assert.equal(result?.content[0]?.text, 'Plan updated.');
});

test('acp events keep tool calls ahead of later text and mask raw input', async () => {
  const updates: SessionUpdate[] = [];
  const mapper = createEventMapper({
    root: '/tmp',
    emit: (update) => updates.push(update),
    clean: (text) => text.replaceAll('TOP_SECRET_VALUE', '[masked]'),
    readFile: () => new Promise((resolve) => setTimeout(() => resolve('old'), 20)),
  });
  mapper.handle({
    type: 'tool_execution_start',
    toolCallId: 'w',
    toolName: 'write',
    args: { path: 'a.txt', content: 'API_TOKEN=TOP_SECRET_VALUE' },
  });
  mapper.handle({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'after' },
  });
  await mapper.flush();
  assert.deepEqual(
    updates.map((update) => update.sessionUpdate),
    ['tool_call', 'agent_message_chunk'],
  );
  assert.doesNotMatch(JSON.stringify(updates[0]), /TOP_SECRET_VALUE/);
});
