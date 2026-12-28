import {
  type ModelCategory,
  type ModelFallbackStep,
  modelCategorySchema,
  type ProviderKind,
} from '@eku-pi/shared';
import type { AlertSink } from '../db/alerts.js';
import type { DatabaseHandle } from '../db/database.js';
import { untilAborted } from '../util/abort.js';
import type { Clock } from '../util/clock.js';
import { errorText } from '../util/error-text.js';
import { abortedByDeadline, ToolDeadlineError } from '../util/tool-budget.js';
import {
  CallerFailure,
  classifyProviderError,
  type KeyPool,
  type ProviderErrorCategory,
  type ResolvedStep,
  type StepUsage,
  stepLabel,
} from './key-pool.js';
import { loadRoleChain, type RoleChain, type RoleRotation } from './role-chain.js';
import { filterUsableSteps, type UsableStep } from './usable-steps.js';

/** What a transport is matched on. */
export interface StepMatch {
  providerKind: ProviderKind;
  category: ModelCategory;
  modelId: string;
}

export interface RoleScope {
  entityId: string | null;
  groupId: string | null;
  modelGroupId: string;
}

/** One step tried, with the category its failure was classified as. */
export interface RoleAttempt {
  providerId: string;
  modelId: string;
  category: ProviderErrorCategory;
}

/** The role had no usable step when it was called. */
export class RoleUnavailableError extends Error {
  override name = 'RoleUnavailableError';
}

/** Every step that was tried failed; the attempts say how, the last one last. */
export class RoleStepsFailedError extends Error {
  override name = 'RoleStepsFailedError';

