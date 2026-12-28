import { type AssistantMessage, clampThinkingLevel } from '@earendil-works/pi-ai';
import { ModelRuntime, type ProviderConfig } from '@earendil-works/pi-coding-agent';
import type { ModelFallbackStep, ModelRole } from '@eku-pi/shared';
import type { Logger } from 'pino';
import type { AlertSink } from '../db/alerts.js';
import type { DatabaseHandle } from '../db/database.js';
import { newId } from '../db/ids.js';
import { usageLedger } from '../db/schema.js';
import {
  CallerFailure,
  classifyProviderError,
  type KeyPool,
  type ProviderErrorCategory,
  stepLabel,
} from '../providers/key-pool.js';
import { loadRoleChain, type RoleRotation } from '../providers/role-chain.js';
import { filterUsableSteps, type UsableStep } from '../providers/usable-steps.js';
import { untilAborted } from '../util/abort.js';
import type { Clock } from '../util/clock.js';
import { errorText } from '../util/error-text.js';
import { PI_DEFAULT_THINKING_LEVEL, registerProviders } from './provider-registration.js';
import { sumUsage, type TokenUsage } from './usage.js';

export type OneShotRole = 'memory_extract' | 'memory_recall' | 'compaction_summary';

export interface OneShotRequest {
  role: OneShotRole;
  modelGroupId: string;
  entityId: string;
  groupId: string;
  systemPrompt: string;
  userText: string;
  /** Limit of each attempt. */
  timeoutMs: number;
  /**
   * Clock time by which the whole call ends, every attempt and fallback included: an attempt
   * still running then fails with a timeout and no further step is tried. Unset: no such limit.
   */
  deadlineAt?: number;
  /** Used only when `role` has no usable step. */
  fallbackRole?: 'main';
  /** Runs inside the attempt; a throw moves to the next step without cooling the provider down. */
  accept?: (text: string, stopReason: AssistantMessage['stopReason']) => void;
  signal: AbortSignal;
}

export interface OneShotAttempt {
  providerId: string;
  modelId: string;
  durationMs: number;
  status: 'ok' | 'bad_answer' | 'error';
  /** 'error' only. */
  category: ProviderErrorCategory | null;
  error: string | null;
  /** The raw text for 'ok' and 'bad_answer'. */
  answer: string | null;
}

export interface OneShotResult {
  text: string;
  providerId: string;
  modelId: string;
  /** The whole call, every attempt included. */
  durationMs: number;
  attempts: OneShotAttempt[];
  usage: TokenUsage;
}

/** Every step failed, or none was usable; the attempts tell whose fault it was. */
export class OneShotFailedError extends Error {
  override name = 'OneShotFailedError';

  constructor(
    message: string,
    readonly attempts: readonly OneShotAttempt[],
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export interface OneShotLlmOptions {
  handle: DatabaseHandle;
  keyPool: KeyPool;
  alerts: AlertSink;
  clock: Clock;
  logger: Logger;
  /** Test fakes, registered like the session manager's. */
  extraProviderRegistrations?: Array<{ providerId: string; config: ProviderConfig }>;
}

/** What the model wrote, without its thinking and tool calls. */
export function assistantText(message: AssistantMessage): string {
  return message.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text.trim())
    .filter((t) => t.length > 0)
    .join('\n');
}

/**
 * One text request outside any chat session, on a model group role with fallback across its
 * steps. Each call builds its own pi model runtime for exactly the steps it may use, so provider
 * and group changes need no invalidation.
 */
export class OneShotLlm {
  /** MODEL_STEP_UNUSABLE alerts already recorded by this process. */
  private readonly alerted = new Set<string>();

  constructor(private readonly opts: OneShotLlmOptions) {}

  /** At least one usable chat model step for the role. DB only. */
  isConfigured(modelGroupId: string, role: OneShotRole): boolean {
    return this.groupChain(modelGroupId, role).usable.length > 0;
  }

