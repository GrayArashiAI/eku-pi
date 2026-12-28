import { encodeMentionToken } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { messages } from '../db/schema.js';
import type { OpenMediaResult } from '../media/opened-media.js';
import type {
  ForwardedFile,
  ForwardedMessage,
  ForwardedRecord,
} from '../messages/forwarded-record.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { JudgmentFixture } from '../test-harness/judgment-fixture.js';
import { ToolBudgetExhaustedError } from '../util/tool-budget.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { createOpenForwardTool } from './open-forward.js';

const NOW = Date.parse('2026-12-19T00:00:00Z');
const RAW = '一份转发';
const open: JudgmentFixture[] = [];

afterEach(() => {
  for (const fx of open.splice(0)) fx.handle.close();
});

const file = (name: string, over: Partial<ForwardedFile> = {}): ForwardedFile => ({
  label: '图片',
  name,
  openAs: 'image',
  downloadUrl: `https://a.example/${name}`,
  contentId: null,
  ...over,
});

const said = (sender: string, text: string, files: ForwardedFile[] = []): ForwardedMessage => ({
  depth: 0,
  sender,
  text,
  files,
  quote: '',
});

function setup(
  record: ForwardedRecord,
  answers: Record<string, OpenMediaResult> = {},
  budget = true,
) {
  const fx = JudgmentFixture.create({ now: NOW });
  open.push(fx);
  const clock = new VirtualClock(NOW);
  const settings = new AppSettingsService(fx.handle, clock);
  const member = fx.member({ nickname: '小林' });
  fx.say(member, { at: NOW, text: '早' });
  const row = fx.say(member, { at: NOW, text: '[合并转发消息]' });
  fx.handle.db.update(messages).set({ rawContent: RAW }).where(eq(messages.id, row.id)).run();
  const opened: Array<{ name: string; openAs: string }> = [];
  let spans = 0;
  const tool = createOpenForwardTool({
    handle: fx.handle,
    readRecord: (raw) => (raw === RAW ? record : null),
    opener: {
      open: async (f, entityId) => {
        expect(entityId).toBe(fx.entityId);
        const { name, openAs } = f;
        opened.push({ name, openAs });
        return answers[name] ?? { ok: true, contentId: name, line: `[图片 #${name}]` };
      },
    },
    entityId: fx.entityId,
    view: fx.view,
    selfDisplayName: '艾可',
    settings,
    time: {
      begin: (signal) => {
        if (!budget) throw new ToolBudgetExhaustedError();
        spans += 1;
        return {
          signal,
          deadline: clock.now() + 600_000,
          end: () => {
            spans -= 1;
          },
        };
      },
    },
  });
  type ToolCtx = Parameters<typeof tool.execute>[4];
  const look = async (params: { message_id: string; from?: number }) => {
    const res = await tool.execute('call_1', params, undefined, undefined, {} as ToolCtx);
    const [block] = res.content;
    if (block?.type !== 'text') throw new Error('expected text');
    expect(spans).toBe(0);
    return { text: block.text, details: res.details };
  };
  return { settings, look, opened };
}

