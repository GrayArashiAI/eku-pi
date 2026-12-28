import {
  encodeMentionToken,
  type MemberRole,
  type ModelGroupOptions,
  type PersonaCapabilities,
  type PersonaJudgmentConfig,
  type TriggerKind,
  type TriggerType,
} from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { EntityRepository, type EntityRow } from '../db/entities.js';
import { IdentityRepository } from '../db/identity.js';
import { newId } from '../db/ids.js';
import {
  type EntityViewKey,
  MessageRepository,
  type MessageRow,
  type NewMessageMedia,
} from '../db/messages.js';
import {
  accounts,
  entities,
  groups,
  modelGroups,
  personas,
  stickerPacks,
  stickers,
  users,
} from '../db/schema.js';
import { MediaItemRepository } from '../media/repository.js';

export interface JudgmentFixtureOptions {
  personaName?: string;
  aliases?: string[];
  judgmentRules?: string;
  /** Stored as the persona's judgment config; `tuning` holds it for an engine, constants included. */
  config?: Partial<PersonaJudgmentConfig>;
  capabilities?: Partial<PersonaCapabilities>;
  modelOptions?: Partial<ModelGroupOptions>;
  chatType?: 'group' | 'dm';
  atOnly?: boolean;
  now?: number;
  /** A database file instead of an in-memory database, for tools that open the file again. */
  dbPath?: string;
}

export interface MemberOptions {
  nickname: string;
  operator?: boolean;
  salutation?: string;
  role?: MemberRole;
  bot?: boolean;
  multiplier?: number;
}

export interface MessageMediaSpec {
  kind: NewMessageMedia['kind'];
  status?: string;
  contentId?: string | null;
  label?: string | null;
}

export interface SayOptions {
  at: number;
  /** Stored as normalized_content; mention tokens come from `mention()`. */
  text?: string;
  /** users.id of the mentioned members, in token order. */
  mentions?: readonly string[];
  /** Quoted message id. */
  quote?: string;
  signal?: TriggerKind | null;
  media?: readonly MessageMediaSpec[];
  /** Outbound rows only. */
  replyMode?: TriggerType | null;
  /** Outbound rows only: the turn that sent it. */
  turnId?: string | null;
}

/** A database (in memory by default) with one account, group, persona, model group and entity. */
export class JudgmentFixture {
  readonly view: EntityViewKey;
  readonly entityId: string;
  readonly personaId: string;
  readonly identity: IdentityRepository;
  readonly messages: MessageRepository;
  private readonly entities: EntityRepository;
  private platformUsers = 0;

  private constructor(
    readonly handle: DatabaseHandle,
    view: EntityViewKey,
    entityId: string,
    personaId: string,
    readonly tuning: Partial<PersonaJudgmentConfig>,
  ) {
    this.view = view;
    this.entityId = entityId;
    this.personaId = personaId;
    this.identity = new IdentityRepository(handle);
    this.messages = new MessageRepository(handle);
    this.entities = new EntityRepository(handle);
  }

