import fs from 'node:fs';
import type { Server } from 'node:net';
import path from 'node:path';
import type { FileFolder } from '@eku-pi/shared';
import pino from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { listenOnLocalSocket, localSocketPath } from '../control/local-socket.js';
import { personas } from '../db/schema.js';
import type { LoggedMessage } from '../ops/chat-log.js';
import type { TurnSummary } from '../ops/turns.js';
import {
  addGroupEntity,
  FAKE_PROVIDER,
  loggedIn,
  mentionBot,
  pngBytes,
  seedChat,
  sendCall,
} from '../test-harness/api-fixture.js';
import { createFakeLLMProvider, type FakeLLMResponsePlan } from '../test-harness/fake-llm.js';
import type { ServerHarness } from '../test-harness/server-harness.js';
import { type EkuIo, GUIDE, runEku, USAGE } from './eku.js';
import { EkuClient } from './eku-client.js';
import { messagesText } from './eku-text.js';

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

/** The command against a running server, with one group whose model answers from the script. */
async function setup(script: FakeLLMResponsePlan[] = []) {
  const fake = createFakeLLMProvider({ providerId: FAKE_PROVIDER, modelId: 'm1', script });
  const h = await loggedIn({ fakes: [fake.registration] });
  const chat = await seedChat(h);
  const { entityId, groupId } = await addGroupEntity(h, chat, 'G_1');
  const eku = await commandOf(h);
  return { h, chat, entityId, groupId, eku };
}

async function commandOf(h: ServerHarness) {
  const socketPath = localSocketPath(h.config.dataDir);
  const server = listenOnLocalSocket(h.app, socketPath, pino({ level: 'silent' }));
  servers.push(server);
  await new Promise((resolve) => server.once('listening', resolve));
  return (args: string[], stdin: Buffer | string = '') => run(args, socketPath, stdin);
}

async function run(
  args: string[],
  socketPath: string,
  stdin: Buffer | string = '',
  startWaitMs = 0,
) {
  const out: Uint8Array[] = [];
  let err = '';
  const io: EkuIo = {
    stdout: (text) => out.push(Buffer.from(text)),
    stdoutBytes: (chunk) => out.push(chunk),
    stderr: (text) => {
      err += text;
    },
    stdin: async () => Buffer.from(stdin),
    env: {},
    cwd: '.',
    now: () => 0,
  };
  const code = await runEku(args, io, new EkuClient(socketPath, io.stderr, startWaitMs));
  const bytes = Buffer.concat(out);
  return { code, bytes, out: bytes.toString('utf8'), err };
}

