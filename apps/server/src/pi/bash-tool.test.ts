import { type BashOperations, createBashToolDefinition } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';
import { createSandboxBashTool } from './bash-tool.js';

const LONG = Array.from({ length: 2500 }, (_, i) => `line ${i + 1}`).join('\n');

function run(exec: BashOperations['exec']) {
  const tool = createSandboxBashTool('/workspace', { exec }, { browser: false });
  // The tool reads nothing else from the context of a call.
  const ctx = { cwd: '/workspace' } as Parameters<typeof tool.execute>[4];
  return tool.execute('call', { command: 'seq 2500' }, undefined, undefined, ctx);
}

describe('createSandboxBashTool', () => {
  it('promises neither a run without a time limit nor a file with the full output', () => {
    const operations: BashOperations = { exec: async () => ({ exitCode: 0 }) };
    const ours = createSandboxBashTool('/workspace', operations, { browser: false });
    const pi = createBashToolDefinition('/workspace', { operations });
    const texts = (tool: typeof pi) =>
      JSON.stringify([tool.description, tool.parameters.properties]);

    expect(texts(pi)).toMatch(/no default timeout/);
    expect(texts(pi)).toMatch(/temp file/);
    expect(texts(ours)).not.toMatch(/no default timeout|temp file/);
    expect(ours.description).toMatch(/\/shared has files .* none can change\.$/);
    expect(Object.keys(ours.parameters.properties)).toEqual(Object.keys(pi.parameters.properties));
    expect(ours.parameters.required).toEqual(pi.parameters.required);
  });

  it('tells how to operate web pages only where the sandbox has a browser', () => {
    const description = (browser: boolean) =>
      createSandboxBashTool('/workspace', { exec: async () => ({ exitCode: 0 }) }, { browser })
        .description;
    expect(description(true)).toMatch(/playwright/);
    expect(description(false)).not.toMatch(/playwright|web page/);
  });

  it('leaves the path of the full output out of a long result', async () => {
    const result = await run(async (_command, _cwd, { onData }) => {
      onData(Buffer.from(LONG));
      return { exitCode: 0 };
    });
    const [part] = result.content;
    expect(part?.type === 'text' && part.text).toMatch(
      /line 2500\n\n\[Showing lines 501-2500 of 2500\.\]$/,
    );
  });

  it('leaves the path out of an error as well', async () => {
    await expect(
      run(async (_command, _cwd, { onData }) => {
        onData(Buffer.from(LONG));
        throw new Error('timeout:30');
      }),
    ).rejects.toThrow(/of 2500\.\]\n\nCommand timed out after 30 seconds$/);
  });
});
