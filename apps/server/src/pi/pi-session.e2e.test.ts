import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { serializeChatMessages } from '@eku-pi/shared';
import pino from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { SecretCipher } from '../config/crypto.js';
import { AlertRepository } from '../db/alerts.js';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { IdentityRepository } from '../db/identity.js';
import { newId } from '../db/ids.js';
import { type EntityViewKey, MessageRepository, type NewMessageMedia } from '../db/messages.js';
import {
  accounts,
  entities,
  mediaItems,
  modelGroups,
  personaStickerPacks,
  personas,
  providerModels,
  providers,
  stickerPacks,
  stickers,
  turnSnapshots,
} from '../db/schema.js';
import type { RunEntityTurnInput } from '../gateway/types.js';
import type { MemoryService } from '../memory/service.js';
import { MessageViewBuilder } from '../messages/message-view.js';
import { KeyPool } from '../providers/key-pool.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { createFakeLLMProvider, type FakeLLMResponsePlan } from '../test-harness/fake-llm.js';
import { memoryServiceFor } from '../test-harness/memory-seed.js';
import { MockPlatformAdapter } from '../test-harness/mock-adapter.js';
import { createSendPreparer } from '../test-harness/send-prep.js';
import { DEFAULT_MAX_OCR_CHARS, DEFAULT_VIEW_OPTIONS } from '../test-harness/view-options.js';
import { cleanAndSplitDraftText } from '../tools/send-message.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { WakeupService } from '../wakeup/service.js';
import { ChatCompactionHandler } from './compaction.js';
import { OneShotLlm } from './one-shot.js';
import { transformContextForProvider } from './provider-closure.js';
import type { SandboxClient } from './sandbox-types.js';
import { EntitySessionManager } from './session-manager.js';

const silentLogger = pino({ level: 'silent' });
const PERSONA_NAME = '小助手';
const TIME_ZONE = 'Asia/Shanghai';
const STICKER_CONTENT_ID = '5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b';
const PHOTO_CONTENT_ID = 'abcdef1234567890abcdef1234567890';

const handles: DatabaseHandle[] = [];
const managers: EntitySessionManager[] = [];
const memories: MemoryService[] = [];
afterEach(async () => {
  for (const m of managers.splice(0)) await m.disposeAll();
  for (const m of memories.splice(0)) await m.stop();
  for (const h of handles.splice(0)) h.close();
});

