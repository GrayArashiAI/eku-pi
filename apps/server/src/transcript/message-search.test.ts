import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { IdentityRepository } from '../db/identity.js';
import { MessageRepository, type NewMessage } from '../db/messages.js';
import { accounts, entities, modelGroups, personas } from '../db/schema.js';
import { TurnSnapshotRepository } from '../db/turn-snapshots.js';
import { MessageViewBuilder } from '../messages/message-view.js';
import { DEFAULT_VIEW_OPTIONS } from '../test-harness/view-options.js';
import { MessageSearch, numberIn } from './message-search.js';

const NOW = Date.parse('2026-12-22T01:00:00Z');
const MINUTE = 60_000;

let handle: DatabaseHandle;
let search: MessageSearch;

beforeEach(() => {
  handle = openDatabase(':memory:');
  const stamps = { createdAt: NOW, updatedAt: NOW };
  handle.db
    .insert(accounts)
    .values({ id: 'acc_1', platform: 'mock', name: '机器人', credentialsEnc: 'x', ...stamps })
    .run();
  handle.db
    .insert(personas)
    .values({ id: 'per_1', name: '小助手', ...stamps })
    .run();
  handle.db
    .insert(modelGroups)
    .values({ id: 'mg_1', name: '默认', ...stamps })
    .run();
  search = new MessageSearch({
    handle,
    viewBuilder: new MessageViewBuilder(handle, DEFAULT_VIEW_OPTIONS),
    timeZone: () => 'Asia/Shanghai',
  });
});

afterEach(() => handle.close());

/** A chat with an entity; its messages get the numbers 1, 2, 3 and so on. */
function chat(entityId: string) {
  const { groupId } = new IdentityRepository(handle).resolveOrCreateGroup({
    accountId: 'acc_1',
    platformGroupId: `g_${entityId}`,
    now: NOW,
  });
  const view = { accountId: 'acc_1', groupId };
  handle.db
    .insert(entities)
    .values({
      id: entityId,
      ...view,
      personaId: 'per_1',
      modelGroupId: 'mg_1',
      createdAt: NOW,
      updatedAt: NOW,
    })
    .run();
  return {
    /** A message of hers, as those need no member who wrote them. */
    say(id: string, text: string, minute: number, fields: Partial<NewMessage> = {}): void {
      new MessageRepository(handle).insertMessage(
        {
          id,
          ...view,
          platformMsgId: id,
          direction: 'out',
          rawContent: text,
          normalizedContent: text,
          createdAt: NOW + minute * MINUTE,
          ...fields,
        },
        [],
      );
    },
    /** A turn that ends in that minute, with the messages its input shows and the ones it sent. */
    turn(
      id: string,
      minute: number,
      {
        range,
        shows = [],
        sent = [],
      }: { range?: [number, number]; shows?: string[]; sent?: string[] },
    ): void {
      const at = new Date(NOW + minute * MINUTE).toISOString();
      const entry = (own: string, parentId: string | null, message: unknown) =>
        ({ type: 'message', id: own, parentId, timestamp: at, message }) as SessionEntry;
      const snapshots = new TurnSnapshotRepository(handle);
      snapshots.insert({
        id,
        entityId,
        triggerType: 'addressed',
        outcome: 'completed',
        providerId: 'p',
        modelId: 'm1',
        systemPromptHash: snapshots.ensureSystemPrompt('你是小助手', NOW),
        sessionFile: `/s/${entityId}/s.jsonl`,
        deliveredFromSeq: range?.[0] ?? null,
        deliveredToSeq: range?.[1] ?? null,
        turnEntriesJson: JSON.stringify([
          entry(`${id}u`, null, { role: 'user', content: `<chat>${shows.join('\n')}</chat>` }),
          entry(`${id}a`, `${id}u`, {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'c', name: 'send_message', arguments: {} }],
            stopReason: 'toolUse',
          }),
          entry(`${id}r`, `${id}a`, {
            role: 'toolResult',
            toolCallId: 'c',
            content: [],
            details: { sentMessageIds: sent },
            isError: false,
          }),
        ]),
        createdAt: NOW + minute * MINUTE,
      });
    },
  };
}

/** How a chat text shows a message of the minute after 09:00 in Shanghai. */
const shown = (number: number, minute: number, text: string) =>
  `<msg id="m${number}" time="2026-12-22 09:${String(minute).padStart(2, '0')}" from="小明" uid="u1">${text}</msg>`;

