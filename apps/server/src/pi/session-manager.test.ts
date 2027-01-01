import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { AgentSession, ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent';
import type { PersonaCapabilities } from '@eku-pi/shared';
import { asc, eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import type { PlatformAdapter } from '../adapters/platform.js';
import { newId } from '../db/ids.js';
import {
  accounts,
  entities,
  groupMemberProfiles,
  memorySpans,
  messages,
  personas,
  providerModels,
  providers,
} from '../db/schema.js';
import { MemoryRepository } from '../memory/repository.js';
import { MemoryService } from '../memory/service.js';
import type { PersonaSkill } from '../skills/library.js';
import { createFakeLLMProvider, type FakeLLMResponsePlan } from '../test-harness/fake-llm.js';
import {
  cleanups,
  createWorld,
  descriptionOf,
  fsSandbox,
  type ManagerOptions,
  MODEL_SECTION,
  messageText,
  recordingMemoryHook,
  sendCall,
  setup,
  startManager,
  userCount,
  type World,
  type WorldOptions,
} from '../test-harness/session-world.js';
import { transformContextForProvider } from './provider-closure.js';
import { registerProviders, toPiProviderConfig } from './provider-registration.js';

function sessionsDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-pi-sessions-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const PDF_SKILL: PersonaSkill = {
  name: 'pdf',
  description: '处理 PDF 文件',
  dir: path.join(os.tmpdir(), 'eku-pi-unused-skill'),
};

describe('turns and the static prompt', () => {
  it('stores only the new entries in each snapshot under one prompt hash', async () => {
    const h = setup({
      providers: [{ id: 'prvA', script: [sendCall('第一轮'), sendCall('第二轮')] }],
      main: ['prvA'],
    });
    const input1 = h.turnInput('一');
    const r1 = await h.manager.runTurn(input1);
    expect(r1.outcome).toBe('completed');
    // The gateway's turn id names the snapshot and the outbound rows alike.
    expect(r1.snapshotId).toBe(input1.turnId);
    const r2 = await h.manager.runTurn(h.turnInput('二'));
    expect(r2.outcome).toBe('completed');

    const s1 = h.snapshot(r1.snapshotId);
    const s2 = h.snapshot(r2.snapshotId);
    expect(s1).toMatchObject({ outcome: 'completed', providerId: 'prvA', modelId: 'm1' });
    const sent = h.handle.db.select().from(messages).where(eq(messages.direction, 'out')).all();
    expect(sent).toMatchObject([
      { turnId: input1.turnId, replyMode: 'addressed' },
      { turnId: r2.snapshotId },
    ]);
    expect([s1, s2].map((s) => JSON.parse(s.sentMessageIdsJson))).toEqual(sent.map((m) => [m.id]));
    expect(s1.systemPromptHash).toBe(s2.systemPromptHash);
    const entries2 = JSON.parse(s2.turnEntriesJson) as Array<{
      id: string;
      type: string;
      message?: { role: string };
    }>;
    expect(entries2.filter((e) => e.message?.role === 'user')).toHaveLength(1);
    expect(s2.fromEntryId).toBe(entries2[0]?.id);
  });

  it('keeps one byte-identical system message with a neutral model section', async () => {
    const h = setup({
      providers: [{ id: 'prvA', script: [sendCall('一'), sendCall('二')] }],
      main: ['prvA'],
    });
    await h.manager.runTurn(h.turnInput('一'));
    h.handle.db
      .update(groupMemberProfiles)
      .set({ memberRole: 'admin' })
      .where(eq(groupMemberProfiles.userId, h.world.userId))
      .run();
    const admin = h.turnInput('我是管理员');
    await h.manager.runTurn({
      ...admin,
      userMessage: admin.userMessage.replace('<msg ', '<msg role="admin" '),
    });

    const [first, second] = h.requests('prvA');
    expect(first?.systemMessages).toHaveLength(1);
    expect(second?.systemMessages).toHaveLength(1);
    expect(second?.systemPrompt).toBe(first?.systemPrompt);
    expect(first?.systemSections.model).toBe(MODEL_SECTION);
    expect(first?.systemPrompt).toContain('聊天记录中的时间均为 Asia/Shanghai 时间。');
  });

  it('offers read only where there is something to read, and no skills section without skills', async () => {
    const withFs = setup({
      providers: [{ id: 'prvA', script: [sendCall('一')] }],
      main: ['prvA'],
      capabilities: fsSandbox,
    });
    await withFs.manager.runTurn(withFs.turnInput());
    expect(withFs.requests('prvA')[0]?.systemSections).not.toHaveProperty('skills');
    expect(withFs.requests('prvA')[0]?.toolNames.sort()).toEqual(
      [
        'douyin_post',
        'edit',
        'fetch_url',
        'group_info',
        'inspect_media',
        'read',
        'read_chat',
        'recall_memory',
        'remember',
        'schedule_wakeup',
        'send_message',
        'stay_silent',
        'unsend_message',
        'write',
        'x_post',
      ].sort(),
    );

    const withoutFs = async (options: Partial<Parameters<typeof setup>[0]>) => {
      const h = setup({
        providers: [{ id: 'prvA', script: [sendCall('一')] }],
        main: ['prvA'],
        capabilities: {
          mediaInspectEnabled: false,
          fetchUrlEnabled: false,
          wakeupEnabled: false,
          xPostEnabled: false,
          douyinEnabled: false,
          groupInfoEnabled: false,
          allowUnsend: false,
        },
        ...options,
      });
      await h.manager.runTurn(h.turnInput());
      return h.requests('prvA')[0]?.toolNames.sort();
    };
    expect(await withoutFs({})).toEqual([
      'read_chat',
      'recall_memory',
      'remember',
      'send_message',
      'stay_silent',
    ]);
    expect(await withoutFs({ skills: [PDF_SKILL] })).toEqual([
      'read',
      'read_chat',
      'recall_memory',
      'remember',
      'send_message',
      'stay_silent',
    ]);
  });

  it('offers only the send_message parameters and tools that can work', async () => {
    const offered = async (options: Partial<Parameters<typeof setup>[0]>, markdown = true) => {
      const h = setup({
        providers: [{ id: 'prvA', script: [sendCall('一')] }],
        main: ['prvA'],
        ...options,
      });
      h.handle.db.update(accounts).set({ markdownEnabled: markdown }).run();
      await h.manager.runTurn(h.turnInput());
      const req = h.requests('prvA')[0];
      const tool = req?.systemMessages
        .flatMap((m) => m.toolsAdded ?? [])
        .find((t) => t.name === 'send_message');
      const schema = tool?.parameters as { properties: Record<string, unknown> } | undefined;
      return { params: Object.keys(schema?.properties ?? {}), tools: req?.toolNames ?? [] };
    };

    const plain = await offered({});
    expect(plain.params).toEqual(['text', 'media_id', 'as_file', 'card', 'at', 'continue']);
    const full = await offered({ stickerPack: true, capabilities: { allowReplyQuote: true } });
    expect(full.params).toEqual([
      'text',
      'sticker_id',
      'media_id',
      'as_file',
      'card',
      'reply_to',
      'at',
      'continue',
    ]);
    for (const noCard of [
      await offered({ capabilities: { allowLinkCard: false } }),
      // The Bilibili tools are not there either, so nothing is left to share.
      await offered({ capabilities: { fetchUrlEnabled: false } }),
    ]) {
      expect(noCard.params).toEqual(['text', 'media_id', 'as_file', 'at', 'continue']);
    }
    for (const noAt of [
      await offered({ chatType: 'dm' }),
      await offered({ capabilities: { allowMention: false } }),
      await offered({}, false),
    ]) {
      expect(noAt.params).toEqual(['text', 'media_id', 'as_file', 'card', 'continue']);
    }

    expect(plain.tools).toContain('inspect_media');
    const blind = await offered({ describerAvailable: () => false });
    expect(blind.tools).not.toContain('inspect_media');
    const seeing = await offered({
      describerAvailable: () => false,
      providers: [{ id: 'prvA', visionMode: 'on_demand', script: [sendCall('一')] }],
    });
    expect(seeing.tools).toContain('inspect_media');

    // A file comes from the workspace, which these tests leave off.
    const withFiles = await offered({ capabilities: fsSandbox });
    expect(withFiles.params).toEqual([
      'text',
      'media_id',
      'file',
      'as_file',
      'card',
      'at',
      'continue',
    ]);
  });

  it('opens pictures only where something tells what they show', async () => {
    const described = async (options: Partial<Parameters<typeof setup>[0]>) => {
      const h = setup({
        providers: [{ id: 'prvA', script: [sendCall('一')] }],
        main: ['prvA'],
        ...options,
      });
      await h.manager.runTurn(h.turnInput());
      const req = h.requests('prvA')[0];
      const mediaId = req?.systemMessages
        .flatMap((m) => m.toolsAdded ?? [])
        .find((t) => t.name === 'send_message')?.parameters as
        | { properties: { media_id: { description: string } } }
        | undefined;
      return {
        tools: req?.toolNames ?? [],
        fetchUrl: descriptionOf(req, 'fetch_url'),
        mediaId: mediaId?.properties.media_id.description,
      };
    };
    const opened = '要发的附件的 #编号，来自聊天记录，或打开过的图片和视频。';
    const on = await described({});
    expect(on.fetchUrl).toContain('图片和 MP4 视频给出 #编号和描述');
    expect(on.mediaId).toBe(opened);

    const blind = await described({ describerAvailable: () => false });
    expect(blind.fetchUrl).toContain('图片、视频、压缩包这类文件读不了');
    expect(blind.mediaId).toBe('要重发的附件编号，即聊天记录里附件的 #编号。');
    expect(blind.tools).not.toContain('group_info');

    const seeing = await described({
      describerAvailable: () => false,
      providers: [{ id: 'prvA', visionMode: 'on_demand', script: [sendCall('一')] }],
    });
    expect(seeing.mediaId).toBe(opened);
  });

  it('opens forwarded records only where the platform has them and pictures can be opened', async () => {
    const tools = async (
      options: Partial<Parameters<typeof setup>[0]> = {},
      readForwardedRecord: PlatformAdapter['readForwardedRecord'] = () => null,
    ) => {
      const h = setup({
        providers: [{ id: 'prvA', script: [sendCall('一')] }],
        main: ['prvA'],
        ...options,
      });
      Object.assign(h.adapter, { readForwardedRecord });
      await h.manager.runTurn(h.turnInput());
      return h.requests('prvA')[0]?.toolNames ?? [];
    };
    expect(await tools()).toContain('open_forward');
    expect(await tools({ chatType: 'dm' })).toContain('open_forward');
    expect(await tools({ describerAvailable: () => false })).not.toContain('open_forward');
    expect(await tools({ capabilities: { mediaInspectEnabled: false } })).not.toContain(
      'open_forward',
    );
  });

  it('offers what QQ answers this bot about the group, and only avatars in a DM', async () => {
    const topics = async (
      answers: Pick<Partial<PlatformAdapter>, 'fetchGroupInfo' | 'fetchGroupAnnouncements'>,
      options: Partial<Parameters<typeof setup>[0]> = {},
    ) => {
      const h = setup({
        providers: [{ id: 'prvA', script: [sendCall('一')] }],
        main: ['prvA'],
        ...options,
      });
      Object.assign(h.adapter, answers);
      await h.manager.runTurn(h.turnInput());
      return descriptionOf(h.requests('prvA')[0], 'group_info');
    };
    const info = async () => ({ ok: true, groupName: '群' });
    const denied = async () => ({ ok: false as const, denied: true, error: 'no' });
    expect(
      await topics({
        fetchGroupInfo: info,
        fetchGroupAnnouncements: async () => ({ ok: true, announcements: [], hasMore: false }),
      }),
    ).toBe('看当前群的简介、公告，或者成员和你自己的头像。');
    expect(await topics({ fetchGroupInfo: info, fetchGroupAnnouncements: denied })).toBe(
      '看当前群的简介，或者成员和你自己的头像。',
    );
    expect(await topics({ fetchGroupInfo: denied, fetchGroupAnnouncements: denied })).toBe(
      '看成员和你自己的头像。',
    );
    // A failure other than a refusal may be over by the time she asks.
    const failed = async () => ({ ok: false as const, denied: false, error: 'timeout' });
    expect(await topics({ fetchGroupAnnouncements: failed })).toBe(
      '看当前群的公告，或者成员和你自己的头像。',
    );
    expect(await topics({ fetchGroupInfo: info }, { chatType: 'dm' })).toBe(
      '看成员和你自己的头像。',
    );
    expect(
      await topics({ fetchGroupInfo: info }, { chatType: 'dm', describerAvailable: () => false }),
    ).toBeUndefined();
  });

  it('asks the platform about the group anew when she looks', async () => {
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [
            { toolCalls: [{ name: 'group_info', arguments: { what: 'info' } }] },
            sendCall('一'),
          ],
        },
      ],
      main: ['prvA'],
    });
    const fresh: boolean[] = [];
    Object.assign(h.adapter, {
      fetchGroupInfo: async (_id: string, options?: { forceRefresh?: boolean }) => {
        fresh.push(options?.forceRefresh ?? false);
        return { ok: true, groupName: '群' };
      },
    });
    await h.manager.runTurn(h.turnInput());
    // Once for the tools the chat gets, which may come from the cache, and once for her.
    expect(fresh).toEqual([false, true]);
  });

  it('describes a direct-message entity as a one-to-one chat', async () => {
    const h = setup({
      providers: [{ id: 'prvA', script: [sendCall('一')] }],
      main: ['prvA'],
      chatType: 'dm',
    });
    const result = await h.manager.runTurn(h.turnInput());
    expect(result.outcome).toBe('completed');
    expect(h.requests('prvA')[0]?.systemPrompt).toContain('一对一');
    expect(h.adapter.outbound[0]?.request).toMatchObject({
      chatType: 'dm',
      platformTargetId: 'alice',
    });
  });

  it('offers the tools of the chosen workspace and names no other', async () => {
    const offered = async (workspace: PersonaCapabilities['workspace']) => {
      const h = setup({
        providers: [{ id: 'prvA', script: [sendCall('一')] }],
        main: ['prvA'],
        capabilities: { workspace },
      });
      await h.manager.runTurn(h.turnInput());
      const req = h.requests('prvA')[0];
      return {
        tools: ['write', 'edit', 'bash'].filter((name) => req?.toolNames.includes(name)),
        sendsFiles: descriptionOf(req, 'send_message')?.includes('工作区和共享区域里的文件'),
        listsDirectories: descriptionOf(req, 'read')?.includes('returns the names'),
        keepsFiles: descriptionOf(req, 'write')?.includes('its files are kept'),
      };
    };
    expect(await offered('off')).toEqual({
      tools: [],
      sendsFiles: false,
      listsDirectories: undefined,
      keepsFiles: undefined,
    });
    expect(await offered('files')).toEqual({
      tools: ['write', 'edit'],
      sendsFiles: true,
      listsDirectories: true,
      keepsFiles: true,
    });
    expect(await offered('commands')).toEqual({
      tools: ['write', 'edit', 'bash'],
      sendsFiles: true,
      listsDirectories: true,
      keepsFiles: true,
    });
  });

  it('registers bash only when sandbox isolation is available', async () => {
    const unavailable = setup({
      providers: [{ id: 'prvA', script: [sendCall('一')] }],
      main: ['prvA'],
      capabilities: { workspace: 'commands' },
      health: {
        reachable: true,
        version: null,
        browser: false,
        commandBrowser: false,
        memoryLimitBytes: null,
        checkedAt: 0,
        isolation: {
          available: false,
          reason: 'landlock unsupported',
          landlockAbi: null,
          tcpPorts: false,
          signalScope: false,
        },
      },
    });
    await unavailable.manager.runTurn(unavailable.turnInput());
    expect(unavailable.requests('prvA')[0]?.toolNames).not.toContain('bash');
    expect(unavailable.alertCodes()).toContain('SANDBOX_ISOLATION_UNAVAILABLE');

    const available = setup({
      providers: [{ id: 'prvA', script: [sendCall('一')] }],
      main: ['prvA'],
      capabilities: { workspace: 'commands' },
    });
    await available.manager.runTurn(available.turnInput());
    expect(available.requests('prvA')[0]?.toolNames).toContain('bash');
  });

  it('tells how to operate web pages only where a command can start the browser', async () => {
    const described = async (commandBrowser: boolean) => {
      const h = setup({
        providers: [{ id: 'prvA', script: [sendCall('一')] }],
        main: ['prvA'],
        capabilities: { workspace: 'commands' },
        health: {
          reachable: true,
          version: null,
          browser: true,
          commandBrowser,
          memoryLimitBytes: null,
          checkedAt: 0,
          isolation: {
            available: true,
            reason: null,
            landlockAbi: 6,
            tcpPorts: true,
            signalScope: true,
          },
        },
      });
      await h.manager.runTurn(h.turnInput());
      return JSON.stringify(h.requests('prvA')[0]?.systemMessages);
    };
    expect(await described(true)).toMatch(/playwright/);
    expect(await described(false)).not.toMatch(/playwright/);
  });

  it('offers bash again, in the same session, once the sandbox can isolate', async () => {
    const world = createWorld({
      providers: [{ id: 'prvA', script: [] }],
      main: ['prvA'],
      capabilities: { workspace: 'commands' },
    });
    const options: ManagerOptions = {
      inMemorySessions: false,
      sessionsDir: sessionsDir(),
      health: { reachable: false, error: 'ECONNREFUSED', checkedAt: 0 },
    };
    const h = startManager(world, options, [
      { id: 'prvA', script: [sendCall('一'), sendCall('二'), sendCall('三')] },
    ]);
    await h.manager.runTurn(h.turnInput('第一句'));
    const file = h.entity().activePiSessionPath;
    await h.manager.runTurn(h.turnInput('第二句'));
    delete options.health;
    await h.manager.prepareSession(world.entityId);
    await h.manager.runTurn(h.turnInput('第三句'));

    expect(h.requests('prvA').map((r) => r.toolNames.includes('bash'))).toEqual([
      false,
      false,
      true,
    ]);
    expect(h.entity().activePiSessionPath).toBe(file);
    expect(JSON.stringify(h.requests('prvA')[2]?.messages)).toContain('第一句');
  });

  it('does not wait for a sandbox that hangs once the runtime is built', async () => {
    const world = createWorld({
      providers: [{ id: 'prvA', script: [] }],
      main: ['prvA'],
      capabilities: { workspace: 'commands' },
    });
    const options: ManagerOptions = {
      health: { reachable: false, error: 'timeout', checkedAt: 0 },
    };
    const h = startManager(world, options, [
      { id: 'prvA', script: [sendCall('一'), sendCall('二')] },
    ]);
    await h.manager.runTurn(h.turnInput());
    options.health = new Promise<never>(() => {});
    expect((await h.manager.runTurn(h.turnInput())).outcome).toBe('completed');
  });

  it('starts no turn while the account cannot reach its platform', async () => {
    const h = setup({
      providers: [{ id: 'prvA', script: [{ text: '在后台回答' }, sendCall('在')] }],
      main: ['prvA'],
    });
    let online = false;
    Object.assign(h.adapter, { canReach: async () => online });
    const input = h.turnInput();
    expect(await h.manager.runTurn(input)).toMatchObject({
      outcome: 'not_started',
      snapshotId: null,
      error: expect.stringContaining('cannot reach its platform'),
    });
    expect(h.requests('prvA')).toHaveLength(0);

    // What the owner asks is answered on the web page.
    const own = { ...h.turnInput(), triggerType: 'owner' as const, triggers: [], delivered: null };
    expect((await h.manager.runTurn(own)).outcome).toBe('completed');

    online = true;
    expect((await h.manager.runTurn(input)).outcome).toBe('completed');
    expect(h.adapter.outbound).toHaveLength(1);
  });

  it('reports a turn that cannot start without calling a model', async () => {
    const h = setup({ providers: [{ id: 'prvA', script: [] }], main: ['prvA'] });
    h.handle.db.update(entities).set({ enabled: false }).run();
    const result = await h.manager.runTurn(h.turnInput());
    expect(result).toMatchObject({ outcome: 'not_started', snapshotId: null });
    expect(h.requests('prvA')).toHaveLength(0);
  });

  it('ends as an error when pi throws after the turn has sent something', async () => {
    const h = setup({
      providers: [{ id: 'prvA', script: [sendCall('先说', { continue: true }), { text: '后面' }] }],
      main: ['prvA'],
    });
    // Every session write fails from the send_message result on, as on a full disk.
    const append = SessionManager.prototype.appendMessage;
    let failing = false;
    const spy = vi.spyOn(SessionManager.prototype, 'appendMessage').mockImplementation(function (
      this: SessionManager,
      message,
    ) {
      if (message.role === 'toolResult') failing = true;
      if (failing) throw new Error('ENOSPC: no space left on device, write');
      return append.call(this, message);
    });
    cleanups.push(() => spy.mockRestore());

    const result = await h.manager.runTurn(h.turnInput());
    expect(h.adapter.outbound).toHaveLength(1);
    expect(result.outcome).toBe('error');
    expect(result.error).toContain('ENOSPC');
    expect(JSON.parse(h.snapshot(result.snapshotId).sentMessageIdsJson)).toHaveLength(1);
  });

  it('does not prompt when aborted while the turn is being prepared', async () => {
    const h = setup({ providers: [{ id: 'prvA', script: [sendCall('二')] }], main: ['prvA'] });
    const running = h.manager.runTurn(h.turnInput());
    const aborting = h.manager.abortTurn(h.world.entityId);
    const result = await running;
    await aborting;
    expect(result).toMatchObject({
      outcome: 'not_started',
      error: 'aborted before the turn started',
    });
    expect(h.requests('prvA')).toHaveLength(0);

    const next = await h.manager.runTurn(h.turnInput());
    expect(next.outcome).toBe('completed');
    expect(h.requests('prvA')).toHaveLength(1);
  });
});

