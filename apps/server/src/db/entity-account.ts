import { parsePersonaCapabilities } from '@eku-pi/shared';
import { and, asc, eq, lt, sql } from 'drizzle-orm';
import type { DatabaseHandle } from './database.js';
import type { EntityRow } from './entities.js';
import type { IdentityRepository } from './identity.js';
import { newId } from './ids.js';
import {
  entities,
  groupMappings,
  mediaPendingUpdates,
  memorySpans,
  messageMedia,
  messages,
  personas,
  turnSnapshots,
  userMappings,
} from './schema.js';

type Tx = Parameters<Parameters<DatabaseHandle['db']['transaction']>[0]>[0];
type Db = DatabaseHandle['db'] | Tx;

/**
 * Why an entity cannot move to an account:
 * - same_account: it is on that account already;
 * - chat_unknown: the account has never seen the chat, or the caller did not say which of its
 *   chats it is;
 * - already_connected: the account has an entity of its own for the chat.
 */
export type AccountSwitchConflict = 'same_account' | 'chat_unknown' | 'already_connected';

/** The entity stays where it is; nothing was changed. */
export class AccountSwitchError extends Error {
  override name = 'AccountSwitchError';

  constructor(
    readonly reason: AccountSwitchConflict,
    message: string,
  ) {
    super(message);
  }
}

export interface AccountSwitchRequest {
  entityId: string;
  accountId: string;
  /**
   * The group row under which the new account knows the chat. Needed when that is not the
   * entity's own row: two bots see different ids for one chat, so each starts its own row.
   */
  groupId: string | null;
}

/** One stored message as the switch orders it. */
export interface OrderedRow {
  /** Which account's view it came from: the one the entity leaves, or the one it moves to. */
  side: 'from' | 'to';
  seq: number;
  createdAt: number;
}

export interface ReadStretch {
  personaId: string | null;
  startAfterSeq: number;
  extractedToSeq: number;
  lastSeq: number;
}

type SpanBounds = Pick<
  typeof memorySpans.$inferSelect,
  'personaId' | 'startAfterSeq' | 'endSeq' | 'extractedToSeq'
>;

/** Both lists by time; rows of one list keep their order whatever their times say. */
export function interleaveByTime<T extends { createdAt: number }>(
  a: readonly T[],
  b: readonly T[],
): T[] {
  const out: T[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const x = a[i];
    const y = b[j];
    if (x !== undefined && (y === undefined || x.createdAt <= y.createdAt)) {
      out.push(x);
      i += 1;
    } else if (y !== undefined) {
      out.push(y);
      j += 1;
    }
  }
  return out;
}

/** Who reads a row, and whether it was extracted. */
interface ReadState {
  personaId: string | null;
  isExtracted: boolean;
}

/** What holds for a row no span covered, between two rows that spans did. */
function between(before: ReadState, after: ReadState): ReadState {
  return {
    personaId: before.personaId === null || after.personaId === null ? null : before.personaId,
    isExtracted: before.isExtracted && after.isExtracted,
  };
}

/**
 * The memory spans of the joined view: every row keeps its reader and whether it was extracted.
 * A span has one reader and one cursor, so a new one begins where the reader changes and where
 * extracted rows follow rows that are not. `reader` goes on with the view: the last stretch is
 * always its own, an empty one if need be.
 *
 * Rows no span covered are what the other bot heard in the same chat, much of it the same
 * messages. They go with the covered rows around them: to nobody next to rows nobody read, and as
 * extracted between extracted rows. Before the first covered row they go to `reader`.
 */
export function joinSpans(
  rows: readonly (OrderedRow & { newSeq: number })[],
  spans: Readonly<Record<OrderedRow['side'], readonly SpanBounds[]>>,
  reader: string | null,
): ReadStretch[] {
  const covered = rows.map((row) => {
    const span = spans[row.side].find(
      (s) => row.seq > s.startAfterSeq && (s.endSeq === null || row.seq <= s.endSeq),
    );
    return span && { personaId: span.personaId, isExtracted: row.seq <= span.extractedToSeq };
  });
  const nextCovered: ReadState[] = [];
  let next: ReadState = { personaId: reader, isExtracted: false };
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    next = covered[i] ?? next;
    nextCovered[i] = next;
  }

  const out: ReadStretch[] = [];
  let previous: ReadState = { personaId: reader, isExtracted: false };
  for (const [i, row] of rows.entries()) {
    const own = covered[i];
    if (own) previous = own;
    const { personaId, isExtracted } = own ?? between(previous, nextCovered[i] ?? previous);
    const last = out.at(-1);
    if (last?.personaId === personaId && (!isExtracted || last.extractedToSeq === last.lastSeq)) {
      last.lastSeq = row.newSeq;
      if (isExtracted) last.extractedToSeq = row.newSeq;
      continue;
    }
    const startAfterSeq = last?.lastSeq ?? 0;
    out.push({
      personaId,
      startAfterSeq,
      extractedToSeq: isExtracted ? row.newSeq : startAfterSeq,
      lastSeq: row.newSeq,
    });
  }
  const last = out.at(-1);
  if (last && last.personaId !== reader) {
    const at = last.lastSeq;
    out.push({ personaId: reader, startAfterSeq: at, extractedToSeq: at, lastSeq: at });
  }
  return out;
}

