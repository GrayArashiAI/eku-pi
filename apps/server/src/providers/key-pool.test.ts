import crypto from 'node:crypto';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { SecretCipher } from '../config/crypto.js';
import { AlertRepository } from '../db/alerts.js';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { IdentityRepository } from '../db/identity.js';
import { accounts, providerModels, providers, usageLedger } from '../db/schema.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { classifyProviderError, KeyPool } from './key-pool.js';

const handles: DatabaseHandle[] = [];
afterEach(() => {
  for (const h of handles.splice(0)) h.close();
});

function setup() {
  const handle = openDatabase(':memory:');
  handles.push(handle);
  const clock = new VirtualClock();
  const pool = new KeyPool(handle, new SecretCipher(crypto.randomBytes(32)), clock);
  const now = clock.now();
  for (const id of ['prvA', 'prvB']) {
    handle.db
      .insert(providers)
      .values({ id, name: id, kind: 'openai_compat', createdAt: now, updatedAt: now })
      .run();
    handle.db
      .insert(providerModels)
      .values({ id: `pm_${id}`, providerId: id, modelId: 'm1', displayName: 'm1' })
      .run();
  }
  const steps = [
    { providerId: 'prvA', modelId: 'm1' },
    { providerId: 'prvB', modelId: 'm1' },
  ];
  const modelRow = (providerId: string) => {
    const row = handle.db
      .select()
      .from(providerModels)
      .where(eq(providerModels.providerId, providerId))
      .get();
    if (!row) throw new Error(`no model row for ${providerId}`);
    return row;
  };
  const alerts = () => new AlertRepository(handle).list();
  const alertCodes = () => alerts().map((a) => a.code);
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
  return { handle, clock, pool, steps, modelRow, alerts, alertCodes, groupId };
}

function httpError(status: number, message: string, retryAfterMs?: number): Error {
  return Object.assign(new Error(message), {
    status,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  });
}

function errorAssistant(errorMessage: string): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: 'openai-completions',
    provider: 'prvA',
    model: 'm1',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'error',
    errorMessage,
    timestamp: 0,
  };
}

const step = { providerId: 'prvA', modelId: 'm1' };

