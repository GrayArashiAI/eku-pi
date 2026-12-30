import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  defaultMaxOutputTokens,
  type ModelCategory,
  PROVIDER_PRESETS,
  type ProviderKind,
  type ProviderPreset,
  searchServiceOf,
  unusedName,
  validateModelLimits,
} from '@eku-pi/shared';
import { eq, inArray } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { SecretCipher } from '../config/crypto.js';
import { isEnvKeyConfigured, resolveProviderSecret } from '../config/env-secrets.js';
import type { AlertSink } from '../db/alerts.js';
import type { DatabaseHandle } from '../db/database.js';
import { newId } from '../db/ids.js';
import { handledEnvKeys, providerModels, providers } from '../db/schema.js';
import type { Clock } from '../util/clock.js';
import { errorText } from '../util/error-text.js';
import { type DiscoveredModel, discoverProviderModels } from './discovery.js';
import type { PriceList, PublicService } from './price-list.js';

type ProviderRow = typeof providers.$inferSelect;

/** The service's models cannot be listed or stored as it is set up; the message is for the owner. */
export class ModelSyncError extends Error {
  override name = 'ModelSyncError';
}

/** Output cap of a new row: derived from the window for chat models; no other category uses it. */
export function initialMaxOutputTokens(category: ModelCategory, contextWindow: number): number {
  return category === 'llm' ? defaultMaxOutputTokens(contextWindow) : DEFAULT_MAX_OUTPUT_TOKENS;
}

/** Keeps the services' model rows: what each service lists, and what its models cost. */
export class ProviderCatalog {
  constructor(
    private readonly opts: {
      handle: DatabaseHandle;
      cipher: SecretCipher;
      prices: PriceList;
      alerts: AlertSink;
      /** Called after a service's models changed, so sessions using them are rebuilt. */
      onChanged: (providerId: string) => void;
      clock: Clock;
      logger: Logger;
      env?: NodeJS.ProcessEnv;
      discover?: typeof discoverProviderModels;
    },
  ) {}

  /**
   * Adds the services whose key is new in the environment, lists the models of every enabled
   * service that has none, then reads the public prices again. Never rejects: what fails for one
   * service is an alert, and the rest goes on.
   */
  async start(): Promise<void> {
    try {
      this.addFromEnvironment();
      await Promise.all(this.withoutModels().map((row) => this.syncAtStart(row)));
      await this.refreshPrices();
    } catch (err) {
      this.opts.logger.error({ err }, 'Preparing the services failed');
    }
  }

  /** Lists the service's models and stores them; returns how many it listed. */
  async syncModels(providerId: string): Promise<number> {
    const { handle } = this.opts;
    const row = handle.db.select().from(providers).where(eq(providers.id, providerId)).get();
    if (!row) throw new ModelSyncError('服务不存在');
    const listed = await (this.opts.discover ?? discoverProviderModels)({
      kind: row.kind as ProviderKind,
      apiKey: this.listingKey(row),
      baseUrl: row.baseUrl,
      modelsUrl: row.modelsUrl,
      extraHeaders: JSON.parse(row.extraHeadersJson) as Record<string, string>,
    });
    const known = await this.publicService(row);
    // A list may name a model twice, and a service has one row per id: the first entry counts.
    const byId = new Map<string, DiscoveredModel>();
    for (const m of listed) {
      if (!byId.has(m.modelId)) byId.set(m.modelId, withPublicAbilities(m, known));
    }
    const discovered = [...byId.values()];

    const stored = new Map(
      handle.db
        .select()
        .from(providerModels)
        .where(eq(providerModels.providerId, providerId))
        .all()
        .map((model) => [model.modelId, model]),
    );
    // Some of a new row's values are guesses, and the owner can edit each of them, so a stored row
    // keeps its values and only new rows take these.
    // New rows are checked before anything is written, so a sync never adds a model that the
    // runtime would refuse to register.
    const problems: string[] = [];
    for (const m of discovered) {
      if (stored.has(m.modelId)) continue;
      const problem = validateModelLimits({
        category: m.category,
        contextWindow: m.contextWindow,
        maxOutputTokens: initialMaxOutputTokens(m.category, m.contextWindow),
        storedPolicy: null,
      });
      if (problem) problems.push(`${m.modelId}：${problem}`);
    }
    if (problems.length > 0) {
      throw new ModelSyncError(`同步结果有不可用的模型，未做任何修改：${problems.join('；')}`);
    }

    handle.db.transaction((tx) => {
      for (const m of discovered) {
        // The service's own price counts where the public list has none.
        const pricing = known?.models?.get(m.modelId)?.pricing ?? m.pricing;
        const listedColumn = pricing ? { listedPricingJson: JSON.stringify(pricing) } : {};
        const existing = stored.get(m.modelId);
        if (existing) {
          tx.update(providerModels)
            .set({ displayName: m.displayName, deprecatedAt: null, ...listedColumn })
            .where(eq(providerModels.id, existing.id))
            .run();
        } else {
          tx.insert(providerModels)
            .values({
              id: newId('mdl'),
              providerId,
              modelId: m.modelId,
              displayName: m.displayName,
              category: m.category,
              visionMode: m.visionMode,
              supportsThinking: m.supportsThinking,
              contextWindow: m.contextWindow,
              maxOutputTokens: initialMaxOutputTokens(m.category, m.contextWindow),
              compactionPolicyJson: '{}',
              ...listedColumn,
            })
            .run();
        }
      }
    });
    this.opts.onChanged(providerId);
    return discovered.length;
  }