/** Moves an entity to another bot account together with the chat's record. */
export class EntityAccountSwitch {
  constructor(
    private readonly handle: DatabaseHandle,
    private readonly identity: IdentityRepository,
  ) {}

  /**
   * Throws what `run` would throw before changing anything (AccountSwitchError, or the
   * MergeConflictError of the two group rows). Returns the group row to merge into the entity's,
   * or null when both accounts already share one.
   */
  check(req: AccountSwitchRequest): { entity: EntityRow; mergeGroupId: string | null } {
    return this.checkIn(this.handle.db, req);
  }

  /**
   * The group row of the new account's DM with the same person, created when that account knows
   * the person but has no chat with them; null when it does not know them.
   */
  dmChatOf(entity: EntityRow, accountId: string, now: number): string | null {
    const db = this.handle.db;
    const chat = db
      .select({ platformGroupId: groupMappings.platformGroupId })
      .from(groupMappings)
      .where(
        and(
          eq(groupMappings.groupId, entity.groupId),
          eq(groupMappings.accountId, entity.accountId),
        ),
      )
      .get();
    if (!chat) return null;
    const peer = db
      .select({ userId: userMappings.userId })
      .from(userMappings)
      .where(
        and(
          eq(userMappings.accountId, entity.accountId),
          eq(userMappings.platformUserId, chat.platformGroupId.replace(/^dm:/, '')),
        ),
      )
      .get();
    if (!peer) return null;
    const known = db
      .select({ platformUserId: userMappings.platformUserId })
      .from(userMappings)
      .where(and(eq(userMappings.userId, peer.userId), eq(userMappings.accountId, accountId)))
      .get();
    if (!known) return null;
    return this.identity.resolveOrCreateGroup({
      accountId,
      platformGroupId: `dm:${known.platformUserId}`,
      now,
    }).groupId;
  }

  /**
   * In one transaction: merges the new account's group row into the entity's, gives the rows the
   * old account recorded to the new one, and moves the entity. The two records are put in time
   * order, so history that one bot recorded before the other reads as one chat. What only the old
   * bot could use (its message ids and passive replies) is cleared.
   *
   * The session starts fresh with the cursor at the newest row, as after a group merge: the old
   * one names message numbers that may have changed. The caller stops the entities' turns and the
   * memory runs of both groups first. Returns every entity whose session was dropped.
   */
  run(req: AccountSwitchRequest, now: number): { affectedEntityIds: string[] } {
    return this.handle.db.transaction(
      (tx) => {
        const { entity, mergeGroupId } = this.checkIn(tx, req);
        const affected = new Set([entity.id]);
        if (mergeGroupId !== null) {
          const merged = this.identity.mergeGroups(mergeGroupId, entity.groupId, now);
          for (const id of merged.affectedEntityIds) affected.add(id);
        }
        const last = joinViews(tx, entity, req.accountId, now);
        tx.update(entities)
          .set({
            accountId: req.accountId,
            activePiSessionPath: null,
            lastDeliveredSeq: last,
            // The old bot's setting says nothing about the new one.
            isAtOnlyGroup: false,
            updatedAt: now,
          })
          .where(eq(entities.id, entity.id))
          .run();
        tx.delete(mediaPendingUpdates).where(eq(mediaPendingUpdates.entityId, entity.id)).run();
        return { affectedEntityIds: [...affected] };
      },
      { behavior: 'immediate' },
    );
  }

  private checkIn(
    db: Db,
    req: AccountSwitchRequest,
  ): { entity: EntityRow; mergeGroupId: string | null } {
    const entity = db.select().from(entities).where(eq(entities.id, req.entityId)).get();
    if (!entity) throw new Error(`Unknown entity ${req.entityId}`);
    if (entity.accountId === req.accountId) {
      throw new AccountSwitchError('same_account', `Entity ${entity.id} is on this account`);
    }
    const isKnownIn = (groupId: string) =>
      db
        .select({ id: groupMappings.id })
        .from(groupMappings)
        .where(and(eq(groupMappings.groupId, groupId), eq(groupMappings.accountId, req.accountId)))
        .get() !== undefined;
    const isShared = isKnownIn(entity.groupId);
    const chat = isShared ? entity.groupId : req.groupId;
    if (chat === null || (req.groupId ?? chat) !== chat || !isKnownIn(chat)) {
      throw new AccountSwitchError(
        'chat_unknown',
        `Account ${req.accountId} does not know the chat of entity ${entity.id}`,
      );
    }
    const connected = db
      .select({ id: entities.id })
      .from(entities)
      .where(and(eq(entities.accountId, req.accountId), eq(entities.groupId, chat)))
      .get();
    if (connected) {
      throw new AccountSwitchError(
        'already_connected',
        `Account ${req.accountId} has entity ${connected.id} for this chat`,
      );
    }
    if (isShared) return { entity, mergeGroupId: null };
    this.identity.assertGroupsMergeable(chat, entity.groupId);
    return { entity, mergeGroupId: chat };
  }
}