describe('classifyProviderError', () => {
  it('maps statuses and messages to categories', () => {
    expect(classifyProviderError(httpError(401, 'Unauthorized')).category).toBe('auth');
    expect(classifyProviderError(httpError(403, 'Forbidden')).category).toBe('auth');
    expect(classifyProviderError(httpError(429, 'Too Many Requests')).category).toBe('rate_limit');
    expect(classifyProviderError(new Error('RESOURCE_EXHAUSTED: quota')).category).toBe(
      'rate_limit',
    );
    expect(classifyProviderError(httpError(404, 'Not Found')).category).toBe('endpoint_not_found');
    expect(classifyProviderError(httpError(404, 'model gpt-x does not exist')).category).toBe(
      'model_deprecated',
    );
    expect(classifyProviderError(httpError(400, 'Bad Request')).category).toBe('invalid_request');
    expect(classifyProviderError(httpError(503, 'Service Unavailable')).category).toBe('transient');
    expect(classifyProviderError(new Error('fetch failed')).category).toBe('transient');
    expect(classifyProviderError(new Error('Request timed out')).category).toBe('timeout');
  });

  it('tells a refused picture or model from a service that does not work', () => {
    for (const [status, message] of [
      [404, 'No endpoints found that support image input'],
      [500, 'image input is not supported - hint: you may need to provide the mmproj'],
      [500, 'Multimodal data provided, but model does not support multimodal requests.'],
    ] as const) {
      expect(classifyProviderError(httpError(status, message)).category).toBe('invalid_request');
    }
    for (const message of [
      'The free tier of the model has been exhausted.',
      'Model access denied.',
      'Project `p` does not have access to model `gpt-x`',
    ]) {
      expect(classifyProviderError(httpError(403, message)).category).toBe('model_denied');
    }
    expect(classifyProviderError(httpError(403, 'Access denied.')).category).toBe('auth');
  });

  it('reads the block code of a Decisions API 400 before the message', () => {
    const blocked = (code: string) =>
      Object.assign(httpError(400, 'Input blocked by safety settings'), { code });
    for (const code of ['safety', 'prohibited_content', 'image_safety']) {
      expect(classifyProviderError(blocked(code)).category).toBe('content_filter');
    }
    for (const code of ['blocklist', 'content_blocked']) {
      expect(classifyProviderError(blocked(code)).category).toBe('invalid_request');
    }
    // Only a 400 carries a block code; Node's system error codes are not block codes.
    const unavailable = Object.assign(httpError(503, 'Service Unavailable'), { code: 'blocklist' });
    expect(classifyProviderError(unavailable).category).toBe('transient');
    const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    expect(classifyProviderError(reset).category).toBe('transient');
  });

  it('takes the status from the hints when the error has none', () => {
    const classified = classifyProviderError(new Error('401 status code (no body)'), {
      status: 401,
    });
    expect(classified).toMatchObject({ category: 'auth', status: 401 });
    expect(classifyProviderError(new Error('connection reset')).status).toBeUndefined();
  });

  it('recognises a retired model only when the phrase is about the model itself', () => {
    // @google/genai puts the JSON body into the message, so every mention is "models/...".
    const gemini404 = JSON.stringify({
      error: {
        code: 404,
        message:
          'models/gemini-x is not found for API version v1beta, or is not supported for generateContent. Call ListModels to see the list of available models and their supported methods.',
        status: 'NOT_FOUND',
      },
    });
    expect(classifyProviderError(httpError(404, gemini404)).category).toBe('model_deprecated');
    expect(classifyProviderError(new Error(gemini404)).category).toBe('model_deprecated');
    expect(
      classifyProviderError(
        httpError(
          404,
          'This model models/gemini-2.0-flash is no longer available to new users. Please update your code to use a newer model.',
        ),
      ).category,
    ).toBe('model_deprecated');
    expect(classifyProviderError(httpError(400, 'Model Not Exist')).category).toBe(
      'model_deprecated',
    );
    expect(
      classifyProviderError(
        httpError(400, 'The model `text-davinci-003` has been deprecated, learn more here.'),
      ).category,
    ).toBe('model_deprecated');

    expect(
      classifyProviderError(httpError(400, "This model's parameter 'logprobs' is not supported"))
        .category,
    ).toBe('invalid_request');
    expect(
      classifyProviderError(
        httpError(400, "Unsupported parameter: 'max_tokens' is not supported with this model."),
      ).category,
    ).toBe('invalid_request');
  });

  it('takes a server error for a passing one, whatever it says about the model', () => {
    // What new-api answers while no channel serves the model.
    const noChannel =
      '503 {"error":{"message":"No available channel for model gpt-x under group default (distributor)","type":"new_api_error","code":"model_not_found"}}';
    expect(classifyProviderError(httpError(503, noChannel)).category).toBe('transient');
    expect(classifyProviderError(new Error(noChannel), { status: 503 }).category).toBe('transient');
    expect(classifyProviderError(httpError(529, 'busy')).category).toBe('transient');
    // Other failures a relay wraps into a 500 keep their meaning.
    expect(classifyProviderError(httpError(500, 'blocked by content_filter')).category).toBe(
      'content_filter',
    );
  });

  it('treats credential and balance failures without 401/403 as such', () => {
    const geminiBadKey = JSON.stringify({
      error: {
        code: 400,
        message: 'API key not valid. Please pass a valid API key.',
        status: 'INVALID_ARGUMENT',
        details: [{ reason: 'API_KEY_INVALID', domain: 'googleapis.com' }],
      },
    });
    expect(classifyProviderError(httpError(400, geminiBadKey)).category).toBe('auth');
    expect(classifyProviderError(httpError(402, 'Insufficient Balance')).category).toBe('billing');
    expect(
      classifyProviderError(
        httpError(
          429,
          '{"error":{"message":"You exceeded your current quota","code":"insufficient_quota"}}',
        ),
      ).category,
    ).toBe('billing');
    // Gemini's free-tier quota is a per-minute rate limit, not a billing problem.
    expect(
      classifyProviderError(
        httpError(
          429,
          '{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details.","status":"RESOURCE_EXHAUSTED"}}',
        ),
      ).category,
    ).toBe('rate_limit');
  });

  it('recognises a context overflow from the error assistant', () => {
    const assistant = errorAssistant('prompt is too long: 210000 tokens > 200000 maximum');
    const classified = classifyProviderError(new Error(assistant.errorMessage), {
      status: 400,
      assistant,
      contextWindow: 200_000,
    });
    expect(classified.category).toBe('context_overflow');
  });
});

