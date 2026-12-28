import crypto from 'node:crypto';
import type { ModelFallbackStep } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import pino from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { SecretCipher } from '../../config/crypto.js';
import { AlertRepository } from '../../db/alerts.js';
import { type DatabaseHandle, openDatabase } from '../../db/database.js';
import { IdentityRepository } from '../../db/identity.js';
import { accounts, modelGroups, providerModels, providers, usageLedger } from '../../db/schema.js';
import { AppSettingsService } from '../../settings/app-settings.js';
import type { FetchLike } from '../../util/fetch.js';
import { VirtualClock } from '../../util/virtual-clock.js';
import { KeyPool } from '../key-pool.js';
import { ModelGroupDecisionClient } from './client.js';
import { GeminiDecisionTransport } from './gemini-transport.js';
import {
  assignApiKeys,
  DecisionFailedError,
  type DecisionRequest,
  type DecisionScope,
  prepareDecisionRequest,
} from './types.js';

const handles: DatabaseHandle[] = [];
afterEach(() => {
  for (const h of handles.splice(0)) h.close();
});

const REQUEST: DecisionRequest = {
  input: [{ type: 'text', text: '<chat>…</chat>' }],
  questions: [
    {
      id: 'to.self.m1',
      question: {
        type: 'noul',
        instructions: 'm1 是在跟我说话吗？',
        trueDescription: '是',
        falseDescription: '不是',
      },
    },
  ],
};

type Reply = { status: number; body: unknown; headers?: Record<string, string> } | 'hang';

const OK: Reply = {
  status: 200,
  body: { answers: { q0: { type: 'noul', noul: 0.7 } }, usage: { total_input_tokens: 50 } },
};

const MODEL = 'gemini-decision-2';

