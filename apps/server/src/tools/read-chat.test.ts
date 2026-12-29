import { encodeMentionToken, serializeChatMessages } from '@eku-pi/shared';
import { describe, expect, it } from 'vitest';
import { MessageViewBuilder } from '../messages/message-view.js';
import { SELF, setup, TZ, text } from '../test-harness/tools-fixture.js';
import { DEFAULT_MAX_OCR_CHARS, DEFAULT_VIEW_OPTIONS } from '../test-harness/view-options.js';

function attr(xml: string, msgId: string, name: string): string | null {
  const tag = new RegExp(`<msg id="${msgId}"[^>]*>`).exec(xml)?.[0];
  if (!tag) throw new Error(`no <msg id="${msgId}"> in ${xml}`);
  return new RegExp(` ${name}="([^"]*)"`).exec(tag)?.[1] ?? null;
}

describe('read_chat and reply_to', () => {
  it('resolves an id returned by read_chat to its msg_idx', async () => {
    const h = setup();
    h.insertIn(h.view1, { userId: h.alice, text: '早上好' });
    const old = h.insertIn(h.view1, { userId: h.bob, text: '周末去爬山吗' });
    for (let i = 0; i < 5; i++) h.insertIn(h.view1, { userId: h.alice, text: `闲聊 ${i}` });
    const trigger = h.insertIn(h.view1, { userId: h.alice, text: '还记得爬山吗', isAtBot: true });
    h.setCtx(h.makeCtx(h.view1, { ...trigger, userId: h.alice }));

    const history = await h.readChat(h.view1, { query: '爬山' });
    expect(text(history)).toContain(`id="m${old.seq}"`);

    const sent = await h.send({ text: '记得', reply_to: `m${old.seq}` });
    expect(sent.isError).toBeFalsy();
    const request = h.adapter.outbound[0]?.request;
    expect(request?.replyToRefIdx).toBe(h.rowById(old.id).msgIdx);
    const outRow = h.rowById(sent.details.sentMessageIds[0] ?? '');
    expect(outRow.refMessageId).toBe(old.id);

    const missing = await h.send({ text: '这条呢', reply_to: 'm999' });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toContain('m999');
    expect(h.adapter.outbound).toHaveLength(1);
  });

  it('rejects reply_to when quoting is off', async () => {
    const h = setup();
    const trigger = h.insertIn(h.view1, { userId: h.alice, text: '你好', isAtBot: true });
    h.setCtx(h.makeCtx(h.view1, { ...trigger, userId: h.alice }, { allowReplyQuote: false }));
    const res = await h.send({ text: '好', reply_to: `m${trigger.seq}` });
    expect(res.isError).toBe(true);
    expect(h.adapter.outbound).toHaveLength(0);
  });

  it('puts the @ of `at` before the text, or where the text writes the member', async () => {
    const h = setup();
    const trigger = h.insertIn(h.view1, { userId: h.alice, text: '叫一下', isAtBot: true });
    h.setCtx(h.makeCtx(h.view1, { ...trigger, userId: h.alice }));
    const atAlice = encodeMentionToken(h.alice);
    const atBob = encodeMentionToken(h.bob);
    const sentText = async (params: Parameters<typeof h.send>[0]) => {
      const from = h.adapter.outbound.length;
      const res = await h.send(params);
      expect(text(res)).toContain('已发送');
      return h.adapter.outbound.slice(from).map((o) => o.request.text);
    };

    expect(await sentText({ text: '快来', at: ['u2'] })).toEqual([`${atBob} 快来`]);
    expect(await sentText({ text: '问问 @u2 吧', at: ['u2'] })).toEqual([`问问 ${atBob} 吧`]);
    expect(await sentText({ text: '@Bob，@Alice 找你', at: ['u1', '@u2'] })).toEqual([
      `${atBob}，${atAlice} 找你`,
    ]);
    // The name of someone not in `at` stays text, and so does a longer word that starts alike.
    expect(await sentText({ text: '@Alice 和 @Bobby 都在', at: ['u2'] })).toEqual([
      `${atBob} @Alice 和 @Bobby 都在`,
    ]);
    expect(await sentText({ text: '一\n\n二 @Bob', at: ['u2'] })).toEqual(['一', `二 ${atBob}`]);
    expect(await sentText({ text: '`@u2` 是编号', at: ['u2'] })).toEqual([
      `${atBob} \`@u2\` 是编号`,
    ]);
    expect(await sentText({ text: '- 甲\n- 乙', at: ['u2'] })).toEqual([`${atBob}\n- 甲\n- 乙`]);
    expect(await sentText({ at: ['u2'] })).toEqual([atBob]);

    const { request } = h.adapter.outbound[0] ?? {};
    expect(request?.mentions).toEqual([{ key: h.bob, platformUserId: 'bob', displayName: 'Bob' }]);
    expect(h.adapter.outbound.find((o) => o.request.text === '一')?.request.mentions).toBe(
      undefined,
    );
  });

  it('stores a sent @ like a received one, so the chat shows it by name', async () => {
    const h = setup();
    const trigger = h.insertIn(h.view1, { userId: h.alice, text: '叫一下', isAtBot: true });
    h.setCtx(h.makeCtx(h.view1, { ...trigger, userId: h.alice }));
    const sent = await h.send({ text: '快来', at: ['u2'] });
    const row = h.rowById(sent.details.sentMessageIds[0] ?? '');
    expect(row.rawContent).toBe('@Bob 快来');
    expect(row.normalizedContent).toBe(`${encodeMentionToken(h.bob)} 快来`);
    expect(JSON.parse(row.mentionedUserIdsJson)).toEqual([h.bob]);
    const history = text(await h.readChat(h.view1, {}));
    expect(history).toContain('mentions="u2">@Bob 快来</msg>');
    expect(h.repo.recentOutboundTexts(h.view1, { toSeq: row.seq, limit: 5 })).toEqual(['快来']);
  });

  it('refuses an `at` that cannot work before anything is sent', async () => {
    const h = setup();
    const trigger = h.insertIn(h.view1, { userId: h.alice, text: '你好', isAtBot: true });
    const ctx = h.makeCtx(h.view1, { ...trigger, userId: h.alice });
    h.setCtx(ctx);
    const refused = async (params: Parameters<typeof h.send>[0]) => {
      const res = await h.send(params);
      expect(res.isError).toBe(true);
      return text(res);
    };
    expect(await refused({ text: '好', at: ['Bob'] })).toBe('at 里要填 uid，例如 u3');
    expect(await refused({ text: '好', at: ['u9'] })).toBe('找不到成员 u9');
    expect(await refused({ text: '好', at: ['@u0'] })).toBe('u0 是你自己，不能 @。');
    expect(await refused({ text: '@u2 好', at: ['u1'] })).toBe('text 里写了 @u2，at 里也要填 u2');
    h.setCtx({ ...ctx, allowMention: false });
    expect(await refused({ text: '好', at: ['u2'] })).toBe('这里不能 @ 人，去掉 at 再发。');
    expect(h.adapter.outbound).toHaveLength(0);
  });

  it('tells her not to repeat a message that may have arrived', async () => {
    const h = setup();
    const trigger = h.insertIn(h.view1, { userId: h.alice, text: '在吗', isAtBot: true });
    h.setCtx(h.makeCtx(h.view1, { ...trigger, userId: h.alice }));
    h.adapter.queueSendFailure('permanent_reject', undefined, 'socket hang up', {
      mayHaveArrived: true,
    });
    const sent = await h.send({ text: '在' });
    expect(sent.isError).toBe(true);
    expect(text(sent)).toContain('可能已经发出去了');
    expect(text(sent)).toContain('不要重发');
    expect(text(sent)).not.toContain('没有发出');
    expect(h.adapter.outbound).toHaveLength(1);
  });

  it('says what was left unsent after a part that failed', async () => {
    const h = setup();
    const trigger = h.insertIn(h.view1, { userId: h.alice, text: '几点开门', isAtBot: true });
    h.setCtx({ ...h.makeCtx(h.view1, { ...trigger, userId: h.alice }), splitMessages: true });
    h.adapter.queueSendFailure('permanent_reject', undefined, 'socket hang up', {
      mayHaveArrived: true,
    });
    const sent = await h.send({ text: '在的\n\n九点开门\n\n记得带卡' });
    expect(text(sent)).toContain('不要重发');
    expect(text(sent)).toContain('从「九点开门」开始的内容没有发出。');
    expect(h.adapter.outbound).toHaveLength(1);
  });

  it('says so when QQ refuses the Markdown an @ needs', async () => {
    const h = setup();
    const trigger = h.insertIn(h.view1, { userId: h.alice, text: '叫一下', isAtBot: true });
    h.setCtx(h.makeCtx(h.view1, { ...trigger, userId: h.alice }));
    h.adapter.queueSendFailure('markdown_forbidden');
    const sent = await h.send({ text: '快来', at: ['u2'] });
    expect(sent.isError).toBeFalsy();
    expect(text(sent)).toContain('@ 没有生效，u2 不会收到通知。');
    expect(h.adapter.outbound.map((o) => o.request.allowMarkdown)).toEqual([true, false]);
  });

  it('renders a quote, at_you and mentions the same way as a delivered batch', async () => {
    const h = setup();
    const quoted = h.insertIn(h.view1, { userId: h.bob, text: '被引用的话' });
    const row = h.insertIn(h.view1, {
      userId: h.alice,
      text: '你看这个',
      isAtBot: true,
      mentionedUserIds: [h.bob],
      refMessageId: quoted.id,
      refMsgIdx: 'REFIDX_1',
    });
    const history = text(await h.readChat(h.view1, {}));

    const rows = [h.rowById(quoted.id), h.rowById(row.id)];
    const view = new MessageViewBuilder(h.handle, DEFAULT_VIEW_OPTIONS).build(
      { view: h.view1, selfDisplayName: SELF },
      rows,
    );
    const batch = serializeChatMessages(view, {
      timeZone: TZ,
      maxOcrChars: DEFAULT_MAX_OCR_CHARS,
      selfDisplayName: SELF,
      rootTag: 'chat',
    });

    const id = `m${row.seq}`;
    for (const name of ['at_you', 'mentions']) {
      expect(attr(history, id, name)).not.toBeNull();
      expect(attr(history, id, name)).toBe(attr(batch, id, name));
    }
    const quote = new RegExp(`<msg id="${id}"[^>]*>(<quote [^>]*>被引用的话</quote>)`);
    expect(quote.exec(history)?.[1]).toContain(` id="m${quoted.seq}"`);
    expect(quote.exec(history)?.[1]).toBe(quote.exec(batch)?.[1]);
  });

  it('filters by uid and lists every match for an ambiguous name', async () => {
    const h = setup();
    h.insertIn(h.view1, { userId: h.alice, text: 'alice 说' });
    h.insertIn(h.view1, { userId: h.bob, text: 'bob 说' });
    const byUid = text(await h.readChat(h.view1, { uid: 'u2' }));
    expect(byUid).toContain('bob 说');
    expect(byUid).not.toContain('alice 说');

    const trigger = h.insertIn(h.view1, { userId: h.bob, text: '你说呢', isAtBot: true });
    h.setCtx(h.makeCtx(h.view1, { ...trigger, userId: h.bob }));
    await h.send({ text: '她自己说' });
    const own = text(await h.readChat(h.view1, { uid: 'u0' }));
    expect(own).toContain('uid="u0">她自己说</msg>');
    expect(own).not.toContain('bob 说');
    expect(own).not.toContain('你说呢');

    const alicia = h.member('alicia', 'Alicia');
    h.insertIn(h.view1, { userId: alicia, text: 'alicia 说' });
    const byName = text(await h.readChat(h.view1, { user_name: 'alice' }));
    expect(byName).toContain('alice 说');
    expect(byName).not.toContain('alicia 说');

    const ambiguous = await h.readChat(h.view1, { user_name: 'ali' });
    expect(ambiguous.isError).toBe(true);
    expect(text(ambiguous)).toContain('Alice（u1）');
    expect(text(ambiguous)).toContain('Alicia（u3）');
    const both = await h.readChat(h.view1, { user_name: 'B', uid: 'u1' });
    expect(both.isError).toBe(true);
  });
});

