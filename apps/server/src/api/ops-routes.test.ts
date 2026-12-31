import { JUDGMENT_REASON_TEXTS, type ThresholdRecord } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { AlertRepository } from '../db/alerts.js';
import { accounts, judgmentPoints, messages, turnSnapshots } from '../db/schema.js';
import { effectiveThreshold } from '../judgment/pacing.js';
import type { ChatLog } from '../ops/chat-log.js';
import type { OpsChat } from '../ops/chats.js';
import type { OwnerResult } from '../ops/owner-result.js';
import type { OpsStatus } from '../ops/status.js';
import {
  addGroupEntity,
  FAKE_PROVIDER,
  harness,
  loggedIn,
  mentionBot,
  seedChat,
  sendCall,
} from '../test-harness/api-fixture.js';
import { createFakeLLMProvider, type FakeLLMResponsePlan } from '../test-harness/fake-llm.js';
import { FakeHopClient, type FakeHopRoute, FakeResolver } from '../test-harness/fake-net.js';
import { FakeProcessRunner } from '../test-harness/fake-process.js';
import { FakeVideoTool } from '../test-harness/fake-video-tool.js';
import { JudgmentFixture } from '../test-harness/judgment-fixture.js';
import { insertCraftedLog } from '../test-harness/judgment-logs.js';
import type { ServerHarness } from '../test-harness/server-harness.js';
import { VirtualClock } from '../util/virtual-clock.js';
import { VERSION } from '../version.js';
import { whenSettled } from './ops-routes.js';

/** A group with a character whose model answers from the script. */
async function talk(
  script: FakeLLMResponsePlan[],
  pages: Record<string, FakeHopRoute> = {},
  clock?: VirtualClock,
) {
  const fake = createFakeLLMProvider({ providerId: FAKE_PROVIDER, modelId: 'm1', script });
  const h = await loggedIn({
    fakes: [fake.registration],
    hopClient: new FakeHopClient(pages),
    hostResolver: new FakeResolver({ 'example.com': ['93.184.216.34'] }),
    ...(clock && { clock }),
  });
  const chat = await seedChat(h);
  const { entityId } = await addGroupEntity(h, chat, 'G_1');
  const write = async (text: string) => {
    const url = `/api/entities/${entityId}/owner-messages`;
    const res = await h.json<{ id: string }>(url, 'POST', { text });
    expect(res.status).toBe(201);
    return res.body.id;
  };
  const result = async (id: string) =>
    (await h.json<OwnerResult>(`/api/owner-messages/${id}`)).body;
  const answer = async (approvalId: string | undefined, approved: boolean) => {
    const url = `/api/entities/${entityId}/send-approvals/${approvalId}`;
    return (await h.request(url, 'POST', { approved })).status;
  };
  return { h, chat, entityId, write, result, answer };
}

function alert(h: ServerHarness, title: string, now: number): void {
  new AlertRepository(h.handle).record({
    code: 'GATEWAY_TURN_FAILED',
    severity: 'warn',
    source: title,
    title,
    detail: { error: '长'.repeat(400) },
    now,
  });
}

