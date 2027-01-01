import crypto from 'node:crypto';
import type { ModelFallbackStep } from '@eku-pi/shared';
import { asc } from 'drizzle-orm';
import pino from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { SecretCipher } from '../config/crypto.js';
import { AlertRepository } from '../db/alerts.js';
import { newId } from '../db/ids.js';
import { modelGroups, providerModels, providers, usageLedger } from '../db/schema.js';
import { AnswerFormatError } from '../memory/types.js';
import { KeyPool } from '../providers/key-pool.js';
import { currentStepIndex, readRoleSteps } from '../providers/role-chain.js';
import { createFakeLLMProvider, type FakeLLMResponsePlan } from '../test-harness/fake-llm.js';
import { JudgmentFixture } from '../test-harness/judgment-fixture.js';
import { VirtualClock } from '../util/virtual-clock.js';
import {
  OneShotFailedError,
  OneShotLlm,
  type OneShotRequest,
  type OneShotRole,
} from './one-shot.js';

const silentLogger = pino({ level: 'silent' });

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

interface ProviderSpec {
  id: string;
  script: FakeLLMResponsePlan[];
  reasoning?: boolean;
  category?: string;
}

function setup(options: {
  providers: ProviderSpec[];
  roles: Partial<Record<OneShotRole | 'main', Array<string | ModelFallbackStep>>>;
}) {
  const { handle, entityId, view } = JudgmentFixture.create();
  cleanups.push(() => handle.close());
  const clock = new VirtualClock();
  const now = clock.now();
  const alerts = new AlertRepository(handle);
  const keyPool = new KeyPool(handle, new SecretCipher(crypto.randomBytes(32)), clock);
  const fakes = new Map<string, ReturnType<typeof createFakeLLMProvider>>();
  for (const spec of options.providers) {
    handle.db
      .insert(providers)
      .values({ id: spec.id, name: spec.id, kind: 'openai_compat', createdAt: now, updatedAt: now })
      .run();
    handle.db
      .insert(providerModels)
      .values({
        id: newId('pm'),
        providerId: spec.id,
        modelId: 'm1',
        displayName: 'm1',
        category: spec.category ?? 'llm',
        supportsThinking: spec.reasoning ?? false,
        contextWindow: 32_000,
        maxOutputTokens: 2048,
      })
      .run();
    fakes.set(
      spec.id,
      createFakeLLMProvider({
        providerId: spec.id,
        modelId: 'm1',
        script: spec.script,
        reasoning: spec.reasoning,
      }),
    );
  }
  const modelGroupId = newId('mg');
  const toStep = (s: string | ModelFallbackStep): ModelFallbackStep =>
    typeof s === 'string' ? { providerId: s, modelId: 'm1' } : s;
  handle.db
    .insert(modelGroups)
    .values({
      id: modelGroupId,
      name: 'g',
      rolesJson: JSON.stringify(
        Object.fromEntries(
          Object.entries(options.roles).map(([role, steps]) => [role, (steps ?? []).map(toStep)]),
        ),
      ),
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const oneShot = new OneShotLlm({
    handle,
    keyPool,
    alerts,
    clock,
    logger: silentLogger,
    extraProviderRegistrations: [...fakes.values()].map((f) => f.registration),
  });
  const request = (overrides: Partial<OneShotRequest> = {}): OneShotRequest => ({
    role: 'memory_extract',
    modelGroupId,
    entityId,
    groupId: view.groupId,
    systemPrompt: '系统提示',
    userText: '用户输入',
    timeoutMs: 60_000,
    signal: new AbortController().signal,
    ...overrides,
  });
  const fake = (id: string) => {
    const f = fakes.get(id);
    if (!f) throw new Error(`no fake provider ${id}`);
    return f;
  };
  return {
    handle,
    clock,
    keyPool,
    oneShot,
    modelGroupId,
    request,
    fake,
    alertCodes: () => alerts.list().map((a) => a.code),
    ledger: () =>
      handle.db
        .select()
        .from(usageLedger)
        .orderBy(asc(usageLedger.createdAt), asc(usageLedger.providerId))
        .all()
        .map((r) => ({ role: r.role, providerId: r.providerId, inputTokens: r.inputTokens })),
  };
}

async function failure(promise: Promise<unknown>): Promise<OneShotFailedError> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(err instanceof OneShotFailedError))
    throw new Error(`expected a OneShotFailedError: ${err}`);
  return err;
}

