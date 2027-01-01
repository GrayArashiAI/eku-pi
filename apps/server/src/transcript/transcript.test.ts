import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { OwnerMessage, TranscriptPage } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { IdentityRepository } from '../db/identity.js';
import {
  type EntityViewKey,
  MessageRepository,
  type NewMessage,
  type NewMessageMedia,
} from '../db/messages.js';
import {
  accounts,
  entities,
  judgmentPoints,
  mediaItems,
  modelGroups,
  ownerFiles,
  personas,
} from '../db/schema.js';
import { TurnSnapshotRepository } from '../db/turn-snapshots.js';
import type { PendingSend } from '../gateway/send-approvals.js';
import type { GatewayPhase } from '../gateway/state.js';
import { MessageViewBuilder } from '../messages/message-view.js';
import type { LiveSession } from '../pi/session-manager.js';
import { AppSettingsService } from '../settings/app-settings.js';
import { DEFAULT_VIEW_OPTIONS } from '../test-harness/view-options.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { LiveTranscript } from './live.js';
import { TranscriptReader } from './transcript.js';

const NOW = Date.parse('2026-12-22T01:00:00Z');
const ENTITY = 'ent_1';

let dir: string;
let handle: DatabaseHandle;
let snapshots: TurnSnapshotRepository;
let view: EntityViewKey;
let running: boolean;
let phase: GatewayPhase;
let retrying: boolean;
let live: LiveSession;
let ownerMessages: OwnerMessage[];
let pendingSend: PendingSend | null;
let showReasons: boolean;
let viewBuilder: MessageViewBuilder;
let reader: TranscriptReader;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-transcript-'));
  handle = openDatabase(':memory:');
  snapshots = new TurnSnapshotRepository(handle);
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
  const { groupId } = new IdentityRepository(handle).resolveOrCreateGroup({
    accountId: 'acc_1',
    platformGroupId: 'g1',
    now: NOW,
  });
  view = { accountId: 'acc_1', groupId };
  handle.db
    .insert(entities)
    .values({
      id: ENTITY,
      ...view,
      personaId: 'per_1',
      modelGroupId: 'mg_1',
      ...stamps,
    })
    .run();
  running = false;
  phase = 'idle';
  retrying = false;
  live = { session: null, receivedToSeq: null };
  ownerMessages = [];
  pendingSend = null;
  showReasons = true;
  viewBuilder = new MessageViewBuilder(handle, DEFAULT_VIEW_OPTIONS);
  reader = new TranscriptReader({
    handle,
    sessionsDir: dir,
    isRunning: () => running,
    live: () => live,
    ownerMessages: () => ownerMessages,
    pendingSend: () => pendingSend,
    viewBuilder,
    timeZone: () => 'Asia/Shanghai',
    showReasons: () => showReasons,
  });
});

