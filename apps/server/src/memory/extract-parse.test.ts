import { readFileSync } from 'node:fs';
import { DEFAULT_PERSONA_MEMORY_CONFIG, type RejectReason } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { users } from '../db/schema.js';
import { MessageViewBuilder } from '../messages/message-view.js';
import { JudgmentFixture, shanghai } from '../test-harness/judgment-fixture.js';
import { type SyntheticChat, seedSyntheticChat } from '../test-harness/memory-seed.js';
import { DEFAULT_MAX_OCR_CHARS, DEFAULT_VIEW_OPTIONS } from '../test-harness/view-options.js';
import { type ParseRules, parseExtractAnswer } from './extract-parse.js';
import {
  buildExtractInput,
  EXTRACT_EXAMPLE_CONTENTS,
  type ExtractInput,
} from './extract-prompt.js';
import { MS_PER_DAY } from './forgetting.js';
import { MemoryRepository } from './repository.js';
import { AnswerFormatError, type ExtractOp } from './types.js';

function fixture(name: string): string {
  return readFileSync(new URL(`./__fixtures__/${name}.txt`, import.meta.url), 'utf8');
}

const fixtures: JudgmentFixture[] = [];
afterEach(() => {
  for (const fx of fixtures.splice(0)) fx.close();
});

function setup(o: { operator?: boolean } = {}): {
  fx: JudgmentFixture;
  chat: SyntheticChat;
  input: ExtractInput;
  rules: ParseRules;
} {
  const fx = JudgmentFixture.create({ capabilities: { memoryEnabled: true } });
  fixtures.push(fx);
  const chat = seedSyntheticChat(fx);
  if (o.operator === false) {
    fx.handle.db
      .update(users)
      .set({ isOperator: false })
      .where(eq(users.id, chat.users.achen))
      .run();
  }
  const input = buildExtractInput({
    persona: { name: '艾可' },
    ctx: { view: fx.view, selfDisplayName: '艾可' },
    viewBuilder: new MessageViewBuilder(fx.handle, DEFAULT_VIEW_OPTIONS),
    notebook: new MemoryRepository(fx.handle).listActive({
      groupId: fx.view.groupId,
      personaId: fx.personaId,
    }),
    before: chat.before,
    batch: chat.batch,
    after: chat.after,
    maxCharsPerMessage: 1000,
    maxOcrChars: DEFAULT_MAX_OCR_CHARS,
    timeZone: 'Asia/Shanghai',
    handle: fx.handle,
  });
  const rules: ParseRules = {
    maxChars: 200,
    now: shanghai('21:30'),
    forgetting: DEFAULT_PERSONA_MEMORY_CONFIG,
    examples: EXTRACT_EXAMPLE_CONTENTS,
    personaName: '艾可',
  };
  return { fx, chat, input, rules };
}

function reasons(text: string, input: ExtractInput, rules: ParseRules): RejectReason[] {
  return parseExtractAnswer(text, input, rules).rejected.map((r) => r.reason);
}

/** Content and ownerWordReplaced of each written operation; null for a delete. */
function written(ops: readonly ExtractOp[]): Array<[string, boolean] | null> {
  return ops.map((o) => (o.op === 'delete' ? null : [o.content, o.ownerWordReplaced]));
}

describe('buildExtractInput', () => {
  it('renders people, the numbered notebook and the three chat blocks', () => {
    const { input } = setup();
    expect(input.userText).toBe(
      [
        '<people>',
        '<person uid="u1" operator="yes">阿澄</person>',
        '<person uid="u3">小明</person>',
        '<person uid="u7" old_names="老光">阿光</person>',
        '</people>',
        '<notebook>',
        '[1] 个人｜u3｜2026-11-02｜小明住在名古屋',
        '[2] 群梗｜u7｜2026-11-20｜大家管老光叫「闪退王」',
        '[固定] 对我｜u1｜2026-10-01｜阿澄是我的主人，我叫她阿澄姐',
        '</notebook>',
        '<before>',
        '<msg id="m4598" time="2026-12-19 20:50" from="小明" uid="u3">下周要去东京出差</msg>',
        '</before>',
        '<batch>',
        '<msg id="m4600" time="2026-12-19 21:00" from="小明" uid="u3">我上个月搬到大阪了，名古屋那边的房子退了</msg>',
        '<msg id="m4601" time="2026-12-19 21:01" from="阿光" uid="u7">艾可以后叫我光哥</msg>',
        '<msg id="m4602" time="2026-12-19 21:02" from="我" uid="self">好的光哥</msg>',
        '<msg id="m4603" time="2026-12-19 21:03" from="阿澄" uid="u1" operator="yes">下周三是我生日，记得提醒我订蛋糕</msg>',
        '<msg id="m4604" time="2026-12-19 21:04" from="小明" uid="u3">我家猫的主人其实是我妹妹</msg>',
        '</batch>',
        '<after>',
        '<msg id="m4605" time="2026-12-19 21:10" from="阿光" uid="u7">刚才开玩笑的，还是叫阿光吧</msg>',
        '</after>',
      ].join('\n'),
    );
    expect([...input.numbering.keys()]).toEqual([1, 2]);
    expect(input.systemPrompt.split('\n')[0]).toBe('你在整理艾可在这个聊天里的长期记忆。');
  });
});

