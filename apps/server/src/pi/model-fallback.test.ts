import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AlertRepository } from '../db/alerts.js';
import { modelGroups } from '../db/schema.js';
import {
  cleanups,
  createWorld,
  fsSandbox,
  hang,
  MODEL_SECTION,
  sendCall,
  setGateway,
  setup,
  startManager,
  userCount,
  type WorldOptions,
} from '../test-harness/session-world.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { PI_DEFAULT_THINKING_LEVEL } from './provider-registration.js';
import { MAIN_REQUEST_TIMEOUT_MS } from './turn-state.js';

describe('fallback within a main turn', () => {
  it('moves to the next step after a 401 and edits the error out', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [{ status: 401 }] },
        { id: 'prvB', script: [sendCall('B 来了'), sendCall('还是 B')] },
      ],
      main: ['prvA', 'prvB'],
    });
    const markSuccess = vi.spyOn(h.keyPool, 'markSuccess');
    const result = await h.manager.runTurn(h.turnInput('一'));
    expect(h.snapshot(result.snapshotId)).toMatchObject({
      outcome: 'completed',
      providerId: 'prvB',
    });
    expect(userCount(h.requests('prvB')[0])).toBe(1);
    expect(h.requests('prvB')[0]?.systemSections.model).toBe(MODEL_SECTION);
    expect(h.keyPool.isInCooldown('prvA')).toBe(true);
    expect(markSuccess).toHaveBeenCalledWith('prvB');
    expect(h.alertCodes()).toContain('PROVIDER_AUTH_FAILED');

    const entries = JSON.parse(h.snapshot(result.snapshotId).turnEntriesJson) as Array<{
      id: string;
      type: string;
      targetId?: string;
      message?: { role: string; stopReason?: string };
    }>;
    const errorEntry = entries.find((e) => e.message?.stopReason === 'error');
    expect(errorEntry).toBeDefined();
    expect(entries.some((e) => e.type === 'context_edit' && e.targetId === errorEntry?.id)).toBe(
      true,
    );

    await h.manager.runTurn(h.turnInput('二'));
    expect(h.requests('prvB')[1]?.messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'toolResult',
      'user',
    ]);
    expect(h.requests('prvA')).toHaveLength(1);
  });

  it('stays on the step that took over when the main role rotates', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [{ status: 503 }, sendCall('又是 A')] },
        { id: 'prvB', script: [sendCall('B 来了'), sendCall('还是 B'), { status: 503 }] },
      ],
      main: ['prvA', 'prvB'],
      rotateMain: true,
    });
    const answeredBy = async () => {
      const result = await h.manager.runTurn(h.turnInput());
      expect(result.outcome).toBe('completed');
      // Longer than any cooldown, so only the role's position decides the next turn.
      await h.clock.advanceBy(3_600_000);
      return h.snapshot(result.snapshotId).providerId;
    };
    expect(await answeredBy()).toBe('prvB');
    expect(await answeredBy()).toBe('prvB');
    expect(h.requests('prvA')).toHaveLength(1);
    expect(await answeredBy()).toBe('prvA');
  });

  it('starts a rotating role on the next step after a failure it could not retry', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [sendCall('先说一句', { continue: true }), { status: 503 }] },
        { id: 'prvB', script: [sendCall('B 来了')] },
      ],
      main: ['prvA', 'prvB'],
      rotateMain: true,
    });
    expect((await h.manager.runTurn(h.turnInput())).outcome).toBe('error');
    await h.clock.advanceBy(3_600_000);
    const { snapshotId } = await h.manager.runTurn(h.turnInput());
    expect(h.snapshot(snapshotId)).toMatchObject({ outcome: 'completed', providerId: 'prvB' });
    expect(h.requests('prvA')).toHaveLength(2);
  });

  it('does not fall back once something was sent', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [sendCall('先说一句', { continue: true }), { status: 401 }] },
        { id: 'prvB', script: [sendCall('不该出现')] },
      ],
      main: ['prvA', 'prvB'],
    });
    const result = await h.manager.runTurn(h.turnInput());
    expect(result.outcome).toBe('error');
    expect(JSON.parse(h.snapshot(result.snapshotId).sentMessageIdsJson)).toHaveLength(1);
    expect(h.requests('prvB')).toHaveLength(0);
    expect(h.keyPool.isInCooldown('prvA')).toBe(true);
  });

  it.each([
    [429, true],
    [503, true],
    // The key is what was refused, so another model on it would be refused too.
    [401, false],
  ])('goes on to another model of the same service after a %i: %s', async (status, goesOn) => {
    const h = setup({
      providers: [{ id: 'prvA', moreModelIds: ['m2'], script: [{ status }, sendCall('m2 来了')] }],
      extraModelRows: [{ providerId: 'prvA', modelId: 'm2' }],
      main: ['prvA', { providerId: 'prvA', modelId: 'm2' }],
    });
    const result = await h.manager.runTurn(h.turnInput());
    expect(result.outcome).toBe(goesOn ? 'completed' : 'error');
    expect(h.requests('prvA').map((r) => r.modelId)).toEqual(goesOn ? ['m1', 'm2'] : ['m1']);
  });

  it('does not come back to a service that refused the account after another one failed', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', moreModelIds: ['m2'], script: [{ status: 401 }, sendCall('m2 来了')] },
        { id: 'prvB', script: [{ status: 503 }] },
      ],
      extraModelRows: [{ providerId: 'prvA', modelId: 'm2' }],
      main: ['prvA', 'prvB', { providerId: 'prvA', modelId: 'm2' }],
    });
    expect((await h.manager.runTurn(h.turnInput())).outcome).toBe('error');
    expect(h.requests('prvA').map((r) => r.modelId)).toEqual(['m1']);
    expect(h.requests('prvB')).toHaveLength(1);
  });

  it('leaves a request that brought no answer to the provider to repeat', async () => {
    const h = setup({ providers: [{ id: 'prvA', script: [sendCall('好')] }], main: ['prvA'] });
    await h.manager.runTurn(h.turnInput());
    expect(h.requests('prvA')[0]?.maxRetries).toBe(2);
  });

  it('falls back on a 400 without cooling the step down', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [{ status: 400 }] },
        { id: 'prvB', script: [sendCall('B')] },
      ],
      main: ['prvA', 'prvB'],
    });
    const result = await h.manager.runTurn(h.turnInput());
    expect(h.snapshot(result.snapshotId)).toMatchObject({
      outcome: 'completed',
      providerId: 'prvB',
    });
    expect(h.keyPool.isInCooldown('prvA')).toBe(false);
  });

  it('classifies each request with its own HTTP status', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [{ status: 429 }] },
        {
          id: 'prvB',
          script: [{ noResponse: true, errorMessage: 'upstream closed the connection' }],
        },
      ],
      main: ['prvA', 'prvB'],
    });
    const result = await h.manager.runTurn(h.turnInput());
    expect(result.outcome).toBe('error');
    expect(h.requests('prvB')).toHaveLength(1);
    expect(h.keyPool.isInCooldown('prvA')).toBe(true);
    // With the 429 carried over, the second failure would be a rate limit and cool B down.
    expect(h.keyPool.isInCooldown('prvB')).toBe(false);
  });

  it('skips a deprecated step with one alert', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [] },
        { id: 'prvB', script: [sendCall('一'), sendCall('二')] },
      ],
      extraModelRows: [{ providerId: 'prvA', modelId: 'old', deprecatedAt: 1 }],
      main: [{ providerId: 'prvA', modelId: 'old' }, 'prvB'],
    });
    await h.manager.runTurn(h.turnInput('一'));
    const result = await h.manager.runTurn(h.turnInput('二'));
    expect(h.snapshot(result.snapshotId).providerId).toBe('prvB');
    expect(h.requests('prvA')).toHaveLength(0);
    expect(h.alertCodes().filter((c) => c === 'MODEL_STEP_UNUSABLE')).toHaveLength(1);
  });

  it('skips a step that is not a chat model with one not_llm alert', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [] },
        { id: 'prvB', script: [sendCall('一'), sendCall('二')] },
      ],
      extraModelRows: [{ providerId: 'prvA', modelId: 'judge', category: 'decision' }],
      main: [{ providerId: 'prvA', modelId: 'judge' }, 'prvB'],
    });
    await h.manager.runTurn(h.turnInput('一'));
    const result = await h.manager.runTurn(h.turnInput('二'));
    expect(h.snapshot(result.snapshotId).providerId).toBe('prvB');
    expect(h.requests('prvA')).toHaveLength(0);
    const unusable = new AlertRepository(h.handle)
      .list()
      .filter((a) => a.code === 'MODEL_STEP_UNUSABLE')
      .map((a) => JSON.parse(a.detailJson) as { role: string; reason: string });
    expect(unusable).toEqual([expect.objectContaining({ role: 'main', reason: 'not_llm' })]);
  });
});

