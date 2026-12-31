import {
  createReadToolDefinition,
  createWriteToolDefinition,
  type ReadOperations,
} from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';
import { createEntityReadTool, createEntityWriteTool } from './file-tools.js';

const CWD = '/workspaces/ent_0123456789abcdef';

function reading(content: string): ReadOperations {
  return { readFile: async () => Buffer.from(content), access: async () => {} };
}

async function read(content: string, hasBash: boolean): Promise<string> {
  const tool = createEntityReadTool(CWD, {
    operations: reading(content),
    workspace: true,
    hasBash: () => hasBash,
  });
  // The tool reads nothing else from the context of a call.
  const ctx = { cwd: CWD } as Parameters<typeof tool.execute>[4];
  const result = await tool.execute('call', { path: 'data.json' }, undefined, undefined, ctx);
  return result.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

describe('createEntityReadTool', () => {
  it('tells of directories and the shared files only where there is a workspace', () => {
    const operations = reading('');
    const pi = createReadToolDefinition(CWD, { operations });
    const ours = (workspace: boolean) =>
      createEntityReadTool(CWD, { operations, workspace, hasBash: () => false }).description;
    expect(pi.description).not.toMatch(/director|shared/i);
    expect(ours(false)).toBe(pi.description);
    expect(ours(true)).toBe(
      `${pi.description} /shared has files that every chat can read and none can change. Reading /shared, or a directory in it or in the current working directory, returns the names of what is in it.`,
    );
  });

  it('names bash behind a line too long to show only next to bash', async () => {
    const long = 'x'.repeat(60_000);
    expect(await read(long, true)).toMatch(/limit\. Use bash: sed .*\]$/);
    expect(await read(long, false)).toMatch(/^\[Line 1 is [^ ]+, exceeds [^ ]+ limit\.\]$/);
  });

  it('leaves the text of a file as it is', async () => {
    const text = 'limit. Use bash: ls]';
    expect(await read(text, false)).toBe(text);
  });
});

describe('createEntityWriteTool', () => {
  it('adds whose directory it is and that its files stay', () => {
    const pi = createWriteToolDefinition(CWD);
    const ours = createEntityWriteTool(CWD, { writeFile: async () => {}, mkdir: async () => {} });
    expect(pi.description).not.toMatch(/directory belongs|kept/);
    expect(ours.description).toBe(
      `${pi.description} The current working directory belongs to this chat, and its files are kept.`,
    );
  });
});
