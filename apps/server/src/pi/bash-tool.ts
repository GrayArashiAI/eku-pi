import {
  type BashOperations,
  createBashToolDefinition,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { SHARED_FILES } from './file-tools.js';

type BashTool = ReturnType<typeof createBashToolDefinition>;

const DESCRIPTION = `Execute a bash command in the current working directory. Returns stdout and stderr. Output is truncated to last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Optionally provide a timeout in seconds.${SHARED_FILES}`;

/** pi's pointer to its copy of a long output, a file outside the workspace. */
const FULL_OUTPUT =
  /(\n\n\[Showing [^\n]*?\.) (?:Full output|Could not save the full output): [^\n]*\]/;

function withoutFullOutput(text: string): string {
  return text.replace(FULL_OUTPUT, '$1]');
}

/**
 * pi's bash with texts that hold inside the sandbox: a command without a timeout gets the default
 * one, and the model cannot open the file pi keeps the full output in.
 */
export function createSandboxBashTool(cwd: string, operations: BashOperations): BashTool {
  const tool = createBashToolDefinition(cwd, { operations, exposeSessionEnvironment: false });
  return {
    ...tool,
    description: DESCRIPTION,
    parameters: Type.Object({
      command: tool.parameters.properties.command,
      timeout: Type.Optional(Type.Number({ description: 'Timeout in seconds (optional)' })),
    }),
    async execute(...args) {
      try {
        const result = await tool.execute(...args);
        return {
          ...result,
          content: result.content.map((part) =>
            part.type === 'text' ? { ...part, text: withoutFullOutput(part.text) } : part,
          ),
        };
      } catch (err) {
        if (err instanceof Error) err.message = withoutFullOutput(err.message);
        throw err;
      }
    },
  };
}