describe('OneShotLlm', () => {
  it('sends the prompt to the first step at its thinking level and logs usage under the role', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [{ text: '  答案  ', inputTokens: 321 }], reasoning: true },
      ],
      roles: { memory_extract: [{ providerId: 'prvA', modelId: 'm1', thinkingLevel: 'high' }] },
    });
    const result = await h.oneShot.call(h.request());
    expect(result).toMatchObject({
      text: '答案',
      providerId: 'prvA',
      modelId: 'm1',
      usage: { inputTokens: 321, cachedInputTokens: 0, outputTokens: 20, costUsd: 0 },
      attempts: [
        {
          providerId: 'prvA',
          modelId: 'm1',
          status: 'ok',
          category: null,
          error: null,
          answer: '答案',
        },
      ],
    });
    const sent = h.fake('prvA').capturedRequests[0];
    expect(sent?.systemPrompt).toBe('系统提示');
    expect(sent?.messages).toMatchObject([{ role: 'user', content: '用户输入' }]);
    expect(sent?.reasoning).toBe('high');
    expect(h.ledger()).toEqual([{ role: 'memory_extract', providerId: 'prvA', inputTokens: 321 }]);
  });

  it('falls back to the next step after a provider error', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [{ status: 503 }] },
        { id: 'prvB', script: [{ text: 'B 的答案' }] },
      ],
      roles: { memory_recall: ['prvA', 'prvB'] },
    });
    const result = await h.oneShot.call(h.request({ role: 'memory_recall' }));
    expect(result.providerId).toBe('prvB');
    expect(result.attempts.map((a) => [a.providerId, a.status, a.category])).toEqual([
      ['prvA', 'error', 'transient'],
      ['prvB', 'ok', null],
    ]);
    // A provider failure cools the provider down for every caller.
    expect(h.keyPool.isInCooldown('prvA')).toBe(true);
    expect(h.ledger()).toEqual([{ role: 'memory_recall', providerId: 'prvB', inputTokens: 100 }]);
  });

  it('moves a rotating role with its own calls only, not with the calls that borrow its steps', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [{ status: 503 }, { status: 503 }] },
        { id: 'prvB', script: [{ text: 'B 1' }, { text: 'B 2' }] },
      ],
      roles: { main: ['prvA', 'prvB'], memory_recall: ['prvA', 'prvB'] },
    });
    h.handle.db
      .update(modelGroups)
      .set({ roleModesJson: JSON.stringify({ main: 'rotate', memory_recall: 'rotate' }) })
      .run();
    const position = (role: 'main' | 'memory_recall') =>
      currentStepIndex(h.handle, readRoleSteps(h.handle, h.modelGroupId, role));

    const summary = await h.oneShot.call(h.request({ role: 'compaction_summary' }));
    expect(summary.providerId).toBe('prvB');
    expect(position('main')).toBe(0);

    await h.clock.advanceBy(3_600_000);
    const recall = await h.oneShot.call(h.request({ role: 'memory_recall' }));
    expect(recall.providerId).toBe('prvB');
    expect(position('memory_recall')).toBe(1);
    expect(position('main')).toBe(0);
  });

  it('moves on when accept rejects an answer, without a cooldown, keeping the answer and its usage', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [{ text: '乱写的回答', inputTokens: 700 }] },
        { id: 'prvB', script: [{ text: '无' }] },
      ],
      roles: { memory_extract: ['prvA', 'prvB'] },
    });
    const result = await h.oneShot.call(
      h.request({
        accept: (text) => {
          if (text !== '无') throw new AnswerFormatError('no line is an op');
        },
      }),
    );
    expect(result.text).toBe('无');
    expect(result.attempts).toMatchObject([
      {
        providerId: 'prvA',
        status: 'bad_answer',
        category: null,
        error: 'no line is an op',
        answer: '乱写的回答',
      },
      { providerId: 'prvB', status: 'ok', answer: '无' },
    ]);
    expect(h.keyPool.isInCooldown('prvA')).toBe(false);
    expect(h.ledger()).toEqual([
      { role: 'memory_extract', providerId: 'prvA', inputTokens: 700 },
      { role: 'memory_extract', providerId: 'prvB', inputTokens: 100 },
    ]);
  });

  it('times each attempt out on the clock as a timeout that does not cool the provider down', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [{ hang: true }, { text: '第二次' }] },
        { id: 'prvB', script: [{ hang: true }, { text: 'B' }] },
      ],
      roles: { memory_extract: ['prvA', 'prvB'] },
    });
    const failed = failure(h.oneShot.call(h.request({ timeoutMs: 5000 })));
    await h.fake('prvA').waitForRequests(1);
    await h.clock.advanceBy(5000);
    await h.fake('prvB').waitForRequests(1);
    await h.clock.advanceBy(4999);
    expect(h.fake('prvB').capturedRequests).toHaveLength(1);
    await h.clock.advanceBy(1);
    const err = await failed;
    expect(err.attempts.map((a) => [a.providerId, a.status, a.category, a.error])).toEqual([
      ['prvA', 'error', 'timeout', 'one-shot request timed out after 5000 ms'],
      ['prvB', 'error', 'timeout', 'one-shot request timed out after 5000 ms'],
    ]);
    // Its own deadline says nothing about a provider the chat shares: prvA is tried first again.
    expect(h.keyPool.isInCooldown('prvA')).toBe(false);
    expect(h.keyPool.isInCooldown('prvB')).toBe(false);
    const next = await h.oneShot.call(h.request());
    expect(next.providerId).toBe('prvA');
  });

  it('ends the whole call at its deadline, the running attempt as a timeout and no later step', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [{ hang: true }, { text: 'A' }] },
        { id: 'prvB', script: [{ hang: true }] },
        { id: 'prvC', script: [{ text: 'C' }] },
      ],
      roles: { memory_extract: ['prvA', 'prvB', 'prvC'] },
    });
    const failed = failure(
      h.oneShot.call(h.request({ timeoutMs: 2000, deadlineAt: h.clock.now() + 3000 })),
    );
    await h.fake('prvA').waitForRequests(1);
    await h.clock.advanceBy(2000);
    await h.fake('prvB').waitForRequests(1);
    // prvB may take 2 s as well, but only a second of the call is left.
    await h.clock.advanceBy(999);
    expect(h.fake('prvB').capturedRequests).toHaveLength(1);
    await h.clock.advanceBy(1);
    const err = await failed;
    expect(err.attempts.map((a) => [a.providerId, a.status, a.category, a.error])).toEqual([
      ['prvA', 'error', 'timeout', 'one-shot request timed out after 2000 ms'],
      ['prvB', 'error', 'timeout', 'one-shot deadline passed after 3000 ms'],
    ]);
    expect(h.fake('prvC').capturedRequests).toHaveLength(0);
    expect(h.keyPool.isInCooldown('prvA')).toBe(false);
    expect(h.keyPool.isInCooldown('prvB')).toBe(false);
    // A call that answers before its deadline leaves no timer behind.
    const answered = await h.oneShot.call(h.request({ deadlineAt: h.clock.now() + 3000 }));
    expect(answered.providerId).toBe('prvA');
    await h.clock.advanceBy(10_000);
  });

  it('records a 400 safety refusal as content_filter and an overflow with its assistant hint', async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [{ status: 400, errorMessage: 'Request blocked by safety system' }] },
        { id: 'prvB', script: [{ status: 400, errorMessage: 'context window exceeded' }] },
      ],
      roles: { memory_extract: ['prvA', 'prvB'] },
    });
    const err = await failure(h.oneShot.call(h.request()));
    expect(err.attempts.map((a) => [a.providerId, a.status, a.category])).toEqual([
      ['prvA', 'error', 'content_filter'],
      ['prvB', 'error', 'context_overflow'],
    ]);
    expect(h.keyPool.isInCooldown('prvA')).toBe(false);
    // Every caller raises its own alert for an exhausted request.
    expect(h.alertCodes()).not.toContain('ALL_FALLBACK_STEPS_FAILED');
    expect(h.ledger()).toEqual([]);
  });

  it('falls back to the main steps when its own role has no usable step', async () => {
    const h = setup({
      providers: [
        { id: 'prvM', script: [{ text: '摘要' }, { text: '记忆' }] },
        { id: 'prvS', script: [], category: 'search' },
      ],
      roles: { main: ['prvM'], compaction_summary: ['prvS'] },
    });
    const result = await h.oneShot.call(h.request({ role: 'compaction_summary' }));
    expect(result.providerId).toBe('prvM');
    expect(h.alertCodes()).toEqual(['MODEL_STEP_UNUSABLE']);

    const memory = await h.oneShot.call(h.request({ role: 'memory_extract' }));
    expect(memory.providerId).toBe('prvM');
    expect(h.ledger()).toEqual([
      { role: 'compaction_summary', providerId: 'prvM', inputTokens: 100 },
      { role: 'memory_extract', providerId: 'prvM', inputTokens: 100 },
    ]);
  });

  it("ends with the caller's abort, blaming no step", async () => {
    const h = setup({
      providers: [
        { id: 'prvA', script: [{ hang: true }] },
        { id: 'prvB', script: [{ text: 'B' }] },
      ],
      roles: { memory_extract: ['prvA', 'prvB'] },
    });
    const controller = new AbortController();
    const running = h.oneShot.call(h.request({ signal: controller.signal }));
    await h.fake('prvA').waitForRequests(1);
    controller.abort(new Error('run stopped'));
    await expect(running).rejects.toThrow('run stopped');
    expect(h.fake('prvB').capturedRequests).toHaveLength(0);
    expect(h.keyPool.isInCooldown('prvA')).toBe(false);
  });

  it('is configured with a usable chat model step for the role or for main', () => {
    const h = setup({
      providers: [
        { id: 'prvM', script: [] },
        { id: 'prvS', script: [], category: 'search' },
      ],
      roles: { memory_extract: ['prvM'], memory_recall: ['prvS'] },
    });
    expect(h.oneShot.isConfigured(h.modelGroupId, 'memory_extract')).toBe(true);
    expect(h.oneShot.isConfigured(h.modelGroupId, 'memory_recall')).toBe(false);
    expect(h.oneShot.isConfigured(h.modelGroupId, 'compaction_summary')).toBe(false);
    h.handle.db
      .update(modelGroups)
      .set({ rolesJson: JSON.stringify({ main: [{ providerId: 'prvM', modelId: 'm1' }] }) })
      .run();
    expect(h.oneShot.isConfigured(h.modelGroupId, 'memory_recall')).toBe(true);
    expect(() => h.oneShot.isConfigured('mg_missing', 'memory_extract')).toThrow(
      'Model group mg_missing not found',
    );
  });
});