afterEach(() => {
  handle.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

interface Line {
  id: string;
  parentId: string | null;
  timestamp: string;
  type: string;
  message?: unknown;
}

/** One user message and one answer per turn: `a1` and `a1r` for the turn `a1`. */
function linesOf(turns: readonly string[], minute: number): Line[] {
  const lines: Line[] = [];
  const add = (id: string, message: unknown) =>
    lines.push({
      id,
      parentId: lines.at(-1)?.id ?? null,
      timestamp: new Date(NOW + (minute * 60 + lines.length) * 1000).toISOString(),
      type: 'message',
      message,
    });
  for (const turn of turns) {
    add(turn, { role: 'user', content: `<chat>${turn}</chat>` });
    add(`${turn}r`, {
      role: 'assistant',
      content: [{ type: 'thinking', thinking: `想 ${turn}` }],
      stopReason: 'stop',
    });
  }
  return lines;
}

function writeSession(name: string, lines: readonly Line[]): void {
  fs.mkdirSync(path.join(dir, ENTITY), { recursive: true });
  const header = { type: 'session', id: name, timestamp: new Date(NOW).toISOString(), cwd: '/' };
  const text = [header, ...lines].map((l) => JSON.stringify(l)).join('\n');
  fs.writeFileSync(path.join(dir, ENTITY, name), `${text}\n`);
}

function record(
  turn: string,
  session: string,
  lines: readonly Line[],
  fields: Partial<Parameters<TurnSnapshotRepository['insert']>[0]> = {},
): void {
  const own = lines.filter((l) => l.id === turn || l.id === `${turn}r`);
  snapshots.insert({
    id: `trn_${turn}`,
    entityId: ENTITY,
    triggerType: 'addressed',
    outcome: 'completed',
    providerId: 'p',
    modelId: 'm1',
    systemPromptHash: snapshots.ensureSystemPrompt('你是小助手', NOW),
    // Recorded on another machine or before the data moved: only the file's name counts.
    sessionFile: `/data/sessions/${ENTITY}/${session}`,
    fromEntryId: turn,
    toEntryId: `${turn}r`,
    turnEntriesJson: JSON.stringify(own),
    turnNote: `附注 ${turn}`,
    createdAt: Date.parse(own[1]?.timestamp ?? '') + 500,
    ...fields,
  });
}

/** Two sessions: a1 to a3 in the older one, b1 and b2 in the newer one. */
function seedSessions(): void {
  const older = linesOf(['a1', 'a2', 'a3'], 0);
  const newer = linesOf(['b1', 'b2'], 10);
  writeSession('2026-12-22T01_a.jsonl', older);
  writeSession('2026-12-22T02_b.jsonl', newer);
  for (const turn of ['a1', 'a2', 'a3']) record(turn, '2026-12-22T01_a.jsonl', older);
  for (const turn of ['b1', 'b2']) record(turn, '2026-12-22T02_b.jsonl', newer);
}

const turnsOf = (page: TranscriptPage | undefined) => page?.items.map((i) => i.turn?.id ?? null);

async function pageOf(query: Parameters<TranscriptReader['page']>[1]): Promise<TranscriptPage> {
  const page = await reader.page(ENTITY, query);
  if (!page) throw new Error('no page');
  return page;
}

describe('TranscriptReader.page', () => {
  it('pages back and forth across sessions', async () => {
    seedSessions();
    const newest = await pageOf({ limit: 2 });
    expect(turnsOf(newest)).toEqual(['trn_b1', 'trn_b2']);
    expect(newest.items.map((i) => i.sessionStart)).toEqual([true, false]);
    expect(newest.newerCursor).toBeNull();

    const older = await pageOf({ before: newest.olderCursor ?? '', limit: 2 });
    expect(turnsOf(older)).toEqual(['trn_a2', 'trn_a3']);
    const oldest = await pageOf({ before: older.olderCursor ?? '', limit: 2 });
    expect(turnsOf(oldest)).toEqual(['trn_a1']);
    expect(oldest.olderCursor).toBeNull();

    const forward = await pageOf({ after: oldest.newerCursor ?? '', limit: 3 });
    expect(turnsOf(forward)).toEqual(['trn_a2', 'trn_a3', 'trn_b1']);
    expect(turnsOf(await pageOf({ after: forward.newerCursor ?? '', limit: 3 }))).toEqual([
      'trn_b2',
    ]);
  });

  it('puts the note into the turn and leaves what is still running without one', async () => {
    const lines = linesOf(['a1', 'a2'], 0);
    writeSession('s.jsonl', lines);
    record('a1', 's.jsonl', lines);
    const { items } = await pageOf({ limit: 10 });
    expect(items.map((i) => [i.key, i.turn?.id ?? null])).toEqual([
      ['s.jsonl~0', 'trn_a1'],
      ['s.jsonl~1', null],
    ]);
    expect(items[0]?.steps.map((s) => s.kind)).toEqual(['input', 'note', 'thinking']);
    expect(items[1]?.steps.map((s) => s.kind)).toEqual(['input', 'thinking']);
  });

  it('shows a turn from its own record when the session file is gone or lacks it', async () => {
    const lines = linesOf(['a1', 'a2', 'a3'], 0);
    for (const turn of ['a1', 'a2', 'a3']) record(turn, 's.jsonl', lines);
    expect(turnsOf(await pageOf({ limit: 10 }))).toEqual(['trn_a1', 'trn_a2', 'trn_a3']);

    // The file starts over behind the second turn.
    writeSession('s.jsonl', [{ ...(lines[4] as Line), parentId: null }, lines[5] as Line]);
    const { items } = await pageOf({ limit: 10 });
    expect(items.map((i) => i.turn?.id)).toEqual(['trn_a1', 'trn_a2', 'trn_a3']);
    expect(items.every((i) => i.steps.length === 3)).toBe(true);
  });

  it('shows a model switch where a session starts with another one than the last', async () => {
    const withModel = (session: string, turn: string, minute: number, modelId: string) => {
      const lines = linesOf([turn], minute);
      const change: Line = {
        id: `${turn}m`,
        parentId: null,
        timestamp: lines[0]?.timestamp ?? '',
        type: 'model_change',
      };
      const [first, ...rest] = lines as [Line, ...Line[]];
      writeSession(session, [
        { ...change, modelId } as Line,
        { ...first, parentId: change.id },
        ...rest,
      ]);
      record(turn, session, lines);
    };
    withModel('a.jsonl', 'a1', 0, 'm1');
    withModel('b.jsonl', 'b1', 10, 'm1');
    withModel('c.jsonl', 'c1', 20, 'm2');
    const { items } = await pageOf({ limit: 10 });
    expect(items.map((i) => [i.key, i.sessionStart, i.steps.map((s) => s.kind)])).toEqual([
      ['a.jsonl~0', true, ['input', 'note', 'thinking']],
      ['b.jsonl~0', true, ['input', 'note', 'thinking']],
      ['c.jsonl~0', true, ['model']],
      ['c.jsonl~1', false, ['input', 'note', 'thinking']],
    ]);
    expect(items[2]?.steps[0]).toMatchObject({ from: { id: 'm1' }, to: { id: 'm2' } });
  });

  it('knows neither an unknown entity nor a cursor that names nothing', async () => {
    seedSessions();
    expect(await reader.page('ent_none', { limit: 2 })).toBeUndefined();
    expect(await reader.page(ENTITY, { before: 'none.jsonl~0', limit: 2 })).toBeUndefined();
    expect(
      await reader.page(ENTITY, { after: '2026-12-22T01_a.jsonl~9', limit: 2 }),
    ).toBeUndefined();
  });

  it('is empty for a chat without sessions', async () => {
    expect(await pageOf({ limit: 5 })).toEqual({
      entityId: ENTITY,
      items: [],
      approval: null,
      judgments: {},
      media: {},
      ownerMessages: [],
      olderCursor: null,
      newerCursor: null,
    });
  });
});

describe('TranscriptReader.pageAround', () => {
  it('shows a turn between its neighbours, across sessions', async () => {
    seedSessions();
    const page = await reader.pageAround('trn_a3', 2);
    expect(turnsOf(page)).toEqual(['trn_a2', 'trn_a3', 'trn_b1']);
    expect(page?.olderCursor).toBe(page?.items[0]?.key);
    expect(page?.newerCursor).toBe(page?.items[2]?.key);
    expect(await reader.pageAround('trn_none', 2)).toBeUndefined();
  });
});

function insert(id: string, fields: Partial<NewMessage>, media: NewMessageMedia[] = []): void {
  new MessageRepository(handle).insertMessage(
    {
      id,
      ...view,
      platformMsgId: id,
      direction: 'out',
      createdAt: NOW,
      ...fields,
    },
    media,
  );
}

describe('TranscriptReader.turnShowing', () => {
  const batch = (...ids: string[]) => ({
    role: 'user',
    content: `<chat>${ids.map((id) => `<msg id="${id}" from="小明" uid="u1">好</msg>`).join('\n')}</chat>`,
  });

  it('names the turn that got the message, at its start or while it ran', async () => {
    const lines = linesOf(['a1', 'a2', 'a3'], 0);
    const [first, , second, answer, third] = lines as [Line, Line, Line, Line, Line];
    first.message = batch('m1', 'm3');
    // m5 came in while a2 ran, in the place of its answer here.
    second.message = batch('m4');
    answer.message = batch('m5');
    // A new session shows earlier messages again.
    third.message = batch('m4', 'm5', 'm6');
    writeSession('s.jsonl', lines);
    record('a1', 's.jsonl', lines, { deliveredFromSeq: 1, deliveredToSeq: 3 });
    record('a2', 's.jsonl', lines, {
      deliveredFromSeq: 4,
      deliveredToSeq: 4,
      steeredJson: JSON.stringify([{ steerId: 's', toSeq: 5, triggerSeqs: [], turnNote: '附注' }]),
    });
    record('a3', 's.jsonl', lines, { deliveredFromSeq: 4, deliveredToSeq: 6 });

    const turns = [1, 2, 3, 4, 5, 6, 7].map((seq) => reader.turnShowing(ENTITY, seq));
    expect(await Promise.all(turns)).toEqual([
      'trn_a1',
      // Left out of the batch, as one of too many.
      null,
      'trn_a1',
      'trn_a2',
      'trn_a2',
      'trn_a3',
      null,
    ]);
    expect(await reader.turnShowing('ent_none', 1)).toBeNull();
  });

  it('names the turn that sent it', async () => {
    const lines = linesOf(['a1'], 0);
    const answer = lines[1] as Line;
    answer.message = {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'c', name: 'send_message', arguments: {} }],
      stopReason: 'toolUse',
    };
    const result: Line = {
      ...answer,
      id: 'a1s',
      parentId: answer.id,
      message: {
        role: 'toolResult',
        toolCallId: 'c',
        content: [],
        details: { sentMessageIds: ['msg_1'] },
        isError: false,
      },
    };
    writeSession('s.jsonl', [...lines, result]);
    record('a1', 's.jsonl', lines, { toEntryId: 'a1s' });
    insert('msg_1', { rawContent: '好', normalizedContent: '好', turnId: 'trn_a1' });
    expect(await reader.turnShowing(ENTITY, 1)).toBe('trn_a1');
  });
});