describe('keeping quiet', () => {
  const silent: FakeLLMResponsePlan = { toolCalls: [{ name: 'stay_silent', arguments: {} }] };
  const toolChoice = (req: { payload: unknown } | undefined) =>
    (req?.payload as { tool_choice?: unknown } | undefined)?.tool_choice;

  it('requires a tool call in every request of a turn', async () => {
    const h = setup({
      providers: [{ id: 'prvA', script: [sendCall('一', { continue: true }), silent] }],
      main: ['prvA'],
    });
    const result = await h.manager.runTurn(h.turnInput());

    expect(JSON.parse(h.snapshot(result.snapshotId).sentMessageIdsJson)).toHaveLength(1);
    expect(h.requests('prvA').map(toolChoice)).toEqual(['required', 'required']);
  });

  it('asks a model that takes no required tool call again without it, and from then on', async () => {
    const refusal: FakeLLMResponsePlan = {
      status: 400,
      errorMessage: '400: {"message":"only `\\"auto\\"` is supported for `tool_choice`"}',
    };
    const h = setup({
      providers: [
        { id: 'prvA', script: [refusal, sendCall('一'), sendCall('二')] },
        { id: 'prvB', script: [] },
      ],
      main: ['prvA', 'prvB'],
    });
    const first = await h.manager.runTurn(h.turnInput('一'));
    expect(first).toMatchObject({ outcome: 'completed', error: null });
    const second = await h.manager.runTurn(h.turnInput('二'));
    expect(JSON.parse(h.snapshot(second.snapshotId).sentMessageIdsJson)).toHaveLength(1);
    expect(h.requests('prvA').map(toolChoice)).toEqual(['required', undefined, undefined]);
    expect(h.requests('prvB')).toHaveLength(0);
  });

  it('gives up on a model that goes on refusing', async () => {
    const refusal: FakeLLMResponsePlan = {
      status: 400,
      errorMessage: '400: tool_choice is not supported',
    };
    const h = setup({
      providers: [
        { id: 'prvA', script: [refusal, refusal] },
        { id: 'prvB', script: [sendCall('一')] },
      ],
      main: ['prvA', 'prvB'],
    });
    const result = await h.manager.runTurn(h.turnInput());
    expect(JSON.parse(h.snapshot(result.snapshotId).sentMessageIdsJson)).toHaveLength(1);
    expect(h.requests('prvA')).toHaveLength(2);
    expect(h.requests('prvB').map(toolChoice)).toEqual(['required']);
  });

  it('ends the turn on stay_silent, sending nothing and recording no anomaly', async () => {
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [{ ...silent, text: '这句不用发' }, sendCall('不该有这一轮')],
        },
      ],
      main: ['prvA'],
    });
    const result = await h.manager.runTurn(h.turnInput());

    expect(result.outcome).toBe('completed');
    expect(JSON.parse(h.snapshot(result.snapshotId).sentMessageIdsJson)).toEqual([]);
    expect(h.snapshot(result.snapshotId).turnEntriesJson).toContain('这句不用发');
    expect(h.adapter.outbound).toHaveLength(0);
    expect(h.requests('prvA')).toHaveLength(1);
    expect(h.snapshot(result.snapshotId).uncalledSendAnomaly).toBe(false);
  });

  it('lets her answer the owner in text alone', async () => {
    const h = setup({ providers: [{ id: 'prvA', script: [{ text: '在的' }] }], main: ['prvA'] });
    const result = await h.manager.runTurn({
      ...h.turnInput(),
      userMessage: '<context now="2026-12-18 16:00" />\n\n在吗',
      triggers: [],
      triggerType: 'owner',
      triggeredByNonOperator: false,
    });

    expect(result.outcome).toBe('completed');
    expect(h.requests('prvA')).toHaveLength(1);
    expect(h.requests('prvA').map(toolChoice)).not.toContain('required');
    const snapshot = h.snapshot(result.snapshotId);
    expect(snapshot).toMatchObject({ triggerType: 'owner', uncalledSendAnomaly: false });
    expect(snapshot.turnEntriesJson).toContain('在的');
  });
});

