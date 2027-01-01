import fsp from 'node:fs/promises';
import path from 'node:path';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import {
  type OwnerMessage,
  renderMentionText,
  type SendApproval,
  type SentFiles,
  type SerializableAttachment,
  type SerializableQuote,
  showsMessage,
  type TranscriptAttachment,
  type TranscriptConversation,
  type TranscriptItem,
  type TranscriptMedia,
  type TranscriptOwnMessage,
  type TranscriptPage,
  type TranscriptStep,
  type TranscriptTurn,
  type TriggerType,
} from '@eku-pi/shared';
import { and, desc, eq, getTableColumns, gte, inArray, lt, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { DatabaseHandle } from '../db/database.js';
import { EntityRepository, type EntityRow } from '../db/entities.js';
import { MessageRepository, viewOf } from '../db/messages.js';
import { entities, mediaItems, messages, ownerFiles, turnSnapshots } from '../db/schema.js';
import type { TurnSnapshotRow } from '../db/turn-snapshots.js';
import type { PendingSend } from '../gateway/send-approvals.js';
import { ownerText } from '../gateway/turn-input.js';
import { judgmentsIn } from '../judgment/reasons.js';
import { filesNamedIn } from '../media/owner-files.js';
import { MediaItemRepository } from '../media/repository.js';
import {
  attachmentKindSchema,
  formatMessageId,
  type MessageViewBuilder,
  parseMessageId,
} from '../messages/message-view.js';
import { ownMessagePreview } from '../messages/preview.js';
import type { LiveSession } from '../pi/session-manager.js';
import {
  branchEntries,
  type DraftStep,
  outputSpeedOf,
  type RunSettings,
  settingsAfter,
  stepsOf,
  type TurnNotes,
  withNotes,
} from './session-steps.js';

/** The `#1a2b3c4d` ids by which the chat texts name their media. */
const MEDIA_REF_RE = /#([0-9a-f]{8})(?![0-9a-f])/g;
/** What the sessions call the bot. */
export const SELF = '我';
/** The last message a turn got, at its start or while it ran. */
export const REACHED_SEQ = sql<number>`max(
  coalesce(${turnSnapshots.deliveredToSeq}, 0),
  coalesce(json_extract(${turnSnapshots.steeredJson}, '$[#-1].toSeq'), 0)
)`;

const steersSchema = z.array(z.object({ toSeq: z.number(), turnNote: z.string() }));

export interface TranscriptDeps {
  handle: DatabaseHandle;
  sessionsDir: string;
  isRunning: (entityId: string) => boolean;
  live: (entityId: string) => LiveSession;
  /** What the owner wrote that no turn has finished with. */
  ownerMessages: (entityId: string) => readonly OwnerMessage[];
  pendingSend: (entityId: string) => PendingSend | null;
  viewBuilder: MessageViewBuilder;
  timeZone: () => string;
  /** Whether the owner wants to see why messages were answered or left. */
  showReasons: () => boolean;
}

export interface TranscriptQuery {
  /** Items older than this one; without a cursor the newest page. */
  before?: string;
  after?: string;
  limit: number;
}

interface Session {
  /** The session file's name, which starts with the time the session was created. */
  id: string;
  hasFile: boolean;
  /** The path as its turns recorded it; undefined before the first one finished. */
  recordedAs: string | undefined;
}

// The entries repeat what the session file holds, so they are read only where it lacks them.
const { turnEntriesJson: _turnEntriesJson, ...snapshotColumns } = getTableColumns(turnSnapshots);
type Snapshot = Omit<TurnSnapshotRow, 'turnEntriesJson'>;

interface DraftItem {
  sessionId: string;
  index: number;
  at: number;
  snapshot: Snapshot | null;
  outputSpeed: number | null;
  steps: DraftStep[];
}

/** Reads the chats' pi sessions for the 对话记录 page. */
export class TranscriptReader {
  private readonly entityRepo: EntityRepository;
  private readonly mediaRepo: MediaItemRepository;
  private readonly messageRepo: MessageRepository;

  constructor(private readonly deps: TranscriptDeps) {
    this.entityRepo = new EntityRepository(deps.handle);
    this.messageRepo = new MessageRepository(deps.handle);
    this.mediaRepo = new MediaItemRepository(deps.handle);
  }

  async conversations(): Promise<TranscriptConversation[]> {
    const rows = this.deps.handle.db.select().from(entities).all();
    return Promise.all(
      rows.map(async (entity) => {
        const last = this.lastTurnOf(entity.id);
        const running = this.deps.isRunning(entity.id);
        const active = entity.activePiSessionPath && path.basename(entity.activePiSessionPath);
        const size = active ? await this.sizeOf(entity.id, active) : 0;
        const pending = this.deps.ownerMessages(entity.id);
        const asked = this.deps.pendingSend(entity.id);
        return {
          entityId: entity.id,
          running,
          waiting: pending.some((m) => m.status !== 'failed'),
          approving: asked !== null,
          lastTurnAt: last?.createdAt ?? null,
          preview: this.previewOf(entity),
          revision: [
            running ? 'running' : 'idle',
            active ?? '',
            size,
            last?.id ?? '',
            ...pending.map((m) => `${m.id}-${m.status}`),
            asked?.id ?? '',
          ].join(':'),
        };
      }),
    );
  }

  /** Changes whenever the items of the chat's newest page do. */
  async versionOf(entityId: string, { session }: LiveSession): Promise<string> {
    const turn = this.lastTurnOf(entityId)?.id ?? '';
    if (session) {
      const { id, entries, notes } = session;
      return [id, entries[entries.length - 1]?.id, notes?.steers.length ?? '', turn].join(':');
    }
    const active = this.entityRepo.get(entityId)?.activePiSessionPath;
    const file = active ? path.basename(active) : '';
    return [file, file && (await this.sizeOf(entityId, file)), turn].join(':');
  }

  private lastTurnOf(entityId: string): { id: string; createdAt: number } | undefined {
    return this.deps.handle.db
      .select({ id: turnSnapshots.id, createdAt: turnSnapshots.createdAt })
      .from(turnSnapshots)
      .where(eq(turnSnapshots.entityId, entityId))
      .orderBy(desc(turnSnapshots.createdAt))
      .limit(1)
      .get();
  }

  /** The entity a recorded turn belongs to; undefined when either is gone. */
  entityOfTurn(turnId: string): string | undefined {
    const row = this.deps.handle.db
      .select({ entityId: turnSnapshots.entityId })
      .from(turnSnapshots)
      .where(eq(turnSnapshots.id, turnId))
      .get();
    return row?.entityId ?? undefined;
  }

  /** undefined for an unknown entity, or a cursor that names no item. */
  async page(
    entityId: string,
    query: TranscriptQuery,
    live: LiveSession = this.deps.live(entityId),
  ): Promise<TranscriptPage | undefined> {
    const entity = this.entityRepo.get(entityId);
    if (!entity) return undefined;
    const chat: Chat = { entity, session: live.session };
    const { limit } = query;
    if (query.after !== undefined) {
      const found = await this.around(chat, query.after);
      if (!found) return undefined;
      const newer = await this.collect(chat, found, 'newer', limit);
      return this.toPage(entity, newer.items, { older: true, newer: newer.more });
    }
    if (query.before !== undefined) {
      const found = await this.around(chat, query.before);
      if (!found) return undefined;
      const older = await this.collect(chat, found, 'older', limit);
      return this.toPage(entity, older.items, { older: older.more, newer: true });
    }
    const sessions = await this.sessionsOf(chat);
    const older = await this.collect(
      chat,
      { sessions, position: sessions.length, items: [], index: 0 },
      'older',
      limit,
    );
    return this.toPage(entity, older.items, { older: older.more, newer: false });
  }

  /** The page around one turn; undefined when the turn's entity or its place is gone. */
  async pageAround(turnId: string, limit: number): Promise<TranscriptPage | undefined> {
    const entityId = this.entityOfTurn(turnId);
    const entity = entityId === undefined ? undefined : this.entityRepo.get(entityId);
    if (!entity) return undefined;
    const chat: Chat = { entity, session: this.deps.live(entity.id).session };
    const sessions = await this.sessionsOf(chat);
    const snapshot = this.deps.handle.db
      .select({ sessionFile: turnSnapshots.sessionFile })
      .from(turnSnapshots)
      .where(eq(turnSnapshots.id, turnId))
      .get();
    const sessionId = snapshot?.sessionFile && path.basename(snapshot.sessionFile);
    const position = sessions.findIndex((s) => s.id === sessionId);
    const items = await this.itemsOf(chat, sessions, position);
    const index = items.findIndex((i) => i.snapshot?.id === turnId);
    const target = items[index];
    if (!target) return undefined;
    const place = { sessions, position, items, index };
    const half = Math.floor(limit / 2);
    const newer = await this.collect(chat, place, 'newer', half);
    const older = await this.collect(chat, place, 'older', half);
    return this.toPage(entity, [...older.items, target, ...newer.items], {
      older: older.more,
      newer: newer.more,
    });
  }

  /** The recorded turn that shows the message with this seq; null when none does. */
  async turnShowing(entityId: string, seq: number): Promise<string | null> {
    const entity = this.entityRepo.get(entityId);
    if (!entity) return null;
    const chat: Chat = { entity, session: this.deps.live(entity.id).session };
    const sessions = await this.sessionsOf(chat);
    const messageId = formatMessageId(seq);
    for (const { id, sessionFile } of this.turnsAt(entity, seq)) {
      const sessionId = sessionFile && path.basename(sessionFile);
      const position = sessions.findIndex((s) => s.id === sessionId);
      const items = await this.itemsOf(chat, sessions, position);
      const steps = items.find((i) => i.snapshot?.id === id)?.steps ?? [];
      if (this.resolved(entity, steps).some((s) => showsMessage(s, messageId))) return id;
    }
    return null;
  }

  /** The turn that sent the message, and the first one the chat had reached it in. */
  private turnsAt(entity: EntityRow, seq: number): Array<Pick<Snapshot, 'id' | 'sessionFile'>> {
    const view = viewOf(entity);
    const sentIn = this.messageRepo.findInViewBySeq(view, seq)?.turnId ?? null;
    const columns = { id: turnSnapshots.id, sessionFile: turnSnapshots.sessionFile };
    const { db } = this.deps.handle;
    return [
      sentIn === null
        ? undefined
        : db.select(columns).from(turnSnapshots).where(eq(turnSnapshots.id, sentIn)).get(),
      db
        .select(columns)
        .from(turnSnapshots)
        .where(and(eq(turnSnapshots.entityId, entity.id), gte(REACHED_SEQ, seq)))
        .orderBy(turnSnapshots.createdAt)
        .limit(1)
        .get(),
    ].filter((turn) => turn !== undefined);
  }

  /** The steps of the answer the model is writing; empty when it writes none. */
  writing(entityId: string, { session }: LiveSession): TranscriptStep[] {
    const entity = this.entityRepo.get(entityId);
    if (!entity || !session?.writing) return [];
    const { writing, entries } = session;
    const steps = stepsOf([
      {
        type: 'message',
        id: 'writing',
        parentId: entries[entries.length - 1]?.id ?? null,
        timestamp: new Date(writing.timestamp).toISOString(),
        message: writing,
      },
    ]);
    return this.resolved(entity, steps);
  }

  private async around(chat: Chat, cursor: string): Promise<Place | undefined> {
    const split = cursor.lastIndexOf('~');
    const sessions = await this.sessionsOf(chat);
    const position = sessions.findIndex((s) => s.id === cursor.slice(0, split));
    const items = await this.itemsOf(chat, sessions, position);
    const index = Number(cursor.slice(split + 1));
    return items[index] ? { sessions, position, items, index } : undefined;
  }

  /** Up to `limit` items on one side of a place, across sessions, oldest first. */
  private async collect(
    chat: Chat,
    place: Place,
    side: 'older' | 'newer',
    limit: number,
  ): Promise<{ items: DraftItem[]; more: boolean }> {
    const older = side === 'older';
    let found = older ? place.items.slice(0, place.index) : place.items.slice(place.index + 1);
    let position = place.position;
    // One item more than the page tells whether anything follows.
    while (found.length <= limit) {
      position += older ? -1 : 1;
      if (!place.sessions[position]) break;
      const items = await this.itemsOf(chat, place.sessions, position);
      found = older ? [...items, ...found] : [...found, ...items];
    }
    return {
      items: older ? found.slice(Math.max(0, found.length - limit)) : found.slice(0, limit),
      more: found.length > limit,
    };
  }

  /**
   * Oldest first. pi writes a session's file once the model has answered; before that it is known
   * only from what is loaded, or from its turns.
   */
  private async sessionsOf(chat: Chat): Promise<Session[]> {
    const entityId = chat.entity.id;
    const loaded = chat.session && chat.session.entries.length > 0 ? [chat.session.id] : [];
    let files: string[] = [];
    try {
      files = await fsp.readdir(path.join(this.deps.sessionsDir, entityId));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const onDisk = new Set(files.filter((f) => f.endsWith('.jsonl')));
    const recorded = new Map(
      this.deps.handle.db
        .selectDistinct({ sessionFile: turnSnapshots.sessionFile })
        .from(turnSnapshots)
        .where(eq(turnSnapshots.entityId, entityId))
        .all()
        .flatMap((r) =>
          r.sessionFile === null ? [] : [[path.basename(r.sessionFile), r.sessionFile]],
        ),
    );
    return [...new Set([...onDisk, ...recorded.keys(), ...loaded])]
      .sort()
      .map((id) => ({ id, hasFile: onDisk.has(id), recordedAs: recorded.get(id) }));
  }

  private async sizeOf(entityId: string, sessionId: string): Promise<number> {
    try {
      return (await fsp.stat(path.join(this.deps.sessionsDir, entityId, sessionId))).size;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      return 0;
    }
  }

  private async entriesOf(chat: Chat, session: Session): Promise<readonly SessionEntry[]> {
    if (chat.session?.id === session.id) return chat.session.entries;
    if (!session.hasFile) return [];
    const file = path.join(this.deps.sessionsDir, chat.entity.id, session.id);
    return branchEntries(await fsp.readFile(file, 'utf8'));
  }

  /** The items of the session at `position`; empty when there is none. */
  private async itemsOf(
    chat: Chat,
    sessions: readonly Session[],
    position: number,
  ): Promise<DraftItem[]> {
    const entityId = chat.entity.id;
    const session = sessions[position];
    if (!session) return [];
    const { recordedAs } = session;
    const snapshots: Snapshot[] =
      recordedAs === undefined
        ? []
        : this.deps.handle.db
            .select(snapshotColumns)
            .from(turnSnapshots)
            .where(
              and(eq(turnSnapshots.entityId, entityId), eq(turnSnapshots.sessionFile, recordedAs)),
            )
            .orderBy(turnSnapshots.createdAt)
            .all();
    const before = sessions[position - 1];
    const settings = before ? settingsAfter(await this.entriesOf(chat, before)) : {};
    const entries = await this.entriesOf(chat, session);

    const drafts: Array<Omit<DraftItem, 'index'>> = [];
    const add = (
      part: readonly SessionEntry[],
      snapshot: Snapshot | null,
      startedWith: RunSettings,
      notes: TurnNotes | null = snapshot && {
        turnNote: snapshot.turnNote,
        steers: steersSchema.parse(JSON.parse(snapshot.steeredJson)),
      },
    ) => {
      const first = part[0];
      if (!first && !snapshot) return;
      const steps = stepsOf(part, startedWith);
      if (steps.length === 0 && !snapshot) return;
      drafts.push({
        sessionId: session.id,
        at: first ? Date.parse(first.timestamp) : (snapshot?.createdAt ?? 0),
        snapshot,
        outputSpeed: outputSpeedOf(part),
        steps: notes ? withNotes(steps, notes) : steps,
      });
    };

    const byFirstEntry = new Map(snapshots.map((s) => [s.fromEntryId, s]));
    const placed = new Set<string>();
    let open: { entries: SessionEntry[]; snapshot: Snapshot | null } = {
      entries: [],
      snapshot: null,
    };
    for (const entry of entries) {
      const snapshot = byFirstEntry.get(entry.id);
      if (snapshot) {
        add(open.entries, open.snapshot, settings);
        open = { entries: [], snapshot };
        placed.add(snapshot.id);
      }
      open.entries.push(entry);
      if (open.snapshot?.toEntryId === entry.id) {
        add(open.entries, open.snapshot, settings);
        open = { entries: [], snapshot: null };
      }
    }
    const running = chat.session?.id === session.id ? chat.session.notes : null;
    if (open.snapshot === null && running) add(open.entries, null, settings, running);
    else add(open.entries, open.snapshot, settings);

    // Turns whose entries the file does not have still carry their own copy.
    const missing = snapshots.filter((s) => !placed.has(s.id));
    for (const snapshot of missing) add(this.ownEntriesOf(snapshot.id), snapshot, {});
    if (missing.length > 0) drafts.sort((a, b) => a.at - b.at);
    return drafts.map((draft, index) => ({ ...draft, index }));
  }

  private ownEntriesOf(turnId: string): SessionEntry[] {
    const row = this.deps.handle.db
      .select({ json: turnSnapshots.turnEntriesJson })
      .from(turnSnapshots)
      .where(eq(turnSnapshots.id, turnId))
      .get();
    // Written by the session manager from the session's own entries.
    return JSON.parse(row?.json ?? '[]') as SessionEntry[];
  }

  private toPage(
    entity: EntityRow,
    drafts: readonly DraftItem[],
    more: { older: boolean; newer: boolean },
  ): TranscriptPage {
    const items = drafts.map(
      (d): TranscriptItem => ({
        key: `${d.sessionId}~${d.index}`,
        sessionStart: d.index === 0,
        at: d.at,
        turn: d.snapshot === null ? null : turnOf(d.snapshot, d.outputSpeed),
        steps: this.resolved(entity, d.steps),
      }),
    );
    return {
      entityId: entity.id,
      items,
      media: this.mediaIn(items.flatMap((i) => i.steps)),
      judgments: this.judgmentsIn(entity, inputsOf(items)),
      olderCursor: more.older ? (items[0]?.key ?? null) : null,
      ownerMessages: more.newer ? [] : this.unshownOwnerMessages(entity.id, items),
      approval: more.newer ? null : this.approvalOf(entity),
      newerCursor: more.newer ? (items[items.length - 1]?.key ?? null) : null,
    };
  }

  /** Puts her messages where the steps name them; one that is gone leaves no step. */
  private resolved(entity: EntityRow, steps: readonly DraftStep[]): TranscriptStep[] {
    const own = this.ownMessages(
      entity,
      new Map(steps.flatMap((s) => (s.kind === 'chat' ? [[s.messageId, s.replyTo]] : []))),
    );
    return steps.flatMap((step): TranscriptStep[] => {
      if (step.kind === 'input') {
        const files = this.filesOf(entity.id, step);
        return [files ? { ...step, files } : step];
      }
      if (step.kind !== 'chat') return [step];
      const { messageId, replyTo: _, ...rest } = step;
      const message = own.get(messageId);
      return message ? [{ ...rest, at: message.at, message }] : [];
    });
  }

  /** The running turn's session holds the owner's messages before the inbox lets go of them. */
  unshownOwnerMessages(entityId: string, items: readonly TranscriptItem[]): OwnerMessage[] {
    return this.deps
      .ownerMessages(entityId)
      .filter(
        (m) =>
          m.status !== 'running' ||
          !items.some((item) =>
            item.steps.some(
              (s) => s.kind === 'input' && s.at >= m.at && s.text.includes(ownerText([m])),
            ),
          ),
      )
      .map((m) => {
        const files = this.filesOf(entityId, m);
        return files ? { ...m, files } : m;
      });
  }

  /** What the library kept of the files a text of the owner's names, as they were at that time. */
  private filesOf(entityId: string, sent: { text: string; at: number }): SentFiles | undefined {
    const files: SentFiles = {};
    for (const named of filesNamedIn(sent.text)) {
      const kept = this.deps.handle.db
        .select({ contentId: ownerFiles.contentId })
        .from(ownerFiles)
        .where(
          and(
            eq(ownerFiles.entityId, entityId),
            eq(ownerFiles.path, named),
            lte(ownerFiles.sentAt, sent.at),
          ),
        )
        .orderBy(desc(ownerFiles.sentAt))
        .limit(1)
        .get();
      if (kept?.contentId) {
        files[named] = this.keptFile(kept.contentId, path.posix.basename(named));
      }
    }
    return Object.keys(files).length > 0 ? files : undefined;
  }

  private keptFile(contentId: string, name: string): TranscriptAttachment {
    const item = this.mediaRepo.listWithFiles([contentId]).get(contentId);
    if (item && isVisualKind(item.mediaKind)) {
      return attachmentOf(this.deps.viewBuilder.storedVisual(contentId));
    }
    return {
      kind: 'file',
      contentId,
      available: item?.hasFile === true,
      text: name,
      url: null,
    };
  }

  /** The message that waits for the owner's word. */
  approvalOf(entity: EntityRow): SendApproval | null {
    const send = this.deps.pendingSend(entity.id);
    if (!send) return null;
    const { text, quotes, attachment } = send.draft;
    const quoted = quotes === null ? null : this.messageRepo.getById(quotes);
    // Her message as its row will be, for what it will show of the quoted one.
    const [built] = quoted
      ? this.deps.viewBuilder.build({ view: viewOf(entity), selfDisplayName: SELF }, [
          { ...quoted, id: send.id, direction: 'out', refMessageId: quotes, inferredToJson: null },
        ])
      : [];
    return {
      id: send.id,
      text,
      quote: built?.quote
        ? quoteView(built.quote, quoted ? formatMessageId(quoted.seq) : null)
        : null,
      attachments: attachment ? [this.draftAttachment(attachment)] : [],
    };
  }

  private draftAttachment(
    attachment: NonNullable<PendingSend['draft']['attachment']>,
  ): TranscriptAttachment {
    const { contentId } = attachment;
    const kind = attachmentKindSchema.parse(attachment.kind);
    return contentId !== null && isVisualKind(kind)
      ? attachmentOf(this.deps.viewBuilder.storedVisual(contentId))
      : { ...attachment, kind, available: contentId !== null };
  }

  /**
   * Her messages by their row, each with the message id it was sent to quote. That id is the one
   * the texts of the turn use, also where merged chats have numbered their messages anew.
   */
  private ownMessages(
    entity: EntityRow,
    sent: ReadonlyMap<string, string | null>,
  ): Map<string, TranscriptOwnMessage> {
    if (sent.size === 0) return new Map();
    const view = viewOf(entity);
    const rows = this.deps.handle.db
      .select()
      .from(messages)
      .where(
        and(
          inArray(messages.id, [...sent.keys()]),
          eq(messages.groupId, view.groupId),
          eq(messages.accountId, view.accountId),
        ),
      )
      .all();
    const built = this.deps.viewBuilder.build({ view, selfDisplayName: SELF }, rows);
    return new Map(
      rows.flatMap((row, i): Array<[string, TranscriptOwnMessage]> => {
        const message = built[i];
        if (!message) return [];
        const { quote } = message;
        const quoted = parseMessageId(sent.get(row.id)?.trim() ?? '');
        return [
          [
            row.id,
            {
              seq: row.seq,
              at: row.createdAt,
              text: row.rawContent,
              quote: quote
                ? quoteView(quote, quoted === null ? null : formatMessageId(quoted))
                : null,
              attachments: message.attachments.map(attachmentOf),
              recalled: message.recalled === true,
            },
          ],
        ];
      }),
    );
  }

  /** Why she answered the messages the chat texts show, or left them; empty while that is off. */
  judgmentsIn(
    { groupId, accountId }: EntityRow,
    texts: readonly string[],
  ): TranscriptPage['judgments'] {
    if (!this.deps.showReasons()) return {};
    return judgmentsIn(this.deps.handle, { groupId, accountId }, texts, this.deps.timeZone());
  }

  private mediaIn(steps: readonly TranscriptStep[]): Record<string, TranscriptMedia> {
    return this.mediaOf(
      steps.flatMap((step) => {
        if (step.kind === 'input') return [step.text];
        return step.kind === 'tool' && step.result ? [step.result.text] : [];
      }),
    );
  }

  /** The media the texts name. */
  mediaOf(texts: readonly string[]): Record<string, TranscriptMedia> {
    const refs = new Set<string>();
    for (const text of texts) {
      for (const match of text.matchAll(MEDIA_REF_RE)) if (match[1]) refs.add(match[1]);
    }
    const found = new Map<string, { contentId: string; kind: string }>();
    for (const ref of refs) {
      const [row, second] = this.deps.handle.db
        .select({ contentId: mediaItems.contentId, kind: mediaItems.mediaKind })
        .from(mediaItems)
        // 'g' sorts behind every hex digit, so this is the primary key's prefix range.
        .where(and(gte(mediaItems.contentId, ref), lt(mediaItems.contentId, `${ref}g`)))
        .limit(2)
        .all();
      if (row && !second) found.set(ref, row);
    }
    if (found.size === 0) return {};
    const files = this.mediaRepo.listWithFiles([...found.values()].map((m) => m.contentId));
    return Object.fromEntries(
      [...found].map(([ref, m]) => [
        ref,
        { ...m, available: files.get(m.contentId)?.hasFile === true },
      ]),
    );
  }

  private previewOf(entity: EntityRow): string | null {
    const view = viewOf(entity);
    const row = this.deps.handle.db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.groupId, view.groupId),
          eq(messages.accountId, view.accountId),
          eq(messages.direction, 'out'),
        ),
      )
      .orderBy(desc(messages.seq))
      .limit(1)
      .get();
    return row ? ownMessagePreview(this.deps.viewBuilder, row) : null;
  }
}