describe('open_forward', () => {
  it('shows who said what, with each picture and video opened in its place', async () => {
    const { look, opened } = setup(
      {
        title: '[合并转发消息]',
        messages: [
          said('小林', `${encodeMentionToken('self')} 看`, [file('a')]),
          { ...said('小周', '第一行\n第二行'), quote: '（回复「小林：看」）' },
          said('小周', '[合并转发消息：小吴的聊天记录]'),
          { ...said('小吴', '', [file('v', { label: '视频', openAs: 'video' })]), depth: 1 },
          said('小吴', '', [file('b'), file('b')]),
          said('小吴', '', [
            {
              label: '文件：a.pdf',
              name: 'a.pdf',
              openAs: null,
              downloadUrl: null,
              contentId: null,
            },
          ]),
        ],
      },
      { v: { ok: true, contentId: 'v', line: '[视频 #v：滑冰的人]' } },
    );
    expect(await look({ message_id: 'm2' })).toEqual({
      text: [
        '[合并转发消息]',
        '小林：@艾可 看[图片 #a]',
        '小周：第一行',
        '  第二行（回复「小林：看」）',
        '小周：[合并转发消息：小吴的聊天记录]',
        '  小吴：[视频 #v：滑冰的人]',
        '小吴：[图片 #b][图片 #b]',
        '小吴：[文件：a.pdf]',
      ].join('\n'),
      details: { ok: true, from: 1, shown: 6, total: 6 },
    });
    expect(opened).toEqual([
      { name: 'a', openAs: 'image' },
      { name: 'v', openAs: 'video' },
      { name: 'b', openAs: 'image' },
    ]);
  });

  it('opens a page of files at a time and goes on from the message it names', async () => {
    const { look, opened } = setup({
      title: '[合并转发消息]',
      messages: [
        said('小林', '看图'),
        ...Array.from({ length: 11 }, (_, i) => said('小林', '', [file(`p${i + 1}`)])),
      ],
    });
    const first = await look({ message_id: 'm2' });
    expect(first.text.split('\n').at(-1)).toBe('（后面还有 2 条，填 from=11 继续看。）');
    expect(opened).toHaveLength(9);
    expect(await look({ message_id: 'm2', from: 11 })).toEqual({
      text: '小林：[图片 #p10]\n小林：[图片 #p11]',
      details: { ok: true, from: 11, shown: 2, total: 12 },
    });
    expect((await look({ message_id: 'm2', from: 13 })).text).toBe('m2 里面只有 12 条。');
  });

  it('shows one message that has more than a page of files, the rest of them unopened', async () => {
    const files = Array.from({ length: 11 }, (_, i) => file(`p${i + 1}`));
    const { look, opened } = setup({
      title: null,
      messages: [said('小林', '', files), said('小周', '好多')],
    });
    const { text } = await look({ message_id: 'm2' });
    expect(opened).toHaveLength(9);
    expect(text).toMatch(/#p9\]\[图片\]\[图片\]\n（后面还有 1 条，填 from=2 继续看。）$/);
  });

  it('cuts a long record between messages', async () => {
    const { look, settings } = setup({
      title: null,
      messages: [said('小林', '长'.repeat(5000)), said('小周', '嗯')],
    });
    expect(settings.get().qq.forwardPageChars).toBeLessThan(5000);
    expect((await look({ message_id: 'm2' })).details).toMatchObject({ shown: 1, total: 2 });
  });

  it('says of each file why it is not there', async () => {
    const { look } = setup(
      {
        title: null,
        messages: [
          said('小林', '', [
            file('old'),
            file('big', { label: '视频', openAs: 'video' }),
            file('odd'),
            file('none', { downloadUrl: null }),
          ]),
        ],
      },
      {
        old: { ok: false, reason: 'http_status', detail: { status: 400 } },
        big: { ok: false, reason: 'too_large' },
        odd: { ok: false, reason: 'not_media' },
      },
    );
    expect((await look({ message_id: 'm2' })).text).toBe(
      '小林：[图片，已经过期][视频，太大][图片，没有打开][图片]',
    );
  });

  it('refuses a message that is no record, and any once the time is used up', async () => {
    const record = { title: null, messages: [said('小林', '早')] };
    const { look } = setup(record);
    expect((await look({ message_id: '12' })).text).toBe('message_id 必须是 m 加数字，例如 m12。');
    expect((await look({ message_id: 'm9' })).text).toBe('找不到消息 m9。');
    expect(await look({ message_id: 'm1' })).toEqual({
      text: 'm1 不是合并转发消息。',
      details: { ok: false, reason: 'arguments' },
    });
    const late = setup(record, {}, false);
    expect((await late.look({ message_id: 'm2' })).details).toEqual({
      ok: false,
      reason: 'tool_budget',
    });
  });
});
