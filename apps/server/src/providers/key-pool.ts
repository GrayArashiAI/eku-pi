import { type AssistantMessage, isContextOverflow } from '@earendil-works/pi-ai';
import type {
  AlertCode,
  AlertSeverity,
  ModelFallbackStep,
  ModelRole,
  ProviderKind,
} from '@eku-pi/shared';
import { and, eq } from 'drizzle-orm';
import type { SecretCipher } from '../config/crypto.js';
import { resolveProviderSecret } from '../config/env-secrets.js';
import { AlertRepository, type AlertSink } from '../db/alerts.js';
import type { DatabaseHandle } from '../db/database.js';
import { newId } from '../db/ids.js';
import { providerModels, providers, usageLedger } from '../db/schema.js';
import { type Clock, RealClock } from '../util/clock.js';
import { errorText } from '../util/error-text.js';
import type { RoleRotation } from './role-chain.js';

export interface ResolvedStep {
  step: ModelFallbackStep;
  provider: {
    id: string;
    name: string;
    kind: ProviderKind;
    baseUrl: string | null;
    extraHeaders: Record<string, string>;
    /** A header that carries the request's session ID; null sends none. */
    sessionHeader: string | null;
    secret: string;
  };
}

/** How logs, errors and per-model state name a step: "providerId/modelId". */
export function stepLabel({ provider, step }: ResolvedStep): string {
  return `${provider.id}/${step.modelId}`;
}

function modelKey({ providerId, modelId }: { providerId: string; modelId: string }): string {
  return `${providerId}/${modelId}`;
}

export interface StepUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  estimatedCostUsd?: number;
}

export interface StepExecutionResult<T> {
  value: T;
  usedStep: ResolvedStep;
  usage?: StepUsage;
}

/** However long a service asks to wait, one request an hour finds out whether it answers again. */
const COOLDOWN_MAX_MS = 3_600_000;

interface KeyCooldownState {
  cooldownUntil: number;
  consecutiveErrors: number;
}

export type ProviderErrorCategory =
  // Cooldown and fallback: the provider row itself is unusable for a while.
  | 'rate_limit'
  | 'transient'
  | 'timeout'
  | 'auth'
  | 'billing'
  | 'endpoint_not_found'
  // Fallback only: the request or the model is at fault, not the credential.
  | 'model_deprecated'
  | 'model_denied'
  | 'invalid_request'
  | 'context_overflow'
  | 'content_filter'
  | 'unknown';

/** Each provider row holds one credential, so a cooldown blocks that key for every caller. */
const COOLDOWN_CATEGORIES: ReadonlySet<ProviderErrorCategory> = new Set<ProviderErrorCategory>([
  'rate_limit',
  'transient',
  'timeout',
  'auth',
  'billing',
  'endpoint_not_found',
]);

/** Failures the owner has to fix by hand. */
const OWNER_FIX_ALERTS: Partial<
  Record<
    ProviderErrorCategory,
    { code: AlertCode; severity: AlertSeverity; title: (name: string, modelId: string) => string }
  >
> = {
  endpoint_not_found: {
    code: 'PROVIDER_ENDPOINT_NOT_FOUND',
    severity: 'warn',
    title: (name, modelId) => `服务「${name}」的接口地址返回 404：${modelId}`,
  },
  auth: {
    code: 'PROVIDER_AUTH_FAILED',
    severity: 'error',
    title: (name) => `服务「${name}」拒绝了访问凭证`,
  },
  billing: {
    code: 'PROVIDER_BILLING_FAILED',
    severity: 'error',
    title: (name) => `服务「${name}」的账户余额或额度不足`,
  },
};

/** Failures that pass without the owner, as the end of a notice's title. */
const PASSING_FAILURES: Partial<Record<ProviderErrorCategory, string>> = {
  rate_limit: '请求过多或额度用完',
  transient: '暂时不可用',
  timeout: '请求超时',
};

export interface ClassifiedProviderError {
  category: ProviderErrorCategory;
  status?: number;
  retryAfterMs?: number;
  message: string;
}

/**
 * A failure the caller decided on rather than one the provider reported: its own deadline, or an
 * answer it could not use. The key pool records it under `category` without cooling the provider
 * down, because it says nothing about the provider that other callers share.
 */