  constructor(
    readonly attempts: readonly RoleAttempt[],
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export type RoleStepRole = 'web_search' | 'transcribe';

export interface RoleStepRunnerOptions<T> {
  handle: DatabaseHandle;
  keyPool: KeyPool;
  alerts: AlertSink;
  clock: Clock;
  role: RoleStepRole;
  /** Tried in order; the first that accepts a step answers it. */
  transports: readonly T[];
  /** The steps of a group that has none of its own for the role; absent: such a group has none. */
  defaultSteps?: (modelGroupId: string) => readonly ModelFallbackStep[];
}

export interface RoleRunOptions<T> {
  /**
   * The caller's signal. It aborts with ToolDeadlineError at `deadline`; any other reason is a
   * cancellation by the caller.
   */
  signal: AbortSignal;
  /** Limit of each attempt. */
  timeoutMs: number;
  /** Epoch ms after which no attempt runs: the caller's own limit. */
  deadline: number;
  /** A timed-out step ends the call instead of moving on to the next step. */
  stopOnTimeout: boolean;
  /** Steps whose transport this accepts run before the others. */
  first?: (transport: T) => boolean;
}

/**
 * The steps of one model group role, filtered to the rows a transport can answer, run in order
 * through the key pool's cooldowns and fallback, each attempt with its own timeout.
 */
export class RoleStepRunner<T extends { accepts(step: StepMatch): boolean }> {
  /**
   * MODEL_STEP_UNUSABLE alerts already recorded. The runner lives as long as the process, so a
   * misconfigured step alerts once per process.
   */
  private readonly alerted = new Set<string>();

  constructor(private readonly opts: RoleStepRunnerOptions<T>) {}

  /** The role's steps a transport accepts, in order. Reads the DB, no network. */
  usable(modelGroupId: string): Array<{ step: UsableStep; transport: T }> {
    return this.usableOf(this.chain(modelGroupId));
  }

  private chain(modelGroupId: string): RoleChain {
    const { handle, clock, role, defaultSteps } = this.opts;
    const chain = loadRoleChain(handle, clock, modelGroupId, role);
    if (chain.steps.length > 0 || !defaultSteps) return chain;
    return { steps: defaultSteps(modelGroupId), rotation: null };
  }

  private usableOf(chain: RoleChain): Array<{ step: UsableStep; transport: T }> {
    const { handle, keyPool, alerts, clock, role } = this.opts;
    const steps = filterUsableSteps({
      handle,
      alerts,
      role,
      resolved: keyPool.resolveSteps(chain.steps),
      now: clock.now(),
      alerted: this.alerted,
      accepts: (row, step) =>
        this.findTransport(step, modelCategorySchema.parse(row.category)) ? null : 'no_transport',
    });
    return steps.map((step) => {
      const transport = this.findTransport(step, modelCategorySchema.parse(step.model.category));
      if (!transport) {
        throw new Error(`No ${role} transport for ${stepLabel(step)}`);
      }
      return { step, transport };
    });
  }

  /**
   * Runs `call` on the usable steps until one answers. An attempt is limited to `timeoutMs`
   * when that ends before the deadline: running out is then a timeout of the step, which cools
   * it down. Otherwise the caller's signal ends it at the deadline; the deadline is the caller's,
   * so it cools nothing down and, as the key pool sees the call's signal aborted, tries no
   * further step and raises no alert. Throws RoleUnavailableError without a usable step and
   * RoleStepsFailedError when every step failed or the deadline came; a cancellation of `signal`
   * rejects with its reason.
   */
  async run<R>(
    scope: RoleScope,
    opts: RoleRunOptions<T>,
    call: (
      transport: T,
      step: ResolvedStep,
      signal: AbortSignal,
    ) => Promise<{ value: R; usage?: StepUsage }>,
  ): Promise<R> {
    const { keyPool, role } = this.opts;
    opts.signal.throwIfAborted();
    const { first } = opts;
    const chain = this.chain(scope.modelGroupId);
    const inOrder = this.usableOf(chain);
    if (inOrder.length === 0) throw new RoleUnavailableError(`No usable ${role} step`);
    const usable = first
      ? [
          ...inOrder.filter((u) => first(u.transport)),
          ...inOrder.filter((u) => !first(u.transport)),
        ]
      : inOrder;
    // A step this call prefers over the role's own order says nothing about where the other
    // calls should start, so its answer leaves the role where it is.
    const rotation: RoleRotation | null =
      first && chain.rotation ? { ...chain.rotation, answered: () => {} } : chain.rotation;
    // The key pool resolves the same step objects again, so they identify the usable step.
    const byStep = new Map<ModelFallbackStep, T>(usable.map((u) => [u.step.step, u.transport]));
    // Aborted by an attempt that finds the deadline already passed while the caller's timer has
    // not fired yet, so the key pool stops then as it does when that timer ends an attempt.
    const passed = new AbortController();
    const callSignal = AbortSignal.any([opts.signal, passed.signal]);

    const attempts: RoleAttempt[] = [];
    let answered = false;
    try {
      const result = await keyPool.executeWithFallback(
        {
          role,
          entityId: scope.entityId,
          groupId: scope.groupId,
          steps: usable.map((u) => u.step.step),
          rotation,
          signal: callSignal,
          stopOnTimeout: opts.stopOnTimeout,
        },
        async (resolved) => {
          const transport = byStep.get(resolved.step);
          if (!transport) {
            throw new Error(`${role} step ${stepLabel(resolved)} was not filtered`);
          }
          const out = await this.attempt(transport, resolved, {
            opts,
            callSignal,
            passed,
            call,
            attempts,
          });
          answered = true;
          return out;
        },
      );
      return result.value;
    } catch (err) {
      // A step answered and something after it failed (the usage ledger write): not a failure
      // of the role's services, so it is not reported as one.
      if (answered) throw err;
      if (callSignal.aborted && !abortedByDeadline(callSignal)) throw callSignal.reason;
      const message = errorText(err);
      throw new RoleStepsFailedError(attempts, message, { cause: err });
    }
  }

  /** One step with its own timeout; records the attempt before it rethrows. */
  private async attempt<R>(
    transport: T,
    step: ResolvedStep,
    ctx: {
      opts: RoleRunOptions<T>;
      callSignal: AbortSignal;
      passed: AbortController;
      call: (
        transport: T,
        step: ResolvedStep,
        signal: AbortSignal,
      ) => Promise<{ value: R; usage?: StepUsage }>;
      attempts: RoleAttempt[];
    },
  ): Promise<{ value: R; usage?: StepUsage }> {
    const { clock } = this.opts;
    const { opts, callSignal } = ctx;
    const leftMs = opts.deadline - clock.now();
    const record = (category: ProviderErrorCategory) => {
      ctx.attempts.push({ providerId: step.provider.id, modelId: step.step.modelId, category });
    };
    if (leftMs <= 0) {
      record('timeout');
      const failure = new ToolDeadlineError(
        `request would start ${-leftMs} ms after the caller's deadline`,
      );
      ctx.passed.abort(failure);
      throw failure;
    }
    // Only a step timeout that ends before the deadline gets a timer of its own. The deadline is
    // left to the caller's signal: two timers due at the same moment fire in no fixed order, and
    // the key pool must see the call's signal aborted when the deadline ends the attempt.
    const timeout = new AbortController();
    const timer =
      opts.timeoutMs < leftMs
        ? clock.setTimeout(() => {
            timeout.abort(new Error(`request timed out after ${opts.timeoutMs} ms`));
          }, opts.timeoutMs)
        : null;
    const signal = AbortSignal.any([callSignal, timeout.signal]);
    try {
      return await untilAborted(ctx.call(transport, step, signal), signal);
    } catch (err) {
      if (callSignal.aborted) {
        // The deadline ends the request as a timeout the caller set; a cancellation says
        // nothing about the step.
        if (abortedByDeadline(callSignal)) record('timeout');
        throw err;
      }
      const failure: unknown = timeout.signal.aborted ? timeout.signal.reason : err;
      record(
        failure instanceof CallerFailure
          ? failure.category
          : classifyProviderError(failure).category,
      );
      throw failure;
    } finally {
      timer?.cancel();
    }
  }

  private findTransport(step: ResolvedStep, category: ModelCategory): T | undefined {
    const match: StepMatch = {
      providerKind: step.provider.kind,
      category,
      modelId: step.step.modelId,
    };
    return this.opts.transports.find((t) => t.accepts(match));
  }
}