function setupWorld(script: FakeLLMResponsePlan[]) {
  const handle = openDatabase(':memory:');
  handles.push(handle);
  const clock = new VirtualClock(undefined, { autoAdvanceSleep: true });
  const cipher = new SecretCipher(crypto.randomBytes(32));
  const now = clock.now();

  const providerId = newId('prv');
  handle.db
    .insert(providers)
    .values({
      id: providerId,
      name: 'FakeProvider',
      kind: 'openai_compat',
      secretSource: 'inline',
      secretEnc: cipher.encrypt('fake-key'),
      secretMask: 'fake…key',
      createdAt: now,
      updatedAt: now,
    })
    .run();
  handle.db
    .insert(providerModels)
    .values({
      id: newId('pm'),
      providerId,
      modelId: 'fake-chat-model',
      displayName: 'Fake chat',
      toolTerminationClosure: true,
    })
    .run();
  const modelGroupId = newId('mg');
  handle.db
    .insert(modelGroups)
    .values({
      id: modelGroupId,
      name: 'Default',
      rolesJson: JSON.stringify({
        main: [{ providerId, modelId: 'fake-chat-model', thinkingLevel: 'low' }],
      }),
      createdAt: now,
      updatedAt: now,
    })
    .run();

  handle.db
    .insert(mediaItems)
    .values([
      {
        contentId: STICKER_CONTENT_ID,
        hashType: 'md5',
        mediaKind: 'gif',
        mimeType: 'image/gif',
        filePath: '5e/5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b.gif',
        byteSize: 24,
        lastSeenAt: now,
        createdAt: now,
      },
      {
        contentId: PHOTO_CONTENT_ID,
        hashType: 'md5',
        mediaKind: 'image',
        mimeType: 'image/png',
        filePath: 'ab/abcdef1234567890abcdef1234567890.png',
        byteSize: 8,
        autoDescription: '群友发的一张猫图',
        lastSeenAt: now,
        createdAt: now,
      },
    ])
    .run();
  const linkedPackId = newId('spk');
  const otherPackId = newId('spk');
  handle.db
    .insert(stickerPacks)
    .values([
      { id: linkedPackId, name: '常用表情', createdAt: now, updatedAt: now },
      { id: otherPackId, name: '别的人设的包', createdAt: now, updatedAt: now },
    ])
    .run();
  handle.db
    .insert(stickers)
    .values([
      {
        id: newId('stk'),
        packId: linkedPackId,
        contentId: STICKER_CONTENT_ID,
        shortCode: 'happy-05',
        description: '小猫开心挥手打招呼',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: newId('stk'),
        packId: otherPackId,
        contentId: PHOTO_CONTENT_ID,
        shortCode: 'secret-01',
        description: '不属于这个人设的表情',
        createdAt: now,
        updatedAt: now,
      },
    ])
    .run();

  const personaId = newId('per');
  handle.db
    .insert(personas)
    .values({
      id: personaId,
      name: PERSONA_NAME,
      aliasesJson: JSON.stringify(['助手', 'Bot']),
      systemPrompt: '你是小助手，友善又自然的群聊伙伴。',
      capabilitiesJson: JSON.stringify({
        workspace: 'files',
        splitMessages: true,
      }),
      createdAt: now,
      updatedAt: now,
    })
    .run();
  handle.db.insert(personaStickerPacks).values({ personaId, packId: linkedPackId }).run();

  const accountId = newId('acc');
  handle.db
    .insert(accounts)
    .values({
      id: accountId,
      platform: 'mock',
      name: 'MockBot',
      credentialsEnc: cipher.encrypt(JSON.stringify({ appId: 'mock', appSecret: 'mock' })),
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const identity = new IdentityRepository(handle);
  const { groupId } = identity.resolveOrCreateGroup({
    accountId,
    platformGroupId: 'mock_grp_1',
    platformGroupName: '示例测试群',
    now,
  });
  const entityId = newId('ent');
  handle.db
    .insert(entities)
    .values({
      id: entityId,
      accountId,
      groupId,
      personaId,
      modelGroupId,
      createdAt: now,
      updatedAt: now,
    })
    .run();

  const written = new Map<string, string>();
  const sandboxClient: SandboxClient = {
    readFile: async (p) => Buffer.from(written.get(p) ?? ''),
    findShared: async () => null,
    createReadOperations: () => ({
      readFile: async (p) => Buffer.from(written.get(p) ?? ''),
      access: async (p) => {
        if (!written.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    }),
    createWriteOperations: () => ({
      writeFile: async (p, content) => {
        written.set(p, content);
      },
      mkdir: async () => {},
    }),
    createEditOperations: () => ({
      readFile: async (p) => Buffer.from(written.get(p) ?? ''),
      writeFile: async (p, content) => {
        written.set(p, content);
      },
      access: async () => {},
    }),
    createBashOperations: () => {
      throw new Error('bash is disabled for this persona');
    },
  };

  const fake = createFakeLLMProvider({ providerId, modelId: 'fake-chat-model', script });
  const adapter = new MockPlatformAdapter(accountId, () => {}, clock);
  const settings = new AppSettingsService(handle, clock);
  const media = createSendPreparer({
    handle,
    settings,
    clock,
    mediaDir: path.join(os.tmpdir(), 'eku-pi-session-e2e-media'),
  });
  const keyPool = new KeyPool(handle, cipher, clock);
  const oneShot = new OneShotLlm({
    handle,
    keyPool,
    alerts: new AlertRepository(handle),
    clock,
    logger: silentLogger,
    extraProviderRegistrations: [fake.registration],
  });
  const memory = memoryServiceFor({ handle, clock, settings, oneShot });
  memories.push(memory);
  const manager = new EntitySessionManager({
    handle,
    keyPool,
    settings,
    logger: silentLogger,
    sessionsDir: path.join(os.tmpdir(), 'eku-pi-session-e2e'),
    sandbox: {
      clientFactory: () => sandboxClient,
      health: { get: async () => ({ reachable: false, error: 'not used', checkedAt: now }) },
    },
    getAdapter: (id) => (id === accountId ? adapter : undefined),
    sendPrep: media.sendPrep,
    files: media.files,
    describer: {
      isAvailable: () => true,
      ask: async () => {
        throw new Error('No describer in this test');
      },
      noteStored: () => {},
    },
    openedMedia: {
      open: () => Promise.reject(new Error('No pictures in this test')),
      addFile: () => Promise.reject(new Error('No files in this test')),
      lineOf: () => {
        throw new Error('No files in this test');
      },
      resolve: () => ({ kind: 'not_found' }),
    },
    forwardedMedia: {
      open: () => Promise.reject(new Error('No pictures in this test')),
    },
    compactionHandler: new ChatCompactionHandler(),
    oneShot,
    memoryHook: memory,
    memoryTools: memory.recall,
    external: {
      search: {
        isAvailable: () => false,
        findsPictures: () => false,
        search: () => Promise.reject(new Error('No search in this test')),
      },
      pages: {
        read: () => Promise.reject(new Error('No pages in this test')),
        preview: () => Promise.reject(new Error('No pages in this test')),
      },
      xPosts: { read: () => Promise.reject(new Error('No X posts in this test')) },
      douyin: {
        posts: { read: () => Promise.reject(new Error('No Douyin posts in this test')) },
        chapters: { read: () => Promise.reject(new Error('No Douyin chapters in this test')) },
      },
      bilibili: {
        available: () => false,
        hasLogin: () => false,
        videoInfo: () => Promise.reject(new Error('No Bilibili in this test')),
        search: () => Promise.reject(new Error('No Bilibili in this test')),
        speech: () => Promise.reject(new Error('No Bilibili in this test')),
      },
      audio: { available: () => false },
      wakeups: (() => {
        const service = new WakeupService({
          handle,
          settings,
          clock,
          logger: silentLogger,
        });
        return { service, repo: service.repo };
      })(),
    },
    clock,
    inMemorySessions: true,
    extraProviderRegistrations: [fake.registration],
  });
  managers.push(manager);

  const view: EntityViewKey = { groupId, accountId };
  const messages = new MessageRepository(handle);
  const viewBuilder = new MessageViewBuilder(handle, DEFAULT_VIEW_OPTIONS);

  /** Stores an inbound message and builds the turn input the gateway would deliver for it. */
  const inbound = (input: {
    platformUserId: string;
    nickname: string;
    text: string;
    isAtBot: boolean;
    media?: NewMessageMedia[];
  }): RunEntityTurnInput => {
    const { userId } = identity.resolveOrCreateUser({
      accountId,
      platformUserId: input.platformUserId,
      platformUsername: input.nickname,
      now: clock.now(),
    });
    identity.ensureMemberProfile({ groupId, userId, nickname: input.nickname, now: clock.now() });
    const inserted = messages.insertMessage(
      {
        id: newId('msg'),
        groupId,
        accountId,
        userId,
        platformMsgId: `in-${crypto.randomUUID()}`,
        msgIdx: `REFIDX_${crypto.randomUUID()}`,
        direction: 'in',
        isAtBot: input.isAtBot,
        triggerKind: input.isAtBot ? 'at' : null,
        rawContent: input.text,
        normalizedContent: input.text,
        passiveReplyExpiresAt: clock.now() + 300_000,
        passiveReplyRemaining: 5,
        createdAt: clock.now(),
      },
      input.media ?? [],
    );
    const row = messages.findInViewBySeq(view, inserted.seq);
    if (!row) throw new Error('inserted row not found');
    const rendered = serializeChatMessages(
      viewBuilder.build({ view, selfDisplayName: PERSONA_NAME }, [row]),
      {
        timeZone: TIME_ZONE,
        maxOcrChars: DEFAULT_MAX_OCR_CHARS,
        rootTag: 'chat',
        rootNow: new Date(clock.now()),
        selfDisplayName: PERSONA_NAME,
      },
    );
    const note = input.isAtBot ? '【被叫】' : '【顺着聊】';
    return {
      entityId,
      turnId: newId('trn'),
      userMessage: `${rendered}\n<reply_target>m${inserted.seq}</reply_target>`,
      turnNote: `<turn_note>${note}</turn_note>`,
      delivered: { fromSeq: inserted.seq, toSeq: inserted.seq },
      viewMaxSeq: inserted.seq,
      triggers: [
        {
          messageId: inserted.id,
          seq: inserted.seq,
          userId,
          reason: input.isAtBot ? 'at' : 'follow',
          createdAt: clock.now(),
          byOperator: false,
          pointId: null,
        },
      ],
      triggerType: input.isAtBot ? 'addressed' : 'follow',
      triggeredByNonOperator: true,
      wakeups: [],
      thinkingLevel: null,
      thinkingFloor: null,
      recalledMemoryIds: [],
      visibleMedia: [],
    };
  };

  return { handle, clock, manager, adapter, fake, entityId, written, inbound };
}

describe('pi session end to end: tools and the mock adapter', () => {
  it('runs three turns: write and send, unsent text, and a media resend', async () => {
    const w = setupWorld([
      {
        toolCalls: [
          { name: 'write', arguments: { path: 'memo.txt', content: '群友喜欢闪电泡芙' } },
        ],
      },
      {
        toolCalls: [
          {
            name: 'send_message',
            arguments: { text: '记下来啦！\n\n下次一起去吃闪电泡芙吧', sticker_id: 'happy-05' },
          },
        ],
      },
      { text: '没人问我，这轮该用 stay_silent' },
      { text: '没人问我，这轮该用 stay_silent' },
      { text: '没人问我，这轮该用 stay_silent' },
      {
        toolCalls: [
          { name: 'send_message', arguments: { text: '你是说这张猫图吗', media_id: '#abcdef12' } },
        ],
      },
    ]);

    const turn1 = await w.manager.runTurn(
      w.inbound({
        platformUserId: 'u_owner',
        nickname: '阿明',
        text: '帮我记一下我喜欢闪电泡芙',
        isAtBot: true,
      }),
    );
    expect(turn1.outcome).toBe('completed');
    // send_message ends the run, so there is no third request after it.
    expect(w.fake.capturedRequests).toHaveLength(2);
    const systemPrompt = w.fake.capturedRequests[0]?.systemPrompt ?? '';
    expect(systemPrompt).toContain('你是小助手，友善又自然的群聊伙伴');
    expect(systemPrompt).toContain('happy-05：小猫开心挥手打招呼');
    expect(systemPrompt).not.toContain('secret-01');
    expect(systemPrompt).not.toContain('coding assistant');
    expect([...w.written.entries()]).toEqual([
      [path.resolve(`/workspaces/${w.entityId}/memo.txt`), '群友喜欢闪电泡芙'],
    ]);

    expect(w.adapter.outbound.map((o) => o.request.text ?? null)).toEqual([
      '记下来啦！',
      '下次一起去吃闪电泡芙吧',
      null,
    ]);
    expect(w.adapter.outbound[2]?.request.media?.mimeType).toBe('image/gif');

    await w.clock.advanceBy(5_000);
    const turn2 = await w.manager.runTurn(
      w.inbound({
        platformUserId: 'u_friend',
        nickname: '小林',
        text: '小助手你在吗',
        isAtBot: false,
      }),
    );
    expect(turn2.outcome).toBe('completed');
    expect(w.adapter.outbound).toHaveLength(3);
    const roles = w.fake.capturedRequests[2]?.messages.map((m) => m.role) ?? [];
    const lastToolResult = roles.lastIndexOf('toolResult');
    expect(lastToolResult).toBeGreaterThan(-1);
    expect(roles.slice(lastToolResult + 1)).toEqual(['assistant', 'user']);

    await w.clock.advanceBy(5_000);
    w.inbound({
      platformUserId: 'u_friend',
      nickname: '小林',
      text: '',
      isAtBot: false,
      media: [
        { ordinal: 0, kind: 'image', contentId: PHOTO_CONTENT_ID, status: 'ok', updatedAt: 0 },
      ],
    });
    await w.manager.runTurn(
      w.inbound({
        platformUserId: 'u_friend',
        nickname: '小林',
        text: '发一下那张猫图',
        isAtBot: true,
      }),
    );
    expect(w.adapter.outbound[4]?.request.media).toMatchObject({
      contentId: PHOTO_CONTENT_ID,
      mimeType: 'image/png',
    });

    const snapshots = w.handle.db.select().from(turnSnapshots).all();
    expect(snapshots.map((s) => s.uncalledSendAnomaly)).toEqual([false, true, false]);
    expect(snapshots.map((s) => JSON.parse(s.sentMessageIdsJson).length)).toEqual([3, 0, 2]);
  });
});

describe('outbound cleanup and the provider context', () => {
  it('drops fabricated sticker tags and repeated drafts, and keeps code in one message', () => {
    expect(
      cleanAndSplitDraftText(
        '刚跑完步先歇会，喝点水再说\n\n[表情: 小猫关心]\n\n刚跑完步先歇会，喝点水再说',
        true,
      ),
    ).toEqual(['刚跑完步先歇会，喝点水再说']);
    const options = [
      '方案 A：先升级数据库，再重启服务，停机十分钟',
      '方案 B：先重启服务，再升级数据库，停机十分钟',
      '是 every day 不是 everyday',
    ];
    expect(cleanAndSplitDraftText(options.join('\n\n'), true)).toEqual(options);
    expect(
      cleanAndSplitDraftText('代码在这里：\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```', true),
    ).toHaveLength(1);
  });

  it('splits into three messages at most, and into none when it is off', () => {
    const text = ['早', '吃了吗', '我刚起', '还有点困'].join('\n\n');
    expect(cleanAndSplitDraftText(text, true)).toEqual(['早', '吃了吗', '我刚起\n\n还有点困']);
    expect(cleanAndSplitDraftText(text, false)).toEqual([text]);
    const long = `${'长'.repeat(3999)}😀后面`;
    expect(cleanAndSplitDraftText(long, true)).toEqual(['长'.repeat(3999), '😀后面']);
  });

  it('strips old images and foreign thinking but keeps the current images', () => {
    const foreign: AssistantMessage = {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'secret', thinkingSignature: 'sig-google' },
        { type: 'text', text: '旧回复' },
      ],
      api: 'google-generative-ai',
      provider: 'google',
      model: 'gemini-3.5-flash',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: 2,
    };
    const input: AgentMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: '旧消息' },
          { type: 'image', data: 'base64old', mimeType: 'image/png' },
        ],
        timestamp: 1,
      },
      foreign,
      {
        role: 'user',
        content: [
          { type: 'text', text: '当前消息' },
          { type: 'image', data: 'base64current', mimeType: 'image/png' },
        ],
        timestamp: 3,
      },
    ];
    const out = transformContextForProvider(input, {
      activeProvider: 'example-openai',
      activeApi: 'openai-completions',
      activeModelId: 'example/chat-v1',
      injectToolTerminationClosure: true,
    });

    const partTypes = (m: AgentMessage | undefined) =>
      m && (m.role === 'user' || m.role === 'assistant') && Array.isArray(m.content)
        ? m.content.map((p) => p.type)
        : [];
    expect(partTypes(out[0])).toEqual(['text', 'text']);
    expect(partTypes(out[1])).toEqual(['text']);
    expect(partTypes(out[2])).toEqual(['text', 'image']);
    expect(input[0]?.role === 'user' && input[0].content).toHaveLength(2);
  });
});