describe('messages and media', () => {
  it('shows the sent messages of a call and the media a text names', async () => {
    insert('msg_1', { rawContent: '第一条', normalizedContent: '第一条', refMessageId: 'msg_2' });
    insert('msg_2', { rawContent: '第二条\n还有', normalizedContent: '第二条\n还有' });
    const contentId = `0a1b2c3d${'e'.repeat(56)}`;
    handle.db
      .insert(mediaItems)
      .values({
        contentId,
        hashType: 'sha256',
        mediaKind: 'image',
        mimeType: 'image/png',
        lastSeenAt: NOW,
        createdAt: NOW,
      })
      .run();
    const [batch, answer] = linesOf(['a1'], 0) as [Line, Line];
    batch.message = { role: 'user', content: '<chat>[图片 #0a1b2c3d：猫] [图片 #ffffffff]</chat>' };
    answer.message = {
      role: 'assistant',
      content: [
        // The number that msg_2 had then; it has another one since the chat was merged.
        { type: 'toolCall', id: 'c', name: 'send_message', arguments: { reply_to: 'm74' } },
      ],
      stopReason: 'toolUse',
    };
    const result: Line = {
      ...answer,
      id: 'r',
      parentId: answer.id,
      message: {
        role: 'toolResult',
        toolCallId: 'c',
        content: [],
        details: { sentMessageIds: ['msg_2', 'msg_gone', 'msg_1'] },
        isError: false,
      },
    };
    writeSession('s.jsonl', [batch, answer, result]);

    const page = await pageOf({ limit: 5 });
    expect(page.media).toEqual({
      '0a1b2c3d': { contentId, kind: 'image', available: false },
    });
    expect(page.items[0]?.steps.slice(1)).toMatchObject([
      { kind: 'tool' },
      {
        kind: 'chat',
        message: { seq: 2, text: '第二条\n还有', quote: null, recalled: false },
      },
      { kind: 'chat', message: { seq: 1, text: '第一条', quote: { messageId: 'm74' } } },
    ]);

    const [chat] = await reader.conversations();
    expect(chat).toMatchObject({ entityId: ENTITY, running: false, preview: '第二条 还有' });
  });
});

