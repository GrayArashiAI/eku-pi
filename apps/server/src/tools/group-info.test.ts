import { eq } from 'drizzle-orm';
import pino from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import type { GroupAnnouncementsResult, GroupInfoResult } from '../adapters/platform.js';
import { AccountRepository } from '../db/entities.js';
import { userMappings } from '../db/schema.js';
import type { OpenMediaResult } from '../media/opened-media.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { JudgmentFixture } from '../test-harness/judgment-fixture.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { createGroupInfoTool, type GroupInfoOffer } from './group-info.js';

const NOW = Date.parse('2026-12-19T00:00:00Z');
const open: JudgmentFixture[] = [];

afterEach(() => {
  for (const fx of open.splice(0)) fx.handle.close();
});

const ALL: GroupInfoOffer = { info: true, announcements: true, avatars: true };

function setup(
  o: {
    offer?: GroupInfoOffer;
    opensPictures?: boolean;
    info?: GroupInfoResult;
    announcements?: GroupAnnouncementsResult;
    avatarUrl?: (platformUserId: string) => string;
  } = {},
) {
  const fx = JudgmentFixture.create({ now: NOW });
  open.push(fx);
  const clock = new VirtualClock(NOW);
  const settings = new AppSettingsService(fx.handle, clock);
  const limits: number[] = [];
  const avatars: Array<{ url: string; entityId: string }> = [];
  const picture: { result: OpenMediaResult } = {
    result: { ok: true, contentId: 'abc', line: '[图片 #abc 插画：白发少女]' },
  };
  const tool = createGroupInfoTool({
    handle: fx.handle,
    fetchInfo: () => (o.info ? Promise.resolve(o.info) : undefined),
    fetchAnnouncements: (limit) => {
      limits.push(limit);
      return o.announcements ? Promise.resolve(o.announcements) : undefined;
    },
    avatarUrl: (platformUserId) => o.avatarUrl?.(platformUserId),
    opener: {
      open: async (url, _kind, entityId) => {
        avatars.push({ url, entityId });
        return picture.result;
      },
    },
    entityId: fx.entityId,
    view: fx.view,
    offer: o.offer ?? ALL,
    opensPictures: o.opensPictures ?? true,
    settings,
    time: {
      begin: (signal) => ({ signal, deadline: clock.now() + 600_000, end: () => {} }),
    },
    logger: pino({ level: 'silent' }),
  });
  type ToolCtx = Parameters<typeof tool.execute>[4];
  const look = async (what: string, uid?: string) => {
    const res = await tool.execute(
      'call_1',
      uid === undefined ? { what } : { what, uid },
      undefined,
      undefined,
      {} as ToolCtx,
    );
    const [block] = res.content;
    if (block?.type !== 'text') throw new Error('expected text');
    return { text: block.text, isError: (res as { isError?: boolean }).isError ?? false };
  };
  return { fx, settings, tool, look, limits, avatars, picture };
}

