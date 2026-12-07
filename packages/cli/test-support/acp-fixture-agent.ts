import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@earendil-works/pi-ai';
import { createChatSession, defaultHarnessEnvironment } from '@oms/engine';
import { createFauxModel } from '../../engine/test-support/runtime-fixture.ts';
import { runAcp } from '../src/acp/index.ts';

type Step =
  | { type: 'text'; text: string; stopReason?: string }
  | { type: 'tool'; name: string; args?: Record<string, unknown>; text?: string; stopReason?: string }
  | { type: 'captureTools'; path: string; then: Step };

const scriptPath = resolve(process.argv[2]!);
const script = JSON.parse(readFileSync(scriptPath, 'utf8')) as {
  stateRoot?: string;
  responses: Step[];
};
const stateRoot = resolve(
  process.argv[3] ?? process.env.OMS_ACP_TEST_STATE_ROOT ?? script.stateRoot ?? join(dirname(scriptPath), 'state'),
);
const base = dirname(scriptPath);

function materialize(step: Step): FauxResponseStep {
  if (step.type === 'captureTools') {
    return (context, options) => {
      const optionTools = ((options as { tools?: Array<{ name?: string }> | undefined })?.tools ?? []).map(
        (tool) => tool.name,
      );
      const declaredTools = context.messages.flatMap((message) => {
        const added = (message as { toolsAdded?: Array<{ name?: string } | string> }).toolsAdded ?? [];
        return added.map((tool) => (typeof tool === 'string' ? tool : tool.name));
      });
      writeFileSync(
        resolve(base, step.path),
        JSON.stringify({ tools: [...new Set([...optionTools, ...declaredTools])].filter(Boolean) }),
      );
      return materialize(step.then) as never;
    };
  }
  if (step.type === 'tool') {
    return fauxAssistantMessage(
      [...(step.text ? [{ type: 'text' as const, text: step.text }] : []), fauxToolCall(step.name, step.args ?? {})],
      { stopReason: (step.stopReason ?? 'toolUse') as never },
    );
  }
  return fauxAssistantMessage(step.text, { stopReason: (step.stopReason ?? 'stop') as never });
}

const { faux, modelRuntime, model } = await createFauxModel(base);
faux.setResponses(script.responses.map(materialize));
const surfpool = process.env.SURFPOOL_BINARY ?? join(homedir(), '.local/bin/surfpool');
process.exitCode = await runAcp({
  folder: process.cwd(),
  stateRoot,
  prepare: async () => {},
  environment: defaultHarnessEnvironment(surfpool, 'host'),
  start: (options) => createChatSession({ ...options, modelRuntime, model }),
});
