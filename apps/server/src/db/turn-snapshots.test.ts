import { describe, expect, it } from 'vitest';
import { handle, NOW } from '../test-harness/db-fixture.js';
import { TurnSnapshotRepository } from './turn-snapshots.js';

describe('turn snapshots', () => {
  it('stores the system prompt once and finds a snapshot with it', () => {
    const snapshots = new TurnSnapshotRepository(handle);
    const h1 = snapshots.ensureSystemPrompt('你是小助手', NOW);
    expect(snapshots.ensureSystemPrompt('你是小助手', NOW + 1)).toBe(h1);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    snapshots.insert({
      id: 'snap_1',
      triggerType: 'addressed',
      outcome: 'completed',
      providerId: 'p',
      modelId: 'm',
      systemPromptHash: h1,
      turnEntriesJson: '[{"type":"message"}]',
      createdAt: NOW,
    });
    const full = snapshots.getWithPrompt('snap_1');
    expect(full?.systemPromptText).toBe('你是小助手');
    expect(full?.snapshot.turnEntriesJson).toBe('[{"type":"message"}]');
    expect(snapshots.getWithPrompt('snap_missing')).toBeUndefined();
  });
});