describe('eku api', () => {
  it('reads and changes what the pages do, without a login', async () => {
    const { h, eku } = await setup();
    const listed = await eku(['api', 'GET', 'personas']);
    expect(listed).toMatchObject({ code: 0, err: '' });
    const [persona] = (JSON.parse(listed.out) as { personas: Array<{ id: string }> }).personas;
    for (const route of ['api/personas', '/api/personas']) {
      expect((await eku(['api', 'get', route])).out).toBe(listed.out);
    }

    const name = '她说："好"\n$HOME \\ 100%';
    const changed = await eku(
      ['api', 'PATCH', `personas/${persona?.id}`, '-'],
      JSON.stringify({ name }),
    );
    expect(changed).toMatchObject({ code: 0, err: '' });
    expect(h.handle.db.select({ name: personas.name }).from(personas).all()).toEqual([{ name }]);
    // The shell of ssh splits an argument at its spaces.
    await eku(['api', 'PATCH', `personas/${persona?.id}`, '{"name":', '"小助手"}']);
    expect(h.handle.db.select({ name: personas.name }).from(personas).all()).toEqual([
      { name: '小助手' },
    ]);
  });

  it('says what was wrong with a request', async () => {
    const { eku } = await setup();
    const refused = await eku(['api', 'POST', 'wakeups', '{}']);
    expect(refused).toMatchObject({ code: 1, out: '' });
    expect(refused.err).toContain('参数校验失败（400）');
    expect(refused.err).toContain('"path":["prompt"]');
    for (const [method, route] of [
      ['GET', 'personas/per_1'],
      ['PUT', 'users/usr_1'],
    ] as const) {
      const gone = await eku(['api', method, route]);
      expect(gone.code).toBe(1);
      expect(gone.err).toContain(`没有这个接口：${method} /api/${route}`);
    }
    // It would never end.
    expect((await eku(['api', 'GET', 'transcript/live?entityId=x'])).err).toContain('eku messages');

    for (const args of [
      ['api'],
      ['api', 'GET'],
      ['api', 'FETCH', 'personas'],
      ['api', 'PATCH', 'personas/x', '{name:小}'],
      ['api', 'GET', 'C:/Program Files/Git/api/personas'],
    ]) {
      const wrong = await eku(args);
      expect([wrong.code, wrong.out], args.join(' ')).toEqual([2, '']);
      expect(wrong.err).toContain(USAGE);
    }
  });

  it('takes a question in Chinese, and a file with the marks of Windows', async () => {
    const { h, chat, entityId, eku } = await setup();
    await mentionBot(h, chat, 'G_1', '晚上吃 饺子');
    const found = await eku(['api', 'GET', `transcript/search?q=吃 饺子&entityId=${entityId}`]);
    expect(found).toMatchObject({ code: 0, err: '' });
    expect(found.out).toContain('晚上吃 饺子');

    const at = '2027-01-01T00:00';
    const body = `\uFEFF${JSON.stringify({ entityId, at, prompt: '说新年快乐' })}\r\n`;
    h.services.settings.override({ ...h.services.settings.get(), timeZone: 'UTC' });
    expect(await eku(['api', 'POST', 'wakeups', '-'], body)).toMatchObject({ code: 0, err: '' });
    expect((await eku(['api', 'GET', 'wakeups'])).out).toContain(`${Date.parse(`${at}Z`)}`);
  });

  it('passes files through as they are', async () => {
    const { eku } = await setup();
    const png = await pngBytes();
    const upload = await eku(['upload', 'sticker', '猫 猫.png'], png);
    expect(upload).toMatchObject({ code: 0, err: '' });
    const uploadId = upload.out.trim();
    const pack = JSON.parse(
      (await eku(['api', 'POST', 'sticker-packs', '{"name":"猫","description":"猫猫"}'])).out,
    ) as { id: string };
    const added = await eku([
      'api',
      'POST',
      `sticker-packs/${pack.id}/stickers`,
      JSON.stringify({ uploadId, shortCode: '猫', description: '一只猫' }),
    ]);
    expect(added).toMatchObject({ code: 0, err: '' });
    const { contentId } = JSON.parse(added.out) as { contentId: string };
    expect((await eku(['api', 'GET', `media/${contentId}/file`])).bytes.equals(png)).toBe(true);
    expect((await eku(['upload', 'sticker', '空.png'])).code).toBe(2);
  });

  it('puts a file into the shared area, for every chat', async () => {
    const { eku } = await setup();
    expect(await eku(['put', '新年 1.txt'], '新年快乐')).toMatchObject({
      code: 0,
      out: '已经放进共享区域，路径是 /shared/新年 1.txt\n',
      err: '',
    });
    // The same name and size again is another file, but the very same one is not kept twice.
    expect((await eku(['put', '新年 1.txt'], '元旦快乐')).out).toBe(
      '已经放进共享区域，路径是 /shared/新年 1 (2).txt\n',
    );
    expect((await eku(['put', '新年 1.txt'], '元旦快乐')).out).toBe(
      '共享区域里已经有同样的文件，路径是 /shared/新年 1 (2).txt\n',
    );
    const contentOf = async (file: string) =>
      (await eku(['api', 'GET', `files/shared/content?path=${file}`])).out;
    expect(await contentOf('新年 1 (2).txt')).toBe('元旦快乐');
    await eku(['put', '图'], '一');
    await eku(['put', '图#1'], '二');
    expect(await contentOf('图#1')).toBe('二');
    expect((await eku(['put'], '一')).code).toBe(2);
  });

  it('puts a file into the workspace of one chat', async () => {
    const { h, entityId, eku } = await setup();
    const { out } = await eku(['put', 'G_1', 'a.txt'], '一');
    expect(out).toMatch(/^已经放进「.*G_1.*」的工作区，路径是 a\.txt\n$/);
    const namesIn = async (place: string) =>
      (await h.json<FileFolder>(`/api/files/${place}`)).body.entries.map((entry) => entry.name);
    expect(await namesIn(entityId)).toEqual(['a.txt']);
    expect(await namesIn('shared')).toEqual([]);
    expect((await eku(['put', '没有这个', 'a.txt'], '一')).err).toContain(
      '没有「没有这个」这个对话',
    );
    // The name of the file was forgotten.
    expect(await eku(['put', entityId], '一')).toMatchObject({
      code: 2,
      err: expect.stringContaining(`「${entityId}」是一个对话，后面还要写文件名`),
    });
  });
});

