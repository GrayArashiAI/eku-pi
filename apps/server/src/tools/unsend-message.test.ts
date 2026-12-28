import pino from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import type { RecallResult } from '../adapters/platform.js';
import { newId } from '../db/ids.js';
import { MessageRepository } from '../db/messages.js';
import { formatMessageId } from '../messages/message-view.js';
import { JudgmentFixture } from '../test-harness/judgment-fixture.js';
import { MockPlatformAdapter } from '../test-harness/mock-adapter.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { createUnsendMessageTool } from './unsend-message.js';

const NOW = Date.parse('2026-12-19T00:00:00Z');
const open: JudgmentFixture[] = [];

afterEach(() => {
  for (const fx of open.splice(0)) fx.handle.close();
});

function setup() {
  const fx = JudgmentFixture.create({ now: NOW });
  open.push(fx);
  const clock = new VirtualClock(NOW);
  const adapter = new MockPlatformAdapter(fx.view.accountId, () => {}, clock);
  const repo = new MessageRepository(fx.handle);
  const tool = createUnsendMessageTool({
    handle: fx.handle,
    adapter,
    clock,
    logger: pino({ level: 'silent' }),
    view: fx.view,
    chatType: 'group',
    platformTargetId: 'GRP',
  });
  /** A message of the bot; without a platform id QQ never named it. */
  const sent = (platformMsgId: string | null = 'OUT_1') => {
    const row = repo.insertMessage(
      {
        id: newId('msg'),
        groupId: fx.view.groupId,
        accountId: fx.view.accountId,
        userId: null,
        platformMsgId,
        msgIdx: null,
        direction: 'out',
        isAtBot: false,
        rawContent: '说错了',
        normalizedContent: '说错了',
        mentionedUserIdsJson: '[]',
        createdAt: clock.now(),
      },
      [],
    );
    return { id: row.id, no: formatMessageId(row.seq), seq: row.seq };
  };
  type ToolCtx = Parameters<typeof tool.execute>[4];
  const unsend = async (messageId: string) => {
    const res = await tool.execute(
      'call_1',
      { message_id: messageId },
      undefined,
      undefined,
      {} as ToolCtx,
    );
    const [block] = res.content;
    if (block?.type !== 'text') throw new Error('expected text');
    return { text: block.text, isError: (res as { isError?: boolean }).isError ?? false };
  };
  const recalledAt = (seq: number) => repo.findInViewBySeq(fx.view, seq)?.recalledAt;
  return { fx, clock, adapter, sent, unsend, recalledAt };
}

describe('unsend_message', () => {
  it('takes a message back once and marks its row', async () => {
    const { clock, adapter, sent, unsend, recalledAt } = setup();
    const msg = sent();
    await clock.advanceBy(60_000);
    expect(await unsend(msg.no)).toEqual({ text: `已撤回 ${msg.no}。`, isError: false });
    expect(adapter.recalls).toEqual([
      { chatType: 'group', platformTargetId: 'GRP', platformMsgId: 'OUT_1' },
    ]);
    expect(recalledAt(msg.seq)).toBe(NOW + 60_000);
    expect(await unsend(msg.no)).toEqual({ text: `${msg.no} 已经撤回了。`, isError: true });
    expect(adapter.recalls).toHaveLength(1);
  });

  it('asks QQ nothing about a message it cannot take back', async () => {
    const { fx, clock, adapter, sent, unsend } = setup();
    const theirs = fx.say(fx.member({ nickname: '阿澄' }), { at: clock.now() });
    const unnamed = sent(null);
    const old = sent('OUT_2');
    await clock.advanceBy(120_001);
    const texts: Array<[string, string]> = [
      ['12', 'message_id 必须是 m 加数字，例如 m12。'],
      ['m999', '找不到消息 m999。'],
      [
        formatMessageId(theirs.seq),
        `${formatMessageId(theirs.seq)} 不是你发的，只能撤回自己的消息。`,
      ],
      [unnamed.no, `${unnamed.no} 没有撤回，QQ 那边出错了。`],
      [old.no, `${old.no} 发出超过 2 分钟，撤不回来了。`],
    ];
    for (const [id, text] of texts) expect(await unsend(id)).toEqual({ text, isError: true });
    expect(adapter.recalls).toEqual([]);
  });

  it('says why QQ refused, and marks a message that was recalled elsewhere', async () => {
    const { adapter, sent, unsend, recalledAt } = setup();
    const refusal = (reason: Extract<RecallResult, { ok: false }>['reason']): RecallResult => ({
      ok: false,
      reason,
      error: 'refused',
    });
    const cases = [
      ['too_late', '发出超过 2 分钟，撤不回来了。', false],
      ['no_permission', null, false],
      ['failed', '没有撤回，QQ 那边出错了。', false],
      ['already_recalled', '已经撤回了。', true],
    ] as const;
    for (const [reason, text, marked] of cases) {
      const msg = sent(`OUT_${reason}`);
      adapter.recallAnswers.push(refusal(reason));
      expect(await unsend(msg.no)).toEqual({
        text: text === null ? `QQ 不让撤回 ${msg.no}。` : `${msg.no} ${text}`,
        isError: true,
      });
      expect(recalledAt(msg.seq) !== null).toBe(marked);
    }
  });
});