  /** Stores the current public price of every model that has one. */
  async refreshPrices(): Promise<void> {
    const { handle } = this.opts;
    for (const row of handle.db.select().from(providers).all()) {
      const known = (await this.publicService(row))?.models;
      if (!known) continue;
      const changed = handle.db.transaction((tx) => {
        let count = 0;
        const models = tx
          .select()
          .from(providerModels)
          .where(eq(providerModels.providerId, row.id))
          .all();
        for (const model of models) {
          const listed = known.get(model.modelId)?.pricing;
          if (!listed || JSON.stringify(listed) === model.listedPricingJson) continue;
          tx.update(providerModels)
            .set({ listedPricingJson: JSON.stringify(listed) })
            .where(eq(providerModels.id, model.id))
            .run();
          count += 1;
        }
        return count;
      });
      if (changed > 0) this.opts.onChanged(row.id);
    }
  }

  /**
   * A variable is dealt with once: a service the owner deleted stays deleted while its key is
   * still set, and is added again only after the variable was gone at a startup in between.
   */
  private addFromEnvironment(): void {
    const { handle, clock, env } = this.opts;
    handle.db.transaction((tx) => {
      const handled = new Set(
        tx
          .select()
          .from(handledEnvKeys)
          .all()
          .map((r) => r.envVarName),
      );
      const rows = tx.select().from(providers).all();
      const names = rows.map((r) => r.name);
      const used = new Set(rows.map((r) => r.envVarName));
      const gone: string[] = [];
      for (const preset of PROVIDER_PRESETS) {
        const { envVarName } = preset;
        if (envVarName === null) continue;
        if (!isEnvKeyConfigured(envVarName, env)) {
          if (handled.has(envVarName)) gone.push(envVarName);
          continue;
        }
        if (handled.has(envVarName)) continue;
        tx.insert(handledEnvKeys).values({ envVarName, handledAt: clock.now() }).run();
        if (used.has(envVarName)) continue;
        const name = unusedName(preset.label, names);
        names.push(name);
        tx.insert(providers)
          .values(presetRow(preset, envVarName, name, clock.now()))
          .run();
        this.opts.alerts.record({
          code: 'PROVIDER_ADDED',
          severity: 'info',
          source: 'providers',
          title: `检测到环境变量 ${envVarName}，已添加服务「${name}」`,
          detail: { envVarName },
          now: clock.now(),
        });
      }
      if (gone.length > 0) {
        tx.delete(handledEnvKeys).where(inArray(handledEnvKeys.envVarName, gone)).run();
      }
    });
  }

