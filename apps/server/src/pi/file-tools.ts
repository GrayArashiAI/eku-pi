import {
  createReadToolDefinition,
  createWriteToolDefinition,
  type ReadOperations,
  type WriteOperations,
} from '@earendil-works/pi-coding-agent';

type ReadTool = ReturnType<typeof createReadToolDefinition>;
type WriteTool = ReturnType<typeof createWriteToolDefinition>;

const LISTS_DIRECTORIES =
  ' Reading a directory in the current working directory returns the names of what is in it.';

const KEEPS_FILES = ' The current working directory belongs to this chat, and its files are kept.';

/** pi's advice behind a line that is too long to show. */
const BASH_ADVICE = / Use bash: .*\]$/s;

/**
 * pi's read with texts that hold for the entity: a directory of the workspace can be read as well,
 * which nothing else in the tool tells, and a line too long to show names bash only next to bash.
 */
export function createEntityReadTool(
  cwd: string,
  opts: {
    operations: ReadOperations;
    /** Whether the operations reach the workspace, not only the skills. */
    workspace: boolean;
    hasBash: () => boolean;
  },
): ReadTool {
  const tool = createReadToolDefinition(cwd, {
    operations: opts.operations,
    autoResizeImages: false,
  });
  return {
    ...tool,
    description: opts.workspace ? `${tool.description}${LISTS_DIRECTORIES}` : tool.description,
    async execute(...args) {
      const result = await tool.execute(...args);
      if (!result.details?.truncation?.firstLineExceedsLimit || opts.hasBash()) return result;
      return {
        ...result,
        content: result.content.map((part) =>
          part.type === 'text' ? { ...part, text: part.text.replace(BASH_ADVICE, ']') } : part,
        ),
      };
    },
  };
}

/** pi's write, whose text says nothing of how long a file stays or who else sees it. */
export function createEntityWriteTool(cwd: string, operations: WriteOperations): WriteTool {
  const tool = createWriteToolDefinition(cwd, { operations });
  return { ...tool, description: `${tool.description}${KEEPS_FILES}` };
}