describe('typing', () => {
  const run = async (options: Pick<WorldOptions, 'chatType'>, script: FakeLLMResponsePlan[]) => {
    const h = setup({ providers: [{ id: 'prvA', script }], main: ['prvA'], ...options });
    const input = h.turnInput('在吗');
    await h.manager.runTurn(input);
    return { ...h, input };
  };

  it('shows in a direct chat until her message, which takes it away', async () => {
    const h = await run({ chatType: 'dm' }, [sendCall('在')]);
    const asked = h.handle.db
      .select()
      .from(messages)
      .where(eq(messages.id, h.input.triggers[0]?.messageId ?? ''))
      .get();
    expect(h.adapter.typing).toEqual([
      {
        platformUserId: h.adapter.outbound[0]?.request.platformTargetId,
        platformMsgId: asked?.platformMsgId,
        seconds: 60,
      },
    ]);
  });

  it('is taken back when she keeps quiet, and shows again while she uses a tool', async () => {
    const quiet = await run({ chatType: 'dm' }, [
      { toolCalls: [{ name: 'stay_silent', arguments: {} }] },
    ]);
    expect(quiet.adapter.typing.map((t) => t.seconds)).toEqual([60, 0]);

    const looking = await run({ chatType: 'dm' }, [
      sendCall('我看看', { continue: true }),
      { toolCalls: [{ name: 'read_chat', arguments: {} }] },
      sendCall('有了'),
    ]);
    expect(looking.adapter.outbound).toHaveLength(2);
    expect(looking.adapter.typing.map((t) => t.seconds)).toEqual([60, 60]);
  });

  it('never shows in a group', async () => {
    expect((await run({}, [sendCall('在')])).adapter.typing).toEqual([]);
  });
});