  async call(req: OneShotRequest): Promise<OneShotResult> {
    const { clock, keyPool } = this.opts;
    req.signal.throwIfAborted();
    const { usable, rotation } = this.groupChain(req.modelGroupId, req.role, req.fallbackRole);
    if (usable.length === 0) {
      throw new OneShotFailedError(`No usable step for role "${req.role}"`, []);
    }
    const modelRuntime = await ModelRuntime.create({
      refreshOnCreate: false,
      allowModelNetwork: false,
      modelsPath: null,
    });
    registerProviders({
      googleSearch: null,
      modelRuntime,
      handle: this.opts.handle,
      providers: usable.map((s) => s.provider),
      extras: this.opts.extraProviderRegistrations ?? [],
    });
    // The key pool resolves the same step objects again, so they identify the usable step.
    const byStep = new Map(usable.map((s) => [s.step, s]));

    const startedAt = clock.now();
    const attempts: OneShotAttempt[] = [];
    let answered = false;
    // The deadline stops the key pool too: an aborted signal ends its fallback without blaming
    // the step, and the call below reports it as a failure because the caller did not cancel.
    const deadline = new AbortController();
    const { deadlineAt } = req;
    const deadlineTimer =
      deadlineAt === undefined
        ? null
        : clock.setTimeout(
            () => {
              deadline.abort(
                new CallerFailure(
                  `one-shot deadline passed after ${deadlineAt - startedAt} ms`,
                  'timeout',
                ),
              );
            },
            Math.max(0, deadlineAt - startedAt),
          );
    const callSignal = AbortSignal.any([req.signal, deadline.signal]);
    try {
      const result = await keyPool.executeWithFallback(
        {
          role: req.role,
          entityId: req.entityId,
          groupId: req.groupId,
          steps: usable.map((s) => s.step),
          rotation,
          signal: callSignal,
          // Every caller raises its own, deduplicated alert.
          quiet: true,
        },
        async (resolved) => {
          const step = byStep.get(resolved.step);
          if (!step) {
            throw new Error(`One-shot step ${stepLabel(resolved)} was not filtered`);
          }
          const message = await this.attempt(modelRuntime, step, req, deadline.signal, attempts);
          answered = true;
          const { costUsd, ...tokens } = sumUsage([message.usage]);
          return {
            value: { message, step },
            usage: { ...tokens, estimatedCostUsd: costUsd },
          };
        },
      );
      const { message, step } = result.value;
      return {
        text: assistantText(message),
        providerId: step.provider.id,
        modelId: step.step.modelId,
        durationMs: Math.max(0, clock.now() - startedAt),
        attempts,
        usage: sumUsage([message.usage]),
      };
    } catch (err) {
      req.signal.throwIfAborted();
      // A step answered and something after it failed (the usage ledger write): not a failure
      // of the model service, so it is not reported as one.
      if (answered) throw err;
      throw new OneShotFailedError(errorText(err), attempts, { cause: err });
    } finally {
      deadlineTimer?.cancel();
    }
  }

  /**
   * One step with its own deadline; records the attempt before it returns or rethrows. A
   * rejected answer and the deadline are the caller's failures, so neither cools the provider
   * down: an extraction that runs past its own limit says nothing about the provider the chat
   * shares.
   */
  private async attempt(
    modelRuntime: ModelRuntime,
    step: UsableStep,
    req: OneShotRequest,
    deadline: AbortSignal,
    attempts: OneShotAttempt[],
  ): Promise<AssistantMessage> {
    const { clock, logger } = this.opts;
    const startedAt = clock.now();
    const { timeoutMs } = req;
    const timeout = new AbortController();
    const timer = clock.setTimeout(() => {
      timeout.abort(
        new CallerFailure(`one-shot request timed out after ${timeoutMs} ms`, 'timeout'),
      );
    }, timeoutMs);
    const signal = AbortSignal.any([req.signal, deadline, timeout.signal]);
    // The attempt's limit or the call's deadline, whichever ended it.
    const expiry = (): unknown =>
      timeout.signal.aborted ? timeout.signal.reason : deadline.aborted ? deadline.reason : null;
    const record = (
      status: OneShotAttempt['status'],
      category: ProviderErrorCategory | null,
      error: string | null,
      answer: string | null,
    ) => {
      attempts.push({
        providerId: step.provider.id,
        modelId: step.step.modelId,
        durationMs: Math.max(0, clock.now() - startedAt),
        status,
        category,
        error,
        answer,
      });
    };

    let message: AssistantMessage;
    let status: number | undefined;
    try {
      const model = modelRuntime.getModel(step.provider.id, step.step.modelId);
      if (!model) {
        throw new Error(`Model ${stepLabel(step)} is not registered in pi`);
      }
      const level = clampThinkingLevel(model, step.step.thinkingLevel ?? PI_DEFAULT_THINKING_LEVEL);
      message = await untilAborted(
        modelRuntime.completeSimple(
          model,
          {
            systemPrompt: req.systemPrompt,
            messages: [{ role: 'user', content: req.userText, timestamp: clock.now() }],
          },
          {
            maxTokens: model.maxTokens,
            signal,
            // Requests of one role for one entity share a session, for services that route by it.
            sessionId: `${req.role}:${req.entityId}`,
            ...(level === 'off' ? {} : { reasoning: level }),
            onResponse: (response) => {
              status = response.status;
            },
          },
        ),
        signal,
      );
    } catch (err) {
      const failure: unknown = expiry() ?? err;
      timer.cancel();
      // The caller's cancellation ends the request; it says nothing about the step.
      if (req.signal.aborted) {
        record('error', null, errorText(req.signal.reason), null);
        throw err;
      }
      this.recordError(step, failure, { status, contextWindow: step.model.contextWindow }, record);
      throw failure;
    }
    timer.cancel();

    if (message.stopReason === 'error' || message.stopReason === 'aborted') {
      const failure: unknown =
        expiry() ??
        Object.assign(new Error(message.errorMessage ?? `one-shot ${message.stopReason}`), {
          ...(status !== undefined ? { status } : {}),
        });
      if (req.signal.aborted) {
        record('error', null, errorText(req.signal.reason), null);
        throw req.signal.reason;
      }
      this.recordError(
        step,
        failure,
        { status, assistant: message, contextWindow: step.model.contextWindow },
        record,
      );
      throw failure;
    }

    const text = assistantText(message);
    if (req.accept) {
      try {
        req.accept(text, message.stopReason);
      } catch (err) {
        const reason = errorText(err);
        record('bad_answer', null, reason, text);
        logger.warn(
          { providerId: step.provider.id, modelId: step.step.modelId, role: req.role, reason },
          'one-shot answer rejected',
        );
        // The key pool writes ledger rows for answers that return; these tokens were spent too.
        this.writeLedger(req, step, message, Math.max(0, clock.now() - startedAt));
        throw new CallerFailure(`answer rejected: ${reason}`, 'unknown', { cause: err });
      }
    }
    record('ok', null, null, text);
    return message;
  }

