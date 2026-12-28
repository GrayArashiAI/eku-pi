import { and, asc, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type DatabaseHandle, openDatabase } from './database.js';
import { EntityRepository } from './entities.js';
import {
  type AccountSwitchConflict,
  AccountSwitchError,
  EntityAccountSwitch,
  interleaveByTime,
  joinSpans,
  type OrderedRow,
} from './entity-account.js';
import { IdentityRepository } from './identity.js';
import { newId } from './ids.js';
import { MessageRepository } from './messages.js';
import {
  accounts,
  entities,
  groups,
  mediaPendingUpdates,
  memorySpans,
  messageMedia,
  messages,
  modelGroups,
  personas,
  systemPromptVersions,
  turnSnapshots,
} from './schema.js';

const NOW = 1_797_000_000_000;
const MIN = 60_000;

let handle: DatabaseHandle;
let identity: IdentityRepository;
let repo: MessageRepository;
let entityRepo: EntityRepository;
let accountSwitch: EntityAccountSwitch;

beforeEach(() => {
  handle = openDatabase(':memory:');
  identity = new IdentityRepository(handle);
  repo = new MessageRepository(handle);
  entityRepo = new EntityRepository(handle);
  accountSwitch = new EntityAccountSwitch(handle, identity);
});

afterEach(() => {
  handle.close();
});

const stamps = { createdAt: NOW, updatedAt: NOW };

function addAccount(name: string): string {
  const id = newId('acc');
  handle.db
    .insert(accounts)
    .values({ id, platform: 'mock', name, credentialsEnc: 'x', ...stamps })
    .run();
  return id;
}

function addPersona(name = '小助手'): string {
  const id = newId('per');
  handle.db
    .insert(personas)
    .values({ id, name, ...stamps })
    .run();
  return id;
}

function addChat(accountId: string, platformGroupId: string): string {
  return identity.resolveOrCreateGroup({ accountId, platformGroupId, now: NOW }).groupId;
}

function addEntity(
  accountId: string,
  groupId: string,
  personaId: string,
  values: Partial<typeof entities.$inferInsert> = {},
): string {
  const id = newId('ent');
  const modelGroupId = newId('mg');
  handle.db
    .insert(modelGroups)
    .values({ id: modelGroupId, name: 'mg', ...stamps })
    .run();
  handle.db
    .insert(entities)
    .values({
      id,
      accountId,
      groupId,
      personaId,
      modelGroupId,
      activePiSessionPath: `/sessions/${id}.jsonl`,
      ...stamps,
      ...values,
    })
    .run();
  return id;
}

/** A stored message; its text doubles as its name in the assertions. */
function say(groupId: string, accountId: string, text: string, createdAt: number) {
  return repo.insertMessage(
    {
      id: newId('msg'),
      groupId,
      accountId,
      platformMsgId: `pm-${accountId}-${text}`,
      msgIdx: `idx-${text}`,
      direction: 'in',
      normalizedContent: text,
      rawContent: text,
      passiveReplyRemaining: 5,
      passiveReplyExpiresAt: createdAt + 5 * MIN,
      createdAt,
    },
    [{ ordinal: 0, kind: 'image', status: 'ok', contentId: 'ab'.repeat(16), updatedAt: NOW }],
  );
}

function addSpan(
  groupId: string,
  accountId: string,
  personaId: string | null,
  [startAfterSeq, extractedToSeq, endSeq]: [number, number, number | null],
): void {
  handle.db
    .insert(memorySpans)
    .values({
      id: newId('msp'),
      groupId,
      accountId,
      personaId,
      startAfterSeq,
      endSeq,
      extractedToSeq,
      releaseToSeq: endSeq ?? extractedToSeq,
      ...stamps,
    })
    .run();
}

