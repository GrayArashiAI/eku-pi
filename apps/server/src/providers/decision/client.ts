import { effectivePricing, type ModelFallbackStep, modelCategorySchema } from '@eku-pi/shared';
import type { Logger } from 'pino';
import type { AlertSink } from '../../db/alerts.js';
import type { DatabaseHandle } from '../../db/database.js';
import type { AppSettingsService } from '../../settings/app-settings.js';
import { untilAborted } from '../../util/abort.js';
import type { Clock } from '../../util/clock.js';
import { errorText } from '../../util/error-text.js';
import { classifyProviderError, type KeyPool, type ResolvedStep, stepLabel } from '../key-pool.js';
import { loadRoleChain, type RoleChain } from '../role-chain.js';
import { filterUsableSteps, type UsableStep } from '../usable-steps.js';
import {
  type DecisionAnswer,
  type DecisionAttempt,
  type DecisionClient,
  DecisionFailedError,
  type DecisionRequest,
  type DecisionResult,
  type DecisionScope,
  type DecisionTransport,
  prepareDecisionRequest,
} from './types.js';

export interface ModelGroupDecisionClientOptions {
  handle: DatabaseHandle;
  keyPool: KeyPool;
  settings: AppSettingsService;
  clock: Clock;
  logger: Logger;
  alerts: AlertSink;
  /** Tried in order; the first that accepts a step answers it. */
  transports: readonly DecisionTransport[];
}

interface TransportAnswer {
  answers: Map<string, DecisionAnswer>;
  inputTokens: number;
}

/**
 * Answers decision requests with the `decision` steps of the entity's model group, through the
 * key pool's cooldowns and ordered fallback.
 */
export class ModelGroupDecisionClient implements DecisionClient {
  /**
   * MODEL_STEP_UNUSABLE alerts already recorded. The client lives as long as the process and runs
   * on every judged message, so a misconfigured step alerts once per process.
   */
  private readonly alerted = new Set<string>();

  constructor(private readonly opts: ModelGroupDecisionClientOptions) {}

  isConfigured(scope: DecisionScope): boolean {
    return this.usableSteps(this.chain(scope)).length > 0;
  }

  async decide(
    request: DecisionRequest,
    scope: DecisionScope,
    signal: AbortSignal,
  ): Promise<DecisionResult> {
    const keys = prepareDecisionRequest(request);
    signal.throwIfAborted();
    const chain = this.chain(scope);
    const usable = this.usableSteps(chain);
    if (usable.length === 0) throw new DecisionFailedError('no usable decision step', []);
    // The key pool resolves the same step objects again, so they identify the usable step.
    const byStep = new Map<
      ModelFallbackStep,
      { transport: DecisionTransport; inputPerMillionUsd: number }
    >(
      usable.map((u) => [
        u.step,
        {
          transport: this.transportFor(u),
          inputPerMillionUsd: effectivePricing(u.model).inputPerMillionUsd ?? 0,
        },
      ]),
    );

    const startedAt = this.opts.clock.now();
    const attempts: DecisionAttempt[] = [];
    let answered = false;
    try {
      const result = await this.opts.keyPool.executeWithFallback(
        {
          role: 'decision',
          entityId: scope.entityId,
          groupId: scope.groupId,
          steps: usable.map((u) => u.step),
          rotation: chain.rotation,
          signal,
          quiet: true,
        },
        async (resolved) => {
          const usableStep = byStep.get(resolved.step);
          if (!usableStep) {
            throw new Error(`Decision step ${stepLabel(resolved)} was not filtered`);
          }
          const value = await this.attempt(
            usableStep.transport,
            resolved,
            request,
            keys,
            signal,
            attempts,
          );
          answered = true;
          // Transports report input tokens only; the Decisions API bills no output.
          return {
            value,
            usage: {
              inputTokens: value.inputTokens,
              estimatedCostUsd: (value.inputTokens * usableStep.inputPerMillionUsd) / 1_000_000,
            },
          };
        },
      );
      return {
        answers: result.value.answers,
        providerId: result.usedStep.provider.id,
        modelId: result.usedStep.step.modelId,
        inputTokens: result.value.inputTokens,
        durationMs: Math.max(0, this.opts.clock.now() - startedAt),
        attempts,
      };
    } catch (err) {
      signal.throwIfAborted();
      // A step answered and something after it failed (the usage ledger write): not a failure
      // of the decision service, so it is not reported as one.
      if (answered) throw err;
      const message = errorText(err);
      throw new DecisionFailedError(message, attempts, { cause: err });
    }
  }

  /** One step with its own timeout; records the attempt before returning or rethrowing. */
  private async attempt(
    transport: DecisionTransport,
    step: ResolvedStep,
    request: DecisionRequest,
    keys: Readonly<Record<string, string>>,
    signal: AbortSignal,
    attempts: DecisionAttempt[],
  ): Promise<TransportAnswer> {
    const { clock, logger } = this.opts;
    const timeoutMs = this.opts.settings.get().gateway.decisionTimeoutMs;
    const startedAt = clock.now();
    const timeout = new AbortController();
    const timer = clock.setTimeout(() => {
      timeout.abort(new Error(`decision request timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    const attemptSignal = AbortSignal.any([signal, timeout.signal]);
    const record = (error: string | null, category: DecisionAttempt['category']) => {
      attempts.push({
        providerId: step.provider.id,
        modelId: step.step.modelId,
        startedAt,
        durationMs: Math.max(0, clock.now() - startedAt),
        error,
        category,
      });
    };
    try {
      const answer = await untilAborted(
        transport.call(step, request, keys, attemptSignal),
        attemptSignal,
      );
      record(null, null);
      return answer;
    } catch (err) {
      // The caller's cancellation ends the request; it says nothing about the step.
      if (signal.aborted) throw err;
      const failure: unknown = timeout.signal.aborted ? timeout.signal.reason : err;
      const classified = classifyProviderError(failure);
      record(classified.message, classified.category);
      logger.warn(
        {
          providerId: step.provider.id,
          modelId: step.step.modelId,
          category: classified.category,
          error: classified.message,
        },
        'decision step failed',
      );
      throw failure;
    } finally {
      timer.cancel();
    }
  }

  /** Steps the scope brings along are tried as given and move no role of the group. */
  private chain(scope: DecisionScope): RoleChain {
    if (scope.steps) return { steps: scope.steps, rotation: null };
    return loadRoleChain(this.opts.handle, this.opts.clock, scope.modelGroupId, 'decision');
  }

  private usableSteps(chain: RoleChain): UsableStep[] {
    return filterUsableSteps({
      handle: this.opts.handle,
      alerts: this.opts.alerts,
      role: 'decision',
      resolved: this.opts.keyPool.resolveSteps(chain.steps),
      now: this.opts.clock.now(),
      alerted: this.alerted,
      accepts: (row, step) =>
        this.findTransport(step.provider.kind, row.category) ? null : 'no_transport',
    });
  }

  private findTransport(
    providerKind: ResolvedStep['provider']['kind'],
    category: string,
  ): DecisionTransport | undefined {
    const parsed = modelCategorySchema.parse(category);
    return this.opts.transports.find((t) => t.accepts({ providerKind, category: parsed }));
  }

  private transportFor(step: UsableStep): DecisionTransport {
    const transport = this.findTransport(step.provider.kind, step.model.category);
    if (!transport) throw new Error(`No decision transport for ${stepLabel(step)}`);
    return transport;
  }
}
