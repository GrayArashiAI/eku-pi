import type { WakeupCreator, WakeupStatus } from '@eku-pi/shared';
import type { Logger } from 'pino';
import type { DatabaseHandle } from '../db/database.js';
import { WakeupRepository, type WakeupRow } from '../db/wakeups.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { RuntimeSettings } from '../settings/runtime-settings.js';
import type { Clock, TimerHandle } from '../util/clock.js';
import { parseLocalDateTime } from '../util/zoned-time.js';

/** The gateway: told when an entity's wakeups have fired. */
export interface WakeupNotifier {
  notifyWakeups(entityId: string): void;
}

export type WakeupErrorCode =
  | 'not_found'
  | 'not_scheduled'
  | 'owner_created'
  | 'too_soon'
  | 'too_far'
  | 'prompt_empty'
  | 'prompt_too_long'
  | 'prompt_multiline'
  | 'prompt_space'
  | 'time_format'
  | 'time_nonexistent';

/** A refused create, update or cancel; `params` fill the refusal's text. */
export class WakeupError extends Error {
  constructor(
    readonly code: WakeupErrorCode,
    readonly params: Record<string, string | number>,
  ) {
    super(`Wakeup refused: ${code}`);
    this.name = 'WakeupError';
  }
}

/** Exactly one of a local wall time and a delay in minutes. */
export type WakeupWhen = { at: string } | { afterMinutes: number };

/** The agent's turn that creates or changes a wakeup. */
export interface WakeupTurn {
  triggeredByNonOperator: boolean;
}

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** The clock is read again this often: a timer does not count the time a computer sleeps. */
const MAX_TIMER_MS = 60_000;
/** The wait after a due wakeup could not be marked as fired, for example on a full disk. */
const FIRE_RETRY_MS = 60_000;
// The serializer's mention delimiters; a prompt that kept them would render as a mention.
const MENTION_DELIMITERS = /[\uE000\uE001]/g;
const LINE_BREAK = /[\n\r\u0085\u2028\u2029]/;

/** The name she uses for a wakeup. */
export function wakeupLabel(no: number): string {
  return `w${no}`;
}

function minLeadText(sec: number): string {
  return sec % 60 === 0 ? `${sec / 60} 分钟` : `${sec} 秒`;
}

function notScheduledWord(status: WakeupStatus): string {
  switch (status) {
    case 'fired':
    case 'delivered':
      return '唤醒过';
    case 'cancelled':
      return '取消';
    case 'missed':
      return '错过';
    case 'scheduled':
      throw new Error('A scheduled wakeup can still change');
  }
}

/** The refusal's text, for the agent's tool result and the owner's API error alike. */
export function wakeupErrorText(err: WakeupError): string {
  const p = err.params;
  switch (err.code) {
    case 'not_found':
      return `没有 ${p.label}。`;
    case 'not_scheduled':
      return `${p.label} 已经${p.status}了，不能再改。`;
    case 'owner_created':
      return `${p.label} 是主人定的，改不了。`;
    case 'too_soon':
      return `时间至少要在 ${p.minLead}之后。`;
    case 'too_far':
      return `最远只能定到 ${p.maxHorizonDays} 天之后。`;
    case 'prompt_empty':
    case 'prompt_too_long':
      return `提示不能为空，最多 ${p.promptMaxChars} 个字。`;
    case 'prompt_multiline':
      return '提示只能写一行。';
    case 'prompt_space':
      return '提示首尾不能有空格。';
    case 'time_format':
      return 'at 的格式是 YYYY-MM-DD HH:mm，比如 2026-12-20 09:00。';
    case 'time_nonexistent':
      return '这个时间在当地不存在（夏令时跳过的时间）。';
  }
}

/**
 * Wakeups of both creators: validation, and the timer that marks due rows fired and tells the
 * gateway. It sends nothing itself.
 */
export class WakeupService {
  readonly repo: WakeupRepository;
  private notifier: WakeupNotifier | null = null;
  private timer: TimerHandle | null = null;
  private running = false;

