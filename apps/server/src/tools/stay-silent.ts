import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

export const STAY_SILENT_TOOL = 'stay_silent';

/**
 * Ends her turn without a word. Every request of a turn requires a tool call (see
 * pi/tool-choice.ts), so keeping quiet is a call too.
 */
export function createStaySilentTool(): ToolDefinition {
  return defineTool({
    name: STAY_SILENT_TOOL,
    label: '不说话',
    description: '这轮不说话，结束本轮。',
    parameters: Type.Object({}),
    async execute() {
      return {
        content: [{ type: 'text', text: '这轮没有说话。' }],
        details: {},
        terminate: true,
      };
    },
  });
}