describe('MessageSearch.search', () => {
  const found = (
    query: string,
    rest: { entityId?: string; before?: number; limit?: number } = {},
  ) => search.search({ query, limit: 10, ...rest });
  const ids = (page: ReturnType<typeof found>) => page.hits.map((h) => h.id);

  it('finds messages from the first turn on, newest first', () => {
    const one = chat('ent_1');
    one.say('early', '拉面，在第一轮之前', 0);
    one.say('asked', '去吃拉面吗', 1);
    one.say('other', '好', 2);
    one.turn('trn_1', 3, { range: [2, 3] });
    one.say('late', '那下次再吃拉面', 4);
    expect(ids(found('拉面'))).toEqual(['late', 'asked']);
    expect(found('拉面').hits[1]).toEqual({
      id: 'asked',
      entityId: 'ent_1',
      at: NOW + MINUTE,
      authorName: null,
      text: '去吃拉面吗',
    });
  });

  it('finds what a turn without messages sent', () => {
    const one = chat('ent_1');
    one.say('early', '拉面，在第一轮之前', 0);
    one.say('sent', '想吃拉面', 1, { turnId: 'trn_1' });
    one.turn('trn_1', 2, { sent: ['sent'] });
    expect(ids(found('拉面'))).toEqual(['sent']);
  });

  it('goes on behind the last page', () => {
    const one = chat('ent_1');
    one.turn('trn_1', 0, { range: [1, 1] });
    for (const id of ['a', 'b', 'c']) one.say(id, '第几碗拉面', 1);
    const first = found('第几碗', { limit: 2 });
    expect(ids(first)).toEqual(['c', 'b']);
    const second = found('第几碗', { limit: 2, before: first.cursor ?? undefined });
    expect(ids(second)).toEqual(['a']);
    expect(second.cursor).toBeNull();
  });

  it('looks in one chat only when it is named, and in none without a turn', () => {
    const one = chat('ent_1');
    const two = chat('ent_2');
    const three = chat('ent_3');
    one.turn('trn_1', 0, { range: [1, 1] });
    two.turn('trn_2', 0, { range: [1, 1] });
    one.say('a', '去吃拉面吗', 1);
    two.say('b', '那边也有拉面', 1);
    three.say('c', '拉面在哪', 1);
    expect(ids(found('拉面'))).toEqual(['b', 'a']);
    expect(ids(found('拉面', { entityId: 'ent_1' }))).toEqual(['a']);
    expect(found('拉面', { entityId: 'ent_3' })).toEqual({ hits: [], cursor: null });
  });
});

describe('MessageSearch.placeOf', () => {
  it('names the turn that shows the message, whatever number it has there', () => {
    const one = chat('ent_1');
    one.say('a', '第一句', 1);
    one.say('b', '第二句', 1);
    one.say('c', '第三句 <好>', 2);
    one.say('d', '第四句', 4);
    // The chat had other numbers when the turns ran.
    one.turn('trn_1', 3, { range: [1, 3], shows: [shown(2, 1, '第一句'), shown(3, 1, '第二句')] });
    one.turn('trn_2', 5, { range: [4, 4], shows: [shown(1, 2, '第三句 &lt;好&gt;')], sent: ['d'] });
    expect(search.placeOf('a')).toEqual({ turnId: 'trn_1', messageId: 'm2' });
    expect(search.placeOf('b')).toEqual({ turnId: 'trn_1', messageId: 'm3' });
    // It came in while trn_1 ran.
    expect(search.placeOf('c')).toEqual({ turnId: 'trn_2', messageId: 'm1' });
    expect(search.placeOf('d')).toEqual({ turnId: 'trn_2', messageId: 'm4' });
  });

  it('tells a message that was left out from one that still waits', () => {
    const one = chat('ent_1');
    one.say('left out', '太早了', 1);
    one.say('shown', '正好', 1);
    one.turn('trn_1', 2, { range: [2, 2], shows: [shown(2, 1, '正好')] });
    one.say('waiting', '还没轮到', 1);
    expect(search.placeOf('left out')).toEqual({ turnId: 'trn_1', messageId: null });
    expect(search.placeOf('waiting')).toEqual({ turnId: null, messageId: null });
    expect(search.placeOf('gone')).toBeUndefined();
  });

  it('finds the turn that got a message after many others had ended', () => {
    const one = chat('ent_1');
    one.say('asked', '在吗', 1);
    one.say('left out', '还有一句', 1);
    // The owner's turns go first and leave the messages waiting.
    for (let i = 1; i <= 8; i++) one.turn(`trn_${i}`, i + 1, {});
    expect(search.placeOf('asked')).toEqual({ turnId: null, messageId: null });
    one.turn('trn_9', 10, { range: [1, 2], shows: [shown(1, 1, '在吗')] });
    one.turn('trn_10', 11, { range: [3, 3] });
    expect(search.placeOf('asked')).toEqual({ turnId: 'trn_9', messageId: 'm1' });
    expect(search.placeOf('left out')).toEqual({ turnId: 'trn_9', messageId: null });
  });
});

describe('numberIn', () => {
  const message = { messageId: 'm5', time: '2026-12-22 09:05', text: '好' };

  it('takes the time and then the number between messages that say the same', () => {
    const chatText = [shown(4, 5, '好'), shown(5, 4, '好'), shown(6, 5, '好')];
    expect(numberIn(chatText.join('\n'), message)).toBe('m4');
    expect(numberIn([shown(4, 5, '好'), shown(5, 5, '好')].join('\n'), message)).toBe('m5');
    expect(numberIn([shown(3, 1, '好'), shown(5, 1, '好')].join('\n'), message)).toBe('m5');
    expect(numberIn(shown(5, 5, '行'), message)).toBeNull();
  });

  it('leaves out names, quotes and what a long message says at its end', () => {
    const quoted = '<msg id="m1" time="t" from="a" uid="u1"><quote id="m0">好</quote>在的</msg>';
    expect(numberIn(quoted, message)).toBeNull();
    expect(numberIn(quoted, { ...message, text: '在的' })).toBe('m1');
    const named = { ...message, text: '\uE000usr_1\uE001 去吃拉面' };
    expect(numberIn(shown(5, 5, '@小红 去吃拉面'), named)).toBe('m5');
    const long = `开头${'很长'.repeat(50)}`;
    expect(numberIn(shown(5, 5, `${long.slice(0, 60)}…`), { ...message, text: long })).toBe('m5');
    expect(numberIn(shown(5, 5, '好'), { ...message, text: '\uE000usr_1\uE001' })).toBeNull();
  });
});
