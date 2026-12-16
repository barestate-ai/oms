/** High-signal normalized agent action ledgers for bench postmortems. The raw CLI stdout and OMS transcript stay
 * authoritative; these artifacts make the timing, tool inputs, outputs and failure causes directly comparable. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface AgentActionLogArtifacts {
  actionsPath: string;
  summaryPath: string;
}

type Json = Record<string, unknown>;

const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && typeof block === 'object' && (block as { type?: unknown }).type === 'text')
    .map((block) => String((block as { text?: unknown }).text ?? ''))
    .join('\n');
};

const jsonLines = (source: string): Json[] =>
  source
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('{'))
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Json];
      } catch {
        return [];
      }
    });

function summarizeBase() {
  return {
    actionCount: 0,
    messages: 0,
    reasoningBlocks: 0,
    commands: { total: 0, failed: 0 },
    submissionCommands: 0,
    toolCalls: {} as Record<string, number>,
    toolErrors: {} as Record<string, number>,
    measuredSubmit: {
      calls: 0,
      entries: {
        total: 0,
        executed: 0,
        simulationFailed: 0,
        simulationRequired: 0,
        signerVerificationFailed: 0,
        alreadyCovered: 0,
        duplicates: 0,
        submitUnconfirmed: 0,
      },
    },
    turns: null as number | null,
  };
}

type Summary = ReturnType<typeof summarizeBase>;

/** Deep-copy benchmark transcript JSONL with opaque provider ciphertext removed. Visible reasoning text stays:
 * it is model behavior; signatures are only replay tokens and must not be copied into run artifacts. */
export function redactTranscriptReasoningSignatures(source: string): string {
  const redact = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(redact);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        key === 'thinkingSignature' || key === 'encrypted_content' ? '[encrypted reasoning omitted]' : redact(item),
      ]),
    );
  };
  const redacted = source
    .split('\n')
    .map((line) => {
      if (!line.trim()) return line;
      try {
        return JSON.stringify(redact(JSON.parse(line)));
      } catch {
        return line;
      }
    })
    .join('\n');
  return redacted.endsWith('\n') || !source.endsWith('\n') ? redacted : `${redacted}\n`;
}

function finish(harness: string, actions: Json[], summary: Summary, outDir: string): AgentActionLogArtifacts {
  summary.actionCount = actions.length;
  mkdirSync(outDir, { recursive: true });
  const actionsPath = join(outDir, 'agent-actions.jsonl');
  const summaryPath = join(outDir, 'agent-actions-summary.json');
  writeFileSync(actionsPath, actions.map((action) => JSON.stringify(action)).join('\n') + '\n', { mode: 0o600 });
  writeFileSync(summaryPath, JSON.stringify({ harness, ...summary }, null, 2) + '\n', { mode: 0o600 });
  return { actionsPath, summaryPath };
}

function vendorActions(harness: string, source: string) {
  const actions: Json[] = [];
  const summary = summarizeBase();
  let seq = 0;
  for (const event of jsonLines(source)) {
    const item = event.item as Json | undefined;
    if ((event.type === 'item.completed' || event.type === 'item.started') && item) {
      if (item.type === 'agent_message') {
        if (event.type === 'item.completed') {
          summary.messages += 1;
          actions.push({ seq: seq++, kind: 'message', phase: item.phase, text: item.text ?? '' });
        }
        continue;
      }
      if (item.type === 'command_execution' && event.type === 'item.completed') {
        const command = String(item.command ?? '');
        const exitCode = typeof item.exit_code === 'number' ? item.exit_code : null;
        summary.commands.total += 1;
        if (exitCode !== 0) summary.commands.failed += 1;
        if (/"newPairs"\s*:/.test(String(item.aggregated_output ?? ''))) summary.submissionCommands += 1;
        actions.push({
          seq: seq++,
          kind: 'command',
          command,
          output: item.aggregated_output ?? '',
          exitCode,
          status: item.status,
        });
        continue;
      }
      actions.push({
        seq: seq++,
        kind: event.type === 'item.started' ? 'item_started' : 'item',
        itemType: item.type,
        item,
      });
      continue;
    }
    if (event.type === 'turn.completed') {
      summary.turns = (summary.turns ?? 0) + 1;
      actions.push({ seq: seq++, kind: 'turn', usage: event.usage ?? null });
    } else if (event.type !== 'item.started') {
      actions.push({ seq: seq++, kind: 'event', eventType: event.type, event });
    }
  }
  return { actions, summary, harness };
}