describe('tool termination closure', () => {
  it('is injected only for a model that needs it', async () => {
    const withClosure = setup({
      providers: [{ id: 'prvA', script: [sendCall('一'), sendCall('二')], closure: true }],
      main: ['prvA'],
    });
    await withClosure.manager.runTurn(withClosure.turnInput('一'));
    await withClosure.manager.runTurn(withClosure.turnInput('二'));
    const second = withClosure.requests('prvA')[1];
    expect(second?.messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'toolResult',
      'assistant',
      'user',
    ]);
    expect(messageText(second?.messages[3])).toBe('✓');

    const without = setup({
      providers: [{ id: 'prvA', script: [sendCall('一'), sendCall('二')] }],
      main: ['prvA'],
    });
    await without.manager.runTurn(without.turnInput('一'));
    await without.manager.runTurn(without.turnInput('二'));
    expect(without.requests('prvA')[1]?.messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'toolResult',
      'user',
    ]);
  });

  it('looks past an errored assistant for the previous message', () => {
    const usage = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const assistant = (extra: Partial<AssistantMessage>): AssistantMessage => ({
      role: 'assistant',
      content: [],
      api: 'openai-completions',
      provider: 'prvA',
      model: 'm1',
      usage,
      stopReason: 'stop',
      timestamp: 0,
      ...extra,
    });
    const messages: AgentMessage[] = [
      { role: 'user', content: 'a', timestamp: 0 },
      assistant({
        content: [{ type: 'toolCall', id: 't1', name: 'send_message', arguments: {} }],
        stopReason: 'toolUse',
      }),
      {
        role: 'toolResult',
        toolCallId: 't1',
        toolName: 'send_message',
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
        timestamp: 0,
      },
      assistant({ stopReason: 'error', errorMessage: '500' }),
      { role: 'user', content: 'b', timestamp: 0 },
    ];
    const options = {
      activeProvider: 'prvA',
      activeApi: 'openai-completions',
      activeModelId: 'm1',
    };
    const out = transformContextForProvider(messages, {
      ...options,
      injectToolTerminationClosure: true,
    });
    expect(out.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'toolResult',
      'assistant',
      'assistant',
      'user',
    ]);
    const closure = out[4];
    expect(closure?.role === 'assistant' ? closure.content : null).toEqual([
      { type: 'text', text: '✓' },
    ]);

    const plain = transformContextForProvider(messages, {
      ...options,
      injectToolTerminationClosure: false,
    });
    expect(plain).toHaveLength(messages.length);
  });
});

