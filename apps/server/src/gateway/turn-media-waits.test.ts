import { eq } from 'drizzle-orm';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { InboundAttachment } from '../adapters/platform.js';
import { IdentityRepository } from '../db/identity.js';
import { newId } from '../db/ids.js';
import { accounts, mediaItems, mediaPendingUpdates, messageMedia } from '../db/schema.js';
import { MediaItemRepository } from '../media/repository.js';
import {
  advance,
  at,
  B,
  chat,
  decisionRequests,
  deferred,
  dmEntity,
  env,
  FakeRunner,
  flush,
  msgIds,
  newGateway,
  newJudgment,
  newTurnMedia,
  restart,
  rule,
  SEC,
  setup,
} from '../test-harness/gateway-harness.js';
import { INSPECT_MEDIA_TOOL } from '../tools/inspect-media.js';
import { MEDIA_PENDING_NOTE, TURN_NOTES } from './turn-input.js';

describe('Gateway media descriptions', () => {
  const CONTENT = 'abcdef0123456789abcdef0123456789';
  const IMAGE = { kind: 'image' as const, downloadUrl: 'https://example.test/a.png' };

  /** What the download commits: the stored item, undescribed, and the row pointing at it. */
  function stored(messageId: string, contentId = CONTENT): void {
    new MediaItemRepository(env.handle).upsertMediaItem({
      contentId,
      hashType: 'md5',
      mediaKind: 'image',
      mimeType: 'image/png',
      relativePath: `objects/${contentId.slice(0, 2)}/${contentId}.png`,
      byteSize: 10,
      now: env.clock.now(),
    });
    env.handle.db
      .update(messageMedia)
      .set({ status: 'ok', contentId })
      .where(eq(messageMedia.messageId, messageId))
      .run();
  }

  function describeItem(text: string): void {
    env.handle.db
      .update(mediaItems)
      .set({
        autoKind: 'photo',
        autoDescription: text,
        autoOcrText: '',
        describeStatus: 'ok',
        describedAt: env.clock.now(),
      })
      .where(eq(mediaItems.contentId, CONTENT))
      .run();
  }

  function pendingUpdates() {
    return env.handle.db
      .select()
      .from(mediaPendingUpdates)
      .all()
      .map((r) => ({ messageId: r.messageId, demand: r.demand, turnId: r.turnId }));
  }

  const update = (seq: number, text: string) =>
    `<media_update>\n<media msg="m${seq}">[图片 #abcdef01 照片：${text}]</media>\n</media_update>`;
  const noted = (reason: keyof typeof TURN_NOTES) =>
    `<turn_note>${TURN_NOTES[reason]}\n${MEDIA_PENDING_NOTE}</turn_note>`;

  it('waits for the descriptions of the chat rows and shows one that arrives in time', async () => {
    setup();
    env.describer.hold = deferred<void>();
    const before = env.gateway.ingest(chat('先说一句'));
    const res = env.gateway.ingest(at('看图', { attachments: [IMAGE] }));
    stored(res.messageId);
    await advance(2 * SEC);
    expect(env.media.waits).toEqual([{ ids: [before.messageId, res.messageId], timeoutMs: 5000 }]);
    expect(env.describer.waits).toEqual([
      { demand: 'reply', ids: [res.messageId], timeoutMs: 20 * SEC },
    ]);
    await advance(10 * SEC);
    expect(env.runner.calls).toHaveLength(0);

    describeItem('一只猫');
    env.describer.hold.resolve();
    await flush();
    expect(env.runner.calls).toHaveLength(1);
    expect(env.runner.calls[0]?.userMessage).toContain('看图 [图片 #abcdef01 照片：一只猫]');
    expect(pendingUpdates()).toEqual([]);
  });

  it('shows a picture undescribed after the wait bare, and the next turn opens with its description', async () => {
    setup();
    env.runner.toolNames = new Set([INSPECT_MEDIA_TOOL]);
    env.describer.hold = deferred<void>();
    const first = env.gateway.ingest(at('看图', { attachments: [IMAGE] }));
    stored(first.messageId);
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(0);
    await advance(20 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    const opening = env.runner.calls[0];
    expect(opening?.userMessage).toContain('看图 [图片 #abcdef01]</msg>');
    expect(opening?.userMessage).not.toContain('<media_update>');
    expect(opening?.turnNote).toBe(noted('at'));
    expect(pendingUpdates()).toEqual([
      { messageId: first.messageId, demand: 'reply', turnId: null },
    ]);

    describeItem('一只猫');
    env.describer.hold = null;
    env.gateway.ingest(at('然后呢'));
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    const next = env.runner.calls[1];
    expect(next?.userMessage.startsWith(`${update(first.seq, '一只猫')}\n<chat now=`)).toBe(true);
    expect(next?.turnNote).toBe(`<turn_note>${TURN_NOTES.at}</turn_note>`);
    expect(pendingUpdates()).toEqual([]);
  });

  it('leaves the undescribed line out without inspect_media', async () => {
    setup();
    const first = env.gateway.ingest(at('看图', { attachments: [IMAGE] }));
    stored(first.messageId);
    await advance(2 * SEC);
    expect(env.runner.calls[0]?.userMessage).toContain('看图 [图片 #abcdef01]</msg>');
    expect(env.runner.calls[0]?.turnNote).toBe(`<turn_note>${TURN_NOTES.at}</turn_note>`);
    expect(pendingUpdates()).toEqual([
      { messageId: first.messageId, demand: 'reply', turnId: null },
    ]);
  });

  it('offers the update again after a turn that did not start', async () => {
    setup();
    const first = env.gateway.ingest(at('看图', { attachments: [IMAGE] }));
    stored(first.messageId);
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    describeItem('一只猫');

    const during: Array<ReturnType<typeof pendingUpdates>> = [];
    env.runner.onRun = () => {
      during.push(pendingUpdates());
    };
    env.runner.outcomes = ['not_started'];
    env.gateway.ingest(at('然后呢'));
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    expect(env.runner.calls[1]?.userMessage.startsWith(update(first.seq, '一只猫'))).toBe(true);
    expect(during[0]).toEqual([
      { messageId: first.messageId, demand: 'reply', turnId: env.runner.calls[1]?.turnId },
    ]);
    expect(pendingUpdates()).toEqual([
      { messageId: first.messageId, demand: 'reply', turnId: null },
    ]);

    await advance(env.settings.get().gateway.notStartedRetrySec * SEC);
    expect(env.runner.calls).toHaveLength(3);
    expect(env.runner.calls[2]?.userMessage.startsWith(update(first.seq, '一只猫'))).toBe(true);
    expect(pendingUpdates()).toEqual([]);
  });

  it('counts a turn whose runner threw as started, so its update is not offered again', async () => {
    setup();
    const first = env.gateway.ingest(at('看图', { attachments: [IMAGE] }));
    stored(first.messageId);
    await advance(2 * SEC);
    describeItem('一只猫');

    env.runner.throwNext = true;
    env.gateway.ingest(at('然后呢'));
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    expect(env.runner.calls[1]?.userMessage.startsWith(update(first.seq, '一只猫'))).toBe(true);
    expect(pendingUpdates()).toEqual([]);

    env.gateway.ingest(at('还在吗'));
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(3);
    expect(env.runner.calls[2]?.userMessage).not.toContain('<media_update>');
  });

  it('drops the late descriptions waiting for a session the owner reset', async () => {
    setup();
    const first = env.gateway.ingest(at('看图', { attachments: [IMAGE] }));
    stored(first.messageId);
    await advance(2 * SEC);
    expect(pendingUpdates()).toEqual([
      { messageId: first.messageId, demand: 'reply', turnId: null },
    ]);

    await env.gateway.resetEntity(env.entityId);
    expect(pendingUpdates()).toEqual([]);

    describeItem('一只猫');
    env.gateway.ingest(at('然后呢'));
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    expect(env.runner.calls[1]?.userMessage).not.toContain('<media_update>');
  });

  it('drops the late descriptions of messages a restarted session never received', async () => {
    setup({ gateway: { initialContextMessages: 1 } });
    const first = env.gateway.ingest(at('看图', { attachments: [IMAGE] }));
    stored(first.messageId);
    await advance(2 * SEC);
    describeItem('一只猫');

    env.runner.restarted = true;
    env.gateway.ingest(at('然后呢'));
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    expect(msgIds(env.runner.calls[1])).toEqual([`m${first.seq + 1}`]);
    expect(env.runner.calls[1]?.userMessage).not.toContain('<media_update>');
    expect(pendingUpdates()).toEqual([]);
  });

  it('ends the reply wait at once when a reset or a stop halts the turn', async () => {
    setup();
    env.describer.hold = deferred<void>();
    const first = env.gateway.ingest(at('看图', { attachments: [IMAGE] }));
    stored(first.messageId);
    await advance(2 * SEC);
    expect(env.describer.waits).toHaveLength(1);

    let reset = false;
    const resetting = env.gateway.resetEntity(env.entityId).then(() => {
      reset = true;
    });
    await flush();
    expect(reset).toBe(true);
    await resetting;

    env.gateway.ingest(at('还在吗'));
    await advance(2 * SEC);
    expect(env.describer.waits).toHaveLength(2);
    let stopped = false;
    const stopping = env.gateway.stop().then(() => {
      stopped = true;
    });
    await flush();
    expect(stopped).toBe(true);
    await stopping;
    expect(env.runner.calls).toHaveLength(0);
  });

  it('ends the judgment wait for descriptions at once when a reset or a stop halts the entity', async () => {
    setup({ decision: {} });
    const decision = env.decision;
    if (!decision) throw new Error('setup gave no decision client');
    env.judgment = newJudgment(env, decision, { descriptions: env.describer.waiter('judgment') });
    restart();
    env.describer.hold = deferred<void>();
    const mergeWindow = env.settings.get().gateway.judgmentMergeWindowMs;
    const first = env.gateway.ingest(chat('看图', { attachments: [IMAGE] }));
    stored(first.messageId);
    await advance(mergeWindow);
    expect(env.describer.waits).toEqual([
      { demand: 'judgment', ids: [first.messageId], timeoutMs: 10 * SEC },
    ]);

    let reset = false;
    const resetting = env.gateway.resetEntity(env.entityId).then(() => {
      reset = true;
    });
    await flush();
    expect(reset).toBe(true);
    await resetting;

    env.gateway.ingest(chat('再看看'));
    await advance(mergeWindow);
    expect(env.describer.waits).toHaveLength(2);
    let stopped = false;
    const stopping = env.gateway.stop().then(() => {
      stopped = true;
    });
    await flush();
    expect(stopped).toBe(true);
    await stopping;
    expect(decisionRequests()).toEqual([]);
  });

  it('drops the late descriptions waiting for sessions a group merge replaced', async () => {
    setup();
    const first = env.gateway.ingest(at('看图', { attachments: [IMAGE] }));
    stored(first.messageId);
    await advance(2 * SEC);
    expect(pendingUpdates()).toEqual([
      { messageId: first.messageId, demand: 'reply', turnId: null },
    ]);

    // A group another bot account sees, with no entity of its own.
    const otherAccount = newId('acc');
    env.handle.db
      .insert(accounts)
      .values({
        id: otherAccount,
        platform: 'mock',
        name: 'bot2',
        credentialsEnc: 'x',
        createdAt: env.clock.now(),
        updatedAt: env.clock.now(),
      })
      .run();
    const identity = new IdentityRepository(env.handle);
    const source = identity.resolveOrCreateGroup({
      accountId: otherAccount,
      platformGroupId: 'GROUP_B',
      platformGroupName: '另一个群',
      now: env.clock.now(),
    }).groupId;
    await env.gateway.quiesce([env.entityId], () =>
      identity.mergeGroups(source, env.groupId, env.clock.now()),
    );
    expect(pendingUpdates()).toEqual([]);

    describeItem('一只猫');
    env.gateway.ingest(at('然后呢'));
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    expect(env.runner.calls[1]?.userMessage).not.toContain('<media_update>');
  });

  it('drops the record of a batch that did not start once its row falls out of the window', async () => {
    setup({ gateway: { maxDeliveredMessages: 2 } });
    env.gateway.ingest(at('一'));
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(1);

    env.runner.outcomes = ['not_started'];
    const shown = env.gateway.ingest(chat('看这张', { attachments: [IMAGE] }));
    stored(shown.messageId);
    env.gateway.ingest(at('看到了吗'));
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    expect(env.runner.calls[1]?.userMessage).toContain('看这张 [图片 #abcdef01]</msg>');
    expect(pendingUpdates()).toEqual([
      { messageId: shown.messageId, demand: 'background', turnId: null },
    ]);

    // Two newer rows push it out of the retry's window, so the session never gets it.
    describeItem('一只猫');
    env.gateway.ingest(chat('三'));
    env.gateway.ingest(chat('四'));
    await advance(env.settings.get().gateway.notStartedRetrySec * SEC);
    expect(env.runner.calls).toHaveLength(3);
    const retry = env.runner.calls[2];
    expect(msgIds(retry)).toEqual([`m${shown.seq + 1}`, `m${shown.seq + 2}`, `m${shown.seq + 3}`]);
    expect(retry?.userMessage).not.toContain('<media_update>');
    expect(pendingUpdates()).toEqual([]);
  });

  it('drops the record of a row a steer showed again with its description', async () => {
    setup({
      decision: { latencyMs: 25 * SEC, rules: [rule('to.self.m2', 0.95), rule(/^done\./, 0.9)] },
      gateway: { judgmentMergeWindowMs: 500 },
    });
    env.runner.prepareGate = deferred<void>();
    env.gateway.ingest(at('一'));
    await advance(20 * SEC);
    expect(env.runner.prepared).toHaveLength(1);
    // The first turn shows it while its verdict is still pending.
    const shown = env.gateway.ingest(chat('看这张', { ...B, attachments: [IMAGE] }));
    stored(shown.messageId);
    await advance(500);
    env.runner.holdTurns = true;
    env.runner.steerDispositions = ['queued'];
    env.runner.prepareGate.resolve();
    env.runner.prepareGate = null;
    await flush();
    expect(env.runner.calls).toHaveLength(1);
    expect(env.runner.calls[0]?.userMessage).toContain('看这张 [图片 #abcdef01]</msg>');
    expect(pendingUpdates()).toEqual([
      { messageId: shown.messageId, demand: 'reply', turnId: null },
    ]);

    // Its verdict lands during the turn, which gets the row again, described.
    describeItem('一只猫');
    await advance(35 * SEC);
    expect(env.runner.steers).toHaveLength(1);
    expect(env.runner.steers[0]?.input.userMessage).toContain(
      '看这张 [图片 #abcdef01 照片：一只猫]</msg>',
    );
    expect(pendingUpdates()).toEqual([]);

    env.runner.holdTurns = false;
    env.runner.release(env.entityId);
    env.gateway.ingest(at('然后呢'));
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    expect(env.runner.calls[1]?.userMessage).not.toContain('<media_update>');
  });

  it("shows an undelivered steer's picture fresh in the follow-up turn and keeps no record of it", async () => {
    setup();
    const { entityId, dm } = dmEntity();
    env.runner.holdTurns = true;
    env.runner.steerDispositions = ['undelivered'];
    env.gateway.ingest(dm('一'));
    await advance(0);
    const image = env.gateway.ingest({ ...dm('看图'), attachments: [IMAGE] });
    stored(image.messageId);
    await flush();
    expect(env.runner.steers).toHaveLength(1);
    expect(pendingUpdates()).toEqual([
      { messageId: image.messageId, demand: 'background', turnId: null },
    ]);

    describeItem('一只猫');
    env.runner.holdTurns = false;
    env.runner.release(entityId);
    await flush();
    await advance(0);
    expect(env.runner.calls).toHaveLength(2);
    const followUp = env.runner.calls[1];
    expect(followUp?.userMessage).not.toContain('<media_update>');
    expect(followUp?.userMessage).toContain('看图 [图片 #abcdef01 照片：一只猫]</msg>');
    expect(pendingUpdates()).toEqual([]);
  });

  it('keeps the pictures a turn and its steers attach within autoVisionMaxImages', async () => {
    setup();
    const current = env.settings.get();
    env.settings.override({ ...current, media: { ...current.media, autoVisionMaxImages: 2 } });
    const { entityId, dm } = dmEntity();
    const [P1, P2, P3] = ['a1', 'b2', 'c3'].map((h) => h.repeat(16));
    env.runner.autoVision = true;
    env.runner.holdTurns = true;
    env.runner.steerDispositions = ['queued', 'queued'];
    const picture = (text: string, contentId: string | undefined) => {
      if (contentId === undefined) throw new Error('content missing');
      const res = env.gateway.ingest({ ...dm(text), attachments: [IMAGE] });
      stored(res.messageId, contentId);
    };
    picture('一', P1);
    await advance(0);
    expect(env.runner.calls[0]?.visibleMedia.map((v) => v.contentId)).toEqual([P1]);

    // The turn has P1's image already; one more picture fits the turn's limit.
    picture('又是这张', P1);
    picture('二', P2);
    await flush();
    expect(env.runner.steers.map((s) => s.input.visibleMedia.map((v) => v.contentId))).toEqual([
      [P2],
    ]);
    picture('三', P3);
    await flush();
    expect(env.runner.steers[1]?.input.visibleMedia).toEqual([]);

    env.runner.holdTurns = false;
    env.runner.release(entityId);
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(1);
  });

  it('keeps the undescribed line on the steers of a turn that showed an undescribed picture', async () => {
    setup();
    const { entityId, dm } = dmEntity();
    env.runner.toolNames = new Set([INSPECT_MEDIA_TOOL]);
    env.runner.holdTurns = true;
    env.runner.steerDispositions = ['queued'];
    const first = env.gateway.ingest({ ...dm('看图'), attachments: [IMAGE] });
    stored(first.messageId);
    await advance(0);
    expect(env.runner.calls[0]?.turnNote).toBe(noted('dm'));

    env.gateway.ingest(dm('看到了吗'));
    await flush();
    expect(env.runner.steers).toHaveLength(1);
    expect(env.runner.steers[0]?.input.turnNote).toBe(noted('dm'));

    env.runner.holdTurns = false;
    env.runner.release(entityId);
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(1);
  });

  it("notes a steer's own undescribed picture for the rest of the turn and records it", async () => {
    setup();
    const { entityId, dm } = dmEntity();
    env.runner.toolNames = new Set([INSPECT_MEDIA_TOOL]);
    env.runner.holdTurns = true;
    env.runner.steerDispositions = ['queued', 'queued'];
    env.gateway.ingest(dm('一'));
    await advance(0);
    expect(env.runner.calls[0]?.turnNote).toBe(`<turn_note>${TURN_NOTES.dm}</turn_note>`);

    const image = env.gateway.ingest({ ...dm('看图'), attachments: [IMAGE] });
    stored(image.messageId);
    await flush();
    expect(env.runner.steers[0]?.input.userMessage).toContain('看图 [图片 #abcdef01]</msg>');
    expect(env.runner.steers[0]?.input.turnNote).toBe(noted('dm'));
    // A steer has no reply wait, so recovery describes it in the background.
    expect(pendingUpdates()).toEqual([
      { messageId: image.messageId, demand: 'background', turnId: null },
    ]);

    env.gateway.ingest(dm('三'));
    await flush();
    expect(env.runner.steers[1]?.input.turnNote).toBe(noted('dm'));

    env.runner.holdTurns = false;
    env.runner.release(entityId);
    await advance(60 * SEC);
    expect(env.runner.calls).toHaveLength(1);
  });

  it('leaves the line off a steer without inspect_media but still records its picture', async () => {
    setup();
    const { entityId, dm } = dmEntity();
    env.runner.holdTurns = true;
    env.runner.steerDispositions = ['queued'];
    env.gateway.ingest(dm('一'));
    await advance(0);
    const image = env.gateway.ingest({ ...dm('看图'), attachments: [IMAGE] });
    stored(image.messageId);
    await flush();
    expect(env.runner.steers[0]?.input.turnNote).toBe(`<turn_note>${TURN_NOTES.dm}</turn_note>`);
    expect(pendingUpdates()).toEqual([
      { messageId: image.messageId, demand: 'background', turnId: null },
    ]);

    env.runner.holdTurns = false;
    env.runner.release(entityId);
    await advance(60 * SEC);
  });

  it('does not repeat an update a turn had claimed when the process died mid-turn', async () => {
    setup();
    const first = env.gateway.ingest(at('看图', { attachments: [IMAGE] }));
    stored(first.messageId);
    await advance(2 * SEC);
    describeItem('一只猫');
    env.runner.holdTurns = true;
    env.gateway.ingest(at('然后呢'));
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    expect(env.runner.calls[1]?.userMessage).toContain('<media_update>');
    expect(pendingUpdates()).toEqual([
      { messageId: first.messageId, demand: 'reply', turnId: env.runner.calls[1]?.turnId },
    ]);

    // The process dies mid-turn; the next start finds the claimed row.
    const crashed = env.gateway;
    env.runner = new FakeRunner();
    expect(newTurnMedia(env).recover()).toEqual({ claimed: 1, stale: 0 });
    restart().recoverOnStart();
    env.gateway.ingest(at('还在吗'));
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(env.runner.calls[0]?.userMessage).not.toContain('<media_update>');
    expect(pendingUpdates()).toEqual([]);
    await crashed.stop();
  });

  it('logs a failed late-description write under the step that failed, and the turns go on', async () => {
    setup();
    const failures: string[] = [];
    const logger = pino(
      { level: 'error' },
      { write: (line: string) => failures.push((JSON.parse(line) as { msg: string }).msg) },
    );
    const turnMedia = newTurnMedia(env);
    const busy = () => {
      throw new Error('SQLITE_BUSY');
    };
    vi.spyOn(turnMedia, 'claim').mockImplementation(busy);
    vi.spyOn(turnMedia, 'settle').mockImplementation(busy);
    const original = env.gateway;
    env.gateway = newGateway(env, { turnMedia, logger });

    const first = env.gateway.ingest(at('看图', { attachments: [IMAGE] }));
    stored(first.messageId);
    await advance(2 * SEC);
    await advance(20 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(failures).toEqual(['Failed to settle pending media updates']);

    describeItem('一只猫');
    env.gateway.ingest(at('然后呢'));
    await advance(2 * SEC);
    expect(env.runner.calls).toHaveLength(2);
    expect(env.runner.calls[1]?.userMessage).toContain('<media_update>');
    expect(failures).toEqual([
      'Failed to settle pending media updates',
      'Failed to claim pending media updates',
      'Failed to settle pending media updates',
    ]);
    await original.stop();
  });
});

describe('Gateway Bilibili cards', () => {
  const TITLE = '猫猫开会';
  const PREVIEW = 'https://qq.ugcimg.cn/PREVIEW_PATH';
  const CARD: InboundAttachment = {
    kind: 'card',
    label: TITLE,
    card: { app: 'bilibili', title: TITLE, previewUrl: PREVIEW },
  };
  const RESOLVED_LINE = `[B站视频卡片：${TITLE}｜UP主 猫会社｜https://www.bilibili.com/video/BV1FakeCrdB2]`;

  function cardRow(messageId: string) {
    const r = env.handle.db
      .select()
      .from(messageMedia)
      .where(eq(messageMedia.messageId, messageId))
      .get();
    if (!r) throw new Error(`no media row for ${messageId}`);
    return r;
  }

  /** What the resolver commits for the card. */
  function resolve(messageId: string): void {
    env.handle.db
      .update(messageMedia)
      .set({
        cardStatus: 'resolved',
        cardPreviewUrl: null,
        cardResultJson: JSON.stringify({
          status: 'resolved',
          bvid: 'BV1FakeCrdB2',
          title: TITLE,
          uploader: '猫会社',
          url: 'https://www.bilibili.com/video/BV1FakeCrdB2',
          via: 'cover',
          distances: { BV1FakeCrdB2: 2 },
        }),
      })
      .where(eq(messageMedia.messageId, messageId))
      .run();
  }

  it('stores a card pending with its preview and queues it once inserted', async () => {
    setup();
    const sharedEvent = chat('', { attachments: [CARD] });
    const shared = env.gateway.ingest(sharedEvent);
    expect(cardRow(shared.messageId)).toMatchObject({
      kind: 'card',
      status: 'skipped',
      label: TITLE,
      cardApp: 'bilibili',
      cardStatus: 'pending',
      cardPreviewUrl: PREVIEW,
      cardResultJson: null,
    });
    const plain = env.gateway.ingest(
      chat('', { attachments: [{ kind: 'card', label: '每日签到' }] }),
    );
    expect(cardRow(plain.messageId)).toMatchObject({
      cardApp: null,
      cardStatus: null,
      cardPreviewUrl: null,
    });
    // The same push again inserts nothing and queues nothing.
    expect(env.gateway.ingest(sharedEvent).messageId).toBe(shared.messageId);
    expect(env.cards.enqueued).toEqual([shared.messageId]);
    expect(() =>
      env.gateway.ingest(chat('看图', { attachments: [{ kind: 'image', card: CARD.card }] })),
    ).toThrow('Inbound image attachment carries card data');
  });

  it('waits up to cardWaitMs beside the media wait, then shows the resolved card', async () => {
    setup();
    env.cards.hold = deferred<void>();
    const card = env.gateway.ingest(chat('', { attachments: [CARD] }));
    const asked = env.gateway.ingest(at('这个视频怎么样'));
    await advance(2 * SEC);
    const ids = [card.messageId, asked.messageId];
    expect(env.media.waits).toEqual([{ ids, timeoutMs: 5000 }]);
    expect(env.cards.waits).toEqual([{ ids, timeoutMs: 10_000 }]);
    await advance(5 * SEC);
    expect(env.runner.calls).toHaveLength(0);

    resolve(card.messageId);
    env.cards.hold.resolve();
    await flush();
    expect(env.runner.calls).toHaveLength(1);
    expect(env.runner.calls[0]?.userMessage).toContain(`>${RESOLVED_LINE}</msg>`);
  });

  it('shows a card still pending after cardWaitMs by its title', async () => {
    setup();
    env.cards.hold = deferred<void>();
    env.gateway.ingest(chat('', { attachments: [CARD] }));
    env.gateway.ingest(at('这个视频怎么样'));
    await advance(2 * SEC);
    expect(env.cards.waits).toHaveLength(1);
    expect(env.runner.calls).toHaveLength(0);
    await advance(10 * SEC);
    expect(env.runner.calls).toHaveLength(1);
    expect(env.runner.calls[0]?.userMessage).toContain(`>[B站视频卡片：${TITLE}]</msg>`);
  });

  it('ends the card wait at once when a reset or a stop halts the turn', async () => {
    setup();
    env.cards.hold = deferred<void>();
    env.gateway.ingest(chat('', { attachments: [CARD] }));
    env.gateway.ingest(at('这个视频怎么样'));
    await advance(2 * SEC);
    expect(env.cards.waits).toHaveLength(1);

    let reset = false;
    const resetting = env.gateway.resetEntity(env.entityId).then(() => {
      reset = true;
    });
    await flush();
    expect(reset).toBe(true);
    await resetting;

    env.gateway.ingest(at('还在吗'));
    await advance(2 * SEC);
    expect(env.cards.waits).toHaveLength(2);
    let stopped = false;
    const stopping = env.gateway.stop().then(() => {
      stopped = true;
    });
    await flush();
    expect(stopped).toBe(true);
    await stopping;
    expect(env.runner.calls).toHaveLength(0);
  });
});
