import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { VisualKind } from '@eku-pi/shared';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newId } from '../db/ids.js';
import { MessageRepository } from '../db/messages.js';
import { entities, mediaDescribeLogs, mediaPendingUpdates, messages } from '../db/schema.js';
import { MessageViewBuilder } from '../messages/message-view.js';
import type { RuntimeSettings } from '../settings/runtime-settings.js';
import {
  createDescribeFixture,
  type DescribeFixture,
  describeStep,
} from '../test-harness/describe-fixture.js';
import { defaultOutcome } from '../test-harness/fake-describe.js';
import { noiseImage } from '../test-harness/media-fixtures.js';
import { DEFAULT_VIEW_OPTIONS } from '../test-harness/view-options.js';
import { type PendingMediaRef, TurnMediaGate } from './turn-media.js';

const SEC = 1000;

const dirs: string[] = [];
const open: DescribeFixture[] = [];

afterEach(async () => {
  for (const d of open.splice(0)) await d.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

interface Setup {
  d: DescribeFixture;
  gate: TurnMediaGate;
  ctx: { view: DescribeFixture['fx']['view']; selfDisplayName: string };
  entityId: string;
}

function setup(media: Partial<RuntimeSettings['media']> = {}): Setup {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-turn-media-'));
  dirs.push(dir);
  const d = createDescribeFixture({ mediaDir: dir });
  open.push(d);
  d.useSteps([describeStep('ga')]);
  const current = d.settings.get();
  d.settings.override({ ...current, media: { ...current.media, ...media } });
  const gate = new TurnMediaGate({
    handle: d.handle,
    describer: d.describer,
    downloads: {
      waitForMessages: async (ids, ms) => {
        d.downloadWaits.push({ ids: [...ids], ms });
      },
    },
    settings: d.settings,
    clock: d.clock,
    viewBuilder: new MessageViewBuilder(d.handle, DEFAULT_VIEW_OPTIONS),
  });
  return {
    d,
    gate,
    ctx: { view: d.fx.view, selfDisplayName: '小助手' },
    entityId: d.fx.entityId,
  };
}

/** A message of the member with these stored pictures; nothing describes them yet. */
function say(d: DescribeFixture, contentIds: readonly string[]) {
  return d.fx.say(d.member, {
    at: d.clock.now(),
    media: contentIds.map((contentId) => ({ kind: 'image', contentId })),
  });
}

function described(
  d: DescribeFixture,
  contentId: string,
  o: { kind?: VisualKind; description: string; ocr?: string },
): void {
  d.items.markDescribed(
    contentId,
    {
      kind: o.kind ?? 'photo',
      description: o.description,
      ocrText: o.ocr ?? '',
      describedStep: 'ga/gemini-describe@default',
      head: 'ga/gemini-describe@default',
    },
    d.clock.now(),
  );
}

function pendingRows(d: DescribeFixture) {
  return d.handle.db
    .select()
    .from(mediaPendingUpdates)
    .all()
    .map((r) => ({
      messageId: r.messageId,
      contentId: r.contentId,
      demand: r.demand,
      turnId: r.turnId,
    }))
    .sort((a, b) => `${a.messageId}${a.contentId}`.localeCompare(`${b.messageId}${b.contentId}`));
}

function demandsOf(d: DescribeFixture, contentId: string): string[] {
  return d.handle.db
    .select()
    .from(mediaDescribeLogs)
    .where(eq(mediaDescribeLogs.contentId, contentId))
    .all()
    .map((l) => l.demand);
}

const id8 = (contentId: string) => contentId.slice(0, 8);

/**
 * A later turn of the same session whose batch holds none of the pending rows' messages: every
 * message so far was delivered.
 */
function later(d: DescribeFixture) {
  return {
    rowIds: new Set<string>(),
    firstDelivery: false,
    cursor: new MessageRepository(d.handle).maxSeqInView(d.fx.view),
  };
}

describe('TurnMediaGate.waitForReply', () => {
  it('waits for downloads up to ingestWaitMs, then for the chat rows at reply priority', async () => {
    const { d, gate } = setup();
    d.transport.fallback = (req) => ({ ...defaultOutcome(req), delayMs: 5 * SEC });
    const p1 = await d.storeMedia(await noiseImage(1), 'image');
    const p2 = await d.storeMedia(await noiseImage(2), 'image');
    const m1 = say(d, [p1]);
    const m2 = say(d, [p2]);
    let done = false;
    const wait = gate.waitForReply({ allRowIds: [m1.id, m2.id], chatRowIds: [m2.id] }).then(() => {
      done = true;
    });

    await vi.waitFor(() => expect(d.transport.calls).toHaveLength(1));
    expect(d.downloadWaits[0]).toEqual({ ids: [m1.id, m2.id], ms: 5 * SEC });
    await d.clock.advanceBy(5 * SEC - 1);
    expect(done).toBe(false);
    await d.clock.advanceBy(1);
    await wait;

    expect(d.items.get(p2)?.describeStatus).toBe('ok');
    expect(demandsOf(d, p2)).toEqual(['reply']);
    // Context rows get no reply wait.
    expect(d.items.get(p1)?.describeStatus).toBe('none');
    expect(demandsOf(d, p1)).toEqual([]);
  });

  it('ends at replyDescribeWaitMs and leaves the description to finish later', async () => {
    const { d, gate } = setup({ ingestWaitMs: 30 * SEC });
    d.transport.fallback = (req) => ({ ...defaultOutcome(req), delayMs: 25 * SEC });
    const p = await d.storeMedia(await noiseImage(1), 'image');
    const m = say(d, [p]);
    let done = false;
    const wait = gate.waitForReply({ allRowIds: [m.id], chatRowIds: [m.id] }).then(() => {
      done = true;
    });

    await vi.waitFor(() => expect(d.transport.calls).toHaveLength(1));
    // The download wait is bounded by the whole wait.
    expect(d.downloadWaits[0]).toEqual({ ids: [m.id], ms: 20 * SEC });
    await d.clock.advanceBy(20 * SEC - 1);
    expect(done).toBe(false);
    await d.clock.advanceBy(1);
    await wait;
    expect(d.items.get(p)?.describeStatus).toBe('none');

    await d.clock.advanceBy(5 * SEC);
    await d.settle();
    expect(d.items.get(p)?.describeStatus).toBe('ok');
  });

  it('waits for nothing with replyDescribeWaitMs 0 but still asks at reply priority', async () => {
    const { d, gate } = setup({ replyDescribeWaitMs: 0 });
    d.transport.fallback = (req) => ({ ...defaultOutcome(req), delayMs: 5 * SEC });
    const p = await d.storeMedia(await noiseImage(1), 'image');
    const m = say(d, [p]);

    await gate.waitForReply({ allRowIds: [m.id], chatRowIds: [m.id] });

    expect(d.downloadWaits[0]).toEqual({ ids: [m.id], ms: 0 });
    await vi.waitFor(() => expect(d.transport.calls).toHaveLength(1));
    await d.clock.advanceBy(5 * SEC);
    await d.settle();
    expect(demandsOf(d, p)).toEqual(['reply']);
  });
});

describe('TurnMediaGate.collectUpdates', () => {
  it('renders the pending attachments that now have a description, in message order', async () => {
    const { d, gate, ctx, entityId } = setup();
    const auto = await d.storeMedia(await noiseImage(1), 'image');
    const waiting = await d.storeMedia(await noiseImage(2), 'image');
    const owned = await d.storeMedia(await noiseImage(3), 'image');
    const refused = await d.storeMedia(await noiseImage(4), 'image');
    const m1 = say(d, [owned]);
    const m2 = say(d, [waiting, auto]);
    const m3 = say(d, [refused]);
    gate.recordPending(entityId, [
      { messageId: m2.id, contentId: auto, demand: 'reply' },
      { messageId: m2.id, contentId: waiting, demand: 'background' },
      { messageId: m1.id, contentId: owned, demand: 'background' },
      { messageId: m3.id, contentId: refused, demand: 'reply' },
    ]);
    described(d, auto, { kind: 'screenshot', description: '聊天截图 <b>', ocr: '你好\n再见' });
    d.items.setManualDescription(owned, '主人写的说明');
    d.items.markUnsupported(refused, 'unreadable');

    const update = gate.collectUpdates(entityId, ctx, later(d));

    expect(update?.xml).toBe(
      [
        '<media_update>',
        `<media msg="m${m1.seq}">[图片 #${id8(owned)}：主人写的说明]</media>`,
        `<media msg="m${m2.seq}">[图片 #${id8(auto)} 截图：聊天截图 &lt;b&gt;｜图上文字：你好\n再见]</media>`,
        '</media_update>',
      ].join('\n'),
    );
    expect(update?.keys).toEqual([
      { messageId: m1.id, contentId: owned },
      { messageId: m2.id, contentId: auto },
    ]);
    // The unreadable one is dropped; the undescribed one waits for a later turn.
    expect(
      pendingRows(d)
        .map((r) => r.contentId)
        .sort(),
    ).toEqual([auto, owned, waiting].sort());
  });

  it('drops rows of the batch, stale rows and rows whose message left the view', async () => {
    const { d, gate, ctx, entityId } = setup();
    const a = await d.storeMedia(await noiseImage(1), 'image');
    const b = await d.storeMedia(await noiseImage(2), 'image');
    const c = await d.storeMedia(await noiseImage(3), 'image');
    const ma = say(d, [a]);
    gate.recordPending(entityId, [{ messageId: ma.id, contentId: a, demand: 'reply' }]);
    await d.clock.advanceBy(d.settings.get().media.pendingUpdateMaxAgeSec * SEC + 1);
    const mb = say(d, [b]);
    const mc = say(d, [c]);
    gate.recordPending(entityId, [
      { messageId: mb.id, contentId: b, demand: 'reply' },
      { messageId: mc.id, contentId: c, demand: 'reply' },
    ]);
    for (const id of [a, b, c]) described(d, id, { description: '一只猫' });
    d.handle.db.update(messages).set({ accountId: null }).where(eq(messages.id, mc.id)).run();

    expect(
      gate.collectUpdates(entityId, ctx, { ...later(d), rowIds: new Set([mb.id]) }),
    ).toBeNull();
    expect(pendingRows(d)).toEqual([]);
  });

  it('drops rows of messages above the cursor that the batch leaves out', async () => {
    const { d, gate, ctx, entityId } = setup();
    const a = await d.storeMedia(await noiseImage(1), 'image');
    const b = await d.storeMedia(await noiseImage(2), 'image');
    const delivered = say(d, [a]);
    // Recorded by a batch that never reached the session; the next batch leaves it out.
    const undelivered = say(d, [b]);
    gate.recordPending(entityId, [
      { messageId: delivered.id, contentId: a, demand: 'reply' },
      { messageId: undelivered.id, contentId: b, demand: 'reply' },
    ]);
    for (const id of [a, b]) described(d, id, { description: '一只猫' });

    const update = gate.collectUpdates(entityId, ctx, {
      rowIds: new Set(),
      firstDelivery: false,
      cursor: delivered.seq,
    });
    expect(update?.keys).toEqual([{ messageId: delivered.id, contentId: a }]);
    expect(pendingRows(d)).toEqual([
      { messageId: delivered.id, contentId: a, demand: 'reply', turnId: null },
    ]);
  });

  it('carries what is above the cursor in her own messages, which never move it', async () => {
    const { d, gate, ctx, entityId } = setup();
    const a = await d.storeMedia(await noiseImage(1), 'image');
    const { seq } = say(d, []);
    const own = new MessageRepository(d.handle).insertMessage(
      { id: 'msg_own', ...ctx.view, direction: 'out', createdAt: d.clock.now() },
      [{ ordinal: 0, kind: 'image', contentId: a, status: 'ok', updatedAt: d.clock.now() }],
    );
    gate.recordPending(entityId, [{ messageId: own.id, contentId: a, demand: 'background' }]);
    const collect = () =>
      gate.collectUpdates(entityId, ctx, {
        rowIds: new Set(),
        firstDelivery: false,
        cursor: seq,
      });
    expect(collect()).toBeNull();
    described(d, a, { description: '一只猫' });
    expect(collect()?.xml).toBe(
      `<media_update>\n<media msg="m${own.seq}">[图片 #${id8(a)} 照片：一只猫]</media>\n</media_update>`,
    );
  });

  it('carries nothing on a first delivery and drops every unclaimed row', async () => {
    const { d, gate, ctx, entityId } = setup();
    const a = await d.storeMedia(await noiseImage(1), 'image');
    const b = await d.storeMedia(await noiseImage(2), 'image');
    const c = await d.storeMedia(await noiseImage(3), 'image');
    const ma = say(d, [a]);
    const mb = say(d, [b]);
    const mc = say(d, [c]);
    const claimedRef: PendingMediaRef = { messageId: mc.id, contentId: c, demand: 'reply' };
    gate.recordPending(entityId, [
      { messageId: ma.id, contentId: a, demand: 'reply' },
      { messageId: mb.id, contentId: b, demand: 'background' },
      claimedRef,
    ]);
    for (const id of [a, b, c]) described(d, id, { description: '一只猫' });
    gate.claim(entityId, [claimedRef], 'trn_1');

    expect(
      gate.collectUpdates(entityId, ctx, {
        ...later(d),
        rowIds: new Set([mb.id]),
        firstDelivery: true,
      }),
    ).toBeNull();
    expect(pendingRows(d)).toEqual([{ ...claimedRef, turnId: 'trn_1' }]);
  });

  it('skips claimed rows', async () => {
    const { d, gate, ctx, entityId } = setup();
    const p = await d.storeMedia(await noiseImage(1), 'image');
    const m = say(d, [p]);
    const ref: PendingMediaRef = { messageId: m.id, contentId: p, demand: 'reply' };
    gate.recordPending(entityId, [ref]);
    described(d, p, { description: '一只猫' });
    gate.claim(entityId, [ref], 'trn_1');

    expect(gate.collectUpdates(entityId, ctx, later(d))).toBeNull();
    expect(pendingRows(d)).toEqual([{ ...ref, turnId: 'trn_1' }]);
  });
});

describe('TurnMediaGate claims', () => {
  async function claimed() {
    const s = setup();
    const { d, gate, ctx, entityId } = s;
    const p = await d.storeMedia(await noiseImage(1), 'image');
    const m = say(d, [p]);
    const ref: PendingMediaRef = { messageId: m.id, contentId: p, demand: 'reply' };
    gate.recordPending(entityId, [ref]);
    described(d, p, { description: '一只猫' });
    const update = gate.collectUpdates(entityId, ctx, later(d));
    if (!update) throw new Error('no update');
    gate.claim(entityId, update.keys, 'trn_1');
    return { ...s, ref, update };
  }

  it('deletes the rows of a turn that started', async () => {
    const { d, gate, entityId } = await claimed();
    gate.settle(entityId, 'trn_other', true);
    expect(pendingRows(d)).toHaveLength(1);
    gate.settle(entityId, 'trn_1', true);
    expect(pendingRows(d)).toEqual([]);
  });

  it('offers the rows of a turn that did not start to the next turn', async () => {
    const { d, gate, ctx, entityId, ref, update } = await claimed();
    gate.settle(entityId, 'trn_1', false);
    expect(pendingRows(d)).toEqual([{ ...ref, turnId: null }]);
    expect(gate.collectUpdates(entityId, ctx, later(d))).toEqual(update);
  });

  it('refuses to claim a row twice', async () => {
    const { gate, entityId, ref } = await claimed();
    expect(() => gate.claim(entityId, [ref], 'trn_2')).toThrow(/not unclaimed/);
  });

  it('records a pending row again with the newer demand and time', async () => {
    const { d, gate, entityId } = setup();
    const p = await d.storeMedia(await noiseImage(1), 'image');
    const m = say(d, [p]);
    gate.recordPending(entityId, [{ messageId: m.id, contentId: p, demand: 'reply' }]);
    await d.clock.advanceBy(SEC);
    gate.recordPending(entityId, [{ messageId: m.id, contentId: p, demand: 'background' }]);
    const rows = d.handle.db
      .select()
      .from(mediaPendingUpdates)
      .where(and(eq(mediaPendingUpdates.messageId, m.id), eq(mediaPendingUpdates.contentId, p)))
      .all();
    expect(rows.map((r) => [r.demand, r.createdAt])).toEqual([['background', d.clock.now()]]);
  });

  it('clears every row of a reset entity, claimed or not, and only of that entity', async () => {
    const { d, gate, entityId, ref } = await claimed();
    const other = await d.storeMedia(await noiseImage(2), 'image');
    const mo = say(d, [other]);
    gate.recordPending(entityId, [{ messageId: mo.id, contentId: other, demand: 'background' }]);
    const elsewhere = newId('ent');
    d.handle.db
      .insert(entities)
      .values({
        ...d.fx.entity(),
        id: elsewhere,
        groupId: d.fx.otherGroup({ members: [], messages: 0, at: d.clock.now() }),
      })
      .run();
    gate.recordPending(elsewhere, [ref]);

    gate.clearEntity(entityId);

    expect(
      d.handle.db
        .select()
        .from(mediaPendingUpdates)
        .all()
        .map((r) => r.entityId),
    ).toEqual([elsewhere]);
  });

  it('drops claimed and stale rows at startup and keeps the rest', async () => {
    const { d, gate, entityId } = await claimed();
    const old = await d.storeMedia(await noiseImage(2), 'image');
    const fresh = await d.storeMedia(await noiseImage(3), 'image');
    const mo = say(d, [old]);
    gate.recordPending(entityId, [{ messageId: mo.id, contentId: old, demand: 'background' }]);
    await d.clock.advanceBy(d.settings.get().media.pendingUpdateMaxAgeSec * SEC + 1);
    const mf = say(d, [fresh]);
    gate.recordPending(entityId, [{ messageId: mf.id, contentId: fresh, demand: 'reply' }]);

    expect(gate.recover()).toEqual({ claimed: 1, stale: 1 });
    expect(pendingRows(d)).toEqual([
      { messageId: mf.id, contentId: fresh, demand: 'reply', turnId: null },
    ]);
  });
});