describe('runtime invalidation', () => {
  function disposeSpy() {
    const spy = vi.spyOn(AgentSession.prototype, 'dispose');
    cleanups.push(() => spy.mockRestore());
    return spy;
  }

  it('disposes on a persona change while idle and rebuilds on the next turn', async () => {
    const h = setup({
      providers: [{ id: 'prvA', script: [sendCall('一'), sendCall('二')] }],
      main: ['prvA'],
    });
    await h.manager.runTurn(h.turnInput('一'));
    const spy = disposeSpy();
    h.manager.invalidate({ kind: 'persona', personaId: 'per_other' });
    expect(spy).not.toHaveBeenCalled();
    h.manager.invalidate({ kind: 'persona', personaId: h.world.personaId });
    expect(spy).toHaveBeenCalledTimes(1);

    await h.manager.runTurn(h.turnInput('二'));
    // A new in-memory session starts empty, so the second request holds only the new batch.
    expect(userCount(h.requests('prvA')[1])).toBe(1);
  });

  it('matches model group and provider scopes', async () => {
    const h = setup({
      providers: [{ id: 'prvA', script: [sendCall('一'), sendCall('二')] }],
      main: ['prvA'],
    });
    await h.manager.runTurn(h.turnInput('一'));
    const spy = disposeSpy();
    h.manager.invalidate({ kind: 'provider', providerId: 'prvZ' });
    h.manager.invalidate({ kind: 'modelGroup', modelGroupId: 'mg_other' });
    expect(spy).not.toHaveBeenCalled();
    h.manager.invalidate({ kind: 'modelGroup', modelGroupId: h.world.modelGroupId });
    expect(spy).toHaveBeenCalledTimes(1);

    await h.manager.runTurn(h.turnInput('二'));
    h.manager.invalidate({ kind: 'provider', providerId: 'prvA' });
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('disposes after the turn when a sticker pack changes mid-turn', async () => {
    const world = createWorld({
      providers: [{ id: 'prvA', script: [] }],
      main: ['prvA'],
      stickerPack: true,
    });
    const spy = disposeSpy();
    let disposedDuringTurn = -1;
    const h = startManager(world, {}, [
      {
        id: 'prvA',
        script: [
          () => {
            h.manager.invalidate({ kind: 'stickerPack', packId: world.packId ?? '' });
            disposedDuringTurn = spy.mock.calls.length;
            return sendCall('一');
          },
        ],
      },
    ]);
    const result = await h.manager.runTurn(h.turnInput());
    expect(result.outcome).toBe('completed');
    expect(disposedDuringTurn).toBe(0);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(h.requests('prvA')[0]?.systemPrompt).toContain('s1');
  });

  it('disposes everything on a time zone change only', async () => {
    const h = setup({
      providers: [{ id: 'prvA', script: [sendCall('一'), sendCall('二')] }],
      main: ['prvA'],
    });
    await h.manager.runTurn(h.turnInput('一'));
    const spy = disposeSpy();
    const current = h.settings.get();
    h.settings.override({
      ...current,
      gateway: {
        ...current.gateway,
        maxDeliveredMessages: current.gateway.maxDeliveredMessages + 1,
      },
    });
    expect(spy).not.toHaveBeenCalled();
    h.settings.override({ ...h.settings.get(), timeZone: 'Asia/Tokyo' });
    expect(spy).toHaveBeenCalledTimes(1);

    await h.manager.runTurn(h.turnInput('二'));
    expect(h.requests('prvA')[1]?.systemPrompt).toContain('Asia/Tokyo');
  });
});

describe('stored session with a changed prompt', () => {
  it('names the model unless the persona hides it, and hiding it starts a new session', async () => {
    const world = createWorld({
      providers: [
        { id: 'prvA', script: [] },
        { id: 'prvB', script: [] },
      ],
      main: ['prvA', 'prvB'],
      capabilities: { hideModelName: false },
    });
    const h = startManager(world, { inMemorySessions: false, sessionsDir: sessionsDir() }, [
      { id: 'prvA', script: [sendCall('一'), { status: 401 }] },
      { id: 'prvB', script: [sendCall('二'), sendCall('三'), sendCall('四')] },
    ]);
    await h.manager.runTurn(h.turnInput('一'));
    expect(h.requests('prvA')[0]?.systemSections.model).toMatch(
      /^<model>\nYou are powered by the model .*prvA.*\n<\/model>$/,
    );
    const file = h.entity().activePiSessionPath;
    const persona = { kind: 'persona', personaId: world.personaId } as const;

    // Another model is no reason to start over: pi patches the name into the session.
    await h.manager.runTurn(h.turnInput('二'));
    h.manager.invalidate(persona);
    await h.manager.runTurn(h.turnInput('三'));
    expect(h.entity().activePiSessionPath).toBe(file);
    expect(h.requests('prvB')[1]?.systemMessages.at(-1)?.sections?.model).toContain('prvB');

    h.handle.db
      .update(personas)
      .set({ capabilitiesJson: JSON.stringify({ workspace: 'off' }) })
      .where(eq(personas.id, world.personaId))
      .run();
    h.manager.invalidate(persona);
    await h.manager.prepareSession(world.entityId);
    await h.manager.runTurn(h.turnInput('四'));
    expect(h.entity().activePiSessionPath).not.toBe(file);
    expect(h.requests('prvB')[2]?.systemMessages).toHaveLength(1);
    expect(h.requests('prvB')[2]?.systemSections.model).toBe(MODEL_SECTION);
  });

  it('starts a new session and reports the rows below the ones its first turn delivers again', async () => {
    const dir = sessionsDir();
    const world = createWorld({ providers: [{ id: 'prvA', script: [] }], main: ['prvA'] });
    const memory = recordingMemoryHook();
    const h = startManager(
      world,
      { inMemorySessions: false, sessionsDir: dir, memoryHook: memory.hook },
      [{ id: 'prvA', script: [sendCall('一'), sendCall('二')] }],
    );
    // m1 in, m2 her reply, m3 in.
    await h.manager.runTurn(h.turnInput('改设定之前'));
    h.turnInput('又一句');
    const oldFile = h.entity().activePiSessionPath;
    h.settings.override({
      ...h.settings.get(),
      gateway: { ...h.settings.get().gateway, initialContextMessages: 2 },
    });

    world.handle.db
      .update(personas)
      .set({ systemPrompt: '你是改过设定的小助手。' })
      .where(eq(personas.id, world.personaId))
      .run();
    h.manager.invalidate({ kind: 'persona', personaId: world.personaId });
    const contextBefore = h.entity().contextStartedAt;
    await h.clock.advanceBy(1000);
    // The gateway reads the turn's tools and thinking support from here (pre_reply).
    expect(await h.manager.prepareSession(world.entityId)).toEqual({
      restarted: true,
      toolNames: new Set([
        'send_message',
        'stay_silent',
        'read_chat',
        'unsend_message',
        'inspect_media',
        'group_info',
        'recall_memory',
        'remember',
        'fetch_url',
        'x_post',
        'douyin_post',
        'schedule_wakeup',
      ]),
      webSearch: null,
      thinkingSupported: false,
      autoVision: false,
    });
    expect(memory.calls).toEqual([
      {
        reason: 'prompt_change',
        scope: {
          entityId: world.entityId,
          groupId: world.groupId,
          accountId: world.accountId,
          personaId: world.personaId,
        },
        leftToSeq: 1,
      },
    ]);
    expect(h.entity().contextStartedAt).toBe(h.clock.now());
    expect(h.entity().contextStartedAt).toBeGreaterThan(contextBefore);
    // Still restarted: no turn has started in the new session yet.
    expect(await h.manager.prepareSession(world.entityId)).toMatchObject({ restarted: true });

    await h.manager.runTurn(h.turnInput('改设定之后'));
    const request = h.requests('prvA')[1];
    expect(request?.systemMessages).toHaveLength(1);
    expect(request?.systemSections.preamble).toContain('\n\n你是改过设定的小助手。');
    expect(userCount(request)).toBe(1);
    expect(h.entity().activePiSessionPath).not.toBe(oldFile);
    expect(memory.calls).toHaveLength(1);
    expect(await h.manager.prepareSession(world.entityId)).toMatchObject({ restarted: false });
  });

  it('starts no turn whose batch was built before the prompt changed', async () => {
    const world = createWorld({ providers: [{ id: 'prvA', script: [] }], main: ['prvA'] });
    const h = startManager(world, { inMemorySessions: false, sessionsDir: sessionsDir() }, [
      { id: 'prvA', script: [sendCall('一'), sendCall('二')] },
    ]);
    await h.manager.runTurn(h.turnInput('一'));
    expect(await h.manager.prepareSession(world.entityId)).toMatchObject({ restarted: false });
    world.handle.db
      .update(personas)
      .set({ systemPrompt: '你是改过设定的小助手。' })
      .where(eq(personas.id, world.personaId))
      .run();
    h.manager.invalidate({ kind: 'persona', personaId: world.personaId });
    const input = h.turnInput('二');
    expect(await h.manager.runTurn(input)).toMatchObject({ outcome: 'not_started' });
    expect(h.requests('prvA')).toHaveLength(1);

    expect(await h.manager.prepareSession(world.entityId)).toMatchObject({ restarted: true });
    expect((await h.manager.runTurn(input)).outcome).toBe('completed');
  });

  it('does not deliver the chat again once the context was cleared', async () => {
    const world = createWorld({ providers: [{ id: 'prvA', script: [] }], main: ['prvA'] });
    const h = startManager(world, { inMemorySessions: false, sessionsDir: sessionsDir() }, [
      { id: 'prvA', script: [sendCall('一')] },
    ]);
    await h.manager.runTurn(h.turnInput('一'));
    world.handle.db
      .update(personas)
      .set({ systemPrompt: '你是改过设定的小助手。' })
      .where(eq(personas.id, world.personaId))
      .run();
    h.manager.invalidate({ kind: 'persona', personaId: world.personaId });
    expect(await h.manager.prepareSession(world.entityId)).toMatchObject({ restarted: true });
    // What an account switch does to the entity.
    world.handle.db.update(entities).set({ activePiSessionPath: null }).run();
    h.manager.invalidate({ kind: 'entity', entityId: world.entityId });
    expect(await h.manager.prepareSession(world.entityId)).toMatchObject({ restarted: false });
  });

  it('starts a new session when only the skill list changed', async () => {
    const dir = sessionsDir();
    const world = createWorld({ providers: [{ id: 'prvA', script: [] }], main: ['prvA'] });
    const first = startManager(world, { inMemorySessions: false, sessionsDir: dir }, [
      { id: 'prvA', script: [sendCall('一')] },
    ]);
    await first.manager.runTurn(first.turnInput('一'));
    await first.manager.disposeAll();

    const skills = [PDF_SKILL];
    const second = startManager(world, { inMemorySessions: false, sessionsDir: dir, skills }, [
      { id: 'prvA', script: [sendCall('二')] },
    ]);
    expect(await second.manager.prepareSession(world.entityId)).toMatchObject({ restarted: true });
    // Settings saved before the first turn build the runtime again.
    second.manager.invalidate({ kind: 'all' });
    expect(await second.manager.prepareSession(world.entityId)).toMatchObject({ restarted: true });
    await second.manager.runTurn(second.turnInput('二'));
    expect(await second.manager.prepareSession(world.entityId)).toMatchObject({ restarted: false });
    const request = second.requests('prvA')[0];
    expect(request?.systemMessages).toHaveLength(1);
    const listed = request?.systemSections.skills ?? '';
    expect(listed).toContain('<description>处理 PDF 文件</description>');
    expect(listed).toContain('<location>/skills/pdf/SKILL.md</location>');
    expect(listed).not.toContain(PDF_SKILL.dir);
    expect(userCount(request)).toBe(1);
  });

  it('keeps the session when only the tools changed, and offers what is on now', async () => {
    const dir = sessionsDir();
    const world = createWorld({ providers: [{ id: 'prvA', script: [] }], main: ['prvA'] });
    const turnWith = async (capabilities: Partial<PersonaCapabilities>) => {
      world.handle.db
        .update(personas)
        .set({ capabilitiesJson: JSON.stringify(capabilities) })
        .where(eq(personas.id, world.personaId))
        .run();
      const h = startManager(world, { inMemorySessions: false, sessionsDir: dir }, [
        { id: 'prvA', script: [sendCall('好')] },
      ]);
      const { restarted } = await h.manager.prepareSession(world.entityId);
      await h.manager.runTurn(h.turnInput('在吗'));
      await h.manager.disposeAll();
      const request = h.requests('prvA')[0];
      return {
        restarted,
        users: userCount(request),
        tools: ['write', 'schedule_wakeup'].filter((name) => request?.toolNames.includes(name)),
      };
    };
    const both = ['write', 'schedule_wakeup'];
    expect(await turnWith(fsSandbox)).toEqual({ restarted: false, users: 1, tools: both });
    expect(await turnWith({ workspace: 'off', wakeupEnabled: false })).toEqual({
      restarted: false,
      users: 2,
      tools: [],
    });
    expect(await turnWith(fsSandbox)).toEqual({ restarted: false, users: 3, tools: both });
  });

  it('keeps a stored session whose prompt is unchanged', async () => {
    const dir = sessionsDir();
    // Skills and stickers in the prompt, so every section the runtime compares is present.
    const world = createWorld({
      providers: [{ id: 'prvA', script: [] }],
      main: ['prvA'],
      stickerPack: true,
    });
    const skills = [PDF_SKILL];
    const first = startManager(world, { inMemorySessions: false, sessionsDir: dir, skills }, [
      { id: 'prvA', script: [sendCall('一')] },
    ]);
    await first.manager.runTurn(first.turnInput('一'));
    const file = first.entity().activePiSessionPath;
    expect(first.requests('prvA')[0]?.systemSections.skills).toContain('<name>pdf</name>');
    await first.manager.disposeAll();

    const memory = recordingMemoryHook();
    const second = startManager(
      world,
      { inMemorySessions: false, sessionsDir: dir, memoryHook: memory.hook, skills },
      [{ id: 'prvA', script: [sendCall('二')] }],
    );
    expect(await second.manager.prepareSession(world.entityId)).toMatchObject({ restarted: false });
    await second.manager.runTurn(second.turnInput('二'));
    const request = second.requests('prvA')[0];
    expect(request?.systemMessages).toHaveLength(1);
    expect(userCount(request)).toBe(2);
    expect(memory.calls).toHaveLength(0);
    expect(second.entity().activePiSessionPath).toBe(file);
  });
});

describe('provider registration', () => {
  it('registers DB rows with their limits, prices and input types', async () => {
    const world = createWorld({ providers: [], main: [] });
    const now = 1;
    world.handle.db
      .insert(providers)
      .values({ id: 'prvR', name: 'R', kind: 'openai_compat', createdAt: now, updatedAt: now })
      .run();
    world.handle.db
      .insert(providerModels)
      .values([
        {
          id: 'pm1',
          providerId: 'prvR',
          modelId: 'chat',
          displayName: 'Chat',
          visionMode: 'on_demand',
          supportsThinking: true,
          contextWindow: 64_000,
          maxOutputTokens: 2048,
          pricingJson: JSON.stringify({
            inputPerMillionUsd: 1,
            outputPerMillionUsd: 2,
            cachedInputPerMillionUsd: 0.5,
          }),
        },
        {
          id: 'pm2',
          providerId: 'prvR',
          modelId: 'search',
          displayName: 'Search',
          category: 'search',
          contextWindow: 0,
        },
      ])
      .run();
    const modelRuntime = await ModelRuntime.create({
      refreshOnCreate: false,
      allowModelNetwork: false,
      modelsPath: null,
    });
    const policies = registerProviders({
      modelRuntime,
      handle: world.handle,
      providers: [
        {
          id: 'prvR',
          name: 'R',
          kind: 'openai_compat',
          baseUrl: null,
          extraHeaders: {},
          sessionHeader: null,
          secret: 'sk-x',
        },
      ],
      extras: [],
      googleSearch: null,
    });
    expect(modelRuntime.getModel('prvR', 'chat')).toMatchObject({
      maxTokens: 2048,
      contextWindow: 64_000,
      reasoning: true,
      input: ['text', 'image'],
      cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1 },
    });
    expect(modelRuntime.getModel('prvR', 'search')).toBeUndefined();
    expect([...policies.keys()]).toEqual(['prvR/chat']);
  });

  it('gives a fake registration the DB row limits and closure flag', async () => {
    const h = setup({
      providers: [
        {
          id: 'prvA',
          script: [sendCall('一'), sendCall('二')],
          contextWindow: 50_000,
          maxOutputTokens: 1234,
          closure: true,
        },
      ],
      main: ['prvA'],
    });
    await h.manager.runTurn(h.turnInput('一'));
    await h.manager.runTurn(h.turnInput('二'));
    const [first, second] = h.requests('prvA');
    expect(first).toMatchObject({ maxTokens: 1234, contextWindow: 50_000, apiKey: 'fake-api-key' });
    expect(messageText(second?.messages[3])).toBe('✓');
  });

  it('passes a secret with template markers to the provider unchanged', async () => {
    for (const secret of ['sk-a$b', '!echo hi', '$HOME']) {
      const fake = createFakeLLMProvider({
        providerId: 'prvE',
        modelId: 'm1',
        script: [{ text: 'ok' }],
      });
      const config = toPiProviderConfig(
        {
          id: 'prvE',
          name: 'E',
          kind: 'openai_compat',
          baseUrl: 'http://fake.local',
          extraHeaders: {},
          sessionHeader: null,
          secret,
        },
        [
          {
            id: 'pm',
            providerId: 'prvE',
            modelId: 'm1',
            displayName: 'm1',
            category: 'llm',
            visionMode: 'disabled',
            supportsThinking: false,
            contextWindow: 8000,
            maxOutputTokens: 1000,
            toolTerminationClosure: false,
            cacheTtlSec: 300,
            compactionPolicyJson: '{}',
            pricingJson: '{}',
            listedPricingJson: '{}',
            idleCompactRatio: 0.5,
            deprecatedAt: null,
          },
        ],
      );
      const modelRuntime = await ModelRuntime.create({
        refreshOnCreate: false,
        allowModelNetwork: false,
        modelsPath: null,
      });
      modelRuntime.registerProvider('prvE', {
        ...config,
        streamSimple: fake.registration.config.streamSimple,
      });
      const model = modelRuntime.getModel('prvE', 'm1');
      if (!model) throw new Error('model not registered');
      await modelRuntime.completeSimple(model, {
        systemPrompt: 's',
        messages: [{ role: 'user', content: 'hi', timestamp: 0 }],
      });
      expect(fake.capturedRequests[0]?.apiKey).toBe(secret);
    }
  });
});

describe('resetEntitySession', () => {
  it('reports every row of the view and clears the session path', async () => {
    const memory = recordingMemoryHook();
    const h = setup({
      providers: [{ id: 'prvA', script: [sendCall('一')] }],
      main: ['prvA'],
      memoryHook: memory.hook,
    });
    await h.manager.runTurn(h.turnInput('重置前'));
    // A row she was never called for has left too.
    h.turnInput('没叫她');
    await h.clock.advanceBy(1000);
    await h.manager.resetEntitySession(h.world.entityId);
    expect(memory.calls).toEqual([
      {
        reason: 'reset',
        scope: {
          entityId: h.world.entityId,
          groupId: h.world.groupId,
          accountId: h.world.accountId,
          personaId: h.world.personaId,
        },
        leftToSeq: 3,
      },
    ]);
    expect(h.entity().activePiSessionPath).toBeNull();
    expect(h.entity().contextStartedAt).toBe(h.clock.now());
  });

  it('reports the view without reading or rebuilding a session after a restart', async () => {
    const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-pi-sessions-'));
    cleanups.push(() => fs.rmSync(sessionsDir, { recursive: true, force: true }));
    const world = createWorld({ providers: [{ id: 'prvA', script: [] }], main: ['prvA'] });
    const first = startManager(world, { inMemorySessions: false, sessionsDir }, [
      { id: 'prvA', script: [sendCall('一')] },
    ]);
    await first.manager.runTurn(first.turnInput('重启前'));
    const file = first.entity().activePiSessionPath;
    await first.manager.disposeAll();
    fs.rmSync(file ?? '', { force: true });

    const memory = recordingMemoryHook();
    const second = startManager(world, {
      inMemorySessions: false,
      sessionsDir,
      memoryHook: memory.hook,
    });
    await second.manager.resetEntitySession(world.entityId);
    expect(memory.calls.map((c) => [c.reason, c.leftToSeq])).toEqual([['reset', 2]]);
    expect(memory.started).toEqual([]);
    expect(second.entity().activePiSessionPath).toBeNull();
  });

  it('reports nothing for a view without rows', async () => {
    const memory = recordingMemoryHook();
    const h = setup({
      providers: [{ id: 'prvA', script: [] }],
      main: ['prvA'],
      memoryHook: memory.hook,
    });
    await h.manager.resetEntitySession(h.world.entityId);
    expect(memory.calls).toEqual([]);
    expect(h.entity().activePiSessionPath).toBeNull();
    expect(h.entity().contextStartedAt).toBe(h.clock.now());
  });

  it('raises MEMORY_POSITION_FAILED when the hook fails, and the session still ends', async () => {
    const memory = recordingMemoryHook({ extract: true });
    const h = setup({
      providers: [{ id: 'prvA', script: [sendCall('一')] }],
      main: ['prvA'],
      // A recall step, so the only alert is the one under test.
      recall: ['prvA'],
      memoryHook: memory.hook,
    });
    await h.manager.runTurn(h.turnInput('重置前'));
    await h.manager.resetEntitySession(h.world.entityId);
    expect(h.alertCodes()).toEqual(['MEMORY_POSITION_FAILED']);
    expect(h.entity().activePiSessionPath).toBeNull();
  });
});

describe('memory spans of a view', () => {
  function addPersona(world: World, name: string, capabilities: Partial<PersonaCapabilities> = {}) {
    const id = newId('per');
    world.handle.db
      .insert(personas)
      .values({
        id,
        name,
        capabilitiesJson: JSON.stringify({ workspace: 'off', ...capabilities }),
        createdAt: 0,
        updatedAt: 0,
      })
      .run();
    return id;
  }

  function usePersona(world: World, personaId: string) {
    world.handle.db
      .update(entities)
      .set({ personaId })
      .where(eq(entities.id, world.entityId))
      .run();
  }

  function viewSpans(world: World) {
    return world.handle.db
      .select()
      .from(memorySpans)
      .where(eq(memorySpans.accountId, world.accountId))
      .orderBy(asc(memorySpans.startAfterSeq), asc(memorySpans.createdAt))
      .all()
      .map((s) => ({
        personaId: s.personaId,
        startAfterSeq: s.startAfterSeq,
        endSeq: s.endSeq,
        extractedToSeq: s.extractedToSeq,
        releaseToSeq: s.releaseToSeq,
      }));
  }

  function requestRunSpy() {
    const spy = vi.spyOn(MemoryService.prototype, 'requestRun').mockReturnValue(undefined);
    cleanups.push(() => spy.mockRestore());
    return spy;
  }

  it('opens the first span of a view from 0 when its first session starts', async () => {
    const h = setup({ providers: [{ id: 'prvA', script: [sendCall('一')] }], main: ['prvA'] });
    h.turnInput('早先的一句');
    expect(h.entity().contextStartedAt).toBe(0);
    await h.clock.advanceBy(1000);
    await h.manager.runTurn(h.turnInput('你好'));
    // A new session is where her context starts.
    expect(h.entity().contextStartedAt).toBe(h.clock.now());
    expect(viewSpans(h.world)).toEqual([
      {
        personaId: h.world.personaId,
        startAfterSeq: 0,
        endSeq: null,
        extractedToSeq: 0,
        releaseToSeq: 0,
      },
    ]);
  });

  it("closes the old persona's span at the view's newest row when the new persona's first session starts", async () => {
    const world = createWorld({ providers: [{ id: 'prvA', script: [] }], main: ['prvA'] });
    const personaA = world.personaId;
    const personaB = addPersona(world, '新角色');
    const requests = requestRunSpy();
    const h = startManager(world, {}, [
      { id: 'prvA', script: [sendCall('A 说'), sendCall('B 说')] },
    ]);
    // m1 in, m2 A's reply.
    await h.manager.runTurn(h.turnInput('一'));
    usePersona(world, personaB);
    // m3 arrives before B's first session; m4 is B's reply.
    await h.manager.runTurn(h.turnInput('二'));
    expect(h.outbound().map((r) => r.seq)).toEqual([2, 4]);
    expect(viewSpans(world)).toEqual([
      { personaId: personaA, startAfterSeq: 0, endSeq: 3, extractedToSeq: 0, releaseToSeq: 3 },
      { personaId: personaB, startAfterSeq: 3, endSeq: null, extractedToSeq: 3, releaseToSeq: 3 },
    ]);
    expect(requests.mock.calls).toEqual([[{ groupId: world.groupId, personaId: personaA }]]);
    const logs = new MemoryRepository(world.handle).listLogs({
      key: { groupId: world.groupId, personaId: personaA },
      limit: 10,
    });
    expect(logs.items.map((l) => l.detail)).toEqual([
      expect.objectContaining({
        action: 'position',
        reason: 'persona_change',
        leftToSeq: 3,
        releaseToSeq: 3,
      }),
    ]);

    // B's exits release only B's own rows.
    await h.manager.resetEntitySession(world.entityId);
    expect(viewSpans(world)).toEqual([
      { personaId: personaA, startAfterSeq: 0, endSeq: 3, extractedToSeq: 0, releaseToSeq: 3 },
      { personaId: personaB, startAfterSeq: 3, endSeq: null, extractedToSeq: 3, releaseToSeq: 4 },
    ]);
    expect(requests.mock.calls.at(-1)).toEqual([{ groupId: world.groupId, personaId: personaB }]);
  });

  it('closes the span from the DB when the process restarted between the switch and the first session', async () => {
    const world = createWorld({ providers: [{ id: 'prvA', script: [] }], main: ['prvA'] });
    const personaA = world.personaId;
    const first = startManager(world, {}, [{ id: 'prvA', script: [sendCall('A 说')] }]);
    await first.manager.runTurn(first.turnInput('一'));
    await first.manager.disposeAll();

    const personaB = addPersona(world, '新角色');
    usePersona(world, personaB);
    const second = startManager(world, {}, [{ id: 'prvA', script: [sendCall('B 说')] }]);
    await second.manager.runTurn(second.turnInput('二'));
    expect(viewSpans(world)).toEqual([
      { personaId: personaA, startAfterSeq: 0, endSeq: 3, extractedToSeq: 0, releaseToSeq: 3 },
      { personaId: personaB, startAfterSeq: 3, endSeq: null, extractedToSeq: 3, releaseToSeq: 3 },
    ]);
  });

  it("opens a second span for a persona switched back, above the other persona's stretch", async () => {
    const world = createWorld({ providers: [{ id: 'prvA', script: [] }], main: ['prvA'] });
    const personaA = world.personaId;
    const personaB = addPersona(world, '新角色');
    const h = startManager(world, {}, [
      { id: 'prvA', script: [sendCall('A 说'), sendCall('B 说'), sendCall('A 又说')] },
    ]);
    await h.manager.runTurn(h.turnInput('一'));
    usePersona(world, personaB);
    await h.manager.runTurn(h.turnInput('二'));
    usePersona(world, personaA);
    await h.manager.runTurn(h.turnInput('三'));
    expect(viewSpans(world)).toEqual([
      { personaId: personaA, startAfterSeq: 0, endSeq: 3, extractedToSeq: 0, releaseToSeq: 3 },
      { personaId: personaB, startAfterSeq: 3, endSeq: 5, extractedToSeq: 3, releaseToSeq: 5 },
      { personaId: personaA, startAfterSeq: 5, endSeq: null, extractedToSeq: 5, releaseToSeq: 5 },
    ]);
    expect(
      new MemoryRepository(world.handle)
        .listSpans({ groupId: world.groupId, personaId: personaA })
        .map((s) => s.startAfterSeq),
    ).toEqual([0, 5]);
  });

  it("releases the old persona's span on a reset before the new persona's first session", async () => {
    const world = createWorld({ providers: [{ id: 'prvA', script: [] }], main: ['prvA'] });
    const personaA = world.personaId;
    const personaB = addPersona(world, '新角色');
    const h = startManager(world, {}, [
      { id: 'prvA', script: [sendCall('A 说'), sendCall('B 说')] },
    ]);
    await h.manager.runTurn(h.turnInput('一'));
    usePersona(world, personaB);
    await h.manager.resetEntitySession(world.entityId);
    expect(viewSpans(world)).toEqual([
      { personaId: personaA, startAfterSeq: 0, endSeq: null, extractedToSeq: 0, releaseToSeq: 2 },
    ]);

    await h.manager.runTurn(h.turnInput('二'));
    expect(viewSpans(world)).toEqual([
      { personaId: personaA, startAfterSeq: 0, endSeq: 3, extractedToSeq: 0, releaseToSeq: 3 },
      { personaId: personaB, startAfterSeq: 3, endSeq: null, extractedToSeq: 3, releaseToSeq: 3 },
    ]);
  });

  it('leaves the chat of a persona with memory off to nobody and releases nothing', async () => {
    const h = setup({
      providers: [{ id: 'prvA', script: [sendCall('一')] }],
      main: ['prvA'],
      capabilities: { memoryEnabled: false },
    });
    const requests = requestRunSpy();
    await h.manager.runTurn(h.turnInput('你好'));
    await h.manager.resetEntitySession(h.world.entityId);
    expect(viewSpans(h.world)).toEqual([
      { personaId: null, startAfterSeq: 0, endSeq: null, extractedToSeq: 0, releaseToSeq: 0 },
    ]);
    expect(requests).not.toHaveBeenCalled();
  });

  it('builds the runtime when the memory hook fails, with one MEMORY_POSITION_FAILED', async () => {
    const memory = recordingMemoryHook({ sessionStarting: true });
    const h = setup({
      providers: [{ id: 'prvA', script: [sendCall('一')] }],
      main: ['prvA'],
      // A recall step, so the only alert is the one under test.
      recall: ['prvA'],
      memoryHook: memory.hook,
    });
    const result = await h.manager.runTurn(h.turnInput('你好'));
    expect(result.outcome).toBe('completed');
    expect(memory.started).toHaveLength(1);
    expect(h.alertCodes()).toEqual(['MEMORY_POSITION_FAILED']);
  });
});