describe('eku say', () => {
  it('waits for the answer', async () => {
    const { h, chat, entityId, eku } = await setup([{ text: '刚才在想\n晚饭' }, { text: '在' }]);
    const first = await eku(['say', 'G_1', '怎么', '不说话']);
    expect(first).toMatchObject({ code: 0, err: '' });
    expect(first.out).toMatch(
      /^后台消息已经交给「小助手」，编号 own_\w+。.+\n\n角色的回答：\n {2}刚才在想\n {2}晚饭\n$/,
    );
    expect(chat.adapter.outbound).toEqual([]);
    const second = await eku(['say', 'G_1', '-'], '- 还在\r\n吗\r\n');
    expect(second.out).toContain('角色的回答：\n  在\n');
    const { body } = await h.json(`/api/transcript?entityId=${entityId}`);
    expect(JSON.stringify(body)).toContain('怎么 不说话');
    expect(JSON.stringify(body)).toContain(JSON.stringify('- 还在\n吗').slice(1, -1));
  });

  it('shows a draft with the commands that answer it', async () => {
    const { chat, eku } = await setup([
      {
        toolCalls: [
          { name: 'send_message', arguments: { text: '大家好\n新年快乐', continue: true } },
        ],
      },
      sendCall('再说一句'),
      { text: '知道了' },
    ]);
    const first = await eku(['say', 'G_1', '去打个招呼']);
    expect(first).toMatchObject({ code: 0, err: '' });
    expect(first.out).toMatch(
      /还没有发：\n\n {2}大家好\n {2}新年快乐\n\n同意：eku approve apv_\w+\n不发：/,
    );
    expect(chat.adapter.outbound).toEqual([]);
    expect((await eku(['status'])).out).toMatch(
      /还没有发：\n\n {6}大家好\n {6}新年快乐\n\n {4}起因是后台消息 own_\w+：去打个招呼\n {4}同意：/,
    );
    // Another word to her would turn the draft down.
    const early = await eku(['say', 'G_1', '还有']);
    expect(early).toMatchObject({ code: 1, out: '' });
    expect(early.err).toMatch(/等确认.+\n\n.+\n\n {2}大家好\n {2}新年快乐\n\n起因是/);

    const [, approve = ''] = /eku (approve .+)/.exec(first.out) ?? [];
    const second = await eku(approve.split(' '));
    expect(second.out).toContain('再说一句');
    expect(chat.adapter.outbound.map((m) => m.request.text)).toEqual(['大家好\n新年快乐']);
    const late = await eku(approve.split(' '));
    expect(late).toMatchObject({ code: 1, out: '' });
    expect(late.err).toContain('已经不用确认了');

    const [, reject = ''] = /eku (reject .+)/.exec(second.out) ?? [];
    const done = await eku(reject.split(' '));
    expect(done).toMatchObject({
      code: 0,
      out: '角色的回答：\n  知道了\n\n发到聊天里的消息：\n- 大家好\n  新年快乐\n',
    });
    const id = /own_\w+/.exec(first.out)?.[0] ?? '';
    expect((await eku(['result', id])).out).toBe(done.out);
  });

  it('tells why nothing went out', async () => {
    const { eku } = await setup([
      { toolCalls: [{ name: 'send_message', arguments: { text: '你好', reply_to: 'm99' } }] },
      { text: '' },
    ]);
    const { code, out } = await eku(['say', 'G_1', '打个招呼']);
    expect(code).toBe(0);
    expect(out).toContain('没有发到聊天里：这里不能引用消息');
    const [, route = ''] = /eku api GET '(.+)'/.exec(out) ?? [];
    const turn = JSON.parse((await eku(['api', 'GET', route])).out) as { items: unknown[] };
    expect(turn.items).toHaveLength(1);
  });

  it('fails with the reason', async () => {
    const { chat, h, eku } = await setup([{ errorMessage: 'the model is gone', status: 404 }]);
    const failed = await eku(['say', 'G_1', '在吗']);
    expect(failed.code).toBe(1);
    expect(failed.out).toContain('没有完成：');
    expect(failed.out).toContain('the model is gone');
    expect((await eku(['result', 'own_none'])).err).toContain('没有这条后台消息');
    expect((await eku(['say', 'G_1'])).code).toBe(2);
    expect(await eku(['say', 'G_1', ' '])).toMatchObject({ code: 1, out: '' });
    h.services.gateway.unregisterAdapter(chat.accountId);
    expect((await eku(['say', 'G_1', '在吗'])).err).toContain('机器人账号没有连接');
  });
});