export class CallerFailure extends Error {
  override name = 'CallerFailure';

  constructor(
    message: string,
    readonly category: ProviderErrorCategory,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

// Matches only messages that name the model as missing or retired; a bare 404 is an endpoint
// problem and must not mark the model deprecated. The phrase must follow "model" or Google's
// "models/<id>" with at most one id token in between, so an error about something the model was
// sent ("This model's parameter 'x' is not supported") never retires a working model.
const MODEL_DEPRECATED_RE =
  /model[_ -]?not[_ -]?found|no such model|unknown model|模型不存在|\bmodels?(?:\/\S+|\s+\S+)?\s+(?:(?:is|was|has been)\s+)?(?:not found|(?:does )?not exist|no longer (?:available|supported)|deprecated|decommissioned|retired)/i;
// A 403 about one model, while the service's other models go on answering: 阿里云百炼 gives every
// model a free quota of its own and lets the owner stop there, and access can be granted by model.
const MODEL_DENIED_RE =
  /free tier of the model|model access denied|access denied by api-key restrictions|not have access to model/i;
// The model or its host takes no pictures, which some services answer with a 404 or a 500:
// OpenRouter "No endpoints found that support image input", llama.cpp "image input is not
// supported", Ollama "model does not support multimodal requests".
const PICTURE_REFUSED_RE = /image input|multimodal/i;
// Some services reject a bad key without 401/403: Gemini answers 400 API_KEY_INVALID.
const INVALID_CREDENTIAL_RE =
  /api[_ ]?key[_ ](?:not[_ ]valid|invalid|expired)|invalid[_ ]api[_ ]?key|incorrect api key/i;
// An exhausted balance needs a top-up, not a new key, so it is told apart from auth.
const BILLING_RE = /insufficient[_ ](?:balance|quota|credits?|funds)/i;
const RATE_LIMIT_RE = /rate[ _-]?limit|resource_exhausted/i;
const CONTENT_FILTER_RE =
  /content[_ -]?(filter|policy)|safety|moderation|data_inspection_failed|prohibited/i;
const TRANSIENT_RE =
  /overloaded|eai_again|econnreset|econnrefused|enotfound|etimedout|fetch failed|socket hang up/i;
const TIMEOUT_RE = /timeout|timed out/i;
// The Gemini Decisions API refuses blocked input with HTTP 400 and one of these error codes. A
// safety verdict is about this input on this model, so the next step may still answer; a
// blocklist hit is a property of the request itself.
const SAFETY_BLOCK_CODES: ReadonlySet<string> = new Set([
  'safety',
  'prohibited_content',
  'image_safety',
]);
const BLOCKED_REQUEST_CODES: ReadonlySet<string> = new Set(['blocklist', 'content_blocked']);

function field(err: unknown, key: string): unknown {
  if (typeof err !== 'object' || err === null || !(key in err)) return undefined;
  return (err as Record<string, unknown>)[key];
}

function numericField(err: unknown, key: string): number | undefined {
  const value = field(err, key);
  return typeof value === 'number' ? value : undefined;
}

function stringField(err: unknown, key: string): string | undefined {
  const value = field(err, key);
  return typeof value === 'string' ? value : undefined;
}

export function classifyProviderError(
  err: unknown,
  hints?: { status?: number; assistant?: AssistantMessage; contextWindow?: number },
): ClassifiedProviderError {
  const message = errorText(err);
  const status = numericField(err, 'status') ?? hints?.status;
  const retryAfterMs = numericField(err, 'retryAfterMs');
  const base = { status, retryAfterMs, message };

  if (status === 400) {
    const code = stringField(err, 'code');
    if (code !== undefined && SAFETY_BLOCK_CODES.has(code)) {
      return { ...base, category: 'content_filter' };
    }
    if (code !== undefined && BLOCKED_REQUEST_CODES.has(code)) {
      return { ...base, category: 'invalid_request' };
    }
  }
  if (status === 403 && MODEL_DENIED_RE.test(message)) return { ...base, category: 'model_denied' };
  if (status === 401 || status === 403 || INVALID_CREDENTIAL_RE.test(message)) {
    return { ...base, category: 'auth' };
  }
  // Before the rate limit: OpenAI reports an exhausted balance as 429 insufficient_quota.
  if (status === 402 || BILLING_RE.test(message)) return { ...base, category: 'billing' };
  if (status === 429 || RATE_LIMIT_RE.test(message)) return { ...base, category: 'rate_limit' };
  // Relays answer 503 model_not_found while no channel of theirs serves the model for the moment,
  // so a server error never retires a model.
  const serverError = status !== undefined && status >= 500;
  if (!serverError && MODEL_DEPRECATED_RE.test(message)) {
    return { ...base, category: 'model_deprecated' };
  }
  if ((serverError || status === 404) && PICTURE_REFUSED_RE.test(message)) {
    return { ...base, category: 'invalid_request' };
  }
  if (status === 404) return { ...base, category: 'endpoint_not_found' };
  if (hints?.assistant && isContextOverflow(hints.assistant, hints.contextWindow)) {
    return { ...base, category: 'context_overflow' };
  }
  if (CONTENT_FILTER_RE.test(message)) return { ...base, category: 'content_filter' };
  if (serverError || TRANSIENT_RE.test(message)) return { ...base, category: 'transient' };
  if (TIMEOUT_RE.test(message)) return { ...base, category: 'timeout' };
  if (status === 400 || status === 422) return { ...base, category: 'invalid_request' };
  return { ...base, category: 'unknown' };
}

/**
 * Process-wide cooldown state per provider row, plus the ordered fallback executor used by
 * one-shot model calls. Cooldowns are kept in memory: a restart gives every row a fresh try.
 */
export class KeyPool {
  private readonly cooldowns = new Map<string, KeyCooldownState>();
  /**
   * Providers whose missing credential is already alerted. Steps are resolved on every turn and
   * every judgment request, so one alert stands for the whole outage until the provider resolves.
   */
  private readonly secretAlerted = new Set<string>();
  /** Services that steps name and that do not exist, with an alert already raised. */
  private readonly missingAlerted = new Set<string>();
  /**
   * Per provider, the categories of failure the owner has to fix by hand that are already
   * alerted. A rejected key fails every judgment request and every turn, so one alert stands for
   * the outage until the provider answers again.
   */
  private readonly failureAlerted = new Map<string, Set<ProviderErrorCategory>>();

  constructor(
    private readonly handle: DatabaseHandle,
    private readonly cipher: SecretCipher,
    private readonly clock: Clock = new RealClock(),
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly alerts: AlertSink = new AlertRepository(handle),
    /** Takes the models a service reports as gone; without it their rows are marked, for all. */
    private readonly goneModels: Set<string> | null = null,
  ) {}

  isInCooldown(providerId: string): boolean {
    return this.getCooldownUntil(providerId) !== null;
  }

  getCooldownUntil(providerId: string): number | null {
    const state = this.cooldowns.get(providerId);
    if (!state || this.clock.now() >= state.cooldownUntil) return null;
    return state.cooldownUntil;
  }

  markSuccess(providerId: string): void {
    this.cooldowns.delete(providerId);
    this.failureAlerted.delete(providerId);
  }

  /** The owner changed the row, so its failures say nothing about it any more. */
  reset(providerId: string): void {
    this.markSuccess(providerId);
    this.secretAlerted.delete(providerId);
  }

  markFailure(providerId: string, classified: ClassifiedProviderError): void {
    const prev = this.cooldowns.get(providerId);
    const consecutiveErrors = (prev?.consecutiveErrors ?? 0) + 1;
    const backoffMs = Math.min(
      COOLDOWN_MAX_MS,
      classified.retryAfterMs ?? Math.min(300_000, 5_000 * 2 ** Math.min(consecutiveErrors - 1, 6)),
    );
    this.cooldowns.set(providerId, {
      cooldownUntil: this.clock.now() + backoffMs,
      consecutiveErrors,
    });
  }

  /**
   * Applies the cooldown table: only COOLDOWN_CATEGORIES cool the row down (never with
   * `cooldown: false`), a deprecation marks the model instead, or adds it to `goneModels`, and
   * the categories the owner has to fix by hand raise an alert, once per provider and category
   * until markSuccess. The other cooldowns share one notice per provider and day, which counts
   * them, and a denied model has one of its own.
   */
  recordFailure(
    step: { providerId: string; modelId: string },
    classified: ClassifiedProviderError,
    options: { cooldown: boolean } = { cooldown: true },
  ): void {
    const now = this.clock.now();
    if (options.cooldown && COOLDOWN_CATEGORIES.has(classified.category)) {
      this.markFailure(step.providerId, classified);
    }
    const detail = {
      providerId: step.providerId,
      modelId: step.modelId,
      status: classified.status ?? null,
      error: classified.message,
    };

    if (classified.category === 'model_deprecated') {
      if (this.goneModels) this.goneModels.add(modelKey(step));
      else {
        this.handle.db
          .update(providerModels)
          .set({ deprecatedAt: now })
          .where(
            and(
              eq(providerModels.providerId, step.providerId),
              eq(providerModels.modelId, step.modelId),
            ),
          )
          .run();
      }
      this.alerts.record({
        code: 'MODEL_DEPRECATED',
        severity: 'warn',
        source: `provider:${step.providerId}`,
        title: `模型可能不可用：${step.modelId}`,
        detail: this.goneModels
          ? detail
          : {
              ...detail,
              advice: '确认还能用的话，重新同步这个服务；手动添加的模型要移除后重新添加',
            },
        now,
      });
      return;
    }

    const name =
      this.handle.db
        .select({ name: providers.name })
        .from(providers)
        .where(eq(providers.id, step.providerId))
        .get()?.name ?? step.providerId;
    if (classified.category === 'model_denied') {
      this.alerts.record({
        code: 'MODEL_DENIED',
        severity: 'warn',
        source: `provider:${step.providerId}/${step.modelId}`,
        title: `服务「${name}」拒绝使用模型 ${step.modelId}`,
        detail: {
          ...detail,
          advice:
            '可能是这个模型的免费额度用完了，或者没有它的使用权限；同一服务的其他模型不受影响',
        },
        now,
        countInto: 'any',
      });
      return;
    }
    const passing = PASSING_FAILURES[classified.category];
    if (passing !== undefined && options.cooldown) {
      this.alerts.record({
        code: 'PROVIDER_REQUEST_FAILED',
        severity: 'info',
        source: `provider:${step.providerId}`,
        title: `服务「${name}」${passing}`,
        detail,
        now,
        countInto: 'any',
      });
      return;
    }

    const alert = OWNER_FIX_ALERTS[classified.category];
    if (alert === undefined) return;
    const alerted = this.failureAlerted.get(step.providerId) ?? new Set();
    if (alerted.has(classified.category)) return;
    alerted.add(classified.category);
    this.failureAlerted.set(step.providerId, alerted);
    this.alerts.record({
      code: alert.code,
      severity: alert.severity,
      source: `provider:${step.providerId}`,
      title: alert.title(name, step.modelId),
      detail,
      now,
    });
  }

  private alertMissing({ providerId, modelId }: ModelFallbackStep): void {
    if (this.missingAlerted.has(providerId)) return;
    this.missingAlerted.add(providerId);
    this.alerts.record({
      code: 'MODEL_STEP_UNUSABLE',
      severity: 'warn',
      source: `provider:${providerId}`,
      title: `模型组合里的模型 ${modelId} 没有对应的服务，已经跳过`,
      detail: { providerId, modelId },
      now: this.clock.now(),
    });
  }

  resolveSteps(steps: readonly ModelFallbackStep[]): ResolvedStep[] {
    const resolved: ResolvedStep[] = [];
    for (const step of steps) {
      if (this.goneModels?.has(modelKey(step))) continue;
      const prov = this.handle.db
        .select()
        .from(providers)
        .where(eq(providers.id, step.providerId))
        .get();

      if (!prov) {
        this.alertMissing(step);
        continue;
      }
      if (!prov.enabled) continue;

      let secret: string;
      try {
        secret = resolveProviderSecret(prov, this.cipher, this.env);
      } catch (err) {
        if (this.secretAlerted.has(prov.id)) continue;
        this.secretAlerted.add(prov.id);
        const msg = errorText(err);
        this.alerts.record({
          code: 'ENV_KEY_MISSING',
          severity: 'warn',
          source: `provider:${prov.id}`,
          title: `服务「${prov.name}」的访问凭证不可用`,
          detail: { providerId: prov.id, envVarName: prov.envVarName, error: msg },
          now: this.clock.now(),
        });
        continue;
      }
      this.secretAlerted.delete(prov.id);

      resolved.push({
        step,
        provider: {
          id: prov.id,
          name: prov.name,
          kind: prov.kind as ProviderKind,
          baseUrl: prov.baseUrl,
          extraHeaders: JSON.parse(prov.extraHeadersJson) as Record<string, string>,
          sessionHeader: prov.sessionHeader,
          secret,
        },
      });
    }
    return resolved;
  }

  async executeWithFallback<T>(
    options: {
      role: ModelRole;
      entityId?: string | null;
      groupId?: string | null;
      steps: readonly ModelFallbackStep[];
      /** The steps' role chain follows the outcomes; without it nothing is remembered. */
      rotation?: RoleRotation | null;
      stopOnTimeout?: boolean;
      /** The caller's cancellation: once aborted, no further step is tried or blamed. */
      signal?: AbortSignal;
      /** No ALL_FALLBACK_STEPS_FAILED alert: the caller raises its own, deduplicated one. */
      quiet?: boolean;
    },
    runner: (resolved: ResolvedStep) => Promise<{ value: T; usage?: StepUsage }>,
  ): Promise<StepExecutionResult<T>> {
    const resolvedList = this.resolveSteps(options.steps);
    if (resolvedList.length === 0) {
      throw new Error(`No enabled provider steps available for role "${options.role}"`);
    }

    // Steps that are cooling down are skipped; when every step is cooling down they are all tried
    // in configured order, because one early attempt beats certain failure.
    const active = resolvedList.filter((r) => !this.isInCooldown(r.provider.id));
    const ordered = active.length > 0 ? active : resolvedList;

    const errors: Array<{ step: string; error: string }> = [];

    for (const candidate of ordered) {
      options.signal?.throwIfAborted();
      const started = this.clock.now();
      let res: { value: T; usage?: StepUsage };
      try {
        res = await runner(candidate);
      } catch (err) {
        // A cancelled request says nothing about the row, and every later step would fail the
        // same way.
        if (options.signal?.aborted) throw err;
        const byCaller = err instanceof CallerFailure;
        const classified: ClassifiedProviderError = byCaller
          ? { category: err.category, message: err.message }
          : classifyProviderError(err);
        errors.push({
          step: `${candidate.provider.name}/${candidate.step.modelId}`,
          error: classified.message,
        });
        this.recordFailure(
          { providerId: candidate.provider.id, modelId: candidate.step.modelId },
          classified,
          { cooldown: !byCaller },
        );
        options.rotation?.failed(candidate.step);

        // A timeout usually means the media pipeline is stuck; trying the next step would add
        // another full timeout.
        if (options.stopOnTimeout && classified.category === 'timeout') {
          throw err;
        }
        continue;
      }

      // Outside the try: a failed ledger write is not a provider failure and must not send the
      // request again to the next step.
      const durationMs = Math.max(0, this.clock.now() - started);
      this.markSuccess(candidate.provider.id);
      options.rotation?.answered(candidate.step);
      this.handle.db
        .insert(usageLedger)
        .values({
          id: newId('usg'),
          entityId: options.entityId ?? null,
          groupId: options.groupId ?? null,
          role: options.role,
          providerId: candidate.provider.id,
          modelId: candidate.step.modelId,
          inputTokens: res.usage?.inputTokens ?? 0,
          cachedInputTokens: res.usage?.cachedInputTokens ?? 0,
          outputTokens: res.usage?.outputTokens ?? 0,
          estimatedCostUsd: res.usage?.estimatedCostUsd ?? 0,
          durationMs,
          createdAt: this.clock.now(),
        })
        .run();
      return { value: res.value, usedStep: candidate, usage: res.usage };
    }

    if (!options.quiet) {
      this.alerts.record({
        code: 'ALL_FALLBACK_STEPS_FAILED',
        severity: 'error',
        source: 'key-pool',
        title: `角色 ${options.role} 的全部模型回退步骤均失败`,
        detail: { entityId: options.entityId ?? null, groupId: options.groupId ?? null, errors },
        now: this.clock.now(),
      });
    }

    throw new Error(
      `All fallback steps failed for role "${options.role}": ${errors.map((e) => `${e.step}: ${e.error}`).join(' | ')}`,
    );
  }
}
