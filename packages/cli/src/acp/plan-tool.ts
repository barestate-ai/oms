import type { PlanEntry } from '@agentclientprotocol/sdk';
import type { ExtensionFactory, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

export const PLAN_TOOL_NAME = 'update_plan';

const planEntryStatus = Type.Union([Type.Literal('pending'), Type.Literal('in_progress'), Type.Literal('completed')]);
const planEntryPriority = Type.Union([Type.Literal('high'), Type.Literal('medium'), Type.Literal('low')]);

const parameters = Type.Object({
  entries: Type.Array(
    Type.Object({
      content: Type.String(),
      status: planEntryStatus,
      priority: Type.Optional(planEntryPriority),
    }),
  ),
});

export function createPlanExtension(onPlan: (entries: PlanEntry[]) => void): ExtensionFactory {
  const tool: ToolDefinition<typeof parameters> = {
    name: PLAN_TOOL_NAME,
    label: 'Update plan',
    description:
      "Share your step-by-step plan with the user's editor. Send the whole list each time; mark one step in_progress while you work on it.",
    parameters,
    async execute(_toolCallId, input) {
      onPlan(
        input.entries.map((entry) => ({
          content: entry.content,
          status: entry.status,
          priority: entry.priority ?? 'medium',
        })),
      );
      return { content: [{ type: 'text', text: 'Plan updated.' }], details: {} };
    },
  };

  return (pi) => {
    pi.registerTool(tool);
  };
}