describe('what is no text', () => {
  const add = (contentId: string, mediaKind: string, more: object = {}) =>
    handle.db
      .insert(mediaItems)
      .values({
        contentId,
        hashType: 'sha256',
        mediaKind,
        mimeType: 'image/png',
        filePath: `${contentId}.bin`,
        lastSeenAt: NOW,
        createdAt: NOW,
        ...more,
      })
      .run();
  const picture = `0a1b2c3d${'e'.repeat(56)}`;
  const described = { autoDescription: '一只猫', autoKind: 'photo', describeStatus: 'ok' };

  it('is told by what it shows in her messages, not by the name of its file', async () => {
    add(picture, 'image', described);
    const attachment = { kind: 'image', contentId: picture, available: true, url: null };
    insert('msg_1', { rawContent: '', normalizedContent: '' }, [
      { ordinal: 0, kind: 'image', contentId: picture, status: 'ok', label: 'a.png', updatedAt: 1 },
    ]);
    const lines = linesOf(['a1'], 0);
    const [batch, answer] = lines as [Line, Line];
    answer.message = {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'c', name: 'send_message', arguments: { file: 'a.png' } }],
      stopReason: 'toolUse',
    };
    const result = {
      role: 'toolResult',
      toolCallId: 'c',
      content: [],
      details: { sentMessageIds: ['msg_1'] },
      isError: false,
    };
    writeSession('s.jsonl', [
      batch,
      answer,
      { ...answer, id: 'r', parentId: answer.id, message: result },
    ]);
    expect((await pageOf({ limit: 1 })).items[0]?.steps.at(-1)).toMatchObject({
      kind: 'chat',
      message: { attachments: [{ ...attachment, text: '一只猫' }] },
    });

    pendingSend = {
      id: 'apv_1',
      at: NOW,
      draft: {
        text: '',
        quotes: null,
        attachment: { kind: 'image', contentId: picture, text: 'a.png', url: null },
      },
    };
    expect((await pageOf({ limit: 1 })).approval?.attachments).toEqual([
      { ...attachment, text: '一只猫' },
    ]);
  });

  it('is shown as it was when the owner sent it along', async () => {
    const other = 'b'.repeat(64);
    const paper = 'c'.repeat(64);
    add(picture, 'image', described);
    add(other, 'image');
    add(paper, 'file', { filePath: null });
    const sent = (path: string, minute: number, contentId: string | null) => ({
      entityId: ENTITY,
      path,
      sentAt: NOW + minute * 60_000,
      contentId,
    });
    handle.db
      .insert(ownerFiles)
      .values([
        sent('/shared/a.png', 1, picture),
        // Another file by then, which came with a later message.
        sent('/shared/a.png', 9, other),
        sent('稿子/b.pdf', 1, paper),
        // Kept for an earlier message, and not for this one.
        sent('大.zip', 0, paper),
        sent('大.zip', 1, null),
      ])
      .run();
    const files = '附件，路径如下：\n/shared/a.png\n稿子/b.pdf\n没留.txt\n大.zip';
    const lines = linesOf(['a1'], 2);
    (lines[0] as Line).message = { role: 'user', content: `<context />\n\n看看\n\n${files}` };
    writeSession('s.jsonl', lines);
    const kept = {
      '/shared/a.png': {
        kind: 'image',
        contentId: picture,
        available: true,
        text: '一只猫',
        url: null,
      },
      '稿子/b.pdf': {
        kind: 'file',
        contentId: paper,
        available: false,
        text: 'b.pdf',
        url: null,
      },
    };
    const message = { id: 'own_1', text: files, status: 'queued' as const, error: null };
    ownerMessages = [{ ...message, at: NOW + 10 * 60_000 }];
    const page = await pageOf({ limit: 1 });
    const [input] = page.items[0]?.steps ?? [];
    expect(input?.kind === 'input' && input.files).toEqual(kept);
    expect(page.ownerMessages[0]?.files).toMatchObject({
      '/shared/a.png': { contentId: other, text: null },
      '稿子/b.pdf': kept['稿子/b.pdf'],
    });
    // Before it was kept, or without files, there is nothing to say.
    ownerMessages = [{ ...message, at: NOW - 1 }];
    expect((await pageOf({ limit: 1 })).ownerMessages).toEqual(ownerMessages);
  });
});