describe('read_chat and seenToSeq', () => {
  it('moves seenToSeq only past rows a read showed without gaps', async () => {
    const h = setup();
    const trigger = h.insertIn(h.view1, { userId: h.alice, text: '在吗', isAtBot: true });
    h.setCtx(h.makeCtx(h.view1, { ...trigger, userId: h.alice }));
    h.insertIn(h.view1, { userId: h.bob, text: '鲍勃的新消息' });
    const last = h.insertIn(h.view1, { userId: h.alice, text: '爱丽丝的新消息' });

    // Filtered reads may leave out Bob's message, and the newest row alone skips it.
    expect(text(await h.readChat(h.view1, { user_name: 'Alice' }))).not.toContain('鲍勃');
    await h.readChat(h.view1, { query: '爱丽丝' });
    await h.readChat(h.view1, { limit: 1 });
    expect(h.seenToSeq()).toBe(trigger.seq);

    await h.readChat(h.view1, { limit: 2 });
    expect(h.seenToSeq()).toBe(last.seq);
  });
});

describe('read_chat paging', () => {
  it('goes back page by page to the first message', async () => {
    const h = setup();
    const ids: string[] = [];
    for (let i = 1; i <= 5; i++) {
      ids.push(`m${h.insertIn(h.view1, { userId: h.alice, text: `第${i}条` }).seq}`);
      h.insertIn(h.view2, { userId: h.alice, text: '别的群' });
    }
    const newest = text(await h.readChat(h.view1, { limit: 2 }));
    expect(newest).toContain('第5条');
    expect(newest).toMatch(new RegExp(`</history>\n更早的还有，before 填 ${ids[3]} 继续看。$`));

    const middle = text(await h.readChat(h.view1, { before: ids[3], limit: 2 }));
    expect(middle).toContain('第2条');
    expect(middle).toContain('第3条');
    expect(middle).not.toContain('第4条');
    expect(middle).toContain(`before 填 ${ids[1]} `);

    // The page is full, but nothing is older than it.
    const oldest = text(await h.readChat(h.view1, { before: ids[1], limit: 1 }));
    expect(oldest).toContain('第1条');
    expect(oldest).toMatch(/<\/history>$/);
    expect(text(await h.readChat(h.view1, { before: ids[0] }))).toBe('前面没有消息了。');
  });

  it('keeps the filter on every page and shows no neighbour from the page after', async () => {
    const h = setup();
    const say = (userId: string, said: string) =>
      `m${h.insertIn(h.view1, { userId, text: said }).seq}`;
    say(h.alice, '拉面一');
    say(h.bob, '嗯');
    say(h.alice, '拉面二');
    const last = say(h.bob, '好吃');
    say(h.alice, '拉面三');

    const page = text(await h.readChat(h.view1, { query: '拉面', before: last, limit: 2 }));
    expect(page).toContain('拉面二');
    expect(page).not.toContain('好吃');
    const next = /before 填 (m\d+)/.exec(page)?.[1];
    const older = text(await h.readChat(h.view1, { query: '拉面', before: next, limit: 2 }));
    expect(older).toContain('拉面一');
    expect(older).not.toContain('before 填');
    expect(text(await h.readChat(h.view1, { uid: 'u2', before: last, limit: 1 }))).toContain('嗯');
    expect(text(await h.readChat(h.view1, { query: '寿司', before: last }))).toBe(
      '没有找到符合条件的消息。',
    );
  });

  it('moves seenToSeq over a page that closes the gap, and no further', async () => {
    const h = setup();
    const trigger = h.insertIn(h.view1, { userId: h.alice, text: '在吗', isAtBot: true });
    h.setCtx(h.makeCtx(h.view1, { ...trigger, userId: h.alice }));
    const rows = [1, 2, 3, 4].map((i) =>
      h.insertIn(h.view1, { userId: h.bob, text: `新消息${i}` }),
    );
    const at = (i: number) => rows[i]?.seq ?? Number.NaN;
    // Leaves a gap below, then a page with a filter: neither shows everything up to its end.
    await h.readChat(h.view1, { before: `m${at(3)}`, limit: 1 });
    await h.readChat(h.view1, { query: '新消息', before: `m${at(2)}` });
    expect(h.seenToSeq()).toBe(trigger.seq);
    await h.readChat(h.view1, { before: `m${at(2)}`, limit: 2 });
    expect(h.seenToSeq()).toBe(at(1));
  });
});