describe('what became of a word to her', () => {
  it('has the answer that nobody in the chat sees', async () => {
    const { h, chat, entityId, write, result } = await talk([{ text: '刚才在想晚饭' }]);
    const id = await write('怎么不说话');
    expect(await result(id)).toEqual({
      id,
      status: 'done',
      draft: null,
      reply: '刚才在想晚饭',
      sent: [],
      refusal: null,
      error: null,
      turnId: expect.stringMatching(/^trn_/),
    });
    expect(chat.adapter.outbound).toEqual([]);
    const { body } = await h.json<OpsStatus>('/api/status');
    expect(body.recentTurns).toMatchObject([
      { entityId, trigger: 'owner', sent: 0, refusal: null },
    ]);
  });

  it('shows each draft and what went out', async () => {
    const { h, entityId, write, result, answer } = await talk([
      { toolCalls: [{ name: 'send_message', arguments: { text: '大家好', continue: true } }] },
      sendCall('再说一句'),
      { text: '知道了' },
    ]);
    const id = await write('去打个招呼');
    const first = await result(id);
    expect(first).toMatchObject({
      status: 'asking',
      draft: { id: expect.any(String), quote: null, text: '大家好' },
    });
    const draftNow = async () =>
      (await h.json<{ chats: OpsChat[] }>('/api/chats')).body.chats[0]?.draft;
    expect(await draftNow()).toEqual({
      ...first.draft,
      message: { id, text: '去打个招呼' },
    });
    expect(await answer(first.draft?.id, true)).toBe(200);
    const second = await result(id);
    expect(second).toMatchObject({ status: 'asking', draft: { text: '再说一句' } });
    expect(await answer(second.draft?.id, false)).toBe(200);
    expect(await result(id)).toMatchObject({
      status: 'done',
      draft: null,
      reply: '知道了',
      sent: ['大家好'],
      refusal: null,
    });
    expect(await draftNow()).toBeNull();

    h.handle.db
      .update(messages)
      .set({ recalledAt: h.clock.now() })
      .where(eq(messages.direction, 'out'))
      .run();
    expect((await result(id)).sent).toEqual([]);
    const log = await h.json<ChatLog>(`/api/entities/${entityId}/messages`);
    expect(log.body.messages.map((m) => [m.text, m.recalled])).toEqual([
      ['大家好', false],
      ['大家好', true],
    ]);
  });

  it('shows where a link of a draft leads', async () => {
    const link = 'https://example.com/cake';
    const { write, result } = await talk(
      [{ toolCalls: [{ name: 'send_message', arguments: { card: link } }] }],
      {
        [link]: {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: '<title>草莓蛋糕</title><meta property="og:image" content="/cake.jpg">',
        },
      },
    );
    const { draft } = await result(await write('把那个网页发出去'));
    expect(draft?.text).toBe(`[卡片：草莓蛋糕 ${link}]`);
  });

  it('tells what went wrong', async () => {
    const { h, entityId, write, result } = await talk([
      { errorMessage: 'the model is gone', status: 404 },
      { text: '在' },
    ]);
    const failed = await result(await write('在吗'));
    expect(failed).toMatchObject({ status: 'failed', reply: '', sent: [] });
    expect(failed.error).toContain('the model is gone');

    const lost = await write('在吗');
    await h.services.gateway.whenIdle(entityId);
    h.handle.db.delete(turnSnapshots).run();
    expect(await result(lost)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('没有留下记录'),
    });
    expect((await h.request('/api/owner-messages/own_none')).status).toBe(404);
  });
});