describe('TranscriptReader.conversations', () => {
  it('shows what the owner wrote until the session holds it, on the newest page only', async () => {
    const lines = linesOf(['a1', 'a2'], 1);
    const last = lines[2] as Line;
    last.message = {
      role: 'user',
      content: '<context now="2026-12-22 10:01" />\n\n在 <吗>',
    };
    writeSession('s.jsonl', lines);
    record('a1', 's.jsonl', lines);
    const own = (id: string, status: OwnerMessage['status'], at = NOW): OwnerMessage => ({
      id,
      text: '在 <吗>',
      at,
      status,
      error: null,
    });
    ownerMessages = [own('own_1', 'running'), own('own_2', 'queued'), own('own_3', 'failed')];
    const newest = await pageOf({ limit: 1 });
    expect(newest.ownerMessages.map((m) => m.id)).toEqual(['own_2', 'own_3']);
    expect((await pageOf({ before: newest.olderCursor ?? '', limit: 1 })).ownerMessages).toEqual(
      [],
    );

    // The same words from an earlier turn do not stand for a new message.
    ownerMessages = [own('own_4', 'running', NOW + 10 * 60_000)];
    expect((await pageOf({ limit: 1 })).ownerMessages.map((m) => m.id)).toEqual(['own_4']);
    expect((await reader.conversations())[0]).toMatchObject({ waiting: true });
    ownerMessages = [own('own_4', 'failed')];
    expect((await reader.conversations())[0]).toMatchObject({ waiting: false });
  });

  it('shows a message that waits for the owner as the chat would show it', async () => {
    seedSessions();
    expect(await pageOf({ limit: 1 })).toMatchObject({ approval: null });
    const { userId } = new IdentityRepository(handle).resolveOrCreateUser({
      accountId: view.accountId,
      platformUserId: 'open_1',
      platformUsername: '小红',
      now: NOW,
    });
    new IdentityRepository(handle).ensureMemberProfile({ groupId: view.groupId, userId, now: NOW });
    const quoted = new MessageRepository(handle).insertMessage(
      {
        id: 'msg_1',
        ...view,
        userId,
        platformMsgId: 'P1',
        direction: 'in',
        normalizedContent: '晚饭吃什么',
        inferredToJson: '["self"]',
        createdAt: NOW,
      },
      [],
    );
    pendingSend = {
      id: 'apv_1',
      at: NOW,
      draft: {
        text: '吃面',
        quotes: 'msg_1',
        attachment: { kind: 'sticker', contentId: 'c1', text: '开心', url: null },
      },
    };
    const approval = {
      id: 'apv_1',
      text: '吃面',
      quote: { messageId: `m${quoted.seq}`, authorName: '小红', text: '晚饭吃什么' },
      attachments: [{ kind: 'sticker', contentId: 'c1', available: true, text: '开心', url: null }],
    };
    const newest = await pageOf({ limit: 1 });
    expect(newest.approval).toEqual(approval);
    // It stands at the end of the chat.
    expect((await pageOf({ before: newest.olderCursor ?? '', limit: 1 })).approval).toBeNull();
    const [asking] = await reader.conversations();
    expect(asking?.approving).toBe(true);
    pendingSend = null;
    const [answered] = await reader.conversations();
    expect(answered?.approving).toBe(false);
    expect(answered?.revision).not.toBe(asking?.revision);
  });

  it('changes the revision when the session grows, a turn ends or one starts', async () => {
    const lines = linesOf(['a1'], 0);
    writeSession('s.jsonl', lines.slice(0, 1));
    handle.db
      .update(entities)
      .set({ activePiSessionPath: `/data/sessions/${ENTITY}/s.jsonl` })
      .where(eq(entities.id, ENTITY))
      .run();
    const read = async () => {
      const [chat] = await reader.conversations();
      if (!chat) throw new Error('no chat');
      return chat;
    };
    const seen = [await read()];
    writeSession('s.jsonl', lines);
    seen.push(await read());
    record('a1', 's.jsonl', lines);
    seen.push(await read());
    running = true;
    seen.push(await read());

    expect(new Set(seen.map((c) => c.revision)).size).toBe(4);
    expect(seen.map((c) => c.lastTurnAt === null)).toEqual([true, true, false, false]);
    expect(seen.map((c) => c.running)).toEqual([false, false, false, true]);
    expect((await read()).revision).toBe(seen[3]?.revision);
  });
});

