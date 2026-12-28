import type { AlertCode, AlertSeverity } from '@eku-pi/shared';
import { and, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import type {
  GroupReceiveScope,
  PlatformAdapter,
  ReceiveScopeNotice,
} from '../adapters/platform.js';
import type { DatabaseHandle } from '../db/database.js';
import { EntityRepository, type EntityRow } from '../db/entities.js';
import { entities, groupMappings } from '../db/schema.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { Clock, TimerHandle } from '../util/clock.js';

export interface ReceiveScopeTrackerOptions {
  handle: DatabaseHandle;
  settings: AppSettingsService;
  clock: Clock;
  logger: Logger;
  getAdapter: (accountId: string) => PlatformAdapter | undefined;
  alert: (
    code: AlertCode,
    severity: AlertSeverity,
    title: string,
    detail: Record<string, unknown>,
  ) => void;
}

/**
 * Keeps entities.is_at_only_group true to what the group delivers to the bot. The platform's own
 * word decides: its change events, and its answer when asked. Where it says nothing clear, the
 * pushes tell: a plain message clears the flag, and an @ push whose plain copy never follows
 * within atOnlyDetectSec sets it.
 */
export class ReceiveScopeTracker {
  private readonly entities: EntityRepository;
  /**
   * Per entity, the @ pushes whose plain copy is awaited, by message id. The gateway's entity
   * state does not hold them, because it is dropped when an entity goes idle.
   */
  private readonly probes = new Map<string, Map<string, TimerHandle>>();
  private stopped = false;

  constructor(private readonly opts: ReceiveScopeTrackerOptions) {
    this.entities = new EntityRepository(opts.handle);
  }

  stop(): void {
    this.stopped = true;
    for (const id of [...this.probes.keys()]) this.cancel(id);
  }

  note(accountId: string, notice: ReceiveScopeNotice): void {
    const found = this.groupEntities(accountId, notice.platformGroupId);
    if (notice.kind === 'changed') {
      for (const entity of found) this.apply(entity, notice.scope);
      return;
    }
    void this.recheckInTurn(found.map((e) => e.id));
  }

  /** Asks the platform for the scope of the entity's group. Never throws. */
  async recheck(entityId: string): Promise<void> {
    try {
      const entity = this.entities.get(entityId);
      if (entity?.chatType !== 'group') return;
      const scope = await this.ask(entity);
      if (this.stopped) return;
      const current = this.entities.get(entityId);
      if (current?.accountId === entity.accountId) this.apply(current, scope);
    } catch (err) {
      this.opts.logger.error({ err, entityId }, 'Failed to check the receive scope of a group');
    }
  }

  /** A plain push proves that the bot receives every message of the group. */
  notePlainPush(entity: EntityRow): void {
    this.cancel(entity.id);
    try {
      this.setAtOnly(entity, false, {});
    } catch (err) {
      this.opts.logger.error({ err, entityId: entity.id }, 'Failed to clear the at-only flag');
    }
  }

  /** The caller has checked that the entity is enabled and routes messages. */
  noteAtPush(entity: EntityRow, messageId: string): void {
    const sec = this.opts.settings.get().gateway.atOnlyDetectSec;
    if (sec === 0 || this.stopped || entity.chatType !== 'group' || entity.isAtOnlyGroup) return;
    let probes = this.probes.get(entity.id);
    if (!probes) {
      probes = new Map();
      this.probes.set(entity.id, probes);
    }
    if (probes.has(messageId)) return;
    probes.set(
      messageId,
      this.opts.clock.setTimeout(() => void this.onProbe(entity.id, messageId), sec * 1000),
    );
  }

  /** The plain copy of an @ push arrived. */
  notePlainCopy(entityId: string, messageId: string): void {
    const probes = this.probes.get(entityId);
    probes?.get(messageId)?.cancel();
    probes?.delete(messageId);
    if (probes?.size === 0) this.probes.delete(entityId);
  }

  cancel(entityId: string): void {
    const probes = this.probes.get(entityId);
    if (!probes) return;
    for (const timer of probes.values()) timer.cancel();
    this.probes.delete(entityId);
  }

  private async onProbe(entityId: string, messageId: string): Promise<void> {
    if (!this.probes.get(entityId)?.delete(messageId)) return;
    this.cancel(entityId);
    try {
      const entity = this.entities.get(entityId);
      if (!entity?.enabled || entity.isAtOnlyGroup) return;
      // A single plain copy can go missing, so the platform's answer comes first.
      if ((await this.ask(entity)) === 'all' || this.stopped) return;
      const current = this.entities.get(entityId);
      if (current?.accountId !== entity.accountId) return;
      this.setAtOnly(current, true, { messageId });
    } catch (err) {
      this.opts.logger.error({ err, entityId }, 'Failed to flag an at-only group');
    }
  }

  private async recheckInTurn(entityIds: readonly string[]): Promise<void> {
    for (const id of entityIds) await this.recheck(id);
  }

  /** What the platform answers; 'unclear' without an answer. */
  private async ask(entity: EntityRow): Promise<GroupReceiveScope> {
    const adapter = this.opts.getAdapter(entity.accountId);
    if (!adapter?.fetchGroupReceiveScope) return 'unclear';
    const mapping = this.opts.handle.db
      .select({ platformGroupId: groupMappings.platformGroupId })
      .from(groupMappings)
      .where(
        and(
          eq(groupMappings.accountId, entity.accountId),
          eq(groupMappings.groupId, entity.groupId),
        ),
      )
      .get();
    if (!mapping) return 'unclear';
    const answer = await adapter.fetchGroupReceiveScope(mapping.platformGroupId);
    if (answer.ok) return answer.scope;
    this.opts.logger.info(
      { entityId: entity.id, code: answer.code, error: answer.error },
      'The platform did not tell the receive scope of a group',
    );
    return 'unclear';
  }

  private apply(entity: EntityRow, scope: GroupReceiveScope): void {
    if (scope === 'unclear') return;
    this.cancel(entity.id);
    this.setAtOnly(entity, scope === 'at_only', { scope });
  }

  private setAtOnly(entity: EntityRow, value: boolean, detail: Record<string, unknown>): void {
    if (entity.isAtOnlyGroup === value) return;
    this.entities.setAtOnlyGroup(entity.id, value, this.opts.clock.now());
    this.opts.logger.info(
      { entityId: entity.id, atOnly: value, ...detail },
      'The receive scope of a group changed',
    );
    if (value) {
      this.opts.alert('AT_ONLY_GROUP_DETECTED', 'info', '这个群只收到 @ 消息，已标为只收 @ 的群', {
        entityId: entity.id,
        ...detail,
      });
    }
  }

  /** The account's group entities, enabled or not; only the named group's when one is given. */
  private groupEntities(accountId: string, platformGroupId: string | null): EntityRow[] {
    return this.opts.handle.db
      .select({ entity: entities })
      .from(entities)
      .innerJoin(
        groupMappings,
        and(
          eq(groupMappings.groupId, entities.groupId),
          eq(groupMappings.accountId, entities.accountId),
        ),
      )
      .where(
        and(
          eq(entities.accountId, accountId),
          eq(entities.chatType, 'group'),
          platformGroupId === null ? undefined : eq(groupMappings.platformGroupId, platformGroupId),
        ),
      )
      .all()
      .map((r) => r.entity);
  }
}