describe('group_info', () => {
  it('offers only what can be looked up', () => {
    const { tool } = setup();
    expect(tool.description).toBe('看当前群的简介、公告，或者成员和你自己的头像。');
    const properties = (t: typeof tool) => (t.parameters as { properties: object }).properties;
    expect(Object.keys(properties(tool))).toEqual(['what', 'uid']);
    expect(properties(tool)).toMatchObject({
      what: {
        anyOf: [{ const: 'info' }, { const: 'announcements' }, { const: 'avatar' }],
        description:
          '要看什么：info 是群名、人数和简介；announcements 是群公告；avatar 是头像，要填 uid。',
      },
    });
    const noAvatar = setup({ offer: { info: true, announcements: false, avatars: false } }).tool;
    expect(noAvatar.description).toBe('看当前群的简介。');
    expect(properties(noAvatar)).toEqual({
      what: expect.objectContaining({ const: 'info', description: 'info 是群名、人数和简介。' }),
    });
  });

  it('shows the profile of the group', async () => {
    const { look } = setup({
      info: {
        ok: true,
        groupName: '画画群',
        memberNum: 120,
        category: '兴趣',
        tags: ['绘画', '日常'],
        description: '每周五交作业',
      },
    });
    expect(await look('info')).toEqual({
      text: '群名：画画群\n成员：120 人\n分类：兴趣\n标签：绘画、日常\n简介：每周五交作业',
      isError: false,
    });
    const bare = setup({ info: { ok: true, groupName: '画画群' } });
    expect((await bare.look('info')).text).toBe('群名：画画群\n简介：（没有写）');
  });

  it('lists the announcements, long ones cut, with their pictures where those can be opened', async () => {
    const announcements: GroupAnnouncementsResult = {
      ok: true,
      hasMore: true,
      announcements: [
        {
          kind: 'announcement',
          text: '周五 <晚上> 交作业',
          publishedAt: Date.parse('2026-12-18T12:00:00Z'),
          publisherName: '阿澄',
          pinned: true,
          images: ['https://a.example/1.jpg'],
        },
        {
          kind: 'instruction',
          text: '字'.repeat(60),
          publishedAt: null,
          publisherName: null,
          pinned: false,
          images: [],
        },
      ],
    };
    const h = setup({ announcements });
    const s = h.settings.get();
    h.settings.override({
      ...s,
      qq: { ...s.qq, announcementCount: 2, announcementMaxChars: 50 },
    });
    const { text, isError } = await h.look('announcements');
    expect(isError).toBe(false);
    expect(h.limits).toEqual([2]);
    expect(text).toBe(
      [
        '【公告，2026-12-18 20:00，阿澄 发布，置顶】',
        '周五 <晚上> 交作业',
        '图片：',
        '- https://a.example/1.jpg',
        '',
        '【入群须知】',
        `${'字'.repeat(49)}…`,
        '',
        '（还有更早的公告没有列出。）',
      ].join('\n'),
    );

    const closed = await setup({ announcements, opensPictures: false }).look('announcements');
    expect(closed.text).toContain('（带 1 张图片）');
    expect(closed.text).not.toContain('a.example');
    const none = setup({ announcements: { ok: true, announcements: [], hasMore: false } });
    expect((await none.look('announcements')).text).toBe('这个群没有公告。');
  });

  it('says whether QQ refused or failed', async () => {
    const denied = setup({
      info: { ok: false, denied: true, error: 'no' },
      announcements: { ok: false, denied: true, error: 'no' },
    });
    expect(await denied.look('info')).toEqual({
      text: 'QQ 没有给这个权限，看不了群资料。',
      isError: true,
    });
    expect((await denied.look('announcements')).text).toBe('QQ 没有给这个权限，看不了群公告。');
    const failed = setup({ info: { ok: false, error: 'timeout' } });
    expect((await failed.look('info')).text).toBe('群资料没有取到。');
    expect((await failed.look('announcements')).text).toBe('群公告没有取到。');
  });

  it('opens the avatar of a member', async () => {
    const { fx, look, avatars, picture } = setup();
    const member = fx.member({ nickname: '阿澄' });
    const uid = 'u1';
    expect(await look('avatar')).toEqual({ text: '看头像要填 uid，例如 u3。', isError: true });
    expect((await look('avatar', 'u99')).text).toBe('找不到成员 u99。');
    expect((await look('avatar', uid)).text).toBe(`还没有 ${uid} 的头像，等 TA 下次发言才有。`);
    expect(avatars).toEqual([]);

    const url = 'https://thirdqq.example/avatar/100';
    fx.handle.db
      .update(userMappings)
      .set({ avatarUrl: url })
      .where(eq(userMappings.userId, member))
      .run();
    expect(await look('avatar', uid)).toEqual({
      text: 'u1 的头像：[图片 #abc 插画：白发少女]',
      isError: false,
    });
    expect(avatars).toEqual([{ url, entityId: fx.entityId }]);
    picture.result = { ok: false, reason: 'timeout' };
    expect(await look('avatar', uid)).toEqual({
      text: 'u1 的头像没有打开：图片太久没下载完。',
      isError: true,
    });
  });

  it('opens an avatar no message has brought through the platform', async () => {
    const { fx, look, avatars } = setup({ avatarUrl: (id) => `https://avatars.example/${id}` });
    fx.member({ nickname: '阿澄' });
    expect((await look('avatar', 'u1')).isError).toBe(false);
    expect(avatars).toEqual([{ url: 'https://avatars.example/p1', entityId: fx.entityId }]);
  });

  it('opens her own avatar once a message has named her openid', async () => {
    const { fx, look, avatars } = setup({ avatarUrl: (id) => `https://avatars.example/${id}` });
    expect(await look('avatar', 'u0')).toEqual({
      text: '还没有你自己的头像，等有人 @ 你一次才有。',
      isError: true,
    });
    new AccountRepository(fx.handle).addSelfMentionIds(fx.view.accountId, ['OLD', 'NEW'], NOW);
    expect(await look('avatar', 'u0')).toEqual({
      text: '你自己的头像：[图片 #abc 插画：白发少女]',
      isError: false,
    });
    expect(avatars).toEqual([{ url: 'https://avatars.example/NEW', entityId: fx.entityId }]);
  });
});
