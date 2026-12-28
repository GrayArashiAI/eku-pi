import { encodeMentionToken } from '@eku-pi/shared';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type {
  GroupInfoResult,
  GroupReceiveScope,
  GroupReceiveScopeResult,
  InboundMessageEvent,
  OutboundSendResult,
  PlatformAdapter,
  RecallResult,
} from '../adapters/platform.js';
import { EntityRepository } from '../db/entities.js';
import { IdentityRepository } from '../db/identity.js';
import { newId } from '../db/ids.js';
import { MessageRepository } from '../db/messages.js';
import {
  accounts,
  alerts,
  entities,
  groupMappings,
  groupMemberProfiles,
  groups,
  messageMedia,
  messages,
  personas,
  userMappings,
  users,
} from '../db/schema.js';
import { WakeupRepository } from '../db/wakeups.js';
import {
  addEntity,
  advance,
  alertCodes,
  at,
  chat,
  counter,
  decisionRequests,
  env,
  event,
  flush,
  GROUP,
  IDLE,
  joined,
  newTurnMedia,
  replyTarget,
  row,
  rule,
  SEC,
  setup,
  silent,
} from '../test-harness/gateway-harness.js';
import { Gateway } from './gateway.js';
import { TURN_NOTES } from './turn-input.js';

class StubAdapter implements PlatformAdapter {
  readonly groupInfoCalls: string[] = [];
  groupInfo: (id: string) => Promise<GroupInfoResult> = () => new Promise(() => {});

  constructor(readonly accountId: string) {}

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async sendMessage(): Promise<OutboundSendResult> {
    throw new Error('not used');
  }
  async recallMessage(): Promise<RecallResult> {
    throw new Error('not used');
  }
  fetchGroupInfo(platformGroupId: string): Promise<GroupInfoResult> {
    this.groupInfoCalls.push(platformGroupId);
    return this.groupInfo(platformGroupId);
  }
  readonly scopeCalls: string[] = [];
  scope: GroupReceiveScopeResult = { ok: false, error: 'no answer' };
  async fetchGroupReceiveScope(platformGroupId: string): Promise<GroupReceiveScopeResult> {
    this.scopeCalls.push(platformGroupId);
    return this.scope;
  }
}

function userIdOf(platformUserId: string): string {
  const m = env.handle.db
    .select()
    .from(userMappings)
    .where(eq(userMappings.platformUserId, platformUserId))
    .get();
  if (!m) throw new Error(`no mapping for ${platformUserId}`);
  return m.userId;
}