describe('whenSettled', () => {
  const at = (status: OwnerResult['status']): OwnerResult => ({
    id: 'own_1',
    status,
    draft: null,
    reply: '',
    sent: [],
    refusal: null,
    error: null,
    turnId: null,
  });
  const never = new AbortController().signal;

  it('answers once there is something to say, or the time is up', async () => {
    const steps = [at('queued'), at('running'), at('asking')];
    const read = vi.fn(() => steps[Math.min(read.mock.calls.length, 3) - 1] ?? at('done'));
    expect((await whenSettled(read, never)).status).toBe('asking');
    expect(read).toHaveBeenCalledTimes(3);
    expect((await whenSettled(() => at('running'), never, 0)).status).toBe('running');
  });

  it('stops for a client that has gone', async () => {
    const gone = new AbortController();
    const read = vi.fn(() => {
      gone.abort();
      return at('running');
    });
    await whenSettled(read, gone.signal);
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe('how everything runs', () => {
  it('is one answer', async () => {
    const { h, chat, entityId } = await talk([sendCall('来了'), { text: '忘了发' }]);
    h.services.settings.override({ ...h.services.settings.get(), timeZone: 'Asia/Tokyo' });
    await mentionBot(h, chat, 'G_1');
    await h.services.gateway.whenIdle(entityId);
    h.handle.db
      .update(accounts)
      .set({ status: 'error', lastError: '连接失败' })
      .where(eq(accounts.id, chat.accountId))
      .run();
    for (let n = 1; n <= 21; n += 1) alert(h, `第${n}条`, h.clock.now() + n);

    const { status, body } = await h.json<OpsStatus>('/api/status');
    expect(status).toBe(200);
    const time = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d$/);
    expect(body).toEqual({
      version: VERSION,
      newVersion: null,
      startedAt: time,
      now: time,
      timeZone: 'Asia/Tokyo',
      accounts: [{ name: '测试号', status: 'error', error: '连接失败' }],
      sandbox: {
        files: true,
        commands: false,
        error: 'no isolation in tests',
        outdated: false,
      },
      chats: [
        {
          id: entityId,
          name: expect.any(String),
          type: 'group',
          enabled: true,
          atOnly: false,
          account: '测试号',
          character: '小助手',
          modelGroup: '默认',
          judged: false,
          draft: null,
        },
      ],
      notifications: expect.any(Array),
      moreNotifications: true,
      recentTurns: [
        {
          id: expect.any(String),
          entityId,
          at: time,
          trigger: 'addressed',
          outcome: 'completed',
          error: null,
          sent: 1,
          refusal: null,
        },
      ],
    });
    expect(body.notifications.map((n) => n.title)).toEqual(
      Array.from({ length: 20 }, (_, i) => `第${i + 2}条`),
    );
    expect(body.notifications[0]?.detail).toHaveLength(300);
    expect(body.chats).toEqual((await h.json<{ chats: unknown }>('/api/chats')).body.chats);
    vi.spyOn(h.services.decisionClient, 'isConfigured').mockReturnValue(true);
    expect((await h.json<OpsStatus>('/api/status')).body.chats).toMatchObject([{ judged: true }]);
  });

  it('has what was raised since the start, though its notification was read before', async () => {
    const clock = new VirtualClock();
    const { h } = await talk([], {}, clock);
    const alerts = new AlertRepository(h.handle);
    const raise = (source: string, now: number) =>
      alerts.record({
        code: 'PROVIDER_REQUEST_FAILED',
        severity: 'warn',
        source,
        title: source,
        countInto: 'any',
        now,
      });
    const started = clock.now();
    raise('旧的未读', started - 7_200_000);
    alerts.acknowledge(raise('旧的已读', started - 7_200_000));
    alerts.acknowledge(raise('又来了', started - 3_600_000));
    raise('又来了', started + 1);
    const { notifications, moreNotifications } = (await h.json<OpsStatus>('/api/status')).body;
    expect(moreNotifications).toBe(false);
    expect(notifications.map((n) => [n.title, n.count, n.sinceStart])).toEqual([
      ['旧的未读', 1, false],
      ['又来了', 2, true],
    ]);
    expect(notifications[1]?.firstAt).not.toBe(notifications[1]?.at);
  });

  it('counts what the start itself raised', async () => {
    const clock = new VirtualClock();
    const videoTool = new FakeVideoTool();
    videoTool.isAvailable = false;
    const ytDlp = new FakeProcessRunner(clock, [{ args: ['--version'], stdout: '1\n' }]);
    const h = await loggedIn({
      clock,
      videoTool,
      processRunner: async (...run) => {
        // The steps of a start take their time.
        await clock.advanceBy(1_000);
        return ytDlp.run(...run);
      },
    });
    const { notifications } = (await h.json<OpsStatus>('/api/status')).body;
    expect(notifications.map((n) => n.title)).toContainEqual(expect.stringContaining('ffmpeg'));
    expect(notifications.map((n) => n.sinceStart)).not.toContain(false);
  });

  it('says that an update left the sandbox behind', async () => {
    const h = await loggedIn({ sandboxVersion: () => null });
    const { sandbox } = (await h.json<OpsStatus>('/api/status')).body;
    expect(sandbox).toMatchObject({ files: true, outdated: true });
  });

  it('has what she was told when nothing went out', async () => {
    const { h, chat, entityId } = await talk([
      { toolCalls: [{ name: 'send_message', arguments: { text: '你好', reply_to: 'm99' } }] },
      { toolCalls: [{ name: 'stay_silent', arguments: {} }] },
    ]);
    await mentionBot(h, chat, 'G_1');
    await h.services.gateway.whenIdle(entityId);
    const { body } = await h.json<OpsStatus>('/api/status');
    expect(body.recentTurns).toMatchObject([
      { outcome: 'completed', sent: 0, refusal: '这里不能引用消息，去掉 reply_to 再发。' },
    ]);
  });

  it('names an answer that was written and not sent', async () => {
    // Text that names a tool may be no answer, so it is not sent for her.
    const wrote = { text: '这轮该用 stay_silent' };
    const { h, chat, entityId } = await talk([wrote, wrote, wrote]);
    await mentionBot(h, chat, 'G_1');
    await h.services.gateway.whenIdle(entityId);
    const { body } = await h.json<OpsStatus>('/api/status');
    expect(body.recentTurns.at(-1)).toMatchObject({ outcome: 'unsent', sent: 0, error: null });
  });
});

describe('what was said', () => {
  const T0 = Date.parse('2026-12-19T12:00:00Z');
  const MIN = 60_000;

  function world(opts: Parameters<typeof JudgmentFixture.create>[0] = {}) {
    const fx = JudgmentFixture.create({ now: T0, ...opts });
    const open = async () => {
      const h = await harness({ handle: fx.handle, clock: new VirtualClock(T0 + 3_600_000) });
      h.services.settings.override({ ...h.services.settings.get(), timeZone: 'Asia/Tokyo' });
      await h.login();
      return async (query = '') =>
        (await h.json<ChatLog>(`/api/entities/${fx.entityId}/messages${query}`)).body;
    };
    return { fx, open };
  }

  it('comes with why she answered or not, though the web UI hides the reasons', async () => {
    const { fx, open } = world();
    const acheng = fx.member({ nickname: '阿澄' });
    const low: ThresholdRecord = {
      ...effectiveThreshold({ base: 0.8, share: 0, speaker: 0, cap: 0.9 }),
      score: 0.1,
      pass: false,
    };
    const judge = (
      n: number,
      decision: 'silent' | 'called' | 'chime' | 'covered',
      turnId: string | null,
    ) => {
      const row = fx.say(acheng, { at: T0 + n * MIN, text: `第${n}句` });
      insertCraftedLog(fx, {
        id: `jlog_${n}`,
        createdAt: row.createdAt,
        judged: [row],
        questions: [{ family: 'to_self', m: `m${row.seq}` }],
        thresholds: { [`to.self.m${row.seq}`]: low },
        decisions: { [row.id]: decision },
      });
      fx.handle.db
        .update(judgmentPoints)
        .set({ turnId, signal: decision === 'called' ? 'at' : null })
        .where(eq(judgmentPoints.messageId, row.id))
        .run();
      return row;
    };
    judge(1, 'silent', null);
    const called = judge(2, 'called', 'trn_1');
    fx.say('self', { at: T0 + 2.5 * MIN, text: '在', quote: called.id, turnId: 'trn_1' });
    judge(3, 'called', null);
    judge(4, 'chime', null);
    fx.say(acheng, { at: T0 + 5 * MIN, text: '没判断过' });
    // The turn it was found covered in answers others, or never began.
    judge(6, 'covered', 'trn_2');

    const { messages: said, more, turns } = await (await open())();
    expect(more).toBe(false);
    expect(turns).toEqual([]);
    expect(said[0]).toEqual({
      id: 'm1',
      at: '2026-12-19T21:01',
      uid: 'u1',
      from: '阿澄',
      self: false,
      quote: null,
      text: '第1句',
      recalled: false,
      reason: JUDGMENT_REASON_TEXTS.not_wake,
      turnId: null,
    });
    expect(said[2]).toMatchObject({
      uid: 'u0',
      from: '艾可',
      self: true,
      quote: '阿澄：第2句',
      reason: null,
      turnId: 'trn_1',
    });
    expect(said.map((m) => m.reason)).toEqual([
      JUDGMENT_REASON_TEXTS.not_wake,
      JUDGMENT_REASON_TEXTS.at,
      null,
      '该回，但没有开始回复。',
      '角色想插话，正在等时机。',
      null,
      JUDGMENT_REASON_TEXTS.covered,
    ]);
    expect([said[1]?.turnId, said[6]?.turnId]).toEqual(['trn_1', null]);
  });

  it('is cut to a range of whole minutes in the time zone of the app', async () => {
    const { fx, open } = world({ chatType: 'dm' });
    const acheng = fx.member({ nickname: '阿澄' });
    for (const [at, text] of [
      [T0 - 1, '前'],
      [T0, '始'],
      [T0 + 2 * MIN - 1, '终'],
      [T0 + 2 * MIN, '后'],
    ] as const) {
      fx.say(acheng, { at, text });
    }
    const read = await open();
    const said = async (query: string) => (await read(query)).messages.map((m) => m.text).join('');
    expect(await said('?from=2026-12-19T21:00&to=2026-12-19T21:01')).toBe('始终');
    expect(await said('?from=2026-12-19%2021:00')).toBe('始终后');
    expect(await said('?to=2026-12-19T20:59')).toBe('前');
    expect(await said('?from=2026-12-20T00:00')).toBe('');
    for (const query of ['?from=昨天', '?to=1766145600000', '?since=2026-12-19T21:00']) {
      expect(await read(query), query).toMatchObject({ error: expect.any(String) });
    }
  });

  it('shows the newest and says that there are more', async () => {
    const { fx, open } = world();
    const acheng = fx.member({ nickname: '阿澄' });
    for (let n = 1; n <= 51; n += 1) fx.say(acheng, { at: T0 + n, text: `${n}` });
    fx.say(acheng, { at: T0 + 60, text: '长'.repeat(501) });
    const read = await open();
    const { messages: said, more } = await read();
    expect(more).toBe(true);
    expect([said.length, said[0]?.text]).toEqual([50, '3']);
    expect((await read('?limit=52')).more).toBe(false);
    expect((await read('?limit=2')).messages.map((m) => m.text.length)).toEqual([2, 500]);
    expect(await read('?limit=201')).toMatchObject({ error: expect.any(String) });
    expect(said.at(-1)?.text).toBe(`${'长'.repeat(499)}…`);
  });

  it('has the turns of its messages whenever they ended, and no other from after it', async () => {
    const { h, chat, entityId, write, result } = await talk([sendCall('来了'), { text: '在' }]);
    const minute = (at: number) => new Date(at).toISOString().slice(0, 16);
    h.services.settings.override({ ...h.services.settings.get(), timeZone: 'UTC' });
    const asked = h.clock.now();
    await mentionBot(h, chat, 'G_1');
    await h.services.gateway.whenIdle(entityId);
    await result(await write('在吗'));
    // The turns of a chat that was removed have lost it.
    h.handle.db
      .update(turnSnapshots)
      .set({ createdAt: asked + 20 * MIN, entityId: null })
      .where(eq(turnSnapshots.triggerType, 'addressed'))
      .run();
    h.handle.db
      .update(turnSnapshots)
      .set({ createdAt: asked + 20 * MIN })
      .where(eq(turnSnapshots.triggerType, 'owner'))
      .run();
    const { body } = await h.json<ChatLog>(
      `/api/entities/${entityId}/messages?to=${minute(asked + MIN)}`,
    );
    expect(body.turns).toMatchObject([{ trigger: 'addressed', outcome: 'completed', sent: 1 }]);
    const turnId = body.turns[0]?.id;
    // Nothing is judged without a judgment model.
    expect(body.messages.map((m) => [m.self, m.reason, m.turnId])).toEqual([
      [false, null, null],
      [false, null, null],
      [true, null, turnId],
    ]);
    expect((await h.request('/api/entities/ent_none/messages')).status).toBe(404);
  });

  it('has the turns of its messages, however many others the chat had since', async () => {
    const { h, chat, entityId } = await talk([sendCall('来了')]);
    await mentionBot(h, chat, 'G_1');
    await h.services.gateway.whenIdle(entityId);
    const row = h.handle.db.select().from(turnSnapshots).get();
    if (!row) throw new Error('no turn was recorded');
    for (let n = 1; n <= 201; n += 1) {
      const createdAt = row.createdAt + n * MIN;
      h.handle.db
        .insert(turnSnapshots)
        .values({
          ...row,
          id: `trn_wakeup_${n}`,
          triggerType: 'wakeup',
          sentMessageIdsJson: '[]',
          createdAt,
        })
        .run();
    }
    const { turns } = (await h.json<ChatLog>(`/api/entities/${entityId}/messages`)).body;
    // The newest 200 others, after the one that answered.
    expect(turns).toHaveLength(201);
    expect(turns[0]).toMatchObject({ id: row.id, trigger: 'addressed', sent: 1 });
    expect(turns[1]?.id).toBe('trn_wakeup_2');
    expect(turns.at(-1)?.id).toBe('trn_wakeup_201');
  });
});