describe('the chat of a command', () => {
  it('is named by its id, its name or a part of it', async () => {
    const { h, chat, entityId, groupId, eku } = await setup();
    const other = await addGroupEntity(h, chat, 'G_2');
    const rename = async (groupId: string, name: string) =>
      expect((await h.request(`/api/groups/${groupId}`, 'PATCH', { name })).status).toBe(200);
    await rename(groupId, '猫猫群');
    await rename(other.groupId, '猫猫群二');

    const titleOf = async (name: string) => (await eku(['messages', name])).out.split('\n')[0];
    expect(await titleOf(entityId)).toBe('猫猫群，1 条消息');
    expect(await titleOf('猫猫群')).toBe('猫猫群，1 条消息');
    expect(await titleOf('群二')).toBe('猫猫群二，1 条消息');
    const both = await eku(['messages', '猫']);
    expect(both).toMatchObject({ code: 1, out: '' });
    expect(both.err).toContain('有几个对话都符合');
    expect(both.err).toContain(`${other.entityId} 猫猫群二`);
    const none = await eku(['messages', '狗']);
    expect(none.err).toContain('没有「狗」这个对话');
    expect(none.err).toContain(`${entityId} 猫猫群`);
  });
});

describe('eku status and messages', () => {
  it('tell how everything runs and what became of a message', async () => {
    const { h, chat, entityId, eku } = await setup([sendCall('来了')]);
    await mentionBot(h, chat, 'G_1');
    await h.services.gateway.whenIdle(entityId);
    const status = await eku(['status']);
    expect(status).toMatchObject({ code: 0, err: '' });
    expect(status.out).toContain('测试号：已停止');
    expect(status.out).toMatch(new RegExp(`${entityId} .+：群聊，账号 测试号，角色 小助手`));
    expect(status.out).toMatch(/：唤醒，发了 1 条消息（trn_\w+）\n/);

    const said = await eku(['messages', entityId, '--last', '1']);
    // Going on from the minute of this one would show it again.
    expect(said.out).toMatch(/^.+，1 条消息\n更早的消息没有列出。加大 --last（最多 200）\n\n/);
    expect(said.out).toMatch(/ m\d+ u0 小助手：来了\n {6}→ 唤醒，发了 1 条消息（trn_\w+）\n/);
    expect(
      (await eku(['messages', entityId, '--from', '2020-01-01T00:00', '--to', '2020-01-02T00:00']))
        .out,
    ).toContain('没有消息');
    expect((await eku(['messages', entityId, '--from', '昨天'])).code).toBe(1);
    for (const args of [
      ['messages'],
      ['messages', entityId, '--last', '0'],
      ['messages', entityId, '--since', '1'],
      ['status', 'x'],
    ]) {
      expect((await eku(args)).code, args.join(' ')).toBe(2);
    }
  });
});