  static create(opts: JudgmentFixtureOptions = {}): JudgmentFixture {
    const now = opts.now ?? Date.parse('2026-12-19T00:00:00Z');
    const handle = openDatabase(opts.dbPath ?? ':memory:');
    const identity = new IdentityRepository(handle);
    const accountId = newId('acc');
    handle.db
      .insert(accounts)
      .values({
        id: accountId,
        platform: 'mock',
        name: 'bot',
        credentialsEnc: 'x',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    const chatType = opts.chatType ?? 'group';
    const { groupId } = identity.resolveOrCreateGroup({
      accountId,
      platformGroupId: chatType === 'dm' ? 'dm:u1' : 'g1',
      now,
    });
    const personaId = newId('per');
    handle.db
      .insert(personas)
      .values({
        id: personaId,
        name: opts.personaName ?? '艾可',
        aliasesJson: JSON.stringify(opts.aliases ?? []),
        judgmentRules: opts.judgmentRules ?? '',
        judgmentConfigJson: JSON.stringify(opts.config ?? {}),
        capabilitiesJson: JSON.stringify(opts.capabilities ?? {}),
        createdAt: now,
        updatedAt: now,
      })
      .run();
    const modelGroupId = newId('mg');
    handle.db
      .insert(modelGroups)
      .values({
        id: modelGroupId,
        name: 'mg',
        optionsJson: JSON.stringify(opts.modelOptions ?? {}),
        createdAt: now,
        updatedAt: now,
      })
      .run();
    const entityId = newId('ent');
    handle.db
      .insert(entities)
      .values({
        id: entityId,
        accountId,
        groupId,
        personaId,
        modelGroupId,
        chatType,
        isAtOnlyGroup: opts.atOnly ?? false,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return new JudgmentFixture(
      handle,
      { groupId, accountId },
      entityId,
      personaId,
      opts.config ?? {},
    );
  }

  /** A member of the group; short ids are handed out in call order (u1, u2, …). */
  member(o: MemberOptions): string {
    this.platformUsers += 1;
    const { userId } = this.identity.resolveOrCreateUser({
      accountId: this.view.accountId,
      platformUserId: `p${this.platformUsers}`,
      isBotPlatform: o.bot ?? false,
      now: 0,
    });
    this.identity.ensureMemberProfile({
      groupId: this.view.groupId,
      userId,
      nickname: o.nickname,
      memberRole: o.role ?? 'member',
      now: 0,
    });
    this.handle.db
      .update(users)
      .set({
        isOperator: o.operator ?? false,
        salutation: o.salutation ?? null,
        decisionOddsMultiplier: o.multiplier ?? 1,
      })
      .where(eq(users.id, userId))
      .run();
    return userId;
  }

  /** Members who never speak, so the next member gets a later short id. */
  fillers(count: number): void {
    for (let i = 0; i < count; i += 1) this.member({ nickname: `路人${this.platformUsers + 1}` });
  }

  /** The next message gets seq `seq + 1`. */
  setLastSeq(seq: number): void {
    this.handle.db
      .update(groups)
      .set({ lastMessageSeq: seq })
      .where(eq(groups.id, this.view.groupId))
      .run();
  }

  /** An inbound row from `userId`, or one of the persona's with 'self'. */
  say(userId: string | 'self', o: SayOptions): MessageRow {
    const id = newId('msg');
    const self = userId === 'self';
    this.messages.insertMessage(
      {
        id,
        groupId: this.view.groupId,
        accountId: this.view.accountId,
        userId: self ? null : userId,
        direction: self ? 'out' : 'in',
        triggerKind: o.signal ?? null,
        isAtBot: o.signal === 'at',
        rawContent: self ? (o.text ?? '') : '',
        normalizedContent: o.text ?? '',
        mentionedUserIdsJson: JSON.stringify(o.mentions ?? []),
        refMessageId: o.quote ?? null,
        replyMode: self ? (o.replyMode ?? 'addressed') : null,
        turnId: self ? (o.turnId ?? null) : null,
        createdAt: o.at,
      },
      (o.media ?? []).map((m, ordinal) => ({
        ordinal,
        kind: m.kind,
        status: m.status ?? 'ok',
        contentId: m.contentId ?? null,
        label: m.label ?? null,
        updatedAt: o.at,
      })),
    );
    return this.row(id);
  }

  /**
   * Another group, seen by a second account, with `members` (u1, u2, … in order) taking turns
   * at `messages` rows; the fixture's group can be merged into it.
   */
  otherGroup(o: { members: readonly string[]; messages: number; at: number }): string {
    const accountId = newId('acc');
    this.handle.db
      .insert(accounts)
      .values({
        id: accountId,
        platform: 'mock',
        name: 'bot2',
        credentialsEnc: 'x',
        createdAt: o.at,
        updatedAt: o.at,
      })
      .run();
    const { groupId } = this.identity.resolveOrCreateGroup({
      accountId,
      platformGroupId: 'g2',
      now: o.at,
    });
    const userIds = o.members.map((nickname) => {
      this.platformUsers += 1;
      const { userId } = this.identity.resolveOrCreateUser({
        accountId,
        platformUserId: `p${this.platformUsers}`,
        isBotPlatform: false,
        now: 0,
      });
      this.identity.ensureMemberProfile({
        groupId,
        userId,
        nickname,
        memberRole: 'member',
        now: 0,
      });
      return userId;
    });
    for (let i = 0; i < o.messages; i += 1) {
      this.messages.insertMessage(
        {
          id: newId('msg'),
          groupId,
          accountId,
          userId: userIds[i % userIds.length] ?? null,
          direction: 'in',
          normalizedContent: `别处${i + 1}`,
          createdAt: o.at + i,
        },
        [],
      );
    }
    return groupId;
  }

  /** A downloaded picture stored under `contentId`, not analysed or described yet. */
  storedPicture(contentId: string): void {
    new MediaItemRepository(this.handle).upsertMediaItem({
      contentId,
      hashType: 'md5',
      mediaKind: 'image',
      mimeType: 'image/png',
      relativePath: `objects/${contentId.slice(0, 2)}/${contentId}.png`,
      byteSize: 100,
      now: 0,
    });
  }

  /**
   * A sticker in a pack of its own, its picture stored under `contentId`; received pictures with
   * the same content id render as the sticker.
   */
  sticker(contentId: string, description: string): void {
    this.storedPicture(contentId);
    const packId = newId('pack');
    this.handle.db
      .insert(stickerPacks)
      .values({ id: packId, name: packId, createdAt: 0, updatedAt: 0 })
      .run();
    this.handle.db
      .insert(stickers)
      .values({
        id: newId('stk'),
        packId,
        contentId,
        shortCode: 's1',
        description,
        createdAt: 0,
        updatedAt: 0,
      })
      .run();
  }

  row(id: string): MessageRow {
    const row = this.messages.getById(id);
    if (!row) throw new Error(`No message ${id}`);
    return row;
  }

  entity(): EntityRow {
    const row = this.entities.get(this.entityId);
    if (!row) throw new Error('The fixture entity is gone');
    return row;
  }

  close(): void {
    this.handle.close();
  }
}

/** Shanghai wall-clock time on 2026-12-19 as epoch ms. */
export function shanghai(hhmm: string, seconds = 0): number {
  return Date.parse(`2026-12-19T${hhmm}:00+08:00`) + seconds * 1000;
}

export const GOLDEN_PERSONA = {
  personaName: '艾可',
  aliases: ['小艾', 'Eku'],
  judgmentRules: '“艾可”也是一款手游里的角色名，大家聊那个游戏时提到它不算叫我。',
  config: { inputTruncateChars: 98 },
} satisfies JudgmentFixtureOptions;

/** The moment the golden request is built. */
export const GOLDEN_NOW = shanghai('21:04', 40);

export interface GoldenChat {
  members: { acheng: string; xiaoming: string; aguang: string; butler: string };
  /** Row ids by seq, m4512 … m4521. */
  ids: Map<number, string>;
}

const GOLDEN_IMAGE_ID = 'f00dfeedf00dfeedf00dfeedf00dfeed';

/**
 * The example chat of the judgment input format: members u1 阿澄 (operator, owner), u3 小明,
 * u7 阿光 and u9 群管家 (a bot), rows m4512 … m4521, the last one starting with the persona's
 * name. Its picture is downloaded and not described yet.
 */
export function seedGoldenChat(fx: JudgmentFixture): GoldenChat {
  const acheng = fx.member({
    nickname: '阿澄',
    operator: true,
    salutation: '阿澄姐',
    role: 'owner',
  });
  fx.fillers(1);
  const xiaoming = fx.member({ nickname: '小明' });
  fx.fillers(3);
  const aguang = fx.member({ nickname: '阿光' });
  fx.fillers(1);
  const butler = fx.member({ nickname: '群管家', bot: true });
  fx.setLastSeq(4511);

  const rows: MessageRow[] = [];
  rows.push(fx.say(xiaoming, { at: shanghai('20:58', 5), text: '今晚谁打本' }));
  rows.push(fx.say(aguang, { at: shanghai('20:58', 30), text: '我九点半以后' }));
  const ownRow = fx.say('self', { at: shanghai('20:59', 10), text: '我也想去，可惜我没有手' });
  rows.push(ownRow);
  rows.push(fx.say(xiaoming, { at: shanghai('21:00', 2), text: '哈哈哈哈', quote: ownRow.id }));
  rows.push(fx.say(acheng, { at: shanghai('21:01', 15), text: '别闹了，阿光你那个报错解决没' }));
  rows.push(
    fx.say(aguang, {
      at: shanghai('21:02', 20),
      text: '没有，装了新驱动之后游戏一开就闪退，日志里一堆 DXGI_ERROR_DEVICE_REMOVED，网上的办法基本都试过了，回滚驱动也没用，关掉所有后台软件也一样，换了个版本的运行库还是闪，真的不知道怎么办了',
    }),
  );
  rows.push(
    fx.say(butler, {
      at: shanghai('21:03', 1),
      media: [{ kind: 'card', status: 'skipped', label: '每日签到' }],
    }),
  );
  new MediaItemRepository(fx.handle).upsertMediaItem({
    contentId: GOLDEN_IMAGE_ID,
    hashType: 'md5',
    mediaKind: 'image',
    mimeType: 'image/png',
    relativePath: `objects/f0/${GOLDEN_IMAGE_ID}.png`,
    byteSize: 1024,
    now: shanghai('21:03', 40),
  });
  rows.push(
    fx.say(xiaoming, {
      at: shanghai('21:03', 40),
      media: [{ kind: 'image', status: 'ok', contentId: GOLDEN_IMAGE_ID }],
    }),
  );
  rows.push(
    fx.say(xiaoming, {
      at: shanghai('21:04', 5),
      text: `${encodeMentionToken(aguang)} 你看看这个是不是一样的`,
      mentions: [aguang],
    }),
  );
  rows.push(
    fx.say(aguang, {
      at: shanghai('21:04', 30),
      text: '艾可你知道 DXGI_ERROR_DEVICE_REMOVED 一般是什么原因吗，我已经试过重装驱动和关超频了，还是不行，是不是显卡要坏了',
      signal: 'alias',
    }),
  );
  return {
    members: { acheng, xiaoming, aguang, butler },
    ids: new Map(rows.map((r) => [r.seq, r.id])),
  };
}

/** The golden input, as the judgment input format documents it. */
export const GOLDEN_INPUT = [
  '我是艾可（也叫 小艾、Eku）。',
  '“艾可”也是一款手游里的角色名，大家聊那个游戏时提到它不算叫我。',
  '下面是群聊里最近的消息，按时间顺序排列。每条消息写成 <msg id="m编号" time="时间" from="显示名" uid="u编号">正文</msg>，from="我" uid="self" 的是我自己发的。call_as 是我对这个人的称呼，operator="yes" 表示发送者是我的主人，role="owner" 是群主，role="admin" 是群管理员，bot="yes" 表示发送者是机器人，at_you="yes" 表示这条消息真的 @ 了我，mentions="u编号" 是这条消息 @ 到的人（all 是全体成员），正文开头的 <quote id="m编号" from="显示名" uid="u编号">…</quote> 是它引用的消息的节选（没有 from 表示不知道是谁发的），[图片] 这类方括号是附件。',
  '<chat now="2026-12-19 21:04">',
  '<msg id="m4512" time="2026-12-19 20:58" from="小明" uid="u3">今晚谁打本</msg>',
  '<msg id="m4513" time="2026-12-19 20:58" from="阿光" uid="u7">我九点半以后</msg>',
  '<msg id="m4514" time="2026-12-19 20:59" from="我" uid="self">我也想去，可惜我没有手</msg>',
  '<msg id="m4515" time="2026-12-19 21:00" from="小明" uid="u3"><quote id="m4514" from="我" uid="self">我也想去，可惜我没有手</quote>哈哈哈哈</msg>',
  '<msg id="m4516" time="2026-12-19 21:01" from="阿澄" call_as="阿澄姐" uid="u1" operator="yes" role="owner">别闹了，阿光你那个报错解决没</msg>',
  '<msg id="m4517" time="2026-12-19 21:02" from="阿光" uid="u7">没有，装了新驱动之后游戏一开就闪退，日志里一堆 DXGI_ERROR_DEVICE_REMOVED，网上的办法基本都试过了，回滚驱动也没用，关掉所有后台软件也一样，换了个版本的运行库还是闪，真的…</msg>',
  '<msg id="m4518" time="2026-12-19 21:03" from="群管家" uid="u9" bot="yes">[卡片：每日签到]</msg>',
  '<msg id="m4519" time="2026-12-19 21:03" from="小明" uid="u3">[图片]</msg>',
  '<msg id="m4520" time="2026-12-19 21:04" from="小明" uid="u3" mentions="u7">@阿光 你看看这个是不是一样的</msg>',
  '<msg id="m4521" time="2026-12-19 21:04" from="阿光" uid="u7">艾可你知道 DXGI_ERROR_DEVICE_REMOVED 一般是什么原因吗，我已经试过重装驱动和关超频了，还是不行，是不是显卡要坏了</msg>',
  '</chat>',
].join('\n');