function viewTexts(groupId: string, accountId: string): string[] {
  return handle.db
    .select({ seq: messages.seq, text: messages.normalizedContent })
    .from(messages)
    .where(and(eq(messages.groupId, groupId), eq(messages.accountId, accountId)))
    .orderBy(asc(messages.seq))
    .all()
    .map((r) => `${r.seq} ${r.text}`);
}

function spansOf(groupId: string) {
  return handle.db
    .select()
    .from(memorySpans)
    .where(eq(memorySpans.groupId, groupId))
    .orderBy(asc(memorySpans.startAfterSeq))
    .all()
    .map((s) => [
      s.accountId,
      s.personaId,
      s.startAfterSeq,
      s.extractedToSeq,
      s.releaseToSeq,
      s.endSeq,
    ]);
}

describe('interleaveByTime', () => {
  it('orders two records by time and keeps the order inside each', () => {
    const row = (id: string, createdAt: number) => ({ id, createdAt });
    const ids = (rows: { id: string }[]) => rows.map((r) => r.id).join(' ');
    expect(ids(interleaveByTime([row('a1', 1), row('a2', 5)], [row('b1', 2), row('b2', 9)]))).toBe(
      'a1 b1 a2 b2',
    );
    // A late push carries an early time; it stays behind the row it came after.
    expect(ids(interleaveByTime([row('a1', 6), row('a2', 1)], [row('b1', 3)]))).toBe('b1 a1 a2');
    expect(ids(interleaveByTime([], [row('b1', 3)]))).toBe('b1');
    expect(interleaveByTime([], [])).toEqual([]);
  });
});

describe('joinSpans', () => {
  const rows = (sides: string) => {
    const next = { f: 0, t: 0 };
    return [...sides].map((c, i): OrderedRow & { newSeq: number } => {
      const key = c === 'f' ? 'f' : 't';
      next[key] += 1;
      return {
        side: c === 'f' ? 'from' : 'to',
        seq: next[key],
        createdAt: i,
        newSeq: i + 1,
      };
    });
  };
  const span = (
    personaId: string | null,
    start: number,
    extracted: number,
    end: number | null,
  ) => ({
    personaId,
    startAfterSeq: start,
    extractedToSeq: extracted,
    endSeq: end,
  });
  const short = (stretches: ReturnType<typeof joinSpans>) =>
    stretches.map((s) => [s.personaId, s.startAfterSeq, s.extractedToSeq, s.lastSeq]);

  it('keeps one span while extracted rows come before the others', () => {
    expect(
      short(
        joinSpans(
          rows('ttff'),
          { from: [span('A', 0, 1, null)], to: [span('A', 0, 2, null)] },
          'A',
        ),
      ),
    ).toEqual([['A', 0, 3, 4]]);
  });

  it('begins a new span where extracted rows follow unextracted ones or the reader changes', () => {
    expect(
      short(
        joinSpans(
          rows('fftf'),
          { from: [span('A', 0, 1, null)], to: [span('A', 0, 1, null)] },
          'A',
        ),
      ),
    ).toEqual([
      ['A', 0, 1, 2],
      ['A', 2, 3, 4],
    ]);
    expect(
      short(
        joinSpans(
          rows('ffft'),
          { from: [span('B', 0, 1, 2), span('A', 2, 2, null)], to: [span(null, 0, 0, null)] },
          'A',
        ),
      ),
    ).toEqual([
      ['B', 0, 1, 2],
      ['A', 2, 2, 3],
      [null, 3, 3, 4],
      ['A', 4, 4, 4],
    ]);
  });

  it('goes on with nobody when nobody reads the chat now', () => {
    expect(short(joinSpans(rows('ftf'), { from: [span('A', 0, 0, 2)], to: [] }, null))).toEqual([
      ['A', 0, 0, 3],
      [null, 3, 3, 3],
    ]);
  });

  it('gives rows without a span to nobody beside rows nobody read', () => {
    // 1 and 2 are hers, 3 and 4 were said while her memory was off, 5 since it is on again.
    const from = [span('A', 0, 2, 2), span(null, 2, 2, 4), span('A', 4, 4, null)];
    expect(short(joinSpans(rows('ftftftftf'), { from, to: [] }, 'A'))).toEqual([
      ['A', 0, 3, 3],
      [null, 3, 3, 8],
      ['A', 8, 8, 9],
    ]);
  });

  it('counts rows without a span between extracted rows as extracted, in one span', () => {
    const from = [span('A', 0, 3, null)];
    expect(short(joinSpans(rows('ftftftft'), { from, to: [] }, 'A'))).toEqual([['A', 0, 5, 8]]);
  });

  it('leaves rows without a span to the reader, unextracted', () => {
    expect(short(joinSpans(rows('tt'), { from: [], to: [] }, 'A'))).toEqual([['A', 0, 0, 2]]);
    expect(joinSpans([], { from: [], to: [] }, 'A')).toEqual([]);
  });
});