/** A chat, with its session as pi has it loaded. */
interface Chat {
  entity: EntityRow;
  session: LiveSession['session'];
}

interface Place {
  sessions: readonly Session[];
  position: number;
  items: readonly DraftItem[];
  index: number;
}

/** The chat texts that the model got as user messages. */
export function inputsOf(items: readonly TranscriptItem[]): string[] {
  return items.flatMap((i) => i.steps.flatMap((s) => (s.kind === 'input' ? [s.text] : [])));
}

function turnOf(row: Snapshot, outputSpeed: number | null): TranscriptTurn {
  return {
    id: row.id,
    // Written by the gateway.
    triggerType: row.triggerType as TriggerType,
    outcome: row.outcome,
    uncalledSendAnomaly: row.uncalledSendAnomaly,
    error: row.error,
    inputTokens: row.inputTokens,
    cachedInputTokens: row.cachedInputTokens,
    outputTokens: row.outputTokens,
    outputTokensPerSecond: outputSpeed,
    estimatedCostUsd: row.estimatedCostUsd,
    durationMs: row.durationMs,
  };
}

function quoteView(
  quote: SerializableQuote,
  messageId: string | null,
): NonNullable<TranscriptOwnMessage['quote']> {
  return {
    messageId,
    authorName: quote.isSelf ? SELF : quote.authorName,
    text: renderMentionText(quote.text, quote.mentions, SELF),
  };
}

const isVisualKind = (kind: string) => kind === 'image' || kind === 'gif' || kind === 'video';

function attachmentOf(att: SerializableAttachment): TranscriptAttachment {
  // A picture or video is told by what it shows: nobody in the chat sees its file name.
  const label = isVisualKind(att.kind) ? undefined : att.label;
  return {
    kind: att.kind,
    contentId: att.contentId ?? null,
    available: att.contentId !== undefined && att.fileGone !== true,
    text: att.bilibili?.title ?? label ?? att.description ?? att.asrText ?? null,
    url: att.bilibili?.url ?? null,
  };
}
