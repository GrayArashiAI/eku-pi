/** What every external tool returns instead of running once the turn's budget is used up. */
export const TOOL_BUDGET_TEXT = '这一轮查资料的时间已经用完，这次没有执行。';

/** The turn has spent its whole external-tool budget; the tool does not run. */
export class ToolBudgetExhaustedError extends Error {
  override name = 'ToolBudgetExhaustedError';
}

/**
 * The reason a slot's signal aborts with at its deadline; any other reason is the turn's own
 * cancellation (halt, reset, stop). The reason tells the two apart because the clock may still
 * read a moment before the deadline when its timer fires.
 */
export class ToolDeadlineError extends Error {
  override name = 'ToolDeadlineError';
}

/** The signal aborted because a slot's deadline came, not because the turn was cancelled. */
export function abortedByDeadline(signal: AbortSignal): boolean {
  return signal.aborted && signal.reason instanceof ToolDeadlineError;
}

/** What the search, transcribe and Bilibili layers take: stage timeouts are capped by `deadline`. */
export interface ToolTimeSlot {
  /**
   * Aborts with ToolDeadlineError at `deadline`, or with the turn signal's reason when the turn's
   * own signal aborts.
   */
  signal: AbortSignal;
  /** Epoch ms: when the turn's remaining external-tool budget runs out. */
  deadline: number;
}

/** One external tool call's share of the turn's budget; end() it exactly when the call ends. */
export interface ToolSpan extends ToolTimeSlot {
  end(): void;
}

export interface ToolTime {
  /**
   * Starts an external tool's span: pauses the main-turn timer while at least one span is open.
   * Throws ToolBudgetExhaustedError when the turn's budget is used up.
   */
  begin(turnSignal: AbortSignal): ToolSpan;
}

/** Opens an external tool call's span; null when the turn's budget is used up. */
export function beginSpan(time: ToolTime, signal: AbortSignal | undefined): ToolSpan | null {
  try {
    return time.begin(signal ?? new AbortController().signal);
  } catch (err) {
    if (err instanceof ToolBudgetExhaustedError) return null;
    throw err;
  }
}

/** min(stageMs, deadline − now); ≤ 0 means the budget ran out before the stage. */
export function stageTimeoutMs(stageMs: number, deadline: number, now: number): number {
  return Math.min(stageMs, deadline - now);
}