describe('main turn timeout', () => {
  it('retries a hung request on the next step with the batch once', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [hang] },
        { id: 'prvB', script: [sendCall('B')] },
      ],
      main: ['prvA', 'prvB'],
    });
    const running = h.manager.runTurn(h.turnInput());
    await h.fake('prvA').waitForRequests(1);
    await h.clock.advanceBy(MAIN_REQUEST_TIMEOUT_MS);
    const result = await running;
    expect(h.snapshot(result.snapshotId)).toMatchObject({
      outcome: 'completed',
      providerId: 'prvB',
    });
    expect(userCount(h.requests('prvB')[0])).toBe(1);
    expect(h.requests('prvB')[0]?.messages).toHaveLength(1);
    expect(h.keyPool.isInCooldown('prvA')).toBe(true);
  });

  it('ends with a timeout when no step is left', async () => {
    const h = setup({ providers: [{ id: 'prvA', script: [hang] }], main: ['prvA'] });
    const running = h.manager.runTurn(h.turnInput());
    await h.fake('prvA').waitForRequests(1);
    await h.clock.advanceBy(MAIN_REQUEST_TIMEOUT_MS);
    const result = await running;
    expect(result.outcome).toBe('timeout');
    expect(h.keyPool.isInCooldown('prvA')).toBe(true);
    expect(result.snapshotId).not.toBeNull();
  });

  it('ends the turn without blaming the provider when the turn runs out in a tool', async () => {
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [{ toolCalls: [{ name: 'read', arguments: { path: 'memo.txt' } }] }],
        },
        { id: 'prvB', script: [sendCall('B')] },
      ],
      main: ['prvA', 'prvB'],
      capabilities: fsSandbox,
      sandboxReadDelayMs: 61_000,
    });
    setGateway(h, { turnTimeoutSec: 60 });
    const result = await h.manager.runTurn(h.turnInput());
    expect(result).toMatchObject({
      outcome: 'timeout',
      error: 'main turn timed out after 60000 ms',
    });
    expect(h.sandboxReads.length).toBeGreaterThan(0);
    expect(h.keyPool.isInCooldown('prvA')).toBe(false);
    expect(h.requests('prvB')).toHaveLength(0);
  });

  it('times each request from its own start, so earlier requests leave it the whole limit', async () => {
    const clock = new VirtualClock(undefined, { autoAdvanceSleep: true });
    const later = (ms: number) => new Promise<void>((resolve) => clock.setTimeout(resolve, ms));
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [
            () => ({
              toolCalls: [{ name: 'read_chat', arguments: { query: '火锅' } }],
              waitFor: later(100_000),
            }),
            hang,
          ],
        },
        { id: 'prvB', script: [sendCall('B')] },
      ],
      main: ['prvA', 'prvB'],
      clock,
    });
    let settled = false;
    const running = h.manager.runTurn(h.turnInput()).finally(() => {
      settled = true;
    });
    await h.fake('prvA').waitForRequests(1);
    await clock.advanceBy(100_000);
    await h.fake('prvA').waitForRequests(2);
    await clock.advanceBy(MAIN_REQUEST_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    expect(h.requests('prvB')).toHaveLength(0);
    await clock.advanceBy(1);
    expect(h.snapshot((await running).snapshotId)).toMatchObject({
      outcome: 'completed',
      providerId: 'prvB',
    });
    expect(h.keyPool.isInCooldown('prvA')).toBe(true);
  });

  it('does not retry after something was sent', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [sendCall('先说', { continue: true }), hang] },
        { id: 'prvB', script: [sendCall('B')] },
      ],
      main: ['prvA', 'prvB'],
    });
    const running = h.manager.runTurn(h.turnInput());
    await h.fake('prvA').waitForRequests(2);
    await h.clock.advanceBy(MAIN_REQUEST_TIMEOUT_MS);
    const result = await running;
    expect(result.outcome).toBe('timeout');
    expect(JSON.parse(h.snapshot(result.snapshotId).sentMessageIdsJson)).toHaveLength(1);
    expect(h.requests('prvB')).toHaveLength(0);
  });

  it('does not retry after a send QQ never answered, which may have arrived', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [sendCall('十点关门'), hang] },
        { id: 'prvB', script: [sendCall('十点关门')] },
      ],
      main: ['prvA', 'prvB'],
    });
    h.adapter.queueSendFailure('permanent_reject', undefined, 'socket hang up', {
      mayHaveArrived: true,
    });
    const running = h.manager.runTurn(h.turnInput());
    await h.fake('prvA').waitForRequests(2);
    await h.clock.advanceBy(MAIN_REQUEST_TIMEOUT_MS);
    expect((await running).outcome).toBe('timeout');
    expect(h.adapter.outbound).toHaveLength(1);
    expect(h.requests('prvB')).toHaveLength(0);
  });
});

