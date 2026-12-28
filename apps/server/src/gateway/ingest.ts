import { encodeMentionToken, MENTION_TOKEN_RE } from '@eku-pi/shared';
import { and, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { InboundMessageEvent, PlatformAdapter } from '../adapters/platform.js';
import type { DatabaseHandle } from '../db/database.js';
import { AccountRepository, EntityRepository, type EntityRow } from '../db/entities.js';
import { IdentityRepository } from '../db/identity.js';
import { newId } from '../db/ids.js';
import {
  type EntityViewKey,
  MessageRepository,
  type MessageRow,
  type NewMessageMedia,
} from '../db/messages.js';
import { groupMappings, users } from '../db/schema.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { RuntimeSettings } from '../settings/runtime-settings.js';
import type { Clock } from '../util/clock.js';
import type { SenderInfo } from './state.js';
import { computeTrigger, outranks, type TriggerFacts, triggerKindSchema } from './trigger.js';

export interface IngestTxResult {
  messageId: string;
  seq: number;
  inserted: boolean;
  entity: EntityRow | undefined;
  /** The persona's aliases validate; otherwise the entity routes nothing. */
  personaValid: boolean;
  /** A new row, or a duplicate whose explicit signal rose while above the cursor. */
  notify: boolean;
  sender: SenderInfo;
  hasPendingMedia: boolean;
  hasPendingCards: boolean;
  needsGroupName: boolean;
}

function validateEvent(event: InboundMessageEvent): void {
  for (const key of ['accountId', 'platformGroupId', 'platformMsgId', 'platformUserId'] as const) {
    if (event[key].length === 0) throw new Error(`Inbound event has an empty ${key}`);
  }
  if (!Number.isSafeInteger(event.timestamp) || event.timestamp <= 0) {
    throw new Error(`Inbound event has an invalid timestamp: ${event.timestamp}`);
  }
  // DMs live in a synthetic group keyed by the peer, the same key entities are created with.
  const dmKey = `dm:${event.platformUserId}`;
  if (event.chatType === 'dm' && event.platformGroupId !== dmKey) {
    throw new Error(`DM event must use platformGroupId ${dmKey}, got ${event.platformGroupId}`);
  }
  if (event.chatType === 'group' && event.platformGroupId.startsWith('dm:')) {
    throw new Error(`Group event uses a DM group id: ${event.platformGroupId}`);
  }
  for (const a of event.attachments) {
    if (a.card !== undefined && a.kind !== 'card') {
      throw new Error(`Inbound ${a.kind} attachment carries card data`);
    }
  }
}

function loadUser(handle: DatabaseHandle, userId: string): typeof users.$inferSelect {
  const row = handle.db.select().from(users).where(eq(users.id, userId)).get();
  if (!row) throw new Error(`User ${userId} is missing`);
  return row;
}

/** Writes what the platform pushed: the message with its people, group, quote and attachments. */
export class InboundStore {
  private readonly messages: MessageRepository;
  private readonly identity: IdentityRepository;
  private readonly entities: EntityRepository;
  private readonly accounts: AccountRepository;
  private readonly nameFetches = new Set<string>();

  constructor(
    private readonly opts: {
      handle: DatabaseHandle;
      settings: AppSettingsService;
      logger: Logger;
      clock: Clock;
      getAdapter: (accountId: string) => PlatformAdapter | undefined;
      /** null when the persona's aliases do not validate. */
      triggerPersonaOf: (entity: EntityRow) => { name: string; aliases: string[] } | null;
    },
  ) {
    this.messages = new MessageRepository(opts.handle);
    this.identity = new IdentityRepository(opts.handle);
    this.entities = new EntityRepository(opts.handle);
    this.accounts = new AccountRepository(opts.handle);
  }

  /** Throws when the event is malformed or could not be stored. */
  store(event: InboundMessageEvent, now: number): IngestTxResult {
    validateEvent(event);
    const settings = this.opts.settings.get();
    return this.opts.handle.db.transaction(() => this.ingestInTransaction(event, settings, now), {
      behavior: 'immediate',
    });
  }

  senderOf(userId: string): SenderInfo {
    return {
      isBot: this.identity.isBotUser(userId),
      isOperator: loadUser(this.opts.handle, userId).isOperator,
    };
  }

  private ingestInTransaction(
    event: InboundMessageEvent,
    settings: RuntimeSettings,
    now: number,
  ): IngestTxResult {
    const { userId } = this.identity.resolveOrCreateUser({
      accountId: event.accountId,
      platformUserId: event.platformUserId,
      unionOpenid: event.unionOpenid,
      platformUsername: event.platformUsername,
      avatarUrl: event.avatarUrl,
      isBotPlatform: event.isBotPlatform,
      now,
    });
    const { groupId } = this.identity.resolveOrCreateGroup({
      accountId: event.accountId,
      platformGroupId: event.platformGroupId,
      now,
    });
    this.identity.ensureMemberProfile({
      groupId,
      userId,
      nickname: event.groupNickname,
      memberRole: event.memberRole,
      now,
    });
    const { normalizedContent, mentionedUserIds } = this.resolveMentions(event, groupId, now);

    const view: EntityViewKey = { groupId, accountId: event.accountId };
    const quoted =
      event.refMsgIdx !== undefined
        ? (this.messages.findInViewByMsgIdx(view, event.refMsgIdx) ??
          this.findQuotedByContent(view, event, mentionedUserIds))
        : undefined;

    const entity = this.entities.findByView(event.accountId, groupId);
    const persona = entity ? this.opts.triggerPersonaOf(entity) : undefined;
    const sender = loadUser(this.opts.handle, userId);
    // The mapping was just written from this event, so the platform flag is already counted.
    const senderIsBot = this.identity.isBotUser(userId);
    const facts: TriggerFacts = {
      chatType: event.chatType,
      isAtBot: event.isAtBot,
      isReplyToBot: quoted?.direction === 'out',
      normalizedContent,
      senderIsBot,
      senderBotAllowAtReply: sender.botAllowAtReply,
    };
    const triggerKind = persona === null ? null : computeTrigger(facts, entity, persona);

    const media = this.mediaRows(event, entity?.enabled === true, settings, now);
    const result = this.messages.insertMessage(
      {
        id: newId('msg'),
        groupId,
        accountId: event.accountId,
        userId,
        platformMsgId: event.platformMsgId,
        msgIdx: event.msgIdx ?? null,
        refMsgIdx: event.refMsgIdx ?? null,
        refMessageId: quoted?.id ?? null,
        refFallbackText: event.refFallbackText ?? null,
        direction: 'in',
        triggerKind,
        isAtBot: event.isAtBot,
        memberEvent: event.memberEvent ?? null,
        rawContent: event.rawContent,
        normalizedContent,
        mentionedUserIdsJson: JSON.stringify(mentionedUserIds),
        ...(event.memberEvent === undefined
          ? {
              passiveReplyExpiresAt: event.timestamp + settings.qq.passiveReplyTtlSec * 1000,
              passiveReplyRemaining:
                event.chatType === 'dm'
                  ? settings.qq.passiveReplyMaxDm
                  : settings.qq.passiveReplyMaxGroup,
            }
          : {}),
        createdAt: event.timestamp,
      },
      media,
    );
    if (event.selfMentionIds.length > 0) {
      this.accounts.addSelfMentionIds(event.accountId, event.selfMentionIds, now);
    }

    if (result.inserted) {
      const mapping = this.opts.handle.db
        .select({ name: groupMappings.platformGroupName })
        .from(groupMappings)
        .where(
          and(
            eq(groupMappings.accountId, event.accountId),
            eq(groupMappings.platformGroupId, event.platformGroupId),
          ),
        )
        .get();
      return {
        messageId: result.id,
        seq: result.seq,
        inserted: true,
        entity,
        personaValid: persona !== null,
        notify: true,
        sender: { isBot: senderIsBot, isOperator: sender.isOperator },
        hasPendingMedia: media.some((m) => m.status === 'pending'),
        hasPendingCards: media.some((m) => m.cardStatus === 'pending'),
        needsGroupName: !mapping?.name,
      };
    }

    // QQ may push one message twice (GROUP_AT_MESSAGE_CREATE and GROUP_MESSAGE_CREATE, in
    // either order), and only one copy may carry the @. Recompute from the stored row plus the
    // new copy's @ flag; the message is routed again only when its kind rises.
    const existing = result.existing;
    const storedKind = triggerKindSchema.nullable().parse(existing.triggerKind);
    const storedSender =
      existing.userId !== null ? loadUser(this.opts.handle, existing.userId) : undefined;
    const storedQuote =
      existing.refMessageId !== null ? this.messages.getById(existing.refMessageId) : undefined;
    const storedIsBot =
      existing.userId !== null
        ? this.identity.isBotUser(existing.userId)
        : (event.isBotPlatform ?? false);
    const dupFacts: TriggerFacts = {
      chatType: event.chatType,
      isAtBot: existing.isAtBot || event.isAtBot,
      isReplyToBot: storedQuote?.direction === 'out',
      normalizedContent: existing.normalizedContent,
      senderIsBot: storedIsBot,
      senderBotAllowAtReply: storedSender?.botAllowAtReply ?? false,
    };
    const next = persona === null ? null : computeTrigger(dupFacts, entity, persona);
    const raised = outranks(next, storedKind);
    if (dupFacts.isAtBot !== existing.isAtBot || raised) {
      this.messages.updateTriggerState(existing.id, {
        isAtBot: dupFacts.isAtBot,
        triggerKind: raised ? next : storedKind,
      });
    }
    const cursor = entity?.lastDeliveredSeq ?? null;
    return {
      messageId: existing.id,
      seq: existing.seq,
      inserted: false,
      entity,
      personaValid: persona !== null,
      notify: raised && next !== null && (cursor === null || existing.seq > cursor),
      sender: { isBot: storedIsBot, isOperator: storedSender?.isOperator ?? false },
      hasPendingMedia: false,
      hasPendingCards: false,
      needsGroupName: false,
    };
  }

  /**
   * Creates users and profiles for mentioned members and rewrites the parser's platform tokens
   * to internal user ids, so the stored text renders current names.
   */
  private resolveMentions(
    event: InboundMessageEvent,
    groupId: string,
    now: number,
  ): { normalizedContent: string; mentionedUserIds: string[] } {
    const userIdByPlatformId = new Map<string, string>();
    for (const m of event.mentions) {
      if (m.scope !== 'single' || m.isSelf || userIdByPlatformId.has(m.platformUserId)) continue;
      const { userId } = this.identity.resolveOrCreateUser({
        accountId: event.accountId,
        platformUserId: m.platformUserId,
        platformUsername: m.username,
        isBotPlatform: m.isBot,
        now,
      });
      this.identity.ensureMemberProfile({
        groupId,
        userId,
        nickname: m.groupNickname,
        memberRole: m.memberRole,
        now,
      });
      userIdByPlatformId.set(m.platformUserId, userId);
    }

    const normalizedContent = event.normalizedContent.replace(
      MENTION_TOKEN_RE,
      (token: string, key: string) => {
        if (key === 'all' || key === 'self') return token;
        const platformUserId = key.startsWith('p:') ? key.slice(2) : null;
        const userId = platformUserId !== null ? userIdByPlatformId.get(platformUserId) : undefined;
        if (userId === undefined) {
          // The parser lists every tagged member; an unmatched token would render as a stranger.
          throw new Error(`Mention token ${JSON.stringify(key)} has no matching mention`);
        }
        return encodeMentionToken(userId);
      },
    );
    return {
      normalizedContent,
      mentionedUserIds: [...new Set(userIdByPlatformId.values())],
    };
  }

  /**
   * QQ often quotes a message under another index than it was pushed with, so its content has to
   * tell which one it is. The index still tells who wrote it, except for a message that is a
   * reply itself; that one is known by what it replies to. Where neither helps, it is by whom the
   * quote mentions, as QQ mentions the author unless the sender takes that out.
   */
  private findQuotedByContent(
    view: EntityViewKey,
    { quotedContent, quotedAuthorMark, isAtBot }: InboundMessageEvent,
    mentionedUserIds: readonly string[],
  ): MessageRow | undefined {
    if (quotedContent === undefined) return undefined;
    const isBy =
      (author: Pick<MessageRow, 'direction' | 'userId'> | undefined) => (row: MessageRow) =>
        row.direction === author?.direction && row.userId === author.userId;
    const found = this.messages.listInViewByContent(view, quotedContent);
    if (quotedAuthorMark !== undefined) {
      return found.find(isBy(this.messages.findAuthorInView(view, quotedAuthorMark)));
    }
    const byMentioned = found.filter((row) =>
      row.direction === 'out'
        ? isAtBot
        : row.userId !== null && mentionedUserIds.includes(row.userId),
    );
    const isAuthorMentioned = mentionedUserIds.length > 0 && quotedContent.quotes === undefined;
    const candidates = byMentioned.length > 0 || isAuthorMentioned ? byMentioned : found;
    return candidates.every(isBy(candidates[0])) ? candidates[0] : undefined;
  }

  /**
   * The rows of the event's attachments. Nobody reads the files of a chat no enabled entity is
   * in, and anyone can write to the bot there, so those are stored as skipped: a pending row
   * would be downloaded at the next start.
   */
  private mediaRows(
    event: InboundMessageEvent,
    connected: boolean,
    settings: RuntimeSettings,
    now: number,
  ): NewMessageMedia[] {
    const downloadKinds: readonly string[] = connected ? settings.media.downloadKinds : [];
    return event.attachments.map((a, ordinal) => {
      const pending = a.downloadUrl !== undefined && downloadKinds.includes(a.kind);
      return {
        ordinal,
        kind: a.kind,
        contentId: null,
        status: pending ? 'pending' : 'skipped',
        label: a.label ?? null,
        asrText: a.asrText ?? null,
        downloadUrl: pending ? (a.downloadUrl ?? null) : null,
        declaredSize: a.declaredSize ?? null,
        width: a.width ?? null,
        height: a.height ?? null,
        error: null,
        updatedAt: now,
        // The card resolver looks the card's video up after the commit.
        cardApp: a.card ? a.card.app : null,
        cardStatus: a.card ? 'pending' : null,
        cardPreviewUrl: a.card?.previewUrl ?? null,
        cardResultJson: null,
      };
    });
  }

  async fetchGroupName(accountId: string, platformGroupId: string): Promise<void> {
    const adapter = this.opts.getAdapter(accountId);
    if (!adapter?.fetchGroupInfo) return;
    const key = `${accountId}\n${platformGroupId}`;
    if (this.nameFetches.has(key)) return;
    this.nameFetches.add(key);
    try {
      const info = await adapter.fetchGroupInfo(platformGroupId);
      if (!info.ok || !info.groupName) {
        this.opts.logger.debug({ accountId, platformGroupId, info }, 'Group info has no name');
        return;
      }
      this.opts.handle.db
        .update(groupMappings)
        .set({ platformGroupName: info.groupName, lastSeenAt: this.opts.clock.now() })
        .where(
          and(
            eq(groupMappings.accountId, accountId),
            eq(groupMappings.platformGroupId, platformGroupId),
          ),
        )
        .run();
    } catch (err) {
      this.opts.logger.debug({ err, accountId, platformGroupId }, 'fetchGroupInfo failed');
    } finally {
      this.nameFetches.delete(key);
    }
  }
}