describe('messagesText', () => {
  const chat = { name: '猫猫群', atOnly: false };
  const turn: TurnSummary = {
    id: 'trn_1',
    entityId: 'ent_1',
    at: '2026-12-26T15:05',
    trigger: 'wakeup',
    outcome: 'completed',
    error: null,
    sent: 0,
    refusal: null,
  };
  const said = (n: number, over: Partial<LoggedMessage> = {}): LoggedMessage => ({
    id: `m${n}`,
    at: `2026-12-26T15:0${n}`,
    uid: 'u1',
    from: '阿澄',
    self: false,
    quote: null,
    text: `第${n}句`,
    recalled: false,
    reason: null,
    turnId: null,
    ...over,
  });

  it('begins a line with an arrow only for its own notes', () => {
    const text = '在吗\n→ @ 了角色。出错了';
    const messages = [said(1, { text }), said(2, { reason: '@ 了角色。', turnId: 'trn_1' })];
    expect(messagesText(chat, { messages, turns: [turn], more: false })).toBe(
      [
        '猫猫群，2 条消息\n',
        '2026-12-26',
        '15:01 m1 u1 阿澄：在吗 → @ 了角色。出错了',
        '15:02 m2 u1 阿澄：第2句',
        '      → @ 了角色。角色看了以后没有说话（trn_1）\n',
      ].join('\n'),
    );
  });

  it('shows the turns of a time without messages', () => {
    const none = { messages: [], more: false };
    expect(messagesText(chat, { ...none, turns: [] })).toMatch(/^猫猫群 .+没有消息.+\n$/);
    expect(messagesText(chat, { ...none, turns: [turn] })).toMatch(
      /没有消息.+\n\n2026-12-26\n15:05 → 定时唤醒，角色看了以后没有说话（trn_1）\n$/,
    );
  });

  it('says how to see older messages', () => {
    const messages = [said(1), said(2)];
    expect(messagesText(chat, { messages, turns: [], more: true })).toContain(
      '或者用 --to 2026-12-26T15:01 往前看\n',
    );
  });

  it('does not claim that a turn without a record still runs', () => {
    const messages = [said(1, { turnId: 'trn_2' })];
    expect(messagesText(chat, { messages, turns: [], more: false })).toContain('或者没有留下记录');
  });
});

describe('eku', () => {
  it('prints the guide without a server, and says when it reaches none', async () => {
    const nowhere = localSocketPath(path.join(import.meta.dirname, 'nowhere'));
    const guide = fs.readFileSync(GUIDE, 'utf8');
    const [help, routes] = [await run(['help'], nowhere), await run(['help', 'api'], nowhere)];
    expect(help.out + routes.out).toBe(guide);
    expect(routes.out).toMatch(/^## 所有接口\n/);
    for (const args of [[], ['--help']]) expect(await run(args, nowhere)).toEqual(help);
    expect((await run(['help', 'say'], nowhere)).code).toBe(2);

    const down = await run(['status'], nowhere);
    expect(down).toMatchObject({ code: 1, out: '' });
    expect(down.err).toContain('连不上 Eku π');
    expect((await run(['stop'], nowhere)).code).toBe(2);
  });

  it('has every route and command in the guide', async () => {
    const h = await loggedIn();
    const served = h.app.routes
      .filter(({ method, path: route }) => method !== 'ALL' && route.startsWith('/api/'))
      .map(({ method, path: route }) =>
        `${method} ${route.slice('/api/'.length)}`.replace(/(:\w+)\{.+?\}/g, '$1'),
      );
    const guide = fs.readFileSync(GUIDE, 'utf8');
    const listed = [...guide.matchAll(/^- `([A-Z]+) (\S+)`：/gm)].map(
      // The app writes :id, or :index{[0-9]+}.
      ([, method, route]) => `${method} ${route?.replace(/\{(\w+)\}/g, ':$1')}`,
    );
    expect(listed.toSorted()).toEqual([...new Set(served)].toSorted());
    for (const [, command] of USAGE.matchAll(/^ {2}eku (\w+)/gm)) {
      expect(guide).toContain(`eku ${command}`);
    }
  });

  it('waits for a server that is starting', async () => {
    const h = await loggedIn();
    const socketPath = localSocketPath(h.config.dataDir);
    const asked = run(['status'], socketPath, '', 10_000);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await commandOf(h);
    const { code, out, err } = await asked;
    expect(code).toBe(0);
    expect(out).toMatch(/^Eku π /);
    expect(err).toBe('程序还没有启动好，等一会儿……\n');
  });
});