describe('KeyPool.recordFailure', () => {
  it('cools a 404 endpoint down without marking the model deprecated', () => {
    const h = setup();
    h.pool.recordFailure(step, classifyProviderError(httpError(404, 'Not Found')));
    expect(h.pool.isInCooldown('prvA')).toBe(true);
    expect(h.modelRow('prvA').deprecatedAt).toBeNull();
    expect(h.alertCodes()).toContain('PROVIDER_ENDPOINT_NOT_FOUND');
  });

  it('marks a missing model deprecated without a cooldown', () => {
    const h = setup();
    h.pool.recordFailure(step, classifyProviderError(httpError(404, 'model gpt-x does not exist')));
    expect(h.pool.isInCooldown('prvA')).toBe(false);
    expect(h.modelRow('prvA').deprecatedAt).toBe(h.clock.now());
    expect(h.modelRow('prvB').deprecatedAt).toBeNull();
    const [notice] = h.alerts().filter((a) => a.code === 'MODEL_DEPRECATED');
    expect(notice?.title).toBe(`模型可能不可用：${step.modelId}`);
    expect(JSON.parse(notice?.detailJson ?? '{}')).toMatchObject({
      modelId: step.modelId,
      advice: expect.stringContaining('重新同步'),
    });
  });

  it('cools down on auth failures and raises an alert', () => {
    const h = setup();
    h.pool.recordFailure(step, classifyProviderError(httpError(401, 'Unauthorized')));
    expect(h.pool.isInCooldown('prvA')).toBe(true);
    expect(h.alertCodes()).toContain('PROVIDER_AUTH_FAILED');
    expect(h.alerts()[0]).toMatchObject({ title: '服务「prvA」拒绝了访问凭证', count: 1 });
  });

  it('names a denied model and leaves its service alone', () => {
    const h = setup();
    const denied = classifyProviderError(httpError(403, 'Model access denied.'));
    h.pool.recordFailure(step, denied);
    h.pool.markSuccess('prvA');
    h.pool.recordFailure(step, denied);
    expect(h.pool.isInCooldown('prvA')).toBe(false);
    expect(h.modelRow('prvA').deprecatedAt).toBeNull();
    expect(h.alerts()).toMatchObject([
      { code: 'MODEL_DENIED', title: '服务「prvA」拒绝使用模型 m1', count: 2 },
    ]);
  });

  it('cools down on an exhausted balance and raises its own alert', () => {
    const h = setup();
    h.pool.recordFailure(step, classifyProviderError(httpError(402, 'Insufficient Balance')));
    expect(h.pool.isInCooldown('prvA')).toBe(true);
    expect(h.alertCodes()).toEqual(['PROVIDER_BILLING_FAILED']);
  });

  it('alerts a failure the owner has to fix once per provider until it answers again', () => {
    const h = setup();
    const auth = classifyProviderError(httpError(403, 'Forbidden'));
    h.pool.recordFailure(step, auth);
    h.pool.recordFailure(step, auth);
    h.pool.recordFailure({ providerId: 'prvB', modelId: 'm1' }, auth);
    h.pool.recordFailure(step, classifyProviderError(httpError(402, 'Insufficient Balance')));
    h.pool.recordFailure(step, classifyProviderError(httpError(404, 'Not Found')));
    h.pool.recordFailure(step, classifyProviderError(httpError(404, 'Not Found')));
    expect(h.alertCodes().sort()).toEqual([
      'PROVIDER_AUTH_FAILED',
      'PROVIDER_AUTH_FAILED',
      'PROVIDER_BILLING_FAILED',
      'PROVIDER_ENDPOINT_NOT_FOUND',
    ]);

    h.pool.markSuccess('prvA');
    h.pool.recordFailure(step, auth);
    h.pool.recordFailure({ providerId: 'prvB', modelId: 'm1' }, auth);
    expect(h.alertCodes().filter((c) => c === 'PROVIDER_AUTH_FAILED')).toHaveLength(3);
  });

  it('counts passing failures into one notice per provider and day', async () => {
    const h = setup();
    const busy = classifyProviderError(httpError(503, 'high demand'));
    h.pool.recordFailure(step, busy);
    h.pool.markSuccess('prvA');
    const alertRepo = new AlertRepository(h.handle);
    alertRepo.acknowledge(h.alerts()[0]?.id ?? '', h.clock.now());
    await h.clock.advanceBy(3_600_000);
    h.pool.recordFailure(step, classifyProviderError(httpError(429, 'Too Many Requests')));
    h.pool.recordFailure({ providerId: 'prvB', modelId: 'm1' }, busy);
    expect(h.alertCodes()).toEqual(['PROVIDER_REQUEST_FAILED', 'PROVIDER_REQUEST_FAILED']);
    const counted = h.alerts().find((a) => a.source === 'provider:prvA');
    expect(counted).toMatchObject({
      severity: 'info',
      title: '服务「prvA」请求过多或额度用完',
      count: 2,
      lastAt: h.clock.now(),
    });
    expect(counted?.acknowledgedAt).not.toBeNull();
    expect(JSON.parse(counted?.detailJson ?? '')).toMatchObject({
      status: 429,
      error: 'Too Many Requests',
    });

    await h.clock.advanceBy(86_400_000);
    h.pool.recordFailure(step, busy);
    expect(h.alerts().filter((a) => a.source === 'provider:prvA')).toHaveLength(2);
  });

  it('raises no notice for a failure the caller decided on', () => {
    const h = setup();
    h.pool.recordFailure(
      step,
      { category: 'timeout', message: 'deadline' },
      {
        cooldown: false,
      },
    );
    expect(h.alertCodes()).toEqual([]);
  });

  it('does not cool down on a context overflow', () => {
    const h = setup();
    const assistant = errorAssistant('prompt is too long');
    h.pool.recordFailure(
      step,
      classifyProviderError(new Error('prompt is too long'), { assistant, contextWindow: 1000 }),
    );
    expect(h.pool.isInCooldown('prvA')).toBe(false);
    expect(h.alertCodes()).toEqual([]);
  });
});