  constructor(
    private readonly opts: {
      handle: DatabaseHandle;
      settings: AppSettingsService;
      clock: Clock;
      logger: Logger;
    },
  ) {
    this.repo = new WakeupRepository(opts.handle);
  }

  attach(notifier: WakeupNotifier): void {
    this.notifier = notifier;
  }

  /**
   * Startup, before the gateway's recovery: rows that fired before the stop stay fired and every
   * overdue row fires now, however late, so a chat's wakeups all go into its next turn.
   */
  recoverOnStart(): { kept: number; fired: number } {
    const kept = this.countFired();
    this.repo.fireDue(this.opts.clock.now());
    const fired = this.countFired() - kept;
    this.opts.logger.info({ kept, fired }, 'Wakeups recovered');
    return { kept, fired };
  }

  /** Arms the timer; rows recovered at startup were handed to the gateway before this. */
  start(): void {
    this.running = true;
    this.arm();
  }

  stop(): void {
    this.running = false;
    this.timer?.cancel();
    this.timer = null;
  }

  /** `turn` is her current turn; null for the owner. Throws WakeupError. */
  create(input: {
    entityId: string;
    when: WakeupWhen;
    prompt: string;
    by: WakeupCreator;
    turn: WakeupTurn | null;
  }): WakeupRow {
    const settings = this.opts.settings.get();
    const now = this.opts.clock.now();
    const prompt = this.checkPrompt(input.prompt, settings);
    const fireAt = this.resolveWhen(input.when, now, settings);
    const turn = input.by === 'agent' ? this.agentTurn(input.turn) : null;
    const row = this.repo.create({
      entityId: input.entityId,
      fireAt,
      prompt,
      createdBy: input.by,
      originNonOperator: turn?.triggeredByNonOperator ?? false,
      now,
    });
    this.arm();
    return row;
  }

  /**
   * Only scheduled rows change, and she cannot change the owner's. Her update
   * keeps the row tainted once any of her changes came from a turn a stranger was part of.
   */
  update(
    id: string,
    patch: { when?: WakeupWhen; prompt?: string },
    by: WakeupCreator,
    turn: WakeupTurn | null,
  ): WakeupRow {
    if (patch.when === undefined && patch.prompt === undefined) {
      throw new Error('A wakeup update needs a time or a prompt');
    }
    const settings = this.opts.settings.get();
    const now = this.opts.clock.now();
    const row = this.changeable(id, by);
    const changes: {
      fireAt?: number;
      prompt?: string;
      originNonOperator?: boolean;
    } = {};
    if (patch.prompt !== undefined) changes.prompt = this.checkPrompt(patch.prompt, settings);
    if (patch.when !== undefined) changes.fireAt = this.resolveWhen(patch.when, now, settings);
    if (by === 'agent') {
      changes.originNonOperator =
        this.agentTurn(turn).triggeredByNonOperator || row.originNonOperator;
    }
    const updated = this.repo.update(id, changes, now);
    if (!updated) throw this.notScheduled(id);
    this.arm();
    return updated;
  }

  cancel(id: string, by: WakeupCreator): WakeupRow {
    this.changeable(id, by);
    const reason = by === 'agent' ? 'cancelled_by_agent' : 'cancelled_by_owner';
    const cancelled = this.repo.cancel(id, reason, this.opts.clock.now());
    if (!cancelled) throw this.notScheduled(id);
    this.arm();
    return cancelled;
  }

  /** Scheduled rows, and the rows that ended within listRecentHours. */
  list(entityId: string): { active: WakeupRow[]; recent: WakeupRow[] } {
    const since = this.opts.clock.now() - this.opts.settings.get().wakeup.listRecentHours * HOUR_MS;
    return {
      active: this.repo.listActive(entityId),
      recent: this.repo.listEndedSince(entityId, since),
    };
  }

  private countFired(): number {
    return this.repo
      .entitiesWithFired()
      .reduce((sum, entityId) => sum + this.repo.listFired(entityId).length, 0);
  }

