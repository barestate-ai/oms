import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { redactTranscriptReasoningSignatures, writeAgentActionLog } from '../src/agent-action-log.ts';

test('codex action logging preserves commands, outputs, failures and submit behavior in a normalized ledger', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oms-action-log-'));
  try {
    const stdout = [
      JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'agent_message', phase: 'commentary', text: 'building' },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          type: 'command_execution',
          command: '/usr/bin/bash -lc "node build.mjs && ./submit-tx AAA="',
          aggregated_output: 'full command output\nwith every line\n{"ok":true,"newPairs":[]}',
          exit_code: 1,
          status: 'completed',
        },
      }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } }),
    ].join('\n');
    const artifacts = writeAgentActionLog({ harness: 'codex', source: stdout, outDir: dir });
    const actions = readFileSync(artifacts.actionsPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(actions[1].kind, 'message');
    assert.equal(actions[2].kind, 'command');
    assert.equal(actions[2].command, '/usr/bin/bash -lc "node build.mjs && ./submit-tx AAA="');
    assert.equal(actions[2].output, 'full command output\nwith every line\n{"ok":true,"newPairs":[]}');
    assert.equal(actions[2].exitCode, 1);
    assert.equal(actions[3].kind, 'turn');
    const summary = JSON.parse(readFileSync(artifacts.summaryPath, 'utf8'));
    assert.equal(summary.commands.total, 1);
    assert.equal(summary.commands.failed, 1);
    assert.equal(summary.submissionCommands, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('oms action logging preserves full tool inputs and results but not encrypted reasoning signatures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oms-action-log-'));
  try {
    const message = (value: unknown) => JSON.stringify({ type: 'message', message: value });
    const transcript = [
      message({ role: 'system', content: '', sections: { preamble: 'hidden system setup' } }),
      message({ role: 'user', content: [{ type: 'text', text: 'benchmark continuation facts' }] }),
      message({
        role: 'assistant',
        providerThinkingLevel: 'medium',
        usage: { input: 10, output: 4, cacheRead: 8, reasoning: 3, totalTokens: 14 },
        durationMs: 123,
        content: [
          {
            type: 'thinking',
            thinking: 'visible reasoning summary',
            thinkingSignature: '{"encrypted_content":"secret-looking ciphertext"}',
          },
          {
            type: 'toolCall',
            id: 'call-1',
            name: 'measured_submit_tx',
            arguments: { transactionFile: 'tx.b64', family: 'system', expectedNewPairs: 2 },
          },
        ],
      }),
      message({
        role: 'toolResult',
        toolCallId: 'call-1',
        toolName: 'measured_submit_tx',
        isError: false,
        durationMs: 55,
        content: [
          {
            type: 'text',
            text: '{"executed":false,"reason":"simulation-failed","error":"bad instruction"}\n\nMeasured-action scoreboard:\nfacts',
          },
        ],
      }),
    ].join('\n');
    const artifacts = writeAgentActionLog({ harness: 'oms', source: transcript, outDir: dir });
    const raw = readFileSync(artifacts.actionsPath, 'utf8');
    const actions = raw
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(actions[0].kind, 'user');
    assert.equal(actions[1].kind, 'reasoning');
    assert.equal(actions[1].text, 'visible reasoning summary');
    assert.equal(actions[2].kind, 'tool_call');
    assert.deepEqual(actions[2].arguments, { transactionFile: 'tx.b64', family: 'system', expectedNewPairs: 2 });
    assert.equal(actions[2].usage.cacheRead, 8);
    assert.equal(actions[3].kind, 'tool_result');
    assert.match(actions[3].output, /bad instruction/);
    assert.doesNotMatch(raw, /thinkingSignature|encrypted_content|secret-looking ciphertext/);
    const summary = JSON.parse(readFileSync(artifacts.summaryPath, 'utf8'));
    assert.equal(summary.toolCalls.measured_submit_tx, 1);
    assert.equal(summary.measuredSubmit.entries.simulationFailed, 1);
    assert.equal(summary.reasoningBlocks, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('oms action summaries separate measured submit calls from batch entry outcomes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oms-action-log-batch-'));
  try {
    const message = (value: unknown) => JSON.stringify({ type: 'message', message: value });
    const output = `${JSON.stringify({
      results: [{ executed: true }, { executed: false, reason: 'simulation-failed' }],
    })}\n\nMeasured-action scoreboard:\nfacts`;
    const transcript = [
      message({
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'call-1', name: 'measured_submit_tx', arguments: { transactionFiles: ['a', 'b'] } },
        ],
      }),
      message({
        role: 'toolResult',
        toolCallId: 'call-1',
        toolName: 'measured_submit_tx',
        content: [{ type: 'text', text: output }],
      }),
    ].join('\n');
    const artifacts = writeAgentActionLog({ harness: 'oms', source: transcript, outDir: dir });
    const summary = JSON.parse(readFileSync(artifacts.summaryPath, 'utf8'));
    assert.equal(summary.measuredSubmit.calls, 1);
    assert.equal(summary.measuredSubmit.entries.total, 2);
    assert.equal(summary.measuredSubmit.entries.executed, 1);
    assert.equal(summary.measuredSubmit.entries.simulationFailed, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('copied OMS transcripts keep behavior but omit encrypted reasoning signatures', () => {
  const transcript = [
    JSON.stringify({
      type: 'message',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'visible reasoning', thinkingSignature: '{"encrypted_content":"ciphertext"}' },
          { type: 'text', text: 'answer', textSignature: 'opaque-text-signature' },
        ],
      },
    }),
    JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'next' }] } }),
  ].join('\n');
  const redacted = redactTranscriptReasoningSignatures(transcript);
  assert.match(redacted, /visible reasoning/);
  assert.match(redacted, /answer/);
  assert.doesNotMatch(redacted, /ciphertext|encrypted_content/);
  const first = JSON.parse(redacted.split('\n')[0]!);
  assert.equal(first.message.content[0].thinking, 'visible reasoning');
  assert.equal(typeof first.message.content[0].thinkingSignature, 'string');
});