describe('KeyPool.executeWithFallback', () => {
  it('moves past a 400 without a cooldown and records usage with the group', async () => {
    const h = setup();
    const tried: string[] = [];
    const result = await h.pool.executeWithFallback(
      { role: 'decision', entityId: null, groupId: h.groupId, steps: h.steps },
      async (resolved) => {
        tried.push(resolved.provider.id);
        if (resolved.provider.id === 'prvA') throw httpError(400, 'Bad Request');
        return { value: 'ok', usage: { inputTokens: 7 } };
      },
    );
    expect(tried).toEqual(['prvA', 'prvB']);
    expect(result.value).toBe('ok');
    expect(result.usedStep.provider.id).toBe('prvB');
    expect(h.pool.isInCooldown('prvA')).toBe(false);
    const usage = h.handle.db.select().from(usageLedger).all();
    expect(usage).toMatchObject([
      { role: 'decision', providerId: 'prvB', groupId: h.groupId, inputTokens: 7 },
    ]);
  });

  it('cools a rate-limited row down for its retry-after and skips it until then', async () => {
    const h = setup();
    const tried: string[] = [];
    const runner = async (resolved: { provider: { id: string } }) => {
      tried.push(resolved.provider.id);
      if (resolved.provider.id === 'prvA' && tried.length === 1) {
        throw httpError(429, 'Too Many Requests', 30_000);
      }
      return { value: resolved.provider.id };
    };

    const first = await h.pool.executeWithFallback({ role: 'decision', steps: h.steps }, runner);
    expect(first.value).toBe('prvB');
    expect(h.pool.getCooldownUntil('prvA')).toBe(h.clock.now() + 30_000);

    const second = await h.pool.executeWithFallback({ role: 'decision', steps: h.steps }, runner);
    expect(second.value).toBe('prvB');
    expect(tried).toEqual(['prvA', 'prvB', 'prvB']);

    await h.clock.advanceBy(30_000);
    expect(h.pool.isInCooldown('prvA')).toBe(false);
    const third = await h.pool.executeWithFallback({ role: 'decision', steps: h.steps }, runner);
    expect(third.value).toBe('prvA');
  });

  it('backs off exponentially without a retry-after', () => {
    const h = setup();
    const rateLimited = classifyProviderError(httpError(429, 'Too Many Requests'));
    h.pool.recordFailure(step, rateLimited);
    expect(h.pool.getCooldownUntil('prvA')).toBe(h.clock.now() + 5_000);
    h.pool.recordFailure(step, rateLimited);
    expect(h.pool.getCooldownUntil('prvA')).toBe(h.clock.now() + 10_000);
    h.pool.markSuccess('prvA');
    expect(h.pool.isInCooldown('prvA')).toBe(false);
  });

  it('waits an hour at most, and not at all once the owner changed the service', () => {
    const h = setup();
    h.pool.recordFailure(
      step,
      classifyProviderError(httpError(429, 'Too Many Requests', 604_800_000)),
    );
    expect(h.pool.getCooldownUntil('prvA')).toBe(h.clock.now() + 3_600_000);

    const unauthorized = classifyProviderError(httpError(401, 'Unauthorized'));
    h.pool.recordFailure(step, unauthorized);
    h.pool.reset('prvA');
    expect(h.pool.isInCooldown('prvA')).toBe(false);
    // Another key that is refused as well is a new notice.
    h.pool.recordFailure(step, unauthorized);
    expect(h.alertCodes().filter((code) => code === 'PROVIDER_AUTH_FAILED')).toHaveLength(2);
  });

  it('tries every step in order when all are cooling down', async () => {
    const h = setup();
    const unauthorized = classifyProviderError(httpError(401, 'Unauthorized'));
    h.pool.recordFailure({ providerId: 'prvA', modelId: 'm1' }, unauthorized);
    h.pool.recordFailure({ providerId: 'prvB', modelId: 'm1' }, unauthorized);
    const tried: string[] = [];
    const result = await h.pool.executeWithFallback(
      { role: 'decision', steps: h.steps },
      async (resolved) => {
        tried.push(resolved.provider.id);
        return { value: resolved.provider.id };
      },
    );
    expect(tried).toEqual(['prvA']);
    expect(result.value).toBe('prvA');
    expect(h.pool.isInCooldown('prvA')).toBe(false);
  });

  it('stops at an aborted signal without blaming any step', async () => {
    const h = setup();
    const tried: string[] = [];
    const controller = new AbortController();
    await expect(
      h.pool.executeWithFallback(
        { role: 'compaction_summary', steps: h.steps, signal: controller.signal },
        async (resolved) => {
          tried.push(resolved.provider.id);
          controller.abort();
          throw new Error('This operation was aborted');
        },
      ),
    ).rejects.toThrow('This operation was aborted');
    expect(tried).toEqual(['prvA']);

    await expect(
      h.pool.executeWithFallback(
        { role: 'compaction_summary', steps: h.steps, signal: controller.signal },
        async (resolved) => {
          tried.push(resolved.provider.id);
          return { value: 'never' };
        },
      ),
    ).rejects.toThrow();
    expect(tried).toEqual(['prvA']);
    expect(h.alertCodes()).toEqual([]);
  });

  it('stops on a timeout when asked and raises an alert when every step fails', async () => {
    const h = setup();
    const tried: string[] = [];
    await expect(
      h.pool.executeWithFallback(
        { role: 'media_describe', steps: h.steps, stopOnTimeout: true },
        async (resolved) => {
          tried.push(resolved.provider.id);
          throw new Error('Request timed out');
        },
      ),
    ).rejects.toThrow('Request timed out');
    expect(tried).toEqual(['prvA']);
    expect(h.pool.isInCooldown('prvA')).toBe(true);

    h.pool.markSuccess('prvA');
    await expect(
      h.pool.executeWithFallback({ role: 'decision', steps: h.steps }, async () => {
        throw httpError(400, 'Bad Request');
      }),
    ).rejects.toThrow('All fallback steps failed');
    expect(h.alertCodes()).toContain('ALL_FALLBACK_STEPS_FAILED');
  });

  it('leaves the exhaustion alert to a quiet caller', async () => {
    const h = setup();
    await expect(
      h.pool.executeWithFallback({ role: 'decision', steps: h.steps, quiet: true }, async () => {
        throw httpError(400, 'Bad Request');
      }),
    ).rejects.toThrow('All fallback steps failed');
    expect(h.alertCodes()).toEqual([]);
  });
});