function omsActions(source: string) {
  const actions: Json[] = [];
  const summary = summarizeBase();
  let seq = 0;
  for (const row of jsonLines(source)) {
    if (row.type !== 'message' || !row.message || typeof row.message !== 'object') continue;
    const message = row.message as Json;
    const timestamp = message.timestamp;
    if (message.role === 'system') continue;
    if (message.role === 'user') {
      actions.push({ seq: seq++, kind: 'user', text: textOf(message.content), timestamp });
      continue;
    }
    if (message.role === 'toolResult') {
      const tool = String(message.toolName ?? 'unknown');
      const output = textOf(message.content);
      if (message.isError) summary.toolErrors[tool] = (summary.toolErrors[tool] ?? 0) + 1;
      actions.push({
        seq: seq++,
        kind: 'tool_result',
        tool,
        toolCallId: message.toolCallId,
        output,
        isError: Boolean(message.isError),
        durationMs: message.durationMs,
        timestamp,
      });
      if (tool === 'measured_submit_tx') {
        try {
          const jsonOutput = output.split('\n\nMeasured-action scoreboard:')[0]!;
          const parsed = JSON.parse(jsonOutput) as {
            executed?: boolean;
            reason?: string;
            results?: Array<{ executed?: boolean; reason?: string }>;
          };
          for (const result of parsed.results ?? [parsed]) {
            summary.measuredSubmit.entries.total += 1;
            if (result.executed) summary.measuredSubmit.entries.executed += 1;
            if (result.reason === 'simulation-failed') summary.measuredSubmit.entries.simulationFailed += 1;
            if (result.reason === 'simulation-required') summary.measuredSubmit.entries.simulationRequired += 1;
            if (result.reason === 'signer-verification-failed')
              summary.measuredSubmit.entries.signerVerificationFailed += 1;
            if (result.reason === 'already-covered-pairs') summary.measuredSubmit.entries.alreadyCovered += 1;
            if (result.reason === 'duplicate-transaction') summary.measuredSubmit.entries.duplicates += 1;
            if (result.reason === 'submit-unconfirmed') summary.measuredSubmit.entries.submitUnconfirmed += 1;
          }
        } catch {
          // Batch or malformed output remains visible in the action ledger even when it is not reducible.
        }
      }
      continue;
    }
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    summary.turns = (summary.turns ?? 0) + 1;
    const meta = {
      provider: message.provider,
      model: message.model,
      providerThinkingLevel: message.providerThinkingLevel,
      usage: message.usage,
      durationMs: message.durationMs,
      stopReason: message.stopReason,
      timestamp,
    };
    for (const block of message.content as Json[]) {
      if (block.type === 'thinking') {
        summary.reasoningBlocks += 1;
        actions.push({ seq: seq++, kind: 'reasoning', text: String(block.thinking ?? ''), ...meta });
      } else if (block.type === 'text') {
        summary.messages += 1;
        actions.push({ seq: seq++, kind: 'message', text: String(block.text ?? ''), ...meta });
      } else if (block.type === 'toolCall') {
        const tool = String(block.name ?? 'unknown');
        summary.toolCalls[tool] = (summary.toolCalls[tool] ?? 0) + 1;
        if (tool === 'measured_submit_tx') summary.measuredSubmit.calls += 1;
        actions.push({
          seq: seq++,
          kind: 'tool_call',
          tool,
          toolCallId: block.id,
          arguments: block.arguments,
          ...meta,
        });
      } else {
        actions.push({ seq: seq++, kind: 'assistant_block', blockType: block.type, block, ...meta });
      }
    }
  }
  return { actions, summary, harness: 'oms' };
}

/** Write `agent-actions.jsonl` plus a compact failure-oriented summary. Full tool arguments and outputs are retained;
 * encrypted reasoning signatures are deliberately not copied because they are opaque provider ciphertext, not behavior. */
export function writeAgentActionLog(o: {
  harness: 'codex' | 'claude-code' | 'oms';
  source: string;
  outDir: string;
}): AgentActionLogArtifacts {
  const normalized = o.harness === 'oms' ? omsActions(o.source) : vendorActions(o.harness, o.source);
  return finish(normalized.harness, normalized.actions, normalized.summary, o.outDir);
}