describe('thinking level', () => {
  it('reports thinking support when a usable main step supports it', async () => {
    const supported = async (options: WorldOptions) => {
      const h = setup(options);
      return (await h.manager.prepareSession(h.world.entityId)).thinkingSupported;
    };
    const providers = [
      { id: 'prvA', script: [] },
      { id: 'prvB', script: [], reasoning: true },
    ];
    expect(await supported({ providers, main: ['prvA', 'prvB'] })).toBe(true);
    // Neither a compaction step nor a deprecated main step runs the turn.
    expect(await supported({ providers, main: ['prvA'], compaction: ['prvB'] })).toBe(false);
    expect(
      await supported({
        providers,
        extraModelRows: [
          { providerId: 'prvB', modelId: 'old', supportsThinking: true, deprecatedAt: 1 },
        ],
        main: ['prvA', { providerId: 'prvB', modelId: 'old' }],
      }),
    ).toBe(false);
  });

  it('runs a step at its configured level', async () => {
    const h = setup({
      providers: [{ id: 'prvA', script: [sendCall('一')], reasoning: true }],
      main: [{ providerId: 'prvA', thinkingLevel: 'high' }],
    });
    await h.manager.runTurn(h.turnInput());
    expect(h.requests('prvA')[0]?.reasoning).toBe('high');
  });

  it('asks with the temperature of the step that runs, in the chat and for the owner', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [sendCall('一'), { text: '在的' }, { status: 401 }] },
        { id: 'prvB', script: [sendCall('B')] },
      ],
      main: [{ providerId: 'prvA', temperature: 1.1 }, 'prvB'],
    });
    await h.manager.runTurn(h.turnInput('一'));
    await h.manager.runTurn({ ...h.turnInput('在吗'), triggers: [], triggerType: 'owner' });
    await h.manager.runTurn(h.turnInput('二'));
    const sent = (id: string) => h.requests(id).map((r) => r.payload as Record<string, unknown>);
    expect(sent('prvA').map((p) => p.temperature)).toEqual([1.1, 1.1, 1.1]);
    expect(sent('prvA').map((p) => p.tool_choice)).toEqual(['required', undefined, 'required']);
    expect(sent('prvB')).toHaveLength(1);
    expect(sent('prvB')[0]).not.toHaveProperty('temperature');
  });

  it('does not carry a level over to a fallback step without one', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [{ status: 401 }], reasoning: true },
        { id: 'prvB', script: [sendCall('B')], reasoning: true },
      ],
      main: [{ providerId: 'prvA', thinkingLevel: 'high' }, 'prvB'],
    });
    await h.manager.runTurn(h.turnInput());
    expect(h.requests('prvA')[0]?.reasoning).toBe('high');
    expect(h.requests('prvB')[0]?.reasoning).toBe(PI_DEFAULT_THINKING_LEVEL);
  });

  it('runs every step of a turn at the pre_reply level as pi clamps it, and resets the next turn', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [{ status: 401 }], reasoning: true },
        { id: 'prvB', script: [sendCall('一'), sendCall('二')], reasoning: true },
      ],
      main: [
        { providerId: 'prvA', thinkingLevel: 'low' },
        { providerId: 'prvB', thinkingLevel: 'low' },
      ],
    });
    // The fake models have no xhigh, so pi runs the turn at high.
    await h.manager.runTurn({ ...h.turnInput('一'), thinkingLevel: 'xhigh' });
    expect(h.requests('prvA').map((r) => r.reasoning)).toEqual(['high']);
    expect(h.requests('prvB').map((r) => r.reasoning)).toEqual(['high']);

    // prvA cools down after its 401, so the next turn runs on prvB at the step's level.
    await h.manager.runTurn(h.turnInput('二'));
    expect(h.requests('prvB').map((r) => r.reasoning)).toEqual(['high', 'low']);
  });

  it('ignores the level stored in a reopened session file', async () => {
    const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-pi-sessions-'));
    cleanups.push(() => fs.rmSync(sessionsDir, { recursive: true, force: true }));
    const world = createWorld({
      providers: [{ id: 'prvA', script: [], reasoning: true }],
      main: [{ providerId: 'prvA', thinkingLevel: 'high' }],
    });
    const first = startManager(world, { inMemorySessions: false, sessionsDir }, [
      { id: 'prvA', script: [sendCall('一')], reasoning: true },
    ]);
    await first.manager.runTurn(first.turnInput('一'));
    expect(first.requests('prvA')[0]?.reasoning).toBe('high');
    await first.manager.disposeAll();

    world.handle.db
      .update(modelGroups)
      .set({ rolesJson: JSON.stringify({ main: [{ providerId: 'prvA', modelId: 'm1' }] }) })
      .run();
    const second = startManager(world, { inMemorySessions: false, sessionsDir }, [
      { id: 'prvA', script: [sendCall('二')], reasoning: true },
    ]);
    await second.manager.runTurn(second.turnInput('二'));
    const request = second.requests('prvA')[0];
    expect(userCount(request)).toBe(2);
    expect(request?.reasoning).toBe(PI_DEFAULT_THINKING_LEVEL);
  });

  it('raises every step of a turn to the lookup floor, and the next turn runs without it', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [{ status: 401 }], reasoning: true },
        { id: 'prvB', script: [sendCall('一'), sendCall('二')], reasoning: true },
      ],
      main: [
        { providerId: 'prvA', thinkingLevel: 'low' },
        { providerId: 'prvB', thinkingLevel: 'low' },
      ],
    });
    await h.manager.runTurn({ ...h.turnInput('一'), thinkingFloor: 'high' });
    expect(h.requests('prvA').map((r) => r.reasoning)).toEqual(['high']);
    expect(h.requests('prvB').map((r) => r.reasoning)).toEqual(['high']);

    await h.manager.runTurn(h.turnInput('二'));
    expect(h.requests('prvB').map((r) => r.reasoning)).toEqual(['high', 'low']);
  });

  it('keeps a level above the floor and raises a pre_reply level below it', async () => {
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [sendCall('一'), sendCall('二'), sendCall('三')],
          reasoning: true,
        },
      ],
      main: [{ providerId: 'prvA', thinkingLevel: 'high' }],
    });
    await h.manager.runTurn({ ...h.turnInput('一'), thinkingFloor: 'low' });
    await h.manager.runTurn({
      ...h.turnInput('二'),
      thinkingLevel: 'low',
      thinkingFloor: 'medium',
    });
    await h.manager.runTurn({ ...h.turnInput('三'), thinkingLevel: 'low', thinkingFloor: null });
    expect(h.requests('prvA').map((r) => r.reasoning)).toEqual(['high', 'medium', 'low']);
  });
});