describe('KeyPool.resolveSteps', () => {
  it('alerts a missing env key once per provider until it resolves again', () => {
    const h = setup();
    const env: NodeJS.ProcessEnv = {};
    const pool = new KeyPool(h.handle, new SecretCipher(crypto.randomBytes(32)), h.clock, env);
    h.handle.db
      .update(providers)
      .set({ secretSource: 'env', envVarName: 'PROVIDER_A_KEY' })
      .where(eq(providers.id, 'prvA'))
      .run();
    const missing = () => h.alertCodes().filter((c) => c === 'ENV_KEY_MISSING').length;

    expect(pool.resolveSteps(h.steps).map((r) => r.provider.id)).toEqual(['prvB']);
    pool.resolveSteps(h.steps);
    expect(missing()).toBe(1);

    env.PROVIDER_A_KEY = 'sk-a';
    expect(pool.resolveSteps(h.steps).map((r) => r.provider.secret)).toEqual(['sk-a', '']);
    delete env.PROVIDER_A_KEY;
    pool.resolveSteps(h.steps);
    pool.resolveSteps(h.steps);
    expect(missing()).toBe(2);
  });

  it('alerts once when a service does not exist, and never about a disabled one', () => {
    const h = setup();
    h.handle.db.update(providers).set({ enabled: false }).where(eq(providers.id, 'prvA')).run();
    const pool = new KeyPool(h.handle, new SecretCipher(crypto.randomBytes(32)), h.clock);
    const steps = [{ providerId: 'prvGone', modelId: 'm1' }, ...h.steps];
    for (let n = 0; n < 2; n += 1) {
      expect(pool.resolveSteps(steps).map((r) => r.provider.id)).toEqual(['prvB']);
    }
    expect(h.alertCodes()).toEqual(['MODEL_STEP_UNUSABLE']);
  });
});
