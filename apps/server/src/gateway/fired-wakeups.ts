import type { AlertCode, AlertSeverity, PersonaCapabilities } from '@eku-pi/shared';
import type { Logger } from 'pino';
import type { DatabaseHandle } from '../db/database.js';
import { EntityRepository } from '../db/entities.js';
import type { MissedReason, WakeupRepository, WakeupRow } from '../db/wakeups.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { Clock } from '../util/clock.js';
import { formatLocalDateTime } from '../util/zoned-time.js';
import type { WakeupRef } from './types.js';

/** The wakeups that fired and wait for a turn: which are delivered, and which end as missed. */
export class FiredWakeups {
  private readonly entities: EntityRepository;
  /** The local day of the last missed-wakeup alert, by entity. */
  private readonly missedAlerts = new Map<string, string>();

  constructor(
    private readonly opts: {
      handle: DatabaseHandle;
      wakeups: WakeupRepository;
      settings: AppSettingsService;
      logger: Logger;
      clock: Clock;
      capabilitiesOf: (personaId: string) => PersonaCapabilities;
      alert: (
        code: AlertCode,
        severity: AlertSeverity,
        title: string,
        detail: Record<string, unknown>,
      ) => void;
    },
  ) {
    this.entities = new EntityRepository(opts.handle);
  }

  /**
   * Ends the entity's fired rows that must not be delivered and returns the others, by fire_at:
   * every row of a missing or disabled entity, and her own rows while the persona's wakeups are
   * off. The owner's rows still go out then; the owner set them on purpose and cancels them
   * through the API. No row ends for being late. `exclude` are rows a running turn already holds.
   */
  settle(entityId: string, now: number, exclude: readonly WakeupRef[] = []): WakeupRef[] {
    const held = new Set(exclude.map((w) => w.id));
    const { kept, missed } = this.opts.handle.db.transaction(
      () => {
        const rows = this.opts.wakeups.listFired(entityId).filter((r) => !held.has(r.id));
        if (rows.length === 0) return { kept: [], missed: 0 };
        const entity = this.entities.get(entityId);
        const enabled = entity?.enabled === true;
        const wakeupEnabled =
          entity !== undefined &&
          enabled &&
          this.opts.capabilitiesOf(entity.personaId).wakeupEnabled;
        const ends = new Map<MissedReason, string[]>();
        const keep: WakeupRow[] = [];
        for (const row of rows) {
          let reason: MissedReason | null = null;
          if (!enabled) reason = 'missed_entity_disabled';
          else if (!wakeupEnabled && row.createdBy === 'agent') reason = 'missed_capability_off';
          if (reason === null) keep.push(row);
          else ends.set(reason, [...(ends.get(reason) ?? []), row.id]);
        }
        let count = 0;
        for (const [reason, ids] of ends) count += this.opts.wakeups.markMissed(ids, reason, now);
        return { kept: keep, missed: count };
      },
      { behavior: 'immediate' },
    );
    if (missed > 0) this.alertMissed(entityId, missed, now);
    return kept.map(
      (row): WakeupRef => ({
        id: row.id,
        no: row.no,
        fireAt: row.fireAt,
        prompt: row.prompt,
        createdBy: row.createdBy,
        originNonOperator: row.originNonOperator,
      }),
    );
  }

  /**
   * Whether a turn of wakeups alone still has rows to deliver. Settling before the turn ends the
   * rows of a chat disabled meanwhile, so no session is prepared for them. When the store fails
   * here the turn decides: it reads the rows again and reports its own failure.
   */
  toDeliver(entityId: string): boolean {
    try {
      return this.settle(entityId, this.opts.clock.now()).length > 0;
    } catch (err) {
      this.opts.logger.error({ err, entityId }, 'Failed to settle fired wakeups before their turn');
      return true;
    }
  }

  /** How long wakeups that wait alone hold off after this many failed turns in a row. */
  retryMs(tries: number): number {
    const { gateway, wakeup } = this.opts.settings.get();
    const sec = gateway.notStartedRetrySec * 2 ** Math.max(0, tries - 1);
    return Math.min(sec, wakeup.retryMaxSec) * 1000;
  }

  /** The turn's batch failed for good: its wakeups would fail the same way on every retry. */
  miss(entityId: string, wakeups: readonly WakeupRef[], reason: MissedReason): void {
    if (wakeups.length === 0) return;
    const now = this.opts.clock.now();
    try {
      const missed = this.opts.wakeups.markMissed(
        wakeups.map((w) => w.id),
        reason,
        now,
      );
      if (missed > 0) this.alertMissed(entityId, missed, now);
    } catch (err) {
      // They stay fired and are retried like rows whose turn could not start.
      this.opts.logger.error({ err, entityId }, 'Failed to mark wakeups missed');
    }
  }

  /** One alert per entity and local day, however many rows end. */
  private alertMissed(entityId: string, count: number, now: number): void {
    const day = formatLocalDateTime(now, this.opts.settings.get().timeZone).slice(0, 10);
    if (this.missedAlerts.get(entityId) === day) return;
    this.missedAlerts.set(entityId, day);
    this.opts.alert('WAKEUP_MISSED', 'info', `有 ${count} 个定时唤醒已错过`, {
      entityId,
      count,
    });
  }
}