describe('parseExtractAnswer', () => {
  it('reads a well-formed answer', () => {
    const { chat, input, rules } = setup();
    const result = parseExtractAnswer(fixture('extract-well-formed'), input, rules);
    expect(result.rejected).toEqual([]);
    expect(result.nothing).toBe(false);
    const [rewrite, add] = result.ops;
    const m4600 = chat.rows.get(4600);
    const m4603 = chat.rows.get(4603);
    expect(rewrite).toMatchObject({
      op: 'rewrite',
      entryId: chat.entries.nagoya.id,
      category: 'personal',
      about: { group: false, userIds: [chat.users.xiaoming] },
      sourceIds: [m4600?.id],
      sourceAt: m4600?.createdAt,
      content: '小明 2026 年 11 月从名古屋搬到了大阪',
      ownerWordReplaced: false,
    });
    expect(add).toMatchObject({
      op: 'add',
      category: 'personal',
      about: { group: false, userIds: [chat.users.achen] },
      sourceIds: [m4603?.id],
      content: '阿澄的生日是 12 月 23 日',
    });
  });

  it('reads a deepseek-style 无 as nothing', () => {
    const { input, rules } = setup();
    expect(parseExtractAnswer(fixture('extract-deepseek-none'), input, rules)).toEqual({
      ops: [],
      rejected: [],
      nothing: true,
    });
  });

  it('rejects the preamble line of a GLM-style answer and keeps the rest', () => {
    const { input, rules } = setup();
    const result = parseExtractAnswer(fixture('extract-glm-preamble'), input, rules);
    expect(result.ops.map((o) => o.op)).toEqual(['rewrite']);
    expect(result.rejected).toEqual([
      { line: '好的，根据 <batch> 里的聊天记录，整理结果如下：', reason: 'unknown_op' },
    ]);
  });

  it('throws when no line is usable: fullwidth separators and a category outside the list', () => {
    const { input, rules } = setup();
    const text = fixture('extract-fullwidth-comma');
    expect(() => parseExtractAnswer(text, input, rules)).toThrow(AnswerFormatError);
    // The same lines next to a valid one are recorded, never repaired.
    const partial = `${text}\n${fixture('extract-well-formed')}`;
    const result = parseExtractAnswer(partial, input, rules);
    expect(result.rejected.map((r) => r.reason)).toEqual([
      'bad_source',
      'bad_category',
      'bad_about',
    ]);
    expect(result.ops).toHaveLength(2);
  });

  it('rejects copied examples, verbatim or with ids of this chat', () => {
    const { input, rules } = setup();
    const result = parseExtractAnswer(fixture('extract-example-copy'), input, rules);
    expect(result.rejected.map((r) => r.reason)).toEqual(['unknown_uid', 'example_copied']);
    expect(result.ops.map((o) => o.op)).toEqual(['rewrite']);
  });

  it('replaces 主人 after 我, 她, 他 or the persona name, and a bare 主人, with the operator name', () => {
    const { input, rules } = setup();
    const result = parseExtractAnswer(fixture('extract-owner-word'), input, rules);
    expect(written(result.ops)).toEqual([
      ['阿澄的生日是 12 月 23 日', true],
      ['阿澄 2026-12-19 说下周三过生日', true],
      ['阿澄让我 12 月 23 日提醒她订蛋糕', true],
    ]);
    expect(result.rejected).toEqual([
      { line: '新增｜个人｜u3｜m4604｜小明家猫的主人是他妹妹', reason: 'owner_word' },
    ]);
    const slips = parseExtractAnswer(
      [
        '新增｜对我｜u1｜m4603｜我主人让我每天提醒她喝水',
        '新增｜个人｜u1｜m4603｜她主人下周三过生日',
        '新增｜对我｜u1｜m4603｜阿光说要提醒主人订蛋糕',
        '新增｜个人｜u1｜m4603｜艾可的主人要订蛋糕',
        '新增｜个人｜u1｜m4603｜艾可主人爱吃蛋糕',
        '新增｜个人｜u1｜m4603｜他的主人快过生日了',
      ].join('\n'),
      input,
      rules,
    );
    expect(written(slips.ops)).toEqual([
      ['阿澄让我每天提醒她喝水', true],
      ['阿澄下周三过生日', true],
      ['阿光说要提醒阿澄订蛋糕', true],
      ['阿澄要订蛋糕', true],
      ['阿澄爱吃蛋糕', true],
      ['阿澄快过生日了', true],
    ]);
  });

  it("keeps 主人 inside a member's current or old name", () => {
    const { input, rules } = setup();
    for (const person of input.people.values()) {
      if (person.uid === 'u3') person.name = '猫主人';
      if (person.uid === 'u7') person.oldNames = ['老主人'];
    }
    const result = parseExtractAnswer(
      [
        '新增｜个人｜u3｜m4600｜猫主人养了三只猫',
        '新增｜群梗｜u7｜m4601｜大家以前叫阿光老主人',
        '新增｜个人｜u1,u3｜m4600｜猫主人的猫和主人很亲',
      ].join('\n'),
      input,
      rules,
    );
    expect(result.rejected).toEqual([]);
    expect(written(result.ops)).toEqual([
      ['猫主人养了三只猫', false],
      ['大家以前叫阿光老主人', false],
      ['猫主人的猫和阿澄很亲', true],
    ]);
  });

  it('rejects 主人 when the input shows no operator', () => {
    const { input, rules } = setup({ operator: false });
    expect(
      reasons('新增｜个人｜u3｜m4600｜主人说小明搬到了大阪\n删除｜2｜m4601', input, rules),
    ).toEqual(['owner_word']);
    // A member's name needs no operator.
    for (const person of input.people.values()) {
      if (person.uid === 'u3') person.name = '猫主人';
    }
    const named = parseExtractAnswer('新增｜个人｜u3｜m4600｜猫主人养了三只猫', input, rules);
    expect(written(named.ops)).toEqual([['猫主人养了三只猫', false]]);
  });

  it('measures the replaced text against the length limit', () => {
    const { input, rules } = setup();
    // 阿澄 is as long as 主人, so a longer name shows which text is measured.
    input.people.forEach((p) => {
      if (p.isOperator) p.name = '阿澄阿澄阿澄';
    });
    const line = `新增｜个人｜u1｜m4603｜主人${'好'.repeat(16)}`;
    const ok = parseExtractAnswer(line, input, { ...rules, maxChars: 22 });
    expect(ok.ops[0]).toMatchObject({
      content: `阿澄阿澄阿澄${'好'.repeat(16)}`,
      ownerWordReplaced: true,
    });
    expect(reasons(`${line}\n删除｜2｜m4601`, input, { ...rules, maxChars: 21 })).toEqual([
      'too_long',
    ]);
  });

  it('names a reason for every broken line', () => {
    const { input, rules } = setup();
    const cases: Array<[string, RejectReason]> = [
      ['补充｜个人｜u3｜m4600｜小明搬家了', 'unknown_op'],
      ['无', 'unknown_op'],
      ['新增｜个人｜u3｜m4600', 'field_count'],
      ['删除｜1｜m4600｜多余', 'field_count'],
      ['改写｜1｜个人｜u3｜小明搬家了', 'field_count'],
      ['新增｜八卦｜u3｜m4600｜小明搬家了', 'bad_category'],
      ['新增｜个人｜u3，u7｜m4600｜小明搬家了', 'bad_about'],
      ['新增｜个人｜u03｜m4600｜小明搬家了', 'bad_about'],
      ['新增｜个人｜u3,u3｜m4600｜小明搬家了', 'bad_about'],
      ['新增｜个人｜小明｜m4600｜小明搬家了', 'bad_about'],
      ['新增｜个人｜u3,self｜m4600｜小明搬家了', 'self_about'],
      ['新增｜个人｜u2｜m4600｜小明搬家了', 'unknown_uid'],
      ['新增｜个人｜u99｜m4600｜小明搬家了', 'unknown_uid'],
      ['新增｜个人｜u3｜4600｜小明搬家了', 'bad_source'],
      ['新增｜个人｜u3｜m4600,m4600｜小明搬家了', 'bad_source'],
      ['新增｜个人｜u3｜m4598｜小明要去东京出差', 'source_outside_batch'],
      ['新增｜个人｜u7｜m4605｜阿光收回了光哥的叫法', 'source_outside_batch'],
      ['改写｜3｜对我｜u1｜m4603｜阿澄让我叫她阿澄姐', 'unknown_entry'],
      ['改写｜01｜个人｜u3｜m4600｜小明搬家了', 'unknown_entry'],
      ['删除｜0｜m4600', 'unknown_entry'],
      ['删除｜1｜m4605', 'source_outside_batch'],
      ['合并｜1｜个人｜u3｜m4600｜小明搬家了', 'merge_needs_two'],
      ['合并｜1,1｜个人｜u3｜m4600｜小明搬家了', 'merge_needs_two'],
      ['新增｜个人｜u3｜m4600｜\u0007 ', 'empty_content'],
      [`新增｜个人｜u3｜m4600｜${'长'.repeat(201)}`, 'too_long'],
      ['新增｜群梗｜群｜m4601｜大家把迟到说成「坐地铁绕地球」', 'example_copied'],
      ['新增｜个人｜u3｜m4604｜小明是猫的主人', 'owner_word'],
      ['新增｜个人｜u3｜m4604｜猫主人是小明的妹妹', 'owner_word'],
      ['新增｜个人｜u3｜m4600｜小明说，女主人很好客', 'owner_word'],
      ['新增｜个人｜u3｜m4600｜小明最喜欢主人公林克', 'owner_word'],
      ['新增｜个人｜u3｜m4600｜小明说自己是主人翁', 'owner_word'],
    ];
    const valid = '新增｜一时｜u7｜m4601｜阿光 2026-12-19 开玩笑让我叫他光哥';
    for (const [line, reason] of cases) {
      expect([line, reasons(`${line}\n${valid}`, input, rules)]).toEqual([line, [reason]]);
    }
  });

  it('rejects an entry an earlier operation of the answer used', () => {
    const { input, rules } = setup();
    const text = [
      '合并｜1,2｜个人｜u3,u7｜m4600｜小明和阿光都搬到了大阪',
      '删除｜2｜m4601',
      '改写｜1｜个人｜u3｜m4600｜小明搬到了大阪',
      '改写｜2,1｜个人｜u3｜m4600｜小明搬到了大阪',
    ].join('\n');
    const result = parseExtractAnswer(text, input, rules);
    expect(result.ops.map((o) => o.op)).toEqual(['merge']);
    expect(result.rejected.map((r) => r.reason)).toEqual([
      'entry_reused',
      'entry_reused',
      'unknown_entry',
    ]);
  });

  it('claims entries only for accepted lines', () => {
    const { input, rules } = setup();
    const text = ['改写｜1｜八卦｜u3｜m4600｜小明搬到了大阪', '删除｜1｜m4600'].join('\n');
    const result = parseExtractAnswer(text, input, rules);
    expect(result.rejected.map((r) => r.reason)).toEqual(['bad_category']);
    expect(result.ops).toMatchObject([{ op: 'delete' }]);
  });

  it('keeps the content field whole, separators included, and trims the line', () => {
    const { input, rules } = setup();
    const result = parseExtractAnswer(
      '  新增｜一时｜群｜m4601｜阿光说「光哥｜阿光」都行  ',
      input,
      rules,
    );
    expect(result.ops[0]).toMatchObject({
      content: '阿光说「光哥｜阿光」都行',
      about: { group: true },
    });
  });

  it('rejects an addition that would already be past the forget line', () => {
    const { input, rules } = setup();
    const later = { ...rules, now: shanghai('21:30') + 5 * MS_PER_DAY };
    expect(
      reasons(
        `新增｜新闻｜群｜m4603｜阿澄下周三过生日\n${fixture('extract-well-formed')}`,
        input,
        later,
      ),
    ).toEqual(['already_forgotten']);
    expect(reasons('新增｜个人｜u1｜m4603｜阿澄的生日是 12 月 23 日', input, later)).toEqual([]);
  });

  it('reads an answer whose only operations had already faded as usable', () => {
    const { input, rules } = setup();
    const later = { ...rules, now: shanghai('21:30') + 5 * MS_PER_DAY };
    const faded = '新增｜新闻｜群｜m4603｜阿澄下周三过生日';
    expect(parseExtractAnswer(faded, input, later)).toEqual({
      ops: [],
      rejected: [{ line: faded, reason: 'already_forgotten' }],
      nothing: false,
    });
    // Broken lines next to it are recorded as in any partly valid answer.
    expect(reasons(`好的\n${faded}`, input, later)).toEqual(['unknown_op', 'already_forgotten']);
    // Without a faded line an answer of broken lines is still unusable.
    expect(() =>
      parseExtractAnswer('好的\n新增｜八卦｜群｜m4603｜阿澄过生日', input, later),
    ).toThrow(AnswerFormatError);
  });
});
