import {
  createProviderModelSchema,
  createProviderSchema,
  effectiveCompactionPolicy,
  modelCategorySchema,
  needsServiceAddress,
  parseCompactionPolicy,
  parseModelPricing,
  providerKindSchema,
  SERVICE_ADDRESS_MISSING,
  type SecretSource,
  updateProviderModelSchema,
  updateProviderSchema,
  validateIdleCompactRatio,
  validateModelLimits,
} from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { SecretCipher } from '../config/crypto.js';
import { isEnvKeyConfigured, isForbiddenEnvVarName } from '../config/env-secrets.js';
import type { DatabaseHandle } from '../db/database.js';
import { newId } from '../db/ids.js';
import { providerModels, providers } from '../db/schema.js';
import { invalidateProvider as invalidateProviderSessions } from '../pi/invalidate-provider.js';
import type { EntitySessionManager } from '../pi/session-manager.js';
import { initialMaxOutputTokens, type ProviderCatalog } from '../providers/catalog.js';
import type { KeyPool } from '../providers/key-pool.js';
import type { Clock } from '../util/clock.js';
import { HttpError, requireNoSurroundingSpace } from '../util/http-error.js';
import { readJson } from './http.js';

type ProviderModelRow = typeof providerModels.$inferSelect;

/** The stored JSON columns become objects, and the policy the runtime would use is included. */
function toModelDto(m: ProviderModelRow) {
  const { compactionPolicyJson, pricingJson, listedPricingJson, ...rest } = m;
  const compactionPolicy = parseCompactionPolicy(compactionPolicyJson);
  return {
    ...rest,
    compactionPolicy,
    effectiveCompactionPolicy: effectiveCompactionPolicy(m.contextWindow, compactionPolicy),
    pricing: parseModelPricing(pricingJson),
    listedPricing: parseModelPricing(listedPricingJson),
  };
}

interface ProviderRouteDeps {
  handle: DatabaseHandle;
  cipher: SecretCipher;
  sessionManager: EntitySessionManager;
  catalog: ProviderCatalog;
  keyPool: Pick<KeyPool, 'reset'>;
  clock: Clock;
  env: NodeJS.ProcessEnv;
}