  private agentTurn(turn: WakeupTurn | null): WakeupTurn {
    if (!turn) throw new Error('Her wakeup changes need the turn that makes them');
    return turn;
  }

  private changeable(id: string, by: WakeupCreator): WakeupRow {
    const row = this.repo.get(id);
    if (!row) throw new WakeupError('not_found', { label: id });
    const label = wakeupLabel(row.no);
    if (by === 'agent' && row.createdBy === 'owner') {
      throw new WakeupError('owner_created', { label });
    }
    if (row.status !== 'scheduled') {
      throw new WakeupError('not_scheduled', { label, status: notScheduledWord(row.status) });
    }
    return row;
  }

  private notScheduled(id: string): WakeupError {
    const row = this.repo.get(id);
    if (!row) return new WakeupError('not_found', { label: id });
    return new WakeupError('not_scheduled', {
      label: wakeupLabel(row.no),
      status: notScheduledWord(row.status),
    });
  }

  /** The stored prompt: one line without surrounding whitespace, mention delimiters removed. */
  private checkPrompt(prompt: string, settings: RuntimeSettings): string {
    const stored = prompt.replace(MENTION_DELIMITERS, '');
    const maxChars = settings.wakeup.promptMaxChars;
    if (stored.trim() === '') throw new WakeupError('prompt_empty', { promptMaxChars: maxChars });
    if (LINE_BREAK.test(stored)) throw new WakeupError('prompt_multiline', {});
    if (stored.trim() !== stored) throw new WakeupError('prompt_space', {});
    if ([...stored].length > maxChars) {
      throw new WakeupError('prompt_too_long', { promptMaxChars: maxChars });
    }
    return stored;
  }

  private resolveWhen(when: WakeupWhen, now: number, settings: RuntimeSettings): number {
    let fireAt: number;
    if ('at' in when) {
      const parsed = parseLocalDateTime(when.at, settings.timeZone);
      if (!parsed.ok) {
        throw new WakeupError(parsed.error === 'format' ? 'time_format' : 'time_nonexistent', {});
      }
      fireAt = parsed.at;
    } else {
      if (!Number.isSafeInteger(when.afterMinutes) || when.afterMinutes < 1) {
        throw new Error(`after_minutes must be a whole number of at least 1: ${when.afterMinutes}`);
      }
      fireAt = now + when.afterMinutes * 60_000;
    }
    const { minLeadSec, maxHorizonDays } = settings.wakeup;
    if (fireAt < now + minLeadSec * 1000) {
      throw new WakeupError('too_soon', { minLead: minLeadText(minLeadSec) });
    }
    if (fireAt > now + maxHorizonDays * DAY_MS) {
      throw new WakeupError('too_far', { maxHorizonDays });
    }
    return fireAt;
  }

  /** Re-armed after every change and fire; nothing runs before start() or after stop(). */
  private arm(): void {
    if (!this.running) return;
    this.timer?.cancel();
    this.timer = null;
    const next = this.repo.nextFireAt();
    if (next === null) return;
    const delay = Math.min(Math.max(next - this.opts.clock.now(), 0), MAX_TIMER_MS);
    this.timer = this.opts.clock.setTimeout(() => this.onTimer(), delay);
  }

  private onTimer(): void {
    this.timer = null;
    if (!this.running) return;
    let entities: string[];
    try {
      entities = this.repo.fireDue(this.opts.clock.now());
    } catch (err) {
      // arm() would retry the same failing write at once.
      this.opts.logger.error({ err }, 'Failed to fire due wakeups');
      this.timer = this.opts.clock.setTimeout(() => this.onTimer(), FIRE_RETRY_MS);
      return;
    }
    for (const entityId of entities) {
      try {
        this.notifier?.notifyWakeups(entityId);
      } catch (err) {
        this.opts.logger.error({ err, entityId }, 'Failed to hand fired wakeups to the gateway');
      }
    }
    this.arm();
  }
}