describe('EntityAccountSwitch', () => {
  /** The test bot's entity in a chat that the main bot recorded before, on its own row. */
  function twoRecords() {
    const test = addAccount('测试号');
    const main = addAccount('主号');
    const personaId = addPersona();
    const testChat = addChat(test, 'G_TEST');
    const mainChat = addChat(main, 'G_MAIN');
    say(testChat, test, '三', NOW + 3 * MIN);
    say(testChat, test, '四', NOW + 4 * MIN);
    say(mainChat, main, '一', NOW + MIN);
    say(mainChat, main, '二', NOW + 2 * MIN);
    say(mainChat, main, '五', NOW + 5 * MIN);
    const entityId = addEntity(test, testChat, personaId, {
      lastDeliveredSeq: 2,
      isAtOnlyGroup: true,
    });
    return { test, main, personaId, testChat, mainChat, entityId };
  }

  it("puts both records in time order under the new account, in the entity's group", () => {
    const { test, main, personaId, testChat, mainChat, entityId } = twoRecords();
    addSpan(testChat, test, personaId, [0, 1, null]);
    addSpan(mainChat, main, personaId, [0, 2, null]);
    const third = addAccount('旁观');
    addChat(third, 'G_THIRD');

    const result = accountSwitch.run({ entityId, accountId: main, groupId: mainChat }, NOW + 9);

    expect(result.affectedEntityIds).toEqual([entityId]);
    expect(viewTexts(testChat, main)).toEqual(['1 一', '2 二', '3 三', '4 四', '5 五']);
    expect(viewTexts(testChat, test)).toEqual([]);
    expect(handle.db.select().from(groups).where(eq(groups.id, mainChat)).get()).toBeUndefined();
    expect(entityRepo.get(entityId)).toMatchObject({
      accountId: main,
      groupId: testChat,
      activePiSessionPath: null,
      lastDeliveredSeq: 5,
      isAtOnlyGroup: false,
    });
    // Rows 1 to 3 were extracted under either bot.
    expect(spansOf(testChat)).toEqual([[main, personaId, 0, 3, 3, null]]);

    // The next message goes on from there, and the whole record outlives the old account.
    say(testChat, main, '六', NOW + 6 * MIN);
    handle.db.delete(accounts).where(eq(accounts.id, test)).run();
    expect(viewTexts(testChat, main)).toEqual(['1 一', '2 二', '3 三', '4 四', '5 五', '6 六']);
    expect(entityRepo.get(entityId)?.accountId).toBe(main);
  });

  it('clears what only the old bot could use and leaves the rows of the new one alone', () => {
    const { main, mainChat, entityId } = twoRecords();
    accountSwitch.run({ entityId, accountId: main, groupId: mainChat }, NOW + 9);
    const rowOf = (text: string) =>
      handle.db.select().from(messages).where(eq(messages.normalizedContent, text)).get();
    expect(rowOf('三')).toMatchObject({
      platformMsgId: null,
      msgIdx: null,
      passiveReplyRemaining: 0,
      passiveReplyExpiresAt: null,
      createdAt: NOW + 3 * MIN,
    });
    expect(rowOf('五')).toMatchObject({
      platformMsgId: `pm-${main}-五`,
      msgIdx: 'idx-五',
      passiveReplyRemaining: 5,
    });
    const media = handle.db.select().from(messageMedia).all();
    expect(media).toHaveLength(5);
    expect(new Set(media.map((m) => m.accountId))).toEqual(new Set([main]));
  });

  it('moves the delivered ranges and drops late descriptions of the old session', () => {
    const { main, testChat, mainChat, entityId } = twoRecords();
    handle.db.insert(systemPromptVersions).values({ hash: 'h', text: 't', createdAt: NOW }).run();
    handle.db
      .insert(turnSnapshots)
      .values({
        id: 'trn_1',
        entityId,
        groupId: testChat,
        triggerType: 'addressed',
        outcome: 'completed',
        providerId: 'p',
        modelId: 'm',
        systemPromptHash: 'h',
        deliveredFromSeq: 1,
        deliveredToSeq: 2,
        turnEntriesJson: '[]',
        createdAt: NOW,
      })
      .run();
    const late = handle.db.select().from(messages).where(eq(messages.groupId, testChat)).get();
    handle.db
      .insert(mediaPendingUpdates)
      .values({
        entityId,
        messageId: late?.id ?? '',
        contentId: 'ab'.repeat(16),
        demand: 'background',
        turnId: null,
        createdAt: NOW,
      })
      .run();

    accountSwitch.run({ entityId, accountId: main, groupId: mainChat }, NOW + 9);
    expect(handle.db.select().from(turnSnapshots).get()).toMatchObject({
      deliveredFromSeq: 3,
      deliveredToSeq: 4,
    });
    expect(handle.db.select().from(mediaPendingUpdates).all()).toEqual([]);
  });

  it('keeps what she heard before her memory went off released when the account changes', () => {
    const { test, main, personaId, testChat, mainChat, entityId } = twoRecords();
    handle.db
      .update(personas)
      .set({ capabilitiesJson: JSON.stringify({ memoryEnabled: false }) })
      .where(eq(personas.id, personaId))
      .run();
    addSpan(testChat, test, personaId, [0, 0, 1]);
    addSpan(testChat, test, null, [1, 1, null]);
    addSpan(mainChat, main, personaId, [0, 0, 2]);
    addSpan(mainChat, main, null, [2, 2, null]);
    accountSwitch.run({ entityId, accountId: main, groupId: mainChat }, NOW + 9);
    // 一 二 三 are hers, 四 五 were said while her memory was off.
    expect(spansOf(testChat)).toEqual([
      [main, personaId, 0, 0, 3, 3],
      [main, null, 3, 3, 3, null],
    ]);
  });

  it('counts the joined spans as open since the first of them, so rows that waited are read', () => {
    const { test, main, personaId, testChat, mainChat, entityId } = twoRecords();
    addSpan(testChat, test, personaId, [0, 1, null]);
    handle.db
      .update(memorySpans)
      .set({ createdAt: NOW - 1000 * MIN })
      .run();
    addSpan(mainChat, main, personaId, [0, 0, null]);
    accountSwitch.run({ entityId, accountId: main, groupId: mainChat }, NOW + 9);
    const opened = handle.db
      .select({ createdAt: memorySpans.createdAt })
      .from(memorySpans)
      .where(eq(memorySpans.groupId, testChat))
      .all();
    expect(new Set(opened.map((s) => s.createdAt))).toEqual(new Set([NOW - 1000 * MIN]));
  });

  it('joins two views of one group row without touching a third account', () => {
    const test = addAccount('测试号');
    const main = addAccount('主号');
    const third = addAccount('旁观');
    const personaId = addPersona();
    const chat = addChat(test, 'G_TEST');
    identity.mergeGroups(addChat(main, 'G_MAIN'), chat, NOW);
    identity.mergeGroups(addChat(third, 'G_THIRD'), chat, NOW);
    say(chat, test, '乙', NOW + 2 * MIN);
    say(chat, third, '旁一', NOW + 9 * MIN);
    say(chat, main, '甲', NOW + MIN);
    say(chat, third, '旁二', NOW + 10 * MIN);
    const entityId = addEntity(test, chat, personaId);

    accountSwitch.run({ entityId, accountId: main, groupId: null }, NOW + 9);
    expect(viewTexts(chat, main)).toEqual(['1 甲', '3 乙']);
    expect(viewTexts(chat, third)).toEqual(['2 旁一', '4 旁二']);
    expect(entityRepo.get(entityId)?.lastDeliveredSeq).toBe(3);
  });

  it('moves a chat nothing was said in', () => {
    const test = addAccount('测试号');
    const main = addAccount('主号');
    const chat = addChat(test, 'G_TEST');
    const entityId = addEntity(test, chat, addPersona());
    accountSwitch.run({ entityId, accountId: main, groupId: addChat(main, 'G_MAIN') }, NOW);
    expect(entityRepo.get(entityId)).toMatchObject({ accountId: main, lastDeliveredSeq: 0 });
    expect(spansOf(chat)).toEqual([]);
  });

  it('refuses a switch it cannot make and changes nothing', () => {
    const { test, main, personaId, testChat, mainChat, entityId } = twoRecords();
    const reason = (accountId: string, groupId: string | null): AccountSwitchConflict | null => {
      const reasonOf = (call: () => unknown) => {
        try {
          call();
        } catch (err) {
          if (err instanceof AccountSwitchError) return err.reason;
          throw err;
        }
        return null;
      };
      const req = { entityId, accountId, groupId };
      const checked = reasonOf(() => accountSwitch.check(req));
      expect(reasonOf(() => accountSwitch.run(req, NOW + 9))).toBe(checked);
      return checked;
    };
    expect(reason(test, null)).toBe('same_account');
    expect(reason(main, null)).toBe('chat_unknown');
    // A chat of another account, and one the caller names although the row is shared.
    expect(reason(main, addChat(addAccount('旁观'), 'G_THIRD'))).toBe('chat_unknown');
    addEntity(main, mainChat, personaId);
    expect(reason(main, mainChat)).toBe('already_connected');

    expect(viewTexts(testChat, test)).toEqual(['1 三', '2 四']);
    expect(viewTexts(mainChat, main)).toEqual(['1 一', '2 二', '3 五']);
    expect(entityRepo.get(entityId)).toMatchObject({ accountId: test, lastDeliveredSeq: 2 });
  });

  it('finds the DM of the same person under the new account', () => {
    const test = addAccount('测试号');
    const main = addAccount('主号');
    const seePerson = (accountId: string, platformUserId: string) =>
      identity.resolveOrCreateUser({
        accountId,
        platformUserId,
        unionOpenid: 'PEER_UNION',
        now: NOW,
      });
    const chat = addChat(test, 'dm:PEER_TEST');
    seePerson(test, 'PEER_TEST');
    const entityId = addEntity(test, chat, addPersona(), { chatType: 'dm' });
    const entity = entityRepo.get(entityId);
    if (!entity) throw new Error('no entity');
    expect(accountSwitch.dmChatOf(entity, main, NOW)).toBeNull();

    seePerson(main, 'PEER_MAIN');
    const groupId = accountSwitch.dmChatOf(entity, main, NOW);
    expect(groupId).toBe(addChat(main, 'dm:PEER_MAIN'));
    accountSwitch.run({ entityId, accountId: main, groupId }, NOW);
    expect(entityRepo.get(entityId)).toMatchObject({ accountId: main, groupId: chat });
  });
});