/** Joins the record of the entity's view into the new account's; returns the newest seq. */
function joinViews(tx: Tx, entity: EntityRow, accountId: string, now: number): number {
  const { groupId } = entity;
  const viewOf = (account: string) =>
    and(eq(messages.groupId, groupId), eq(messages.accountId, account));
  const rowsOf = (account: string, side: OrderedRow['side']) =>
    tx
      .select({ pk: messages.pk, seq: messages.seq, createdAt: messages.createdAt })
      .from(messages)
      .where(viewOf(account))
      .orderBy(asc(messages.seq))
      .all()
      .map((r) => ({ ...r, side }));
  const spansOf = (account: string) =>
    and(eq(memorySpans.groupId, groupId), eq(memorySpans.accountId, account));

  const ordered = interleaveByTime(rowsOf(entity.accountId, 'from'), rowsOf(accountId, 'to'));
  // The rows trade seqs among themselves, so those of other accounts keep theirs.
  const seqs = ordered.map((r) => r.seq).sort((a, b) => a - b);
  const rows = ordered.map((r, i) => ({ ...r, newSeq: seqs[i] ?? r.seq }));
  const moved = rows.filter((r) => r.newSeq !== r.seq);
  // Through negative numbers, so that no two rows ever hold the same seq.
  for (const r of moved) {
    tx.update(messages).set({ seq: -r.newSeq }).where(eq(messages.pk, r.pk)).run();
  }
  if (moved.length > 0) {
    tx.update(messages)
      .set({ seq: sql`-${messages.seq}` })
      .where(and(eq(messages.groupId, groupId), lt(messages.seq, 0)))
      .run();
    moveDeliveredRanges(tx, entity.id, rows);
  }

  tx.update(messages)
    .set({
      accountId,
      platformMsgId: null,
      msgIdx: null,
      passiveReplyExpiresAt: null,
      passiveReplyRemaining: 0,
    })
    .where(viewOf(entity.accountId))
    .run();
  tx.update(messageMedia)
    .set({ accountId })
    .where(and(eq(messageMedia.groupId, groupId), eq(messageMedia.accountId, entity.accountId)))
    .run();

  const spans = {
    from: tx.select().from(memorySpans).where(spansOf(entity.accountId)).all(),
    to: tx.select().from(memorySpans).where(spansOf(accountId)).all(),
  };
  const stretches = joinSpans(rows, spans, memoryReaderOf(tx, entity.personaId));
  // The extraction skips rows that were old when their span opened. Those that waited in a span
  // until the switch are none of them, so the new spans count as open since the first one was.
  const openedAt = Math.min(now, ...[...spans.from, ...spans.to].map((s) => s.createdAt));
  tx.delete(memorySpans).where(spansOf(entity.accountId)).run();
  tx.delete(memorySpans).where(spansOf(accountId)).run();
  for (const [i, s] of stretches.entries()) {
    const isOpen = i === stretches.length - 1;
    tx.insert(memorySpans)
      .values({
        id: newId('msp'),
        groupId,
        accountId,
        personaId: s.personaId,
        startAfterSeq: s.startAfterSeq,
        endSeq: isOpen ? null : s.lastSeq,
        extractedToSeq: s.extractedToSeq,
        releaseToSeq: isOpen ? s.extractedToSeq : s.lastSeq,
        createdAt: openedAt,
        updatedAt: now,
      })
      .run();
  }
  return rows.at(-1)?.newSeq ?? 0;
}

/** Nobody reads a chat while its persona's memory is off. */
function memoryReaderOf(tx: Tx, personaId: string): string | null {
  const row = tx
    .select({ capabilitiesJson: personas.capabilitiesJson })
    .from(personas)
    .where(eq(personas.id, personaId))
    .get();
  if (!row) throw new Error(`Unknown persona ${personaId}`);
  return parsePersonaCapabilities(row.capabilitiesJson).memoryEnabled ? personaId : null;
}

/** The delivered range of a turn names message seqs, so it follows them. */
function moveDeliveredRanges(
  tx: Tx,
  entityId: string,
  rows: readonly (OrderedRow & { newSeq: number })[],
): void {
  const newSeqOf = new Map(rows.filter((r) => r.side === 'from').map((r) => [r.seq, r.newSeq]));
  const turns = tx
    .select({
      id: turnSnapshots.id,
      from: turnSnapshots.deliveredFromSeq,
      to: turnSnapshots.deliveredToSeq,
    })
    .from(turnSnapshots)
    .where(eq(turnSnapshots.entityId, entityId))
    .all();
  for (const turn of turns) {
    if (turn.from === null || turn.to === null) continue;
    tx.update(turnSnapshots)
      .set({
        deliveredFromSeq: newSeqOf.get(turn.from) ?? turn.from,
        deliveredToSeq: newSeqOf.get(turn.to) ?? turn.to,
      })
      .where(eq(turnSnapshots.id, turn.id))
      .run();
  }
}