describe('LiveTranscript', () => {
  const FILE = '2026-12-22T02_b.jsonl';
  /** The turn's note, once the batch is in the session. */
  const notes = { turnNote: '<turn_note>附注 b2</turn_note>', steers: [] };
  let clock: VirtualClock;
  let messages: MessageRepository;
  let userId: string;

  beforeEach(() => {
    clock = new VirtualClock(NOW);
    const identity = new IdentityRepository(handle);
    ({ userId } = identity.resolveOrCreateUser({
      accountId: view.accountId,
      platformUserId: 'open_1',
      platformUsername: '小红',
      now: NOW,
    }));
    identity.ensureMemberProfile({ groupId: view.groupId, userId, now: NOW });
    messages = new MessageRepository(handle);
  });

  function open(): LiveTranscript {
    return new LiveTranscript(
      {
        handle,
        reader,
        viewBuilder,
        isRunning: () => running,
        live: () => live,
        gateway: () => ({ phase, retrying }),
        pendingSend: () => pendingSend,
        settings: new AppSettingsService(handle, clock),
        clock,
      },
      ENTITY,
    );
  }

  /** The session as pi holds it, up to `count` entries. */
  function load(count: number, writing: string | null = null): void {
    live = {
      session: {
        id: FILE,
        entries: linesOf(['b1', 'b2'], 10).slice(0, count) as SessionEntry[],
        writing:
          writing === null
            ? null
            : ({
                role: 'assistant',
                content: [{ type: 'thinking', thinking: writing }],
                timestamp: NOW,
              } as unknown as AssistantMessage),
        notes: count === 3 ? notes : null,
      },
      receivedToSeq: null,
    };
  }

  function receive(text: string): number {
    return messages.insertMessage(
      {
        ...view,
        id: `msg_${text}`,
        platformMsgId: `p_${text}`,
        userId,
        direction: 'in',
        rawContent: text,
        normalizedContent: text,
        createdAt: clock.now(),
      },
      [],
    ).seq;
  }

  const setCursor = (seq: number) =>
    handle.db.update(entities).set({ lastDeliveredSeq: seq }).where(eq(entities.id, ENTITY)).run();

  it('sends everything first, then only what changed', async () => {
    seedSessions();
    load(2);
    const chat = open();
    const first = await chat.next();
    expect(first).toMatchObject({ running: false, writing: [], queued: null, ownerMessages: [] });
    expect(first?.items?.map((i) => i.turn?.id)).toEqual(['trn_a3', 'trn_b1', 'trn_b2']);
    expect(await chat.next()).toEqual({});
    running = true;
    expect(await chat.next()).toEqual({ running: true });
  });

  it('shows the answer as it is written, and the same steps once it is stored', async () => {
    const lines = linesOf(['b1', 'b2'], 10);
    record('b1', FILE, lines);
    running = true;
    load(3);
    const chat = open();
    // pi has not written the file yet.
    const items = (await chat.next())?.items ?? [];
    expect(turnsOf({ items } as unknown as TranscriptPage)).toEqual(['trn_b1', null]);
    expect(items.at(-1)?.steps.map((s) => s.kind)).toEqual(['input', 'note']);

    load(3, '想');
    const started = await chat.next();
    expect(Object.keys(started ?? {})).toEqual(['writing']);
    load(3, '想 b2');
    const grown = await chat.next();
    expect(grown?.writing).toMatchObject([{ kind: 'thinking', text: '想 b2' }]);

    load(4);
    const stored = await chat.next();
    expect(stored?.writing).toEqual([]);
    expect(stored?.items).toHaveLength(1);
    expect(stored?.items?.[0]?.steps.at(-1)?.id).toBe(grown?.writing?.[0]?.id);
  });

  it('shows the messages the model has not got yet', async () => {
    setCursor(receive('旧的'));
    const chat = open();
    expect((await chat.next())?.queued).toBeNull();
    const seq = receive('新的');
    const waiting = await chat.next();
    expect(waiting?.queued).toContain('新的');
    expect(waiting?.queued).not.toContain('旧的');

    // The cursor moves before the turn starts; the model still has nothing.
    setCursor(seq);
    live = { session: null, receivedToSeq: seq - 1 };
    expect(await chat.next()).toEqual({});
    live = { session: null, receivedToSeq: seq };
    expect(await chat.next()).toEqual({ queued: null });

    receive('更新的');
    handle.db.update(entities).set({ enabled: false }).where(eq(entities.id, ENTITY)).run();
    expect(await chat.next()).toEqual({});
  });

  it('tells what the queue waits for, and why she left a message once that is known', async () => {
    setCursor(receive('旧的'));
    const chat = open();
    expect(await chat.next()).toMatchObject({ waitingFor: null, judgments: {} });
    phase = 'waiting';
    // Nothing is queued.
    expect(await chat.next()).toEqual({});
    const seq = receive('新的');
    expect(await chat.next()).toMatchObject({ waitingFor: 'pause' });
    retrying = true;
    expect(await chat.next()).toEqual({ waitingFor: 'turn' });
    retrying = false;
    phase = 'chime';
    expect(await chat.next()).toEqual({ waitingFor: 'quiet' });
    phase = 'running';
    expect(await chat.next()).toEqual({ waitingFor: 'turn' });

    handle.db
      .insert(judgmentPoints)
      .values({
        id: 'jpt_1',
        entityId: ENTITY,
        messageId: 'msg_新的',
        route: 'fallback',
        decision: 'silent',
        createdAt: NOW,
        updatedAt: NOW,
      })
      .run();
    await clock.advanceBy(1000);
    showReasons = false;
    expect((await open().next())?.judgments).toEqual({});
    showReasons = true;
    expect(await chat.next()).toEqual({
      judgments: { [`m${seq}`]: { messageId: 'msg_新的', reason: 'failed', logId: null } },
    });
    // The turn has it now, but no item shows it yet.
    live = { session: null, receivedToSeq: seq };
    expect(await chat.next()).toEqual({ queued: null, waitingFor: null, judgments: {} });
  });

  it('tells of a message that waits for the owner, and when it no longer does', async () => {
    const chat = open();
    expect(await chat.next()).toMatchObject({ approval: null });
    pendingSend = { id: 'apv_1', at: NOW, draft: { text: '早', quotes: null, attachment: null } };
    expect(await chat.next()).toEqual({
      approval: { id: 'apv_1', text: '早', quote: null, attachments: [] },
    });
    expect(await chat.next()).toEqual({});
    pendingSend = null;
    expect(await chat.next()).toEqual({ approval: null });
  });

  it('ends once the entity is gone', async () => {
    const chat = open();
    handle.db.delete(entities).where(eq(entities.id, ENTITY)).run();
    expect(await chat.next()).toBeUndefined();
  });
});
