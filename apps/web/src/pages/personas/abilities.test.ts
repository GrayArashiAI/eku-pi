import { DEFAULT_PERSONA_CAPABILITIES, type SandboxHealthStatus } from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import { abilityBlock, toolsOff, workspaceProblem } from './abilities.js';

const OFF = { ...DEFAULT_PERSONA_CAPABILITIES, bilibiliEnabled: false, fetchUrlEnabled: false };

describe('abilityBlock', () => {
  it('lets cards through with either of their sources', () => {
    expect(abilityBlock('allowLinkCard', OFF)).not.toBeNull();
    expect(abilityBlock('allowLinkCard', { ...OFF, bilibiliEnabled: true })).toBeNull();
    expect(abilityBlock('allowLinkCard', { ...OFF, fetchUrlEnabled: true })).toBeNull();
  });
});

describe('toolsOff', () => {
  it('names what is off', () => {
    expect(toolsOff(OFF)).toEqual(['打开网页', 'B 站视频']);
    expect(toolsOff({ ...DEFAULT_PERSONA_CAPABILITIES, memoryEnabled: false })).toEqual(['记忆']);
  });
});

describe('workspaceProblem', () => {
  const down: SandboxHealthStatus = { reachable: false, error: 'ECONNREFUSED', checkedAt: 0 };
  const open: SandboxHealthStatus = {
    reachable: true,
    version: null,
    browser: false,
    commandBrowser: false,
    memoryLimitBytes: null,
    isolation: {
      available: false,
      reason: '内核不支持',
      landlockAbi: null,
      tcpPorts: false,
      signalScope: false,
    },
    checkedAt: 0,
  };

  it('tells files and commands apart', () => {
    expect(workspaceProblem('files', down)).toContain('ECONNREFUSED');
    expect(workspaceProblem('files', open)).toBeNull();
    expect(workspaceProblem('commands', open)).toContain('内核不支持');
  });

  it('is quiet without a workspace and before the sandbox was asked', () => {
    expect(workspaceProblem('off', down)).toBeNull();
    expect(workspaceProblem('commands', undefined)).toBeNull();
  });
});
