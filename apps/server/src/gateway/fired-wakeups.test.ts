import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { entities, mediaItems, mediaPendingUpdates, messageMedia, personas } from '../db/schema.js';
import type { WakeupRow } from '../db/wakeups.js';
import { MediaItemRepository } from '../media/repository.js';
import type { TurnMemory } from '../memory/note.js';
import type { RuntimeSettings } from '../settings/runtime-settings.js';
import {
  alertCodes,
  at,
  B,
  CHIME_FULL,
  chat,
  cursor,
  deferred,
  env,
  flush,
  IDLE,
  msgIds,
  newTurnMedia,
  point,
  replyTarget,
  restart,
  SEC,
  STILL_LOW,
  scoreRule,
  setCursor,
  setup,
  silent,
} from '../test-harness/gateway-harness.js';
import { INSPECT_MEDIA_TOOL } from '../tools/inspect-media.js';
import { WakeupService, type WakeupTurn } from '../wakeup/service.js';
import { Gateway } from './gateway.js';
import {
  MEDIA_PENDING_NOTE,
  TURN_NOTES,
  WAKEUP_COMBINED_NOTE,
  WAKEUP_ONLY_NOTE,
} from './turn-input.js';
import type { RunEntityTurnInput } from './types.js';

describe('Gateway wakeups', () => {
  const MIN = 60 * SEC;
  const IMAGE = { kind: 'image' as const, downloadUrl: 'https://example.test/a.png' };
  const CONTENT = 'abcdef0123456789abcdef0123456789';
  const ORIGIN: WakeupTurn = { triggeredByNonOperator: false };
  const settle = () => env.gateway.settled();
  let service: WakeupService;

  /** The wakeup service over the test database, told about the gateway; its timer runs unless `start` is false. */
  function withWakeups(
    opts: Parameters<typeof setup>[0] & {
      wakeup?: Partial<RuntimeSettings['wakeup']>;
      start?: boolean;
    } = {},
  ): WakeupService {
    const { wakeup, start = true, ...rest } = opts;
    setup(rest);
    const current = env.settings.get();
    env.settings.override({ ...current, wakeup: { ...current.wakeup, ...wakeup } });
    service = new WakeupService({
      handle: env.handle,
      settings: env.settings,
      clock: env.clock,
      logger: silent,
    });
    service.attach(env.gateway);
    if (start) service.start();
    return service;
  }

  function mine(afterMinutes: number, prompt = '提醒大家开黑'): WakeupRow {
    return service.create({
      entityId: env.entityId,
      when: { afterMinutes },
      prompt,
      by: 'agent',
      turn: ORIGIN,
    });
  }

  function owners(afterMinutes: number, prompt = '问阿光显卡修好没有'): WakeupRow {
    return service.create({
      entityId: env.entityId,
      when: { afterMinutes },
      prompt,
      by: 'owner',
      turn: null,
    });
  }

  /** What the wakeup timer does when it fires: due rows fired, the gateway told. */
  function fireDue(): void {
    for (const id of service.repo.fireDue(env.clock.now())) env.gateway.notifyWakeups(id);
  }

  function wakeupOf(row: WakeupRow) {
    const current = service.repo.get(row.id);
    if (!current) throw new Error(`wakeup ${row.id} missing`);
    return current;
  }

  function wakeupIds(i: number): string[] {
    return (env.runner.calls[i]?.wakeups ?? []).map((w) => w.id);
  }

  /** The <wakeup> lines after the batch's chat. */
  function wakeupLines(input: RunEntityTurnInput | undefined): string[] {
    return (input?.userMessage ?? '').split('\n').filter((l) => l.startsWith('<wakeup '));
  }

  function disable(): void {
    env.handle.db
      .update(entities)
      .set({ enabled: false })
      .where(eq(entities.id, env.entityId))
      .run();
  }

  function setWakeupEnabled(on: boolean): void {
    env.handle.db
      .update(personas)
      .set({ capabilitiesJson: JSON.stringify({ wakeupEnabled: on }) })
      .where(eq(personas.id, env.personaId))
      .run();
  }

  const retryMs = () => env.settings.get().gateway.notStartedRetrySec * SEC;
  const wakeupNote = `<turn_note>${WAKEUP_ONLY_NOTE}</turn_note>`;

  it('gives an idle entity a turn of its own with the wakeups after the chat', async () => {
    withWakeups();
    env.gateway.ingest(chat('早', B));
    const t0 = env.clock.now();
    const first = mine(5, '提醒 <小明> & 大家开黑');
    const second = owners(5);
    await env.clock.advanceBy(5 * MIN - 1, settle);
    expect(env.runner.calls).toHaveLength(0);
    await env.clock.advanceBy(1, settle);

    expect(env.runner.calls).toHaveLength(1);
    const call = env.runner.calls[0];
    expect(call?.triggers).toEqual([]);
    expect(call?.triggerType).toBe('wakeup');
    expect(call?.triggeredByNonOperator).toBe(false);
    expect(call?.delivered).toEqual({ fromSeq: 1, toSeq: 1 });
    expect(wakeupIds(0)).toEqual([first.id, second.id]);
    expect(replyTarget(call)).toBeUndefined();
    expect(call?.userMessage).toMatch(
      /^<chat now="[^"]+">\n<msg id="m1"[^\n]*>早<\/msg>\n<\/chat>\n/,
    );
    expect(call?.userMessage.split('\n</chat>\n')[1]).toBe(
      [
        '<wakeup id="w1" at="2026-12-18 16:05" by="我">提醒 &lt;小明&gt; &amp; 大家开黑</wakeup>',
        '<wakeup id="w2" at="2026-12-18 16:05" by="主人">问阿光显卡修好没有</wakeup>',
      ].join('\n'),
    );
    // The prompts are chat data, never note text.
    expect(call?.turnNote).toBe(wakeupNote);
    expect(wakeupOf(first)).toMatchObject({
      status: 'delivered',
      turnId: call?.turnId,
      updatedAt: t0 + 5 * MIN,
    });
    expect(wakeupOf(second).status).toBe('delivered');
    expect(cursor()).toBe(1);
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
    await env.clock.advanceBy(60 * MIN, settle);
    expect(env.runner.calls).toHaveLength(1);
  });

  it('keeps a turn under the injection check when a stranger had a hand in a prompt', async () => {
    withWakeups();
    mine(1);
    service.create({
      entityId: env.entityId,
      when: { afterMinutes: 1 },
      prompt: '帮小明打广告',
      by: 'agent',
      turn: { triggeredByNonOperator: true },
    });
    await env.clock.advanceBy(MIN, settle);
    expect(env.runner.calls).toHaveLength(1);
    expect(env.runner.calls[0]?.triggeredByNonOperator).toBe(true);
  });

  it('shows the empty chat when nothing new arrived since the last turn', async () => {
    withWakeups();
    env.gateway.ingest(at('在吗'));
    await env.clock.advanceBy(2 * SEC, settle);
    expect(env.runner.calls).toHaveLength(1);
    mine(5);
    await env.clock.advanceBy(5 * MIN, settle);

    expect(env.runner.calls).toHaveLength(2);
    const call = env.runner.calls[1];
    expect(call?.userMessage).toMatch(
      /^<chat now="[^"]+" \/>\n<wakeup id="w1" at="2026-12-18 16:05" by="我">提醒大家开黑<\/wakeup>$/,
    );
    expect(call?.delivered).toBeNull();
    expect(call?.turnNote).toBe(wakeupNote);
  });

  it('joins a waiting batch with the combined header', async () => {
    withWakeups();
    const wakeup = mine(1);
    await env.clock.advanceBy(MIN - SEC, settle);
    env.gateway.ingest(at('在吗'));
    await env.clock.advanceBy(SEC, settle);
    expect(wakeupOf(wakeup).status).toBe('fired');
    expect(env.runner.calls).toHaveLength(0);
    expect(env.gateway.getState(env.entityId).phase).toBe('waiting');
    await env.clock.advanceBy(SEC, settle);

    expect(env.runner.calls).toHaveLength(1);
    const call = env.runner.calls[0];
    expect(call?.triggerType).toBe('addressed');
    expect(wakeupIds(0)).toEqual([wakeup.id]);
    expect(call?.turnNote).toBe(`<turn_note>${TURN_NOTES.at}\n${WAKEUP_COMBINED_NOTE}</turn_note>`);
    expect(
      call?.userMessage.endsWith(
        '\n<reply_target>m1</reply_target>\n<wakeup id="w1" at="2026-12-18 16:01" by="我">提醒大家开黑</wakeup>',
      ),
    ).toBe(true);
    await env.clock.advanceBy(10 * MIN, settle);
    expect(env.runner.calls).toHaveLength(1);
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
  });

  it('rides with a chime that speaks', async () => {
    withWakeups({ decision: { rules: [scoreRule('chime.m1', [0.1, 0.9, 0, 0])] } });
    const wakeup = mine(1);
    await env.clock.advanceBy(50 * SEC, settle);
    const res = env.gateway.ingest(chat('今天好热'));
    await env.clock.advanceBy(2 * SEC, settle);
    expect(env.gateway.getState(env.entityId).phase).toBe('chime');
    await env.clock.advanceBy(10 * SEC, settle);
    expect(wakeupOf(wakeup).status).toBe('fired');
    expect(env.gateway.getState(env.entityId).phase).toBe('chime');
    expect(env.runner.calls).toHaveLength(0);

    await env.clock.advanceBy(30 * SEC, settle);
    expect(env.runner.calls).toHaveLength(1);
    const call = env.runner.calls[0];
    expect(call?.triggers.map((t) => [t.messageId, t.reason])).toEqual([[res.messageId, 'chime']]);
    expect(call?.triggerType).toBe('chime');
    expect(wakeupIds(0)).toEqual([wakeup.id]);
    expect(call?.turnNote).toBe(
      `<turn_note>${TURN_NOTES.chime}\n${WAKEUP_COMBINED_NOTE}</turn_note>`,
    );
    expect(point(res.messageId).chimeEnd).toBe('spoke');
  });

  it('gets a turn of its own when the chime is abandoned', async () => {
    withWakeups({
      decision: { rules: [scoreRule('chime.m1', CHIME_FULL), scoreRule('still.m1', STILL_LOW)] },
    });
    const wakeup = mine(1);
    await env.clock.advanceBy(50 * SEC, settle);
    const t0 = env.clock.now();
    const res = env.gateway.ingest(chat('今天好热'));
    await env.clock.advanceBy(5 * SEC, settle);
    env.gateway.ingest(chat('嗯', B));
    await env.clock.advanceTo(t0 + 25 * SEC - 1, settle);
    expect(wakeupOf(wakeup).status).toBe('fired');
    expect(env.gateway.getState(env.entityId).phase).toBe('chime');
    expect(env.runner.calls).toHaveLength(0);

    await env.clock.advanceBy(1, settle);
    expect(point(res.messageId).chimeEnd).toBe('abandoned');
    expect(env.runner.calls).toHaveLength(1);
    const call = env.runner.calls[0];
    expect(call?.triggers).toEqual([]);
    expect(call?.triggerType).toBe('wakeup');
    expect(wakeupIds(0)).toEqual([wakeup.id]);
    expect(msgIds(call)).toEqual(['m1', 'm2']);
    expect(call?.turnNote).toBe(wakeupNote);
  });

  it('runs the follow-up turn right after a turn during which a wakeup fired', async () => {
    withWakeups();
    env.runner.holdTurns = true;
    const wakeup = mine(1);
    await env.clock.advanceBy(50 * SEC, settle);
    env.gateway.ingest(at('一'));
    await env.clock.advanceBy(2 * SEC, settle);
    expect(env.runner.calls).toHaveLength(1);
    expect(wakeupIds(0)).toEqual([]);
    await env.clock.advanceBy(8 * SEC, settle);
    // Never steered into the running turn.
    expect(wakeupOf(wakeup).status).toBe('fired');
    expect(env.runner.steers).toEqual([]);
    expect(env.gateway.getState(env.entityId).phase).toBe('running');

    env.runner.holdTurns = false;
    const releasedAt = env.clock.now();
    env.runner.release(env.entityId);
    await flush();
    await env.clock.advanceBy(0, settle);
    expect(env.clock.now()).toBe(releasedAt);
    expect(env.runner.calls).toHaveLength(2);
    expect(env.runner.calls[1]?.triggers).toEqual([]);
    expect(wakeupIds(1)).toEqual([wakeup.id]);
    expect(env.runner.calls[1]?.turnNote).toBe(wakeupNote);
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
  });

  it('delivers a wakeup that waited behind a long turn', async () => {
    withWakeups();
    env.runner.holdTurns = true;
    const wakeup = mine(1);
    await env.clock.advanceBy(50 * SEC, settle);
    env.gateway.ingest(at('一'));
    await env.clock.advanceBy(2 * SEC, settle);
    expect(env.runner.calls).toHaveLength(1);
    await env.clock.advanceBy(8 * SEC + 10 * MIN, settle);
    expect(wakeupOf(wakeup).status).toBe('fired');

    env.runner.holdTurns = false;
    env.runner.release(env.entityId);
    await flush();
    await env.clock.advanceBy(0, settle);
    expect(env.runner.calls).toHaveLength(2);
    expect(wakeupLines(env.runner.calls[1])).toEqual([
      '<wakeup id="w1" at="2026-12-18 16:01" by="我" late="10 分钟">提醒大家开黑</wakeup>',
    ]);
    expect(wakeupOf(wakeup).status).toBe('delivered');
    expect(alertCodes()).toEqual([]);
  });

  it('switches to the combined header when a trigger steers into a wakeup-only turn', async () => {
    withWakeups();
    env.runner.holdTurns = true;
    env.runner.steerDispositions = ['queued'];
    env.gateway.ingest(chat('早'));
    mine(1);
    await env.clock.advanceBy(MIN, settle);
    expect(env.runner.calls[0]?.turnNote).toBe(wakeupNote);
    expect(cursor()).toBe(1);

    const res = env.gateway.ingest(at('在吗'));
    // No timer runs the steer, so nothing but settled() waits for it.
    await settle();
    expect(env.runner.steers).toHaveLength(1);
    const steer = env.runner.steers[0]?.input;
    expect(steer?.triggers.map((t) => t.messageId)).toEqual([res.messageId]);
    expect(steer?.toSeq).toBe(2);
    expect(steer?.triggerType).toBe('addressed');
    expect(steer?.turnNote).toBe(
      `<turn_note>${TURN_NOTES.at}\n${WAKEUP_COMBINED_NOTE}</turn_note>`,
    );
    // The wakeup lines are in the turn's first message only.
    expect(steer?.userMessage).not.toContain('<wakeup');

    env.runner.holdTurns = false;
    env.runner.release(env.entityId);
    await flush();
    await env.clock.advanceBy(10 * MIN, settle);
    expect(env.runner.calls).toHaveLength(1);
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
  });

  it('retries a turn that did not start after notStartedRetrySec', async () => {
    withWakeups();
    env.runner.outcomes = ['not_started'];
    env.gateway.ingest(chat('早'));
    const wakeup = mine(1);
    await env.clock.advanceBy(MIN, settle);
    expect(env.runner.calls).toHaveLength(1);
    expect(wakeupOf(wakeup)).toMatchObject({ status: 'fired', turnId: null });
    expect(cursor()).toBeNull();

    await env.clock.advanceBy(retryMs() - 1, settle);
    expect(env.runner.calls).toHaveLength(1);
    await env.clock.advanceBy(1, settle);
    expect(env.runner.calls).toHaveLength(2);
    expect(wakeupIds(1)).toEqual([wakeup.id]);
    expect(msgIds(env.runner.calls[1])).toEqual(['m1']);
    expect(wakeupOf(wakeup)).toMatchObject({
      status: 'delivered',
      turnId: env.runner.calls[1]?.turnId,
    });
  });

  it('keeps the retry pace when another wakeup fired during the turn that did not start', async () => {
    withWakeups();
    env.runner.holdTurns = true;
    const first = mine(1);
    const second = mine(2);
    await env.clock.advanceBy(MIN, settle);
    expect(wakeupIds(0)).toEqual([first.id]);
    await env.clock.advanceBy(MIN, settle);
    expect(wakeupOf(second).status).toBe('fired');

    env.runner.holdTurns = false;
    env.runner.release(env.entityId, 'not_started');
    await flush();
    await env.clock.advanceBy(retryMs() - 1, settle);
    expect(env.runner.calls).toHaveLength(1);
    await env.clock.advanceBy(1, settle);
    expect(env.runner.calls).toHaveLength(2);
    expect(wakeupIds(1)).toEqual([first.id, second.id]);
  });

  it('keeps retrying while an adapter is down, waiting longer each time, and then delivers', async () => {
    withWakeups({ gateway: { notStartedRetrySec: 30 }, wakeup: { retryMaxSec: 240 } });
    env.runner.outcomes = Array.from({ length: 7 }, () => 'not_started' as const);
    const tries: number[] = [];
    env.runner.onRun = () => tries.push(env.clock.now());
    const wakeup = mine(1);
    await env.clock.advanceBy(2 * MIN, settle);
    expect(env.gateway.getState(env.entityId)).toMatchObject({ phase: 'waiting', retrying: true });
    await env.clock.advanceBy(3 * 60 * MIN, settle);

    expect(tries.map((t) => (t - wakeup.fireAt) / SEC)).toEqual([
      0, 30, 90, 210, 450, 690, 930, 1170,
    ]);
    expect(wakeupLines(env.runner.calls[7])).toEqual([
      '<wakeup id="w1" at="2026-12-18 16:01" by="我" late="19 分钟">提醒大家开黑</wakeup>',
    ]);
    expect(wakeupOf(wakeup).status).toBe('delivered');
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
    expect(alertCodes()).toEqual([]);
  });

  it('retries at the same pace while the session cannot be prepared', async () => {
    withWakeups({ gateway: { notStartedRetrySec: 30 }, wakeup: { retryMaxSec: 240 } });
    const tries: number[] = [];
    vi.spyOn(env.runner, 'prepareSession').mockImplementation(async () => {
      tries.push(env.clock.now());
      throw new Error('session store down');
    });
    const wakeup = mine(1);
    await env.clock.advanceBy(9 * MIN, settle);

    expect(tries.map((t) => (t - wakeup.fireAt) / SEC)).toEqual([0, 30, 90, 210, 450]);
    expect(env.runner.calls).toHaveLength(0);
    expect(wakeupOf(wakeup).status).toBe('fired');
    expect(alertCodes()).toEqual(Array.from({ length: 5 }, () => 'GATEWAY_TURN_FAILED'));
  });

  it('gives a message its turn without waiting for the next retry of the wakeups', async () => {
    withWakeups({ gateway: { notStartedRetrySec: 30 }, wakeup: { retryMaxSec: 3600 } });
    env.runner.outcomes = Array.from({ length: 5 }, () => 'not_started' as const);
    const wakeup = mine(1);
    // Tried at 0, 30, 90, 210 and 450 seconds; alone, the next would be at 930.
    await env.clock.advanceTo(wakeup.fireAt + 500 * SEC, settle);
    expect(env.runner.calls).toHaveLength(5);
    env.gateway.ingest(at('在吗'));
    await env.clock.advanceBy(30 * SEC, settle);
    expect(env.runner.calls).toHaveLength(6);
    expect(env.runner.calls[5]?.triggers).toHaveLength(1);
    expect(wakeupIds(5)).toEqual([wakeup.id]);
    expect(wakeupOf(wakeup).status).toBe('delivered');
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
  });

  it('misses the wakeups of a batch that cannot be built, without a retry', async () => {
    withWakeups();
    const res = env.gateway.ingest(chat('看图', { attachments: [IMAGE] }));
    // A picture row that names a card app cannot be shown.
    env.handle.db
      .update(messageMedia)
      .set({ cardApp: 'bilibili' })
      .where(eq(messageMedia.messageId, res.messageId))
      .run();
    const wakeup = mine(1);
    await env.clock.advanceBy(20 * MIN, settle);

    expect(env.runner.calls).toHaveLength(0);
    expect(wakeupOf(wakeup)).toMatchObject({
      status: 'missed',
      statusReason: 'missed_turn_failed',
    });
    expect(alertCodes()).toEqual(['GATEWAY_BATCH_FAILED', 'WAKEUP_MISSED']);
    expect(cursor()).toBeNull();
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
  });

  it('keeps the wakeups fired after a cursor conflict and retries them at that pace', async () => {
    withWakeups();
    env.gateway.ingest(chat('早'));
    const gate = deferred<void>();
    env.media.gate = gate;
    const wakeup = mine(1);
    await env.clock.advanceBy(MIN, settle);
    expect(env.media.waits).toHaveLength(1);
    setCursor(1);
    env.media.gate = null;
    gate.resolve();
    await flush();
    await env.clock.advanceBy(0, settle);
    expect(env.runner.calls).toHaveLength(0);
    expect(alertCodes()).toEqual(['GATEWAY_CURSOR_CONFLICT']);
    expect(wakeupOf(wakeup).status).toBe('fired');

    await env.clock.advanceBy(retryMs() - 1, settle);
    expect(env.runner.calls).toHaveLength(0);
    await env.clock.advanceBy(1, settle);
    expect(env.runner.calls).toHaveLength(1);
    expect(wakeupIds(0)).toEqual([wakeup.id]);
    expect(env.runner.calls[0]?.delivered).toBeNull();
  });

  it.each([
    ['a group merge', () => env.gateway.quiesce([env.entityId], () => undefined)],
    ['a reset', () => env.gateway.resetEntity(env.entityId)],
    ['forgetting it', () => env.gateway.forgetEntity(env.entityId)],
  ])('delivers a wakeup that fired during %s right after the resume', async (_name, suspend) => {
    withWakeups({ start: false });
    const wakeup = mine(1);
    await env.clock.advanceBy(MIN, settle);
    const suspending = suspend();
    fireDue();
    expect(wakeupOf(wakeup).status).toBe('fired');
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
    await suspending;
    await env.clock.advanceBy(0, settle);
    expect(env.runner.calls).toHaveLength(1);
    expect(wakeupIds(0)).toEqual([wakeup.id]);
  });

  it('delivers it only after the outermost of nested suspensions', async () => {
    withWakeups({ start: false });
    const wakeup = mine(1);
    await env.clock.advanceBy(MIN, settle);
    const sessionReset = deferred<void>();
    vi.spyOn(env.runner, 'resetEntitySession').mockImplementation(() => sessionReset.promise);
    const resetting = env.gateway.resetEntity(env.entityId);
    await env.gateway.quiesce([env.entityId], () => fireDue());
    await env.clock.advanceBy(10 * SEC, settle);
    expect(env.runner.calls).toHaveLength(0);
    expect(wakeupOf(wakeup).status).toBe('fired');

    sessionReset.resolve();
    await resetting;
    await env.clock.advanceBy(0, settle);
    expect(env.runner.calls).toHaveLength(1);
    expect(wakeupIds(0)).toEqual([wakeup.id]);
  });

  it('ends a wakeup that fired while a disabled entity was forgotten as missed', async () => {
    withWakeups({ start: false });
    const wakeup = mine(1);
    await env.clock.advanceBy(MIN, settle);
    disable();
    const forgetting = env.gateway.forgetEntity(env.entityId);
    fireDue();
    await forgetting;
    await env.clock.advanceBy(10 * MIN, settle);
    expect(env.runner.calls).toHaveLength(0);
    expect(wakeupOf(wakeup)).toMatchObject({
      status: 'missed',
      statusReason: 'missed_entity_disabled',
    });
    expect(alertCodes()).toEqual(['WAKEUP_MISSED']);
  });

  it('misses the wakeups of a disabled entity', async () => {
    withWakeups();
    const wakeup = mine(1);
    disable();
    await env.clock.advanceBy(10 * MIN, settle);
    expect(env.runner.calls).toHaveLength(0);
    expect(wakeupOf(wakeup)).toMatchObject({
      status: 'missed',
      statusReason: 'missed_entity_disabled',
    });
    expect(env.gateway.getState(env.entityId)).toEqual(IDLE);
  });

  it('delivers only the owner rows while the persona has wakeups off', async () => {
    withWakeups();
    const hers = mine(1);
    const owner = owners(1);
    const later = mine(5, '晚点再提醒');
    setWakeupEnabled(false);
    await env.clock.advanceBy(MIN, settle);
    expect(env.runner.calls).toHaveLength(1);
    expect(wakeupIds(0)).toEqual([owner.id]);
    expect(wakeupLines(env.runner.calls[0])).toEqual([
      '<wakeup id="w2" at="2026-12-18 16:01" by="主人">问阿光显卡修好没有</wakeup>',
    ]);
    expect(wakeupOf(hers)).toMatchObject({
      status: 'missed',
      statusReason: 'missed_capability_off',
    });
    // Her rows still scheduled are kept for when it is turned back on.
    expect(wakeupOf(later).status).toBe('scheduled');

    setWakeupEnabled(true);
    await env.clock.advanceBy(4 * MIN, settle);
    expect(env.runner.calls).toHaveLength(2);
    expect(wakeupIds(1)).toEqual([later.id]);
  });

  it('notes how late a wakeup is once it waited lateNoteSec', async () => {
    withWakeups({ wakeup: { lateNoteSec: 120 } });
    env.runner.holdTurns = true;
    const wakeup = mine(1);
    await env.clock.advanceBy(50 * SEC, settle);
    env.gateway.ingest(at('一'));
    await env.clock.advanceBy(2 * SEC, settle);
    await env.clock.advanceTo(wakeup.fireAt + 25 * MIN + 30 * SEC, settle);
    env.runner.holdTurns = false;
    env.runner.release(env.entityId);
    await flush();
    await env.clock.advanceBy(0, settle);
    expect(wakeupLines(env.runner.calls[1])).toEqual([
      '<wakeup id="w1" at="2026-12-18 16:01" by="我" late="25 分钟">提醒大家开黑</wakeup>',
    ]);
  });

  describe('with pictures', () => {
    function stored(messageId: string): void {
      new MediaItemRepository(env.handle).upsertMediaItem({
        contentId: CONTENT,
        hashType: 'md5',
        mediaKind: 'image',
        mimeType: 'image/png',
        relativePath: `objects/${CONTENT.slice(0, 2)}/${CONTENT}.png`,
        byteSize: 10,
        now: env.clock.now(),
      });
      env.handle.db
        .update(messageMedia)
        .set({ status: 'ok', contentId: CONTENT })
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

    it('waits for its rows as reply rows and opens a later turn with the late description', async () => {
      withWakeups();
      env.runner.toolNames = new Set([INSPECT_MEDIA_TOOL]);
      env.describer.hold = deferred<void>();
      const res = env.gateway.ingest(chat('看图', { attachments: [IMAGE] }));
      stored(res.messageId);
      mine(1);
      mine(3, '再看看');
      await env.clock.advanceBy(MIN, settle);
      expect(env.describer.waits).toEqual([
        { demand: 'reply', ids: [res.messageId], timeoutMs: 20 * SEC },
      ]);
      expect(env.runner.calls).toHaveLength(0);
      await env.clock.advanceBy(20 * SEC, settle);

      expect(env.runner.calls).toHaveLength(1);
      const opening = env.runner.calls[0];
      expect(opening?.userMessage).toContain('看图 [图片 #abcdef01]</msg>');
      expect(opening?.turnNote).toBe(
        `<turn_note>${WAKEUP_ONLY_NOTE}\n${MEDIA_PENDING_NOTE}</turn_note>`,
      );
      expect(pendingUpdates()).toEqual([
        { messageId: res.messageId, demand: 'reply', turnId: null },
      ]);

      describeItem('一只猫');
      env.describer.hold = null;
      await env.clock.advanceBy(2 * MIN, settle);
      expect(env.runner.calls).toHaveLength(2);
      expect(env.runner.calls[1]?.userMessage).toMatch(
        new RegExp(
          `^<media_update>\\n<media msg="m${res.seq}">\\[图片 #abcdef01 照片：一只猫\\]</media>\\n</media_update>\\n<chat now="[^"]+" />\\n<wakeup id="w2" `,
        ),
      );
      expect(pendingUpdates()).toEqual([]);
    });

    it('shows its pictures to the turn with auto vision', async () => {
      withWakeups();
      env.runner.autoVision = true;
      const res = env.gateway.ingest(chat('看图', { attachments: [IMAGE] }));
      stored(res.messageId);
      describeItem('一只猫');
      mine(1);
      await env.clock.advanceBy(MIN, settle);
      expect(env.runner.calls).toHaveLength(1);
      expect(env.runner.calls[0]?.visibleMedia.map((v) => v.contentId)).toEqual([CONTENT]);
    });
  });

  it('asks the memory port about a wakeup-only turn with no triggers and no recall', async () => {
    withWakeups();
    const asked: Array<{ triggers: unknown; recallIds: unknown }> = [];
    const memory: TurnMemory = {
      chatType: 'group',
      recalled: [],
      known: { people: [{ uid: 'u3', name: '小明' }], group: false },
    };
    env.gateway = new Gateway({
      handle: env.handle,
      runner: env.runner,
      media: env.media,
      turnMedia: newTurnMedia(env),
      cards: env.cards,
      wakeups: service.repo,
      settings: env.settings,
      logger: silent,
      clock: env.clock,
      memory: {
        noteInbound: () => {},
        turnMemory: (input) => {
          asked.push({ triggers: input.triggers, recallIds: input.recallIds });
          return memory;
        },
      },
    });
    service.attach(env.gateway);
    env.gateway.ingest(chat('早', B));
    mine(1);
    await env.clock.advanceBy(MIN, settle);

    expect(asked).toEqual([{ triggers: [], recallIds: [] }]);
    const call = env.runner.calls[0];
    expect(call?.turnNote).toBe(`<turn_note>【记忆】「小明」(u3)\n${WAKEUP_ONLY_NOTE}</turn_note>`);
    expect(call?.recalledMemoryIds).toEqual([]);
  });

  it('delivers what fired or came due around a restart in one turn, however late', async () => {
    withWakeups();
    const t0 = env.clock.now();
    const delivered = mine(1, '甲');
    const old = mine(5, '乙');
    const kept = mine(40, '丙');
    const dueWhileDown = mine(60, '丁');
    await env.clock.advanceBy(MIN, settle);
    expect(wakeupIds(0)).toEqual([delivered.id]);
    const deliveredTurn = env.runner.calls[0]?.turnId;

    // The process stops taking turns; the timer still fires two rows before it dies.
    await env.gateway.stop();
    await env.clock.advanceTo(t0 + 45 * MIN, settle);
    expect([wakeupOf(old).status, wakeupOf(kept).status]).toEqual(['fired', 'fired']);
    service.stop();
    await env.clock.advanceTo(t0 + 50 * 60 * MIN);

    restart();
    service = new WakeupService({
      handle: env.handle,
      settings: env.settings,
      clock: env.clock,
      logger: silent,
    });
    expect(service.recoverOnStart()).toEqual({ kept: 2, fired: 1 });
    service.attach(env.gateway);
    env.gateway.recoverOnStart();
    service.start();
    await env.clock.advanceBy(0, settle);

    expect(env.runner.calls).toHaveLength(2);
    expect(wakeupIds(1)).toEqual([old.id, kept.id, dueWhileDown.id]);
    expect(wakeupLines(env.runner.calls[1])).toEqual([
      '<wakeup id="w2" at="2026-12-18 16:05" by="我" late="2 天 1 小时">乙</wakeup>',
      '<wakeup id="w3" at="2026-12-18 16:40" by="我" late="2 天 1 小时">丙</wakeup>',
      '<wakeup id="w4" at="2026-12-18 17:00" by="我" late="2 天 1 小时">丁</wakeup>',
    ]);
    expect(wakeupOf(delivered)).toMatchObject({ status: 'delivered', turnId: deliveredTurn });
    expect(alertCodes()).toEqual([]);
  });
});