/** The services and their models. */
export function registerProviderRoutes(app: Hono, deps: ProviderRouteDeps): void {
  const { clock, env } = deps;

  const invalidateProvider = (providerId: string) =>
    invalidateProviderSessions(deps.handle, deps.sessionManager, providerId);

  app.get('/api/providers', (c) => {
    const provs = deps.handle.db.select().from(providers).all();
    const models = deps.handle.db.select().from(providerModels).all();

    return c.json({
      providers: provs.map(({ secretEnc: _redacted, extraHeadersJson, ...p }) => ({
        ...p,
        extraHeaders: JSON.parse(extraHeadersJson),
        envConfigured: p.secretSource === 'env' ? isEnvKeyConfigured(p.envVarName, env) : true,
        models: models.filter((m) => m.providerId === p.id).map(toModelDto),
      })),
    });
  });

  type SecretColumns = Pick<
    typeof providers.$inferInsert,
    'secretSource' | 'envVarName' | 'secretEnc' | 'secretMask'
  >;

  /** A field of another secret source is refused, so a request never silently drops a key. */
  const requireSecretFieldsMatch = (
    source: SecretSource,
    body: { envVarName?: string | null | undefined; secret?: string | undefined },
  ) => {
    if (source !== 'env' && body.envVarName != null) {
      throw new HttpError(400, '只有「环境变量」凭证来源可以填写环境变量名');
    }
    if (source !== 'inline' && body.secret !== undefined) {
      throw new HttpError(400, '只有「密钥」凭证来源可以填写密钥');
    }
  };

  const envSecretColumns = (envVarName: string | null | undefined): SecretColumns => {
    if (!envVarName) throw new HttpError(400, '请填写环境变量名');
    if (isForbiddenEnvVarName(envVarName)) {
      throw new HttpError(400, `不允许引用环境变量 "${envVarName}"`);
    }
    return { secretSource: 'env', envVarName, secretEnc: '', secretMask: `env:${envVarName}` };
  };

  const inlineSecretColumns = (secret: string | undefined): SecretColumns => {
    if (!secret) throw new HttpError(400, '请填写密钥');
    requireNoSurroundingSpace(secret, '密钥');
    return {
      secretSource: 'inline',
      envVarName: null,
      secretEnc: deps.cipher.encrypt(secret),
      secretMask: SecretCipher.mask(secret),
    };
  };

  const NO_SECRET_COLUMNS: SecretColumns = {
    secretSource: 'none',
    envVarName: null,
    secretEnc: '',
    secretMask: '',
  };

  app.post('/api/providers', async (c) => {
    const body = createProviderSchema.parse(await readJson(c));
    requireSecretFieldsMatch(body.secretSource, body);
    const secret =
      body.secretSource === 'env'
        ? envSecretColumns(body.envVarName)
        : body.secretSource === 'inline'
          ? inlineSecretColumns(body.secret)
          : NO_SECRET_COLUMNS;
    const now = clock.now();
    const id = newId('prv');

    deps.handle.db
      .insert(providers)
      .values({
        id,
        name: body.name,
        kind: body.kind,
        baseUrl: body.baseUrl ?? null,
        modelsUrl: body.modelsUrl ?? null,
        extraHeadersJson: JSON.stringify(body.extraHeaders ?? {}),
        sessionHeader: body.sessionHeader ?? null,
        ...secret,
        enabled: body.enabled,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    return c.json({ id }, 201);
  });

  app.patch('/api/providers/:id', async (c) => {
    const id = c.req.param('id');
    const body = updateProviderSchema.parse(await readJson(c));
    // Read after the body, here and in the routes below: from this read to the write nothing else
    // runs, so of two saves at once the second one sees the first.
    const existing = deps.handle.db.select().from(providers).where(eq(providers.id, id)).get();
    if (!existing) return c.json({ error: '服务不存在' }, 404);

    const patch: Partial<typeof providers.$inferInsert> = {
      updatedAt: clock.now(),
    };
    if (body.name !== undefined) patch.name = body.name;
    if (body.kind !== undefined) patch.kind = body.kind;
    if (body.baseUrl !== undefined) patch.baseUrl = body.baseUrl;
    if (body.modelsUrl !== undefined) patch.modelsUrl = body.modelsUrl;
    if (body.extraHeaders !== undefined) patch.extraHeadersJson = JSON.stringify(body.extraHeaders);
    if (body.sessionHeader !== undefined) patch.sessionHeader = body.sessionHeader;
    if (body.enabled !== undefined) patch.enabled = body.enabled;
    // The same rule as on creation, for the row the patch leaves.
    const kind = patch.kind ?? existing.kind;
    const baseUrl = patch.baseUrl !== undefined ? patch.baseUrl : existing.baseUrl;
    if (needsServiceAddress(providerKindSchema.parse(kind)) && !baseUrl) {
      return c.json({ error: SERVICE_ADDRESS_MISSING }, 400);
    }

    // Without secretSource, a given variable name or key implies its source.
    const source: SecretSource | undefined =
      body.secretSource ??
      (body.envVarName != null ? 'env' : body.secret !== undefined ? 'inline' : undefined);
    if (source !== undefined) {
      requireSecretFieldsMatch(source, body);
      if (source === 'none') {
        Object.assign(patch, NO_SECRET_COLUMNS);
      } else if (source === 'env') {
        Object.assign(patch, envSecretColumns(body.envVarName));
      } else if (body.secret !== undefined) {
        Object.assign(patch, inlineSecretColumns(body.secret));
      } else if (existing.secretSource !== 'inline') {
        return c.json({ error: '改用「密钥」凭证来源时请填写密钥' }, 400);
      }
    }

    deps.handle.db.update(providers).set(patch).where(eq(providers.id, id)).run();
    deps.keyPool.reset(id);
    invalidateProvider(id);
    return c.json({ ok: true });
  });

  app.delete('/api/providers/:id', (c) => {
    const id = c.req.param('id');
    const existing = deps.handle.db
      .select({ id: providers.id })
      .from(providers)
      .where(eq(providers.id, id))
      .get();
    if (!existing) return c.json({ error: '服务不存在' }, 404);
    deps.handle.db.delete(providers).where(eq(providers.id, id)).run();
    invalidateProvider(id);
    return c.json({ ok: true });
  });

  app.post('/api/providers/:id/sync-models', async (c) => {
    const id = c.req.param('id');
    const existing = deps.handle.db
      .select({ id: providers.id })
      .from(providers)
      .where(eq(providers.id, id))
      .get();
    if (!existing) return c.json({ error: '服务不存在' }, 404);
    return c.json({ synced: await deps.catalog.syncModels(id) });
  });

  app.post('/api/providers/:id/models', async (c) => {
    const providerId = c.req.param('id');
    const prov = deps.handle.db
      .select({ id: providers.id })
      .from(providers)
      .where(eq(providers.id, providerId))
      .get();
    if (!prov) return c.json({ error: '服务不存在' }, 404);
    const body = createProviderModelSchema.parse(await readJson(c));
    requireNoSurroundingSpace(body.modelId, '模型 ID');
    const maxOutputTokens =
      body.maxOutputTokens ?? initialMaxOutputTokens(body.category, body.contextWindow);
    const problem = validateModelLimits({
      category: body.category,
      contextWindow: body.contextWindow,
      maxOutputTokens,
      storedPolicy: null,
    });
    if (problem) return c.json({ error: problem }, 400);

    const id = newId('mdl');
    deps.handle.db
      .insert(providerModels)
      .values({
        id,
        providerId,
        modelId: body.modelId,
        displayName: body.displayName ?? body.modelId,
        category: body.category,
        visionMode: body.visionMode ?? (body.category === 'llm' ? 'on_demand' : 'disabled'),
        supportsThinking: body.supportsThinking,
        contextWindow: body.contextWindow,
        maxOutputTokens,
        toolTerminationClosure: body.toolTerminationClosure,
        compactionPolicyJson: '{}',
      })
      .run();
    invalidateProvider(providerId);
    return c.json({ id }, 201);
  });

  app.patch('/api/models/:id', async (c) => {
    const id = c.req.param('id');
    const body = updateProviderModelSchema.parse(await readJson(c));
    const existing = deps.handle.db
      .select()
      .from(providerModels)
      .where(eq(providerModels.id, id))
      .get();
    if (!existing) return c.json({ error: '模型不存在' }, 404);

    const category = modelCategorySchema.parse(body.category ?? existing.category);
    const contextWindow = body.contextWindow ?? existing.contextWindow;
    const maxOutputTokens = body.maxOutputTokens ?? existing.maxOutputTokens;
    const storedPolicy =
      body.compactionPolicy !== undefined
        ? body.compactionPolicy
        : parseCompactionPolicy(existing.compactionPolicyJson);
    const idleCompactRatio = body.idleCompactRatio ?? existing.idleCompactRatio;
    const problem =
      validateModelLimits({ category, contextWindow, maxOutputTokens, storedPolicy }) ??
      validateIdleCompactRatio({ category, contextWindow, storedPolicy, idleCompactRatio });
    if (problem) return c.json({ error: problem }, 400);

    const patch: Partial<typeof providerModels.$inferInsert> = {};
    if (body.displayName !== undefined) patch.displayName = body.displayName;
    if (body.category !== undefined) patch.category = body.category;
    if (body.visionMode !== undefined) patch.visionMode = body.visionMode;
    if (body.supportsThinking !== undefined) patch.supportsThinking = body.supportsThinking;
    if (body.contextWindow !== undefined) patch.contextWindow = body.contextWindow;
    if (body.maxOutputTokens !== undefined) patch.maxOutputTokens = body.maxOutputTokens;
    if (body.cacheTtlSec !== undefined) patch.cacheTtlSec = body.cacheTtlSec;
    if (body.toolTerminationClosure !== undefined) {
      patch.toolTerminationClosure = body.toolTerminationClosure;
    }
    if (body.compactionPolicy !== undefined) {
      patch.compactionPolicyJson =
        body.compactionPolicy === null ? '{}' : JSON.stringify(body.compactionPolicy);
    }
    if (body.pricing !== undefined) patch.pricingJson = JSON.stringify(body.pricing);
    if (body.idleCompactRatio !== undefined) patch.idleCompactRatio = body.idleCompactRatio;
    if (Object.keys(patch).length > 0) {
      deps.handle.db.update(providerModels).set(patch).where(eq(providerModels.id, id)).run();
    }
    invalidateProvider(existing.providerId);
    return c.json({ ok: true });
  });

  app.delete('/api/models/:id', (c) => {
    const id = c.req.param('id');
    const existing = deps.handle.db
      .select({ providerId: providerModels.providerId })
      .from(providerModels)
      .where(eq(providerModels.id, id))
      .get();
    if (!existing) return c.json({ error: '模型不存在' }, 404);
    deps.handle.db.delete(providerModels).where(eq(providerModels.id, id)).run();
    invalidateProvider(existing.providerId);
    return c.json({ ok: true });
  });
}