function setup(decisionSteps: ModelFallbackStep[] = [step('ga'), step('gb')]) {
  const handle = openDatabase(':memory:');
  handles.push(handle);
  const clock = new VirtualClock();
  const env: NodeJS.ProcessEnv = {
    GEMINI_GA: 'key-a',
    GEMINI_GB: 'key-b',
    GEMINI_GC: 'key-c',
    GEMINI_GD: 'key-d',
  };
  const keyPool = new KeyPool(handle, new SecretCipher(crypto.randomBytes(32)), clock, env);
  const settings = new AppSettingsService(handle, clock);
  const alerts = new AlertRepository(handle);
  const now = clock.now();

  // ga, gb: decision rows; gc: a google chat model; gd: a decision row on an OpenAI-compatible
  // service; ge: a provider whose key is not in the environment.
  const rows: Array<[id: string, kind: string, category: string]> = [
    ['ga', 'google', 'decision'],
    ['gb', 'google', 'decision'],
    ['gc', 'google', 'llm'],
    ['gd', 'openai_compat', 'decision'],
    ['ge', 'google', 'decision'],
  ];
  for (const [id, kind, category] of rows) {
    handle.db
      .insert(providers)
      .values({
        id,
        name: id,
        kind,
        baseUrl: `https://${id}.example/v1beta`,
        secretSource: 'env',
        envVarName: `GEMINI_${id.toUpperCase()}`,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    handle.db
      .insert(providerModels)
      .values({
        id: `pm_${id}`,
        providerId: id,
        modelId: MODEL,
        displayName: MODEL,
        category,
      })
      .run();
  }
  handle.db
    .insert(modelGroups)
    .values({
      id: 'mg1',
      name: 'g',
      rolesJson: JSON.stringify({ decision: decisionSteps }),
      createdAt: now,
      updatedAt: now,
    })
    .run();
  handle.db
    .insert(modelGroups)
    .values({ id: 'mg_none', name: 'none', rolesJson: '{}', createdAt: now, updatedAt: now })
    .run();
  handle.db
    .insert(accounts)
    .values({
      id: 'acc1',
      platform: 'mock',
      name: 'bot',
      credentialsEnc: 'x',
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const { groupId } = new IdentityRepository(handle).resolveOrCreateGroup({
    accountId: 'acc1',
    platformGroupId: 'grp1',
    now,
  });

  const scripts = new Map<string, Reply[]>();
  const calls: string[] = [];
  const fetch: FetchLike = async (url) => {
    const id = new URL(url).hostname.split('.')[0] ?? '';
    calls.push(id);
    const reply = scripts.get(id)?.shift() ?? OK;
    if (reply === 'hang') return new Promise<Response>(() => {});
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: reply.headers ?? {},
    });
  };
  const client = new ModelGroupDecisionClient({
    handle,
    keyPool,
    settings,
    clock,
    logger: pino({ level: 'silent' }),
    alerts,
    transports: [new GeminiDecisionTransport({ fetch })],
  });
  const scope: DecisionScope = { entityId: null, groupId, modelGroupId: 'mg1' };
  const alertCodes = () => alerts.list().map((a) => a.code);
  const unusableAlerts = () =>
    alerts
      .list()
      .filter((a) => a.code === 'MODEL_STEP_UNUSABLE')
      .map((a) => JSON.parse(a.detailJson) as { providerId: string; reason: string });
  const script = (id: string, ...replies: Reply[]) => scripts.set(id, replies);
  return {
    handle,
    clock,
    env,
    keyPool,
    settings,
    client,
    scope,
    calls,
    script,
    alertCodes,
    unusableAlerts,
  };
}

function step(providerId: string, extra: Partial<ModelFallbackStep> = {}): ModelFallbackStep {
  return { providerId, modelId: MODEL, ...extra };
}

const signal = () => new AbortController().signal;

describe('ModelGroupDecisionClient.decide', () => {
  it('answers with the first step and records usage under the decision role', async () => {
    const h = setup();
    const result = await h.client.decide(REQUEST, h.scope, signal());
    expect(h.calls).toEqual(['ga']);
    expect(result.answers.get('to.self.m1')).toEqual({ type: 'noul', probability: 0.7 });
    expect(result).toMatchObject({
      providerId: 'ga',
      modelId: MODEL,
      inputTokens: 50,
      attempts: [{ providerId: 'ga', modelId: MODEL, error: null, category: null }],
    });
    expect(h.handle.db.select().from(usageLedger).all()).toMatchObject([
      {
        role: 'decision',
        providerId: 'ga',
        modelId: MODEL,
        groupId: h.scope.groupId,
        inputTokens: 50,
      },
    ]);
  });

  it('records the input cost of the answering step from its model row pricing', async () => {
    const h = setup();
    h.handle.db
      .update(providerModels)
      .set({ pricingJson: JSON.stringify({ inputPerMillionUsd: 0.1 }) })
      .where(eq(providerModels.id, 'pm_ga'))
      .run();
    h.script('ga', {
      status: 200,
      body: {
        answers: { q0: { type: 'noul', noul: 0.7 } },
        usage: { total_input_tokens: 1_000_000 },
      },
    });
    await h.client.decide(REQUEST, h.scope, signal());
    await h.client.decide(REQUEST, { ...h.scope, steps: [step('gb')] }, signal());
    expect(
      h.handle.db
        .select({
          providerId: usageLedger.providerId,
          inputTokens: usageLedger.inputTokens,
          estimatedCostUsd: usageLedger.estimatedCostUsd,
        })
        .from(usageLedger)
        .all(),
    ).toEqual([
      { providerId: 'ga', inputTokens: 1_000_000, estimatedCostUsd: 0.1 },
      { providerId: 'gb', inputTokens: 50, estimatedCostUsd: 0 },
    ]);
  });

  it('cools a rate-limited step down and answers with the next one', async () => {
    const h = setup();
    h.script('ga', {
      status: 429,
      body: { error: { message: 'quota' } },
      headers: { 'retry-after': '30' },
    });
    const result = await h.client.decide(REQUEST, h.scope, signal());
    expect(result.providerId).toBe('gb');
    expect(result.attempts).toMatchObject([
      { providerId: 'ga', category: 'rate_limit' },
      { providerId: 'gb', category: null, error: null },
    ]);
    expect(h.keyPool.getCooldownUntil('ga')).toBe(h.clock.now() + 30_000);

    await h.client.decide(REQUEST, h.scope, signal());
    expect(h.calls).toEqual(['ga', 'gb', 'gb']);
  });

  it('moves past a safety block without a cooldown', async () => {
    const h = setup();
    h.script('ga', { status: 400, body: { error: { code: 'safety', message: 'blocked' } } });
    const result = await h.client.decide(REQUEST, h.scope, signal());
    expect(result.providerId).toBe('gb');
    expect(result.attempts[0]).toMatchObject({ providerId: 'ga', category: 'content_filter' });
    expect(h.keyPool.isInCooldown('ga')).toBe(false);
  });

  it('times a silent step out on the virtual clock and answers with the next one', async () => {
    const h = setup();
    h.script('ga', 'hang');
    const started = h.clock.now();
    let settled = false;
    const pending = h.client.decide(REQUEST, h.scope, signal()).finally(() => {
      settled = true;
    });

    await h.clock.advanceBy(9_999);
    expect(settled).toBe(false);
    await h.clock.advanceBy(1);
    const result = await pending;
    expect(result.providerId).toBe('gb');
    expect(result.attempts[0]).toEqual({
      providerId: 'ga',
      modelId: MODEL,
      startedAt: started,
      durationMs: 10_000,
      error: 'decision request timed out after 10000 ms',
      category: 'timeout',
    });
    expect(result.durationMs).toBe(10_000);
    expect(h.keyPool.isInCooldown('ga')).toBe(true);
  });

  it('throws DecisionFailedError with every attempt and raises no fallback alert', async () => {
    const h = setup();
    h.script('ga', { status: 503, body: { error: { message: 'unavailable' } } });
    h.script('gb', { status: 200, body: { answers: {}, usage: { total_input_tokens: 1 } } });
    const err = await h.client.decide(REQUEST, h.scope, signal()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DecisionFailedError);
    expect((err as DecisionFailedError).attempts).toMatchObject([
      { providerId: 'ga', category: 'transient' },
      { providerId: 'gb', category: 'unknown' },
    ]);
    expect(h.alertCodes()).not.toContain('ALL_FALLBACK_STEPS_FAILED');
    expect(h.handle.db.select().from(usageLedger).all()).toEqual([]);
  });

  it('raises one alert for a rejected key however many requests fail on it', async () => {
    const h = setup([step('ga')]);
    const forbidden: Reply = { status: 403, body: { error: { message: 'API key revoked' } } };
    h.script('ga', forbidden, forbidden, forbidden, forbidden, forbidden);
    for (let i = 0; i < 5; i += 1) {
      await expect(h.client.decide(REQUEST, h.scope, signal())).rejects.toBeInstanceOf(
        DecisionFailedError,
      );
      await h.clock.advanceBy(1_000);
    }
    expect(h.calls).toHaveLength(5);
    expect(h.alertCodes()).toEqual(['PROVIDER_AUTH_FAILED']);
  });

  it('stops on the caller abort without blaming the step', async () => {
    const h = setup();
    h.script('ga', 'hang');
    const controller = new AbortController();
    const pending = h.client.decide(REQUEST, h.scope, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(h.calls).toEqual(['ga']);
    expect(h.keyPool.isInCooldown('ga')).toBe(false);
    expect(h.clock.pendingCount()).toBe(0);
  });

  it('uses the steps of the scope instead of the group', async () => {
    const h = setup();
    const result = await h.client.decide(
      REQUEST,
      { ...h.scope, modelGroupId: 'mg_none', steps: [step('gb')] },
      signal(),
    );
    expect(result.providerId).toBe('gb');
    expect(h.calls).toEqual(['gb']);
  });

  it('rejects a malformed request before trying a step', async () => {
    const h = setup();
    const score = (levels: string[]): DecisionRequest => ({
      input: REQUEST.input,
      questions: [{ id: 'chime.m1', question: { type: 'score', instructions: '?', levels } }],
    });
    await expect(h.client.decide(score(['只有一档']), h.scope, signal())).rejects.toThrow(
      'needs 2..255 levels',
    );
    await expect(
      h.client.decide({ input: [], questions: REQUEST.questions }, h.scope, signal()),
    ).rejects.toThrow('no input');
    expect(h.calls).toEqual([]);
  });

  it('throws DecisionFailedError without attempts when no step is usable', async () => {
    const h = setup([step('gc')]);
    const err = await h.client.decide(REQUEST, h.scope, signal()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DecisionFailedError);
    expect((err as DecisionFailedError).attempts).toEqual([]);
    expect(h.calls).toEqual([]);
  });
});

describe('ModelGroupDecisionClient step filter', () => {
  it('skips steps no transport accepts, with one alert per step', async () => {
    const h = setup([step('gc'), step('gd'), step('ga')]);
    await h.client.decide(REQUEST, h.scope, signal());
    await h.client.decide(REQUEST, h.scope, signal());
    expect(h.client.isConfigured(h.scope)).toBe(true);
    expect(h.calls).toEqual(['ga', 'ga']);
    expect(
      h
        .unusableAlerts()
        .map((a) => [a.providerId, a.reason])
        .sort(),
    ).toEqual([
      ['gc', 'no_transport'],
      ['gd', 'no_transport'],
    ]);
  });

  it('reports whether the scope has a usable decision step', () => {
    const h = setup();
    expect(h.client.isConfigured(h.scope)).toBe(true);
    expect(h.client.isConfigured({ ...h.scope, modelGroupId: 'mg_none' })).toBe(false);
    expect(h.client.isConfigured({ ...h.scope, steps: [step('gc')] })).toBe(false);
    expect(h.client.isConfigured({ ...h.scope, steps: [step('gc'), step('gb')] })).toBe(true);
    expect(() => h.client.isConfigured({ ...h.scope, modelGroupId: 'mg_missing' })).toThrow(
      'Model group mg_missing not found',
    );
    expect(h.calls).toEqual([]);
  });

  it('alerts a missing key once until the provider resolves again', () => {
    const h = setup([step('ge')]);
    const missing = () => h.alertCodes().filter((c) => c === 'ENV_KEY_MISSING').length;
    expect(h.client.isConfigured(h.scope)).toBe(false);
    expect(h.client.isConfigured(h.scope)).toBe(false);
    expect(missing()).toBe(1);

    h.env.GEMINI_GE = 'key-e';
    expect(h.client.isConfigured(h.scope)).toBe(true);
    delete h.env.GEMINI_GE;
    expect(h.client.isConfigured(h.scope)).toBe(false);
    expect(missing()).toBe(2);
  });
});

describe('decision request keys', () => {
  it('assigns q0..q{n-1} in question order', () => {
    expect(assignApiKeys(['to.self.m3', 'done.m3', 'follow.m3'])).toEqual({
      q0: 'to.self.m3',
      q1: 'done.m3',
      q2: 'follow.m3',
    });
  });

  it('throws on no questions, more than 1000 or duplicate ids', () => {
    expect(() => assignApiKeys([])).toThrow('1..1000');
    expect(() => assignApiKeys(Array.from({ length: 1001 }, (_, i) => `q.${i}`))).toThrow(
      '1..1000',
    );
    expect(assignApiKeys(Array.from({ length: 1000 }, (_, i) => `q.${i}`)).q999).toBe('q.999');
    expect(() => assignApiKeys(['to.self.m1', 'to.self.m1'])).toThrow('Duplicate');
  });

  it('checks question shapes', () => {
    const choice = (options: Record<string, string>): DecisionRequest => ({
      input: REQUEST.input,
      questions: [{ id: 'think', question: { type: 'choice', instructions: '?', options } }],
    });
    expect(() => prepareDecisionRequest(choice({ low: '' }))).toThrow('at least 2');
    expect(prepareDecisionRequest(choice({ low: '', high: '' }))).toEqual({ q0: 'think' });
    expect(() =>
      prepareDecisionRequest({
        input: [{ type: 'image', mimeType: 'image/png', data: Buffer.alloc(0) }],
        questions: REQUEST.questions,
      }),
    ).toThrow('no data');
  });
});