  private recordError(
    step: UsableStep,
    failure: unknown,
    hints: { status?: number; assistant?: AssistantMessage; contextWindow: number },
    record: (
      status: OneShotAttempt['status'],
      category: ProviderErrorCategory | null,
      error: string | null,
      answer: string | null,
    ) => void,
  ): void {
    // The overflow check needs the assistant hint, which the key pool's own call does not have.
    const classified =
      failure instanceof CallerFailure
        ? { category: failure.category, message: failure.message }
        : classifyProviderError(failure, hints);
    record('error', classified.category, classified.message, null);
    this.opts.logger.warn(
      {
        providerId: step.provider.id,
        modelId: step.step.modelId,
        category: classified.category,
        error: classified.message,
      },
      'one-shot step failed',
    );
  }

  private writeLedger(
    req: OneShotRequest,
    step: UsableStep,
    message: AssistantMessage,
    durationMs: number,
  ): void {
    const { clock, handle } = this.opts;
    const { costUsd, ...tokens } = sumUsage([message.usage]);
    handle.db
      .insert(usageLedger)
      .values({
        id: newId('usg'),
        entityId: req.entityId,
        groupId: req.groupId,
        role: req.role,
        providerId: step.provider.id,
        modelId: step.step.modelId,
        ...tokens,
        estimatedCostUsd: costUsd,
        durationMs,
        createdAt: clock.now(),
      })
      .run();
  }

  /**
   * The role's usable steps, else the fallback role's. A borrowed list is used in the order its
   * own role would, but how this call goes does not move that role to another step.
   */
  private groupChain(
    modelGroupId: string,
    role: OneShotRole,
    fallbackRole?: 'main',
  ): { usable: UsableStep[]; rotation: RoleRotation | null } {
    const { handle, clock } = this.opts;
    const own = loadRoleChain(handle, clock, modelGroupId, role);
    const usable = this.usable(role, own.steps);
    if (usable.length > 0 || fallbackRole === undefined) return { usable, rotation: own.rotation };
    const borrowed = loadRoleChain(handle, clock, modelGroupId, fallbackRole);
    return { usable: this.usable(fallbackRole, borrowed.steps), rotation: null };
  }

  private usable(role: ModelRole, steps: readonly ModelFallbackStep[]): UsableStep[] {
    return filterUsableSteps({
      handle: this.opts.handle,
      alerts: this.opts.alerts,
      role,
      resolved: this.opts.keyPool.resolveSteps(steps),
      now: this.opts.clock.now(),
      alerted: this.alerted,
      // pi completes text on chat models only.
      accepts: (row) => (row.category === 'llm' ? null : 'not_llm'),
    });
  }
}