  /** Enabled services with no model yet whose key is there. */
  private withoutModels(): ProviderRow[] {
    const { handle, env } = this.opts;
    const listed = new Set(
      handle.db
        .selectDistinct({ id: providerModels.providerId })
        .from(providerModels)
        .all()
        .map((r) => r.id),
    );
    return handle.db
      .select()
      .from(providers)
      .where(eq(providers.enabled, true))
      .all()
      .filter(
        (row) =>
          !listed.has(row.id) &&
          (row.secretSource !== 'env' || isEnvKeyConfigured(row.envVarName, env)),
      );
  }

  private async syncAtStart(row: ProviderRow): Promise<void> {
    try {
      const count = await this.syncModels(row.id);
      this.opts.logger.info({ providerId: row.id, count }, 'Listed the models of a new service');
    } catch (err) {
      this.opts.alerts.record({
        code: 'PROVIDER_SYNC_FAILED',
        severity: 'warn',
        source: `provider:${row.id}`,
        title: `没有取到服务「${row.name}」的模型列表`,
        detail: { providerId: row.id, error: errorText(err) },
        now: this.opts.clock.now(),
        countInto: 'any',
      });
    }
  }

  /** The key for listing models; a kind that may list them without one goes on without it. */
  private listingKey(row: ProviderRow): string {
    if (row.secretSource === 'none') {
      if (row.kind === 'google') {
        throw new ModelSyncError('Google 服务需要先配置访问凭证（环境变量或密钥）');
      }
      return '';
    }
    try {
      return resolveProviderSecret(row, this.opts.cipher, this.opts.env);
    } catch (err) {
      if (searchServiceOf(row.kind as ProviderKind)) return '';
      throw new ModelSyncError(err instanceof Error ? err.message : '访问凭证不可用', {
        cause: err,
      });
    }
  }

  /** null when the public list has no such services, or cannot be read now. */
  private async publicService(row: ProviderRow): Promise<PublicService | null> {
    try {
      return await this.opts.prices.service({
        kind: row.kind as ProviderKind,
        baseUrl: row.baseUrl,
      });
    } catch (err) {
      this.opts.logger.warn({ err, providerId: row.id }, 'The public model list is unavailable');
      return null;
    }
  }
}

/** What the service's list left out, from the public list. */
function withPublicAbilities(m: DiscoveredModel, service: PublicService | null): DiscoveredModel {
  if (!service || !m.guessed) return m;
  const next = { ...m };
  // The list may have a model without its dated releases.
  const known =
    service.models?.get(m.modelId) ??
    service.models?.get(m.modelId.replace(/-\d{4}-\d{2}-\d{2}$/, ''));
  if (m.guessed.includes('visionMode')) {
    // A relay the list lacks serves models that other services in it have.
    const seesImages = known?.seesImages ?? service.seesImages(m.modelId);
    if (seesImages !== null) next.visionMode = seesImages ? 'on_demand' : 'disabled';
  }
  if (m.guessed.includes('supportsThinking') && known && known.reasons !== null) {
    next.supportsThinking = known.reasons;
  }
  if (m.guessed.includes('contextWindow') && known?.contextWindow) {
    const { contextWindow } = known;
    // The name can take an embedding model for a chat model. Its window is too small for one, and
    // a refused row would stop the sync of the whole service.
    const problem = validateModelLimits({
      category: m.category,
      contextWindow,
      maxOutputTokens: initialMaxOutputTokens(m.category, contextWindow),
      storedPolicy: null,
    });
    if (problem === null) next.contextWindow = contextWindow;
  }
  return next;
}

function presetRow(
  preset: ProviderPreset,
  envVarName: string,
  name: string,
  now: number,
): typeof providers.$inferInsert {
  return {
    id: newId('prv'),
    name,
    kind: preset.kind,
    baseUrl: preset.baseUrl,
    modelsUrl: preset.modelsUrl ?? null,
    extraHeadersJson: JSON.stringify(preset.extraHeaders ?? {}),
    sessionHeader: preset.sessionHeader ?? null,
    secretSource: 'env',
    envVarName,
    secretMask: `env:${envVarName}`,
    createdAt: now,
    updatedAt: now,
  };
}