describe('Gateway ingest', () => {
  it('returns before the turn completes', async () => {
    setup();
    env.runner.holdTurns = true;
    const res = env.gateway.ingest(at('小助手在吗'));
    expect(res).not.toBeInstanceOf(Promise);
    expect(res).toMatchObject({ inserted: true, route: 'trigger', entityId: env.entityId, seq: 1 });
    expect(row(res.messageId).triggerKind).toBe('at');

    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(env.gateway.getState(env.entityId).phase).toBe('running');

    // The turn never finishes, and messages are still stored at once.
    const second = env.gateway.ingest(chat('还在吗'));
    expect(second).toMatchObject({ inserted: true, seq: 2 });
    expect(row(second.messageId).normalizedContent).toBe('还在吗');
  });

  it('stores messages for a disabled entity or a chat without one, without scheduling', async () => {
    setup();
    env.handle.db
      .update(entities)
      .set({ enabled: false })
      .where(eq(entities.id, env.entityId))
      .run();
    const disabled = env.gateway.ingest(at('小助手'));
    expect(disabled).toMatchObject({ inserted: true, route: 'context', entityId: env.entityId });
    expect(row(disabled.messageId).triggerKind).toBeNull();

    const orphan = env.gateway.ingest(at('有人吗', { platformGroupId: 'GROUP_B' }));
    expect(orphan).toMatchObject({ inserted: true, route: 'context', entityId: null, seq: 1 });
    expect(row(orphan.messageId).normalizedContent).toBe('有人吗');

    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(0);
  });

  it('skips bot senders unless they @ the bot and are allowed to', async () => {
    setup();
    const plain = env.gateway.ingest(
      at('机器人在吗', { platformUserId: 'BOT_X', isBotPlatform: true }),
    );
    expect(plain.route).toBe('context');
    expect(row(plain.messageId).triggerKind).toBeNull();

    env.handle.db
      .update(users)
      .set({ botAllowAtReply: true })
      .where(eq(users.id, userIdOf('BOT_X')))
      .run();
    const alias = env.gateway.ingest(
      chat('小助手你好', { platformUserId: 'BOT_X', isBotPlatform: true }),
    );
    expect(alias.route).toBe('context');
    const allowed = env.gateway.ingest(
      at('机器人@你', { platformUserId: 'BOT_X', isBotPlatform: true }),
    );
    expect(allowed.route).toBe('trigger');
    expect(row(allowed.messageId).triggerKind).toBe('at');
  });

  it('stores an old live trigger without scheduling it', async () => {
    setup();
    const old = env.gateway.ingest(at('很久以前', { timestamp: env.clock.now() - 601 * SEC }));
    expect(old).toMatchObject({ inserted: true, route: 'context' });
    expect(row(old.messageId).triggerKind).toBe('at');
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(0);
  });

  it('answers a fresh trigger even when the wait for the speaker outlasts triggerMaxAgeSec', async () => {
    setup({ judgment: { waitMinSec: 600, waitMaxSec: 600 } });
    // QQ timestamps have second precision, so created_at is a little before arrival.
    const res = env.gateway.ingest(at('等很久', { timestamp: env.clock.now() - 400 }));
    expect(res.route).toBe('trigger');
    await advance(600 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(replyTarget(env.runner.calls[0])).toBe('m1');
    expect(alertCodes()).toEqual([]);
  });

  it('answers a trigger that waited for a long running turn in the follow-up', async () => {
    setup({ gateway: { triggerMaxAgeSec: 60 } });
    env.runner.holdTurns = true;
    env.gateway.ingest(at('一'));
    await advance(2 * SEC);
    const queued = env.gateway.ingest(at('二'));
    expect(queued.route).toBe('trigger');
    await advance(300 * SEC);
    env.runner.holdTurns = false;
    env.runner.release(env.entityId);
    await flush();
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    expect(replyTarget(env.runner.calls[1])).toBe('m2');
  });

  it('creates users and profiles for mentioned members and stores internal tokens', async () => {
    setup();
    const text = `${encodeMentionToken('p:OPEN_X')} 你看 ${encodeMentionToken('all')} ${encodeMentionToken('self')}`;
    const res = env.gateway.ingest(
      chat(text, {
        mentions: [
          {
            platformUserId: 'OPEN_X',
            scope: 'single',
            username: '小明',
            groupNickname: '明明',
            isSelf: false,
          },
          { platformUserId: 'all', scope: 'all', isSelf: false },
          { platformUserId: 'BOT_SELF', scope: 'single', isSelf: true },
        ],
        selfMentionIds: ['BOT_SELF'],
      }),
    );
    const mentioned = userIdOf('OPEN_X');
    const stored = row(res.messageId);
    expect(stored.normalizedContent).toBe(
      `${encodeMentionToken(mentioned)} 你看 ${encodeMentionToken('all')} ${encodeMentionToken('self')}`,
    );
    expect(JSON.parse(stored.mentionedUserIdsJson)).toEqual([mentioned]);
    const profile = env.handle.db
      .select()
      .from(groupMemberProfiles)
      .where(
        and(
          eq(groupMemberProfiles.groupId, env.groupId),
          eq(groupMemberProfiles.userId, mentioned),
        ),
      )
      .get();
    expect(profile).toMatchObject({ nickname: '明明', shortId: 2 });
    const account = env.handle.db
      .select()
      .from(accounts)
      .where(eq(accounts.id, env.accountId))
      .get();
    expect(JSON.parse(account?.selfMentionIdsJson ?? '[]')).toEqual(['BOT_SELF']);
    expect(row(res.messageId).isAtBot).toBe(false);

    // The self mention reaches the bot as an @ only through the parser's isAtBot flag.
    env.gateway.ingest(at('小助手看上面'));
    await advance(2 * SEC);
    const userMessage = env.runner.calls[0]?.userMessage ?? '';
    expect(userMessage).toContain('@明明 你看 @全体成员 @小助手');
    expect(userMessage).toContain('mentions="u2,all"');
  });

  it('keeps the stored member role when an event carries none', () => {
    setup();
    env.gateway.ingest(chat('一', { memberRole: 'admin' }));
    const { memberRole: _omitted, ...withoutRole } = event('二');
    env.gateway.ingest(withoutRole);
    const profile = env.handle.db
      .select()
      .from(groupMemberProfiles)
      .where(
        and(
          eq(groupMemberProfiles.groupId, env.groupId),
          eq(groupMemberProfiles.userId, userIdOf('USER_1')),
        ),
      )
      .get();
    expect(profile?.memberRole).toBe('admin');
  });

  it('stores a member notice without a passive reply and keeps what it does not tell', () => {
    setup();
    env.gateway.ingest(chat('一', { isBotPlatform: true }));
    const { messageId } = env.gateway.ingest(joined('USER_1'));
    expect(row(messageId)).toMatchObject({
      memberEvent: 'join',
      normalizedContent: '[加入了群聊]',
      passiveReplyExpiresAt: null,
      passiveReplyRemaining: 0,
    });
    expect(new IdentityRepository(env.handle).isBotUser(userIdOf('USER_1'))).toBe(true);
  });

  it('records only the member notices the persona of the group asks for', () => {
    setup();
    const received = () =>
      (['join', 'leave'] as const).filter(
        (memberEvent) =>
          env.gateway.receive({ ...joined('USER_1'), memberEvent, platformMsgId: newId('msg') }) !==
          null,
      );
    expect(received()).toEqual(['join']);

    env.handle.db
      .update(personas)
      .set({ capabilitiesJson: JSON.stringify({ joinNotices: false, leaveNotices: true }) })
      .where(eq(personas.id, env.personaId))
      .run();
    expect(received()).toEqual(['leave']);
    expect(env.gateway.receive({ ...joined('USER_1'), platformGroupId: 'NO_ENTITY' })).toBeNull();
    const stored = env.handle.db.select().from(messages).all();
    expect(stored.map((m) => m.memberEvent)).toEqual(['join', 'leave']);
    expect(env.gateway.receive(chat('你好'))).not.toBeNull();
  });

  it('rejects a mention token the parser did not list', () => {
    setup();
    expect(() =>
      env.gateway.ingest(chat(`${encodeMentionToken('p:GHOST')} 你好`, { mentions: [] })),
    ).toThrow(/has no matching mention/);
    expect(env.handle.db.select().from(messages).all()).toHaveLength(0);
  });

  it('rolls back the user, profile and message when a later step of the ingest throws', () => {
    setup();
    env.handle.db
      .update(accounts)
      .set({ selfMentionIdsJson: 'not json' })
      .where(eq(accounts.id, env.accountId))
      .run();
    expect(() =>
      env.gateway.ingest(at('你好', { platformUserId: 'NEW_USER', selfMentionIds: ['SELF'] })),
    ).toThrow();
    expect(env.handle.db.select().from(messages).all()).toHaveLength(0);
    expect(env.handle.db.select().from(groupMemberProfiles).all()).toHaveLength(0);
    expect(env.handle.db.select().from(userMappings).all()).toHaveLength(0);
    const group = env.handle.db.select().from(groups).where(eq(groups.id, env.groupId)).get();
    expect(group).toMatchObject({ lastMessageSeq: 0, lastUserShortId: 0 });
  });

  it('queues media downloads at ingest and waits for them before the turn', async () => {
    setup();
    const before = env.gateway.ingest(chat('先说一句'));
    const res = env.gateway.ingest(
      at('看图', {
        attachments: [
          { kind: 'image', downloadUrl: 'https://example.test/a.png', declaredSize: 10 },
          { kind: 'card', label: '小程序' },
          { kind: 'file', label: 'a.zip', downloadUrl: 'https://example.test/a.zip' },
        ],
      }),
    );
    const media = env.handle.db
      .select()
      .from(messageMedia)
      .where(eq(messageMedia.messageId, res.messageId))
      .all()
      .sort((a, b) => a.ordinal - b.ordinal);
    expect(media.map((m) => [m.kind, m.status, m.downloadUrl])).toEqual([
      ['image', 'pending', 'https://example.test/a.png'],
      ['card', 'skipped', null],
      ['file', 'skipped', null],
    ]);
    expect(env.media.enqueued).toEqual([res.messageId]);

    await advance(2 * SEC);
    expect(env.media.waits).toEqual([{ ids: [before.messageId, res.messageId], timeoutMs: 5000 }]);
    expect(env.runner.calls).toHaveLength(1);
  });

  it('downloads nothing for a chat without an enabled entity', () => {
    setup();
    const picture: Partial<InboundMessageEvent> = {
      attachments: [{ kind: 'image', downloadUrl: 'https://example.test/a.png' }],
    };
    const status = (messageId: string) =>
      env.handle.db
        .select({ status: messageMedia.status, downloadUrl: messageMedia.downloadUrl })
        .from(messageMedia)
        .where(eq(messageMedia.messageId, messageId))
        .get();
    const elsewhere = env.gateway.ingest(at('看图', { platformGroupId: 'NO_ENTITY', ...picture }));
    expect(status(elsewhere.messageId)).toEqual({ status: 'skipped', downloadUrl: null });
    env.handle.db
      .update(entities)
      .set({ enabled: false })
      .where(eq(entities.id, env.entityId))
      .run();
    const disabled = env.gateway.ingest(at('看图', picture));
    expect(status(disabled.messageId)).toEqual({ status: 'skipped', downloadUrl: null });
    expect(env.media.enqueued).toEqual([]);
  });

  it('fetches a missing group name without waiting for it, once per group at a time', async () => {
    setup();
    const adapter = new StubAdapter(env.accountId);
    env.gateway.registerAdapter(adapter);
    const res = env.gateway.ingest(chat('新群', { platformGroupId: 'GROUP_NEW' }));
    expect(res.inserted).toBe(true);
    env.gateway.ingest(chat('又一条', { platformGroupId: 'GROUP_NEW' }));
    expect(adapter.groupInfoCalls).toEqual(['GROUP_NEW']);

    adapter.groupInfo = async () => ({ ok: true, groupName: '新群名' });
    env.gateway.ingest(chat('名字', { platformGroupId: 'GROUP_OTHER' }));
    await flush();
    const mapping = env.handle.db
      .select()
      .from(groupMappings)
      .where(eq(groupMappings.platformGroupId, 'GROUP_OTHER'))
      .get();
    expect(mapping?.platformGroupName).toBe('新群名');

    // A known name means no request.
    env.gateway.ingest(chat('有名字的群'));
    expect(adapter.groupInfoCalls).toEqual(['GROUP_NEW', 'GROUP_OTHER']);
  });

  it('finds a DM entity by its dm:<openid> group and never fetches group info for it', async () => {
    setup();
    const adapter = new StubAdapter(env.accountId);
    env.gateway.registerAdapter(adapter);
    const identity = new IdentityRepository(env.handle);
    const now = env.clock.now();
    // The shape POST /api/entities stores for a DM.
    identity.resolveOrCreateUser({ accountId: env.accountId, platformUserId: 'DM_USER', now });
    const dmGroup = identity.resolveOrCreateGroup({
      accountId: env.accountId,
      platformGroupId: 'dm:DM_USER',
      now,
    }).groupId;
    const dmEntity = addEntity(env, dmGroup, 'dm');

    const res = env.gateway.ingest(
      chat('你好', {
        chatType: 'dm',
        eventType: 'C2C_MESSAGE_CREATE',
        platformGroupId: 'dm:DM_USER',
        platformUserId: 'DM_USER',
      }),
    );
    expect(res).toMatchObject({ entityId: dmEntity, route: 'trigger' });
    await advance(2 * SEC);
    expect(env.runner.calls.map((c) => c.entityId)).toEqual([dmEntity]);
    expect(env.runner.calls[0]?.turnNote).toBe(`<turn_note>${TURN_NOTES.dm}</turn_note>`);
    expect(adapter.groupInfoCalls).toEqual([]);
  });

  it('rejects a DM event whose group id is not dm:<openid>', () => {
    setup();
    expect(() =>
      env.gateway.ingest(chat('你好', { chatType: 'dm', platformGroupId: 'SOMETHING' })),
    ).toThrow(/dm:USER_1/);
  });

  it('clears the at-only flag when a full-message push arrives', () => {
    setup();
    new EntityRepository(env.handle).setAtOnlyGroup(env.entityId, true, env.clock.now());
    env.gateway.ingest(at('小助手'));
    expect(new EntityRepository(env.handle).get(env.entityId)?.isAtOnlyGroup).toBe(true);
    env.gateway.ingest(chat('普通消息'));
    expect(new EntityRepository(env.handle).get(env.entityId)?.isAtOnlyGroup).toBe(false);
  });
});

describe('Gateway dual push', () => {
  it('upgrades a plain copy when the @ copy arrives and schedules once', async () => {
    setup();
    const plain = chat('你好呀');
    const first = env.gateway.ingest(plain);
    expect(first.route).toBe('context');
    const second = env.gateway.ingest({
      ...plain,
      isAtBot: true,
      eventType: 'GROUP_AT_MESSAGE_CREATE',
    });
    expect(second).toMatchObject({ inserted: false, route: 'trigger', messageId: first.messageId });
    expect(row(first.messageId)).toMatchObject({ isAtBot: true, triggerKind: 'at' });
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(replyTarget(env.runner.calls[0])).toBe('m1');
  });

  it('changes nothing when the plain copy follows the @ copy', async () => {
    setup();
    const atCopy = at('你好呀');
    const first = env.gateway.ingest(atCopy);
    const second = env.gateway.ingest({
      ...atCopy,
      isAtBot: false,
      eventType: 'GROUP_MESSAGE_CREATE',
    });
    expect(second).toMatchObject({ inserted: false, route: 'context' });
    expect(row(first.messageId)).toMatchObject({ isAtBot: true, triggerKind: 'at' });
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(replyTarget(env.runner.calls[0])).toBe('m1');
  });

  it('records the @ of a bot sender without making it a trigger', async () => {
    setup();
    const plain = chat('机器人说话', { platformUserId: 'BOT_X', isBotPlatform: true });
    const first = env.gateway.ingest(plain);
    const second = env.gateway.ingest({ ...plain, isAtBot: true });
    expect(second.route).toBe('context');
    expect(row(first.messageId)).toMatchObject({ isAtBot: true, triggerKind: null });
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(0);
  });

  it('finds a quoted message by what it says when its index is unknown', () => {
    setup();
    new MessageRepository(env.handle).insertMessage(
      {
        id: 'msg_own',
        groupId: env.groupId,
        accountId: env.accountId,
        platformMsgId: 'out_1',
        direction: 'out',
        normalizedContent: '好耶',
        createdAt: env.clock.now(),
      },
      [],
    );
    const say = (text: string, platformUserId: string) =>
      env.gateway.ingest(chat(text, { platformUserId })).messageId;
    const mention = (platformUserId: string) =>
      ({ platformUserId, scope: 'single', isSelf: false }) as const;
    const quoting = (text: string, over: Partial<InboundMessageEvent> = {}) =>
      row(
        env.gateway.ingest(
          chat('嗯', {
            platformUserId: 'U_C',
            refMsgIdx: 'UNKNOWN',
            refFallbackText: text,
            quotedContent: { text, attachments: [] },
            ...over,
          }),
        ).messageId,
      );

    say('早', 'U_A');
    const early = say('早', 'U_A');
    say('早', 'U_B');
    const night = say('晚安', 'U_B');

    expect(quoting('晚安')).toMatchObject({ refMessageId: night, triggerKind: null });
    expect(quoting('早', { mentions: [mention('U_A')] }).refMessageId).toBe(early);
    // Two members said it, and nothing tells which one is meant.
    expect(quoting('早').refMessageId).toBeNull();
    expect(quoting('没人说过').refMessageId).toBeNull();
    // Whom it mentions said it too, in a message that is not stored.
    expect(quoting('晚安', { mentions: [mention('U_A')] }).refMessageId).toBeNull();
    expect(quoting('晚安', { quotedContent: undefined }).refMessageId).toBeNull();

    expect(quoting('好耶')).toMatchObject({ refMessageId: 'msg_own', triggerKind: 'reply' });
    say('好耶', 'U_A');
    expect(quoting('好耶').refMessageId).toBeNull();
    expect(quoting('好耶', { isAtBot: true }).refMessageId).toBe('msg_own');
  });

  it('takes the author from the index of a quote over whom the quote mentions', () => {
    setup();
    new MessageRepository(env.handle).insertMessage(
      {
        id: 'msg_own',
        groupId: env.groupId,
        accountId: env.accountId,
        platformMsgId: 'out_1',
        msgIdx: 'own-1',
        direction: 'out',
        normalizedContent: '好的',
        createdAt: env.clock.now(),
      },
      [],
    );
    const say = (text: string, author: string, over: Partial<InboundMessageEvent> = {}) =>
      env.gateway.ingest(
        chat(text, { platformUserId: author, msgIdx: `${author}-${text}`, ...over }),
      ).messageId;
    const quoting = (text: string, author: string, over: Partial<InboundMessageEvent> = {}) =>
      row(
        env.gateway.ingest(
          chat('嗯', {
            platformUserId: 'U_C',
            refMsgIdx: 'UNKNOWN',
            quotedContent: { text, attachments: [] },
            quotedAuthorMark: { at: 0, text: author },
            ...over,
          }),
        ).messageId,
      );
    const alice = say('好的', 'U_A');
    const bob = say('好的', 'U_B');
    say('早', 'U_B');

    const mentions = [{ platformUserId: 'U_B', scope: 'single', isSelf: false } as const];
    expect(quoting('好的', 'U_A', { mentions }).refMessageId).toBe(alice);
    expect(quoting('好的', 'U_B', { isAtBot: true }).refMessageId).toBe(bob);
    expect(quoting('好的', 'own')).toMatchObject({ refMessageId: 'msg_own', triggerKind: 'reply' });
    // Its author said that in a message that is not stored.
    expect(quoting('早', 'U_A').refMessageId).toBeNull();
    expect(quoting('早', 'U_D').refMessageId).toBeNull();
  });

  it('knows a quoted reply by what it replies to, whomever the quote mentions', () => {
    setup();
    const say = (text: string, author: string, refMsgIdx?: string) =>
      env.gateway.ingest(
        chat(text, {
          platformUserId: author,
          msgIdx: `${author}-${text}`,
          ...(refMsgIdx === undefined ? {} : { refMsgIdx }),
        }),
      ).messageId;
    say('吃饭吗', 'U_A');
    say('睡了吗', 'U_A');
    const eats = say('还没', 'U_B', 'U_A-吃饭吗');
    const sleeps = say('还没', 'U_C', 'U_A-睡了吗');
    const quoting = (asked: string, mentioned: string) =>
      row(
        env.gateway.ingest(
          chat('嗯', {
            platformUserId: 'U_D',
            refMsgIdx: 'UNKNOWN',
            quotedContent: {
              text: '还没',
              attachments: [],
              quotes: { text: asked, attachments: [] },
            },
            mentions: [{ platformUserId: mentioned, scope: 'single', isSelf: false }],
          }),
        ).messageId,
      ).refMessageId;
    expect(quoting('吃饭吗', 'U_B')).toBe(eats);
    expect(quoting('吃饭吗', 'U_C')).toBe(eats);
    expect(quoting('睡了吗', 'U_A')).toBe(sleeps);
  });

  it('never lowers a stored reply trigger', async () => {
    setup();
    const repo = new MessageRepository(env.handle);
    repo.insertMessage(
      {
        id: newId('msg'),
        groupId: env.groupId,
        accountId: env.accountId,
        platformMsgId: 'out_1',
        msgIdx: 'OUT_IDX',
        direction: 'out',
        normalizedContent: '我说的话',
        createdAt: env.clock.now(),
      },
      [],
    );
    const reply = chat('回你', { refMsgIdx: 'OUT_IDX' });
    const first = env.gateway.ingest(reply);
    expect(first.route).toBe('trigger');
    expect(row(first.messageId).triggerKind).toBe('reply');

    expect(env.gateway.ingest(reply)).toMatchObject({ inserted: false, route: 'context' });
    expect(row(first.messageId).triggerKind).toBe('reply');
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(1);

    // With the entity disabled the recomputed kind is none; the stored kind stays.
    env.handle.db
      .update(entities)
      .set({ enabled: false })
      .where(eq(entities.id, env.entityId))
      .run();
    const late = env.gateway.ingest({ ...reply, isAtBot: true });
    expect(late.route).toBe('context');
    expect(row(first.messageId)).toMatchObject({ isAtBot: true, triggerKind: 'reply' });
  });
});

describe('Gateway senders and chats', () => {
  it('never judges bots and ignores a bot @ without permission', async () => {
    setup({ decision: {} });
    const bot: Partial<InboundMessageEvent> = { platformUserId: 'BOT_X', isBotPlatform: true };
    expect(env.gateway.ingest(chat('机器人闲聊', bot)).route).toBe('context');
    expect(env.gateway.ingest(at('机器人@你', bot)).route).toBe('context');
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(0);

    env.handle.db
      .update(users)
      .set({ botAllowAtReply: true })
      .where(eq(users.id, userIdOf('BOT_X')))
      .run();
    expect(env.gateway.ingest(at('机器人再@你', bot)).route).toBe('trigger');
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(env.runner.calls[0]?.triggers.map((t) => t.reason)).toEqual(['at']);
    expect(decisionRequests()).toHaveLength(0);
  });

  it('calls every message of an at-only group, asking only done and addressees', async () => {
    setup({ decision: { rules: [rule(/^done\./, 0.9)] } });
    new EntityRepository(env.handle).setAtOnlyGroup(env.entityId, true, env.clock.now());
    const res = env.gateway.ingest(chat('今天吃啥', { eventType: 'GROUP_AT_MESSAGE_CREATE' }));
    expect(res.route).toBe('judgment');
    await advance(4 * SEC);
    expect(decisionRequests()[0]?.ids).toEqual(['done.m1']);
    expect(env.runner.calls[0]?.triggers.map((t) => t.reason)).toEqual(['at']);
    expect(env.runner.calls[0]?.turnNote).toBe(`<turn_note>${TURN_NOTES.at}</turn_note>`);
  });

  it('flags an at-only group when an @ push gets no plain copy, also after the state went idle', async () => {
    setup({ gateway: { atOnlyDetectSec: 60 } });
    const first = at('一');
    env.gateway.ingest(first);
    env.gateway.ingest({ ...first, isAtBot: false, eventType: 'GROUP_MESSAGE_CREATE' });
    await advance(61 * SEC);
    expect(new EntityRepository(env.handle).get(env.entityId)?.isAtOnlyGroup).toBe(false);

    env.gateway.ingest(at('二'));
    await advance(3 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
    await advance(57 * SEC - 1);
    expect(alertCodes()).toEqual([]);
    await advance(1);
    expect(new EntityRepository(env.handle).get(env.entityId)?.isAtOnlyGroup).toBe(true);
    const alert = env.handle.db.select().from(alerts).get();
    expect(alert).toMatchObject({
      code: 'AT_ONLY_GROUP_DETECTED',
      severity: 'info',
      title: '这个群只收到 @ 消息，已标为只收 @ 的群',
    });
  });

  it('believes the platform over a missing plain copy, and the pushes when it says nothing clear', async () => {
    setup({ gateway: { atOnlyDetectSec: 60 } });
    const isAtOnly = () => new EntityRepository(env.handle).get(env.entityId)?.isAtOnlyGroup;
    const adapter = new StubAdapter(env.accountId);
    env.gateway.registerAdapter(adapter);

    adapter.scope = { ok: true, scope: 'all' };
    env.gateway.ingest(at('一'));
    await advance(60 * SEC);
    expect(adapter.scopeCalls).toEqual([GROUP]);
    expect(isAtOnly()).toBe(false);

    adapter.scope = { ok: true, scope: 'unclear' };
    env.gateway.ingest(at('二'));
    await advance(60 * SEC);
    expect(isAtOnly()).toBe(true);
  });

  it('follows the receive scope the platform reports, without a message', async () => {
    setup();
    const isAtOnly = () => new EntityRepository(env.handle).get(env.entityId)?.isAtOnlyGroup;
    const adapter = new StubAdapter(env.accountId);
    env.gateway.registerAdapter(adapter);
    const changed = (scope: GroupReceiveScope, platformGroupId = GROUP) =>
      env.gateway.noteReceiveScope(env.accountId, { kind: 'changed', platformGroupId, scope });

    changed('at_only', 'GROUP_ELSEWHERE');
    expect(isAtOnly()).toBe(false);
    changed('at_only');
    expect(isAtOnly()).toBe(true);
    changed('at_only');
    expect(alertCodes()).toEqual(['AT_ONLY_GROUP_DETECTED']);
    changed('unclear');
    expect(isAtOnly()).toBe(true);
    changed('all');
    expect(isAtOnly()).toBe(false);
    expect(adapter.scopeCalls).toEqual([]);

    adapter.scope = { ok: true, scope: 'at_only' };
    env.gateway.noteReceiveScope(env.accountId, { kind: 'recheck', platformGroupId: null });
    await flush();
    expect(adapter.scopeCalls).toEqual([GROUP]);
    expect(isAtOnly()).toBe(true);

    // No answer changes nothing.
    adapter.scope = { ok: false, code: 11293, error: '机器人非群成员' };
    await env.gateway.recheckReceiveScope(env.entityId);
    expect(isAtOnly()).toBe(true);
  });

  it('answers a DM at once without an on_message request', async () => {
    setup({ decision: {} });
    const identity = new IdentityRepository(env.handle);
    const now = env.clock.now();
    identity.resolveOrCreateUser({ accountId: env.accountId, platformUserId: 'DM_USER', now });
    const dmGroup = identity.resolveOrCreateGroup({
      accountId: env.accountId,
      platformGroupId: 'dm:DM_USER',
      now,
    }).groupId;
    addEntity(env, dmGroup, 'dm');
    const res = env.gateway.ingest(
      chat('你好', {
        chatType: 'dm',
        eventType: 'C2C_MESSAGE_CREATE',
        platformGroupId: 'dm:DM_USER',
        platformUserId: 'DM_USER',
      }),
    );
    expect(res.route).toBe('trigger');
    await advance(0);
    expect(env.runner.calls).toHaveLength(1);
    expect(env.runner.calls[0]?.triggers.map((t) => t.reason)).toEqual(['dm']);
    expect(decisionRequests()).toHaveLength(0);
  });

  it('answers explicit signals only, alias included, without a usable decision step', async () => {
    setup({ decision: { configured: false } });
    expect(env.gateway.ingest(chat('随便聊聊')).route).toBe('context');
    await advance(SEC);
    expect(env.gateway.ingest(chat('小助手你看这个')).route).toBe('trigger');
    await advance(SEC);
    // A later message of the same speaker restarts the wait.
    expect(env.gateway.ingest(chat('还有这个')).route).toBe('context');
    await advance(2 * SEC - 1);
    expect(env.runner.calls).toHaveLength(0);
    await advance(1);
    expect(env.runner.calls).toHaveLength(1);
    expect(env.runner.calls[0]?.turnNote).toBe(`<turn_note>${TURN_NOTES.alias}</turn_note>`);
    expect(decisionRequests()).toHaveLength(0);
  });

  it('reports an invalid judgment config once per stored value and queues nothing', async () => {
    setup({ decision: {} });
    env.handle.db
      .update(personas)
      .set({ judgmentConfigJson: JSON.stringify({ waitMinSec: 'soon' }) })
      .where(eq(personas.id, env.personaId))
      .run();
    expect(env.gateway.ingest(chat('一')).route).toBe('context');
    expect(env.gateway.ingest(at('二')).route).toBe('context');
    await advance(60 * SEC);
    expect(alertCodes()).toEqual(['GATEWAY_JUDGMENT_CONFIG_INVALID']);
    expect(decisionRequests()).toHaveLength(0);
    expect(env.runner.calls).toHaveLength(0);

    // Saving the persona gives the stored value a new updated_at.
    env.handle.db
      .update(personas)
      .set({ updatedAt: env.clock.now() })
      .where(eq(personas.id, env.personaId))
      .run();
    env.gateway.ingest(chat('三'));
    expect(alertCodes()).toEqual([
      'GATEWAY_JUDGMENT_CONFIG_INVALID',
      'GATEWAY_JUDGMENT_CONFIG_INVALID',
    ]);
  });
});

describe('forwarded records', () => {
  it('keeps the files of a new record in a chat with an enabled entity', () => {
    setup();
    const kept: string[][] = [];
    const gateway = new Gateway({
      handle: env.handle,
      runner: env.runner,
      media: env.media,
      turnMedia: newTurnMedia(env),
      cards: env.cards,
      wakeups: new WakeupRepository(env.handle),
      settings: env.settings,
      logger: silent,
      clock: env.clock,
      forwarded: { keep: (files) => void kept.push(files.map((f) => f.name)) },
    });
    env.gateway = gateway;
    const forwardedFiles = [
      {
        label: '图片',
        name: 'a.png',
        openAs: 'image' as const,
        downloadUrl: 'https://a.example/a',
        contentId: null,
      },
    ];
    gateway.ingest(event('早'));
    gateway.ingest(event('[合并转发消息]', { forwardedFiles }));
    gateway.ingest(event('[合并转发消息]', { forwardedFiles, platformMsgId: `pm_${counter}` }));
    expect(kept).toEqual([['a.png']]);
    env.handle.db.update(entities).set({ enabled: false }).run();
    gateway.ingest(event('[合并转发消息]', { forwardedFiles }));
    expect(kept).toHaveLength(1);
  });
});
