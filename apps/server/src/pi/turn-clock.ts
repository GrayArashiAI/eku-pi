import type { Logger } from 'pino';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { Clock } from '../util/clock.js';
import { ToolBudgetExhaustedError, ToolDeadlineError, type ToolSpan } from '../util/tool-budget.js';
import {
  type EntityRuntime,
  MAIN_REQUEST_TIMEOUT_MS,
  stopRequestTimer,
  stopTimer,
  type TurnState,
} from './turn-state.js';

/** The two time limits of a turn, one of each model request and one of the whole attempt. */
export class TurnClock {
  constructor(
    private readonly opts: { settings: AppSettingsService; logger: Logger },
    private readonly clock: Clock,
  ) {}

  /**
   * The full main-turn timeout for a new attempt; it starts paused when something holds it. A
   * request in flight gets its own timer at its next start.
   */
  startTimer(runtime: EntityRuntime, turn: TurnState): void {
    stopTimer(turn);
    turn.turnTimeoutMs = this.opts.settings.get().gateway.turnTimeoutSec * 1000;
    if (turn.pauses > 0) {
      turn.pausedRemainingMs = turn.turnTimeoutMs;
      return;
    }
    this.armTimer(runtime, turn, turn.turnTimeoutMs);
  }

  /**
   * One model request's own limit, restarted at every request, so the requests before it in the
   * turn do not count against it: a step is blamed only for a request that alone ran this long.
   */
  armRequestTimer(runtime: EntityRuntime, turn: TurnState): void {
    stopRequestTimer(turn);
    if (turn.timedOut || turn.abortRequested) return;
    turn.requestTimer = this.clock.setTimeout(() => {
      turn.requestTimer = null;
      this.timeOut(runtime, turn, 'request');
    }, MAIN_REQUEST_TIMEOUT_MS);
  }

  /**
   * Holds the main-turn timer until the returned function is called. The last of several holds to
   * end restarts it with the time it had left.
   */
  pause(runtime: EntityRuntime, turn: TurnState): () => void {
    if (turn.timerDeadline !== null) {
      turn.pausedRemainingMs = Math.max(0, turn.timerDeadline - this.clock.now());
      turn.timer?.cancel();
      turn.timer = null;
      turn.timerDeadline = null;
    }
    turn.pauses += 1;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      turn.pauses -= 1;
      if (turn.pauses > 0) return;
      const remaining = turn.pausedRemainingMs;
      turn.pausedRemainingMs = null;
      if (remaining !== null) this.armTimer(runtime, turn, remaining);
    };
  }

  /**
   * An external tool call's span. It pauses the main-turn timer, so a slow tool never times the
   * turn out; the wall time with any span open counts against the turn's external-tool budget
   * instead, overlapping calls once. The span's signal aborts when that budget runs out.
   */
  beginToolSpan(runtime: EntityRuntime | null, turnSignal: AbortSignal): ToolSpan {
    const turn = runtime?.turn;
    if (!runtime || !turn) throw new Error('An external tool was called outside a turn');
    const now = this.clock.now();
    const budgetMs = this.opts.settings.get().externalTools.turnBudgetSec * 1000;
    const used = turn.toolBudgetUsedMs + (turn.spanSince === null ? 0 : now - turn.spanSince);
    if (used >= budgetMs) {
      throw new ToolBudgetExhaustedError(`External-tool budget of ${budgetMs} ms is used up`);
    }
    const resume = this.pause(runtime, turn);
    turn.spanSince ??= now;
    turn.openSpans += 1;
    const deadline = turn.spanSince + (budgetMs - turn.toolBudgetUsedMs);
    const expiry = new AbortController();
    const timer = this.clock.setTimeout(() => {
      expiry.abort(new ToolDeadlineError(`External-tool budget ran out after ${budgetMs} ms`));
    }, deadline - now);
    let ended = false;
    return {
      signal: AbortSignal.any([turnSignal, expiry.signal]),
      deadline,
      end: () => {
        if (ended) return;
        ended = true;
        timer.cancel();
        turn.openSpans -= 1;
        if (turn.openSpans === 0 && turn.spanSince !== null) {
          turn.toolBudgetUsedMs += this.clock.now() - turn.spanSince;
          turn.spanSince = null;
        }
        resume();
      },
    };
  }

  private armTimer(runtime: EntityRuntime, turn: TurnState, ms: number): void {
    turn.timerDeadline = this.clock.now() + ms;
    turn.timer = this.clock.setTimeout(() => {
      turn.timer = null;
      turn.timerDeadline = null;
      this.timeOut(runtime, turn, 'turn');
    }, ms);
  }

  private timeOut(runtime: EntityRuntime, turn: TurnState, kind: 'request' | 'turn'): void {
    if (turn.timedOut) return;
    turn.timedOut = kind;
    stopTimer(turn);
    runtime.session
      .abort()
      .then(() => runtime.session.clearQueue())
      .catch((err: unknown) => {
        this.opts.logger.error({ err, entityId: runtime.entityId }, 'abort after timeout failed');
      });
  }
}
