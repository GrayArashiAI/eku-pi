import type {
  OwnerMessage,
  TranscriptConversation,
  TranscriptLive,
  TranscriptPage,
  TranscriptSearchPage,
} from '@eku-pi/shared';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { providerModels } from '../db/schema.js';
import {
  addGroupEntity,
  type Chat,
  FAKE_PROVIDER,
  insertFakeProvider,
  insertProviderRow,
  loggedIn,
  mentionBot,
  pngBytes,
  seedChat,
  sendCall,
} from '../test-harness/api-fixture.js';
import { createFakeLLMProvider } from '../test-harness/fake-llm.js';
import type { ServerHarness } from '../test-harness/server-harness.js';

const ALT_PROVIDER = 'prv_alt';

function modelRowId(h: ServerHarness, providerId: string, modelId: string): string {
  const row = h.handle.db
    .select({ id: providerModels.id })
    .from(providerModels)
    .where(and(eq(providerModels.providerId, providerId), eq(providerModels.modelId, modelId)))
    .get();
  if (!row) throw new Error(`no model ${providerId}/${modelId}`);
  return row.id;
}

describe('turns and runtime invalidation', () => {
  it('shows a turn with its prompt, and rebuilds the prompt after a persona change', async () => {
    const fake = createFakeLLMProvider({
      providerId: FAKE_PROVIDER,
      modelId: 'm1',
      script: [sendCall('来了'), sendCall('又来了')],
    });
    const h = await loggedIn({ fakes: [fake.registration] });
    const chat = await seedChat(h);
    const { entityId } = await addGroupEntity(h, chat, 'G_1');

    await mentionBot(h, chat, 'G_1');
    await h.services.gateway.whenIdle(entityId);
    expect(chat.adapter.outbound.map((o) => o.request.text)).toEqual(['来了']);

    const recent = await h.json<{
      turns: Array<{ id: string; outcome: string; entityId: string }>;
    }>('/api/overview/turns');
    expect(recent.body.turns).toHaveLength(1);
    expect(recent.body.turns[0]).toMatchObject({ entityId, outcome: 'completed' });
    const turnId = recent.body.turns[0]?.id ?? '';
    const detail = await h.json<{ turn: { id: string }; systemPromptText: string }>(
      `/api/turns/${turnId}`,
    );
    expect(detail.status).toBe(200);
    expect(detail.body.turn.id).toBe(turnId);
    expect(detail.body.systemPromptText).toContain('小助手');
    expect(fake.capturedRequests[0]?.systemPrompt).toContain(detail.body.systemPromptText);
    expect((await h.request('/api/turns/turn_missing')).status).toBe(404);

    expect(
      (
        await h.request(`/api/personas/${chat.personaId}`, 'PATCH', {
          systemPrompt: '你是改过设定的小助手。',
        })
      ).status,
    ).toBe(200);
    await mentionBot(h, chat, 'G_1', '小助手还在吗');
    await h.services.gateway.whenIdle(entityId);
    expect(fake.capturedRequests).toHaveLength(2);
    expect(fake.capturedRequests[0]?.systemPrompt).not.toContain('你是改过设定的小助手。');
    // The stored session had the old prompt, so the turn runs in a new session that holds only
    // the new one, and the batch carries the earlier chat as context.
    const second = fake.capturedRequests[1];
    expect(second?.systemMessages).toHaveLength(1);
    expect(second?.systemSections.preamble).toContain('\n\n你是改过设定的小助手。');
    const users = second?.messages.filter((m) => m.role === 'user') ?? [];
    expect(users).toHaveLength(1);
    const batch = JSON.stringify(users[0]?.content);
    expect(batch).toContain('小助手在吗');
    expect(batch).toContain('来了');
    expect(batch).toContain('小助手还在吗');

    const page = await h.json<TranscriptPage>(`/api/transcript?entityId=${entityId}`);
    const turns = page.body.items.filter((i) => i.turn !== null);
    expect(turns.map((i) => i.turn?.outcome)).toEqual(['completed', 'completed']);
    // Each opens a session of its own.
    expect(turns.map((i) => i.sessionStart)).toEqual([true, true]);
    const place = await h.json(`/api/transcript/message?entityId=${entityId}&messageId=m1`);
    expect(place.body).toEqual({ turnId });
    const named = await h.json<TranscriptPage>(`/api/transcript?turnId=${turnId}`);
    expect(named.body).toMatchObject({ entityId, olderCursor: null, newerCursor: null });

    const q = encodeURIComponent(' 小助手在 ');
    const search = await h.json<TranscriptSearchPage>(`/api/transcript/search?q=${q}`);
    expect(search.body).toEqual({
      hits: [
        {
          id: expect.any(String),
          entityId,
          at: expect.any(Number),
          authorName: expect.any(String),
          text: expect.stringContaining('小助手在吗'),
        },
      ],
      cursor: null,
    });
    const hit = search.body.hits[0]?.id;
    expect((await h.json(`/api/transcript/search/${hit}`)).body).toEqual({
      turnId,
      messageId: 'm2',
    });
    expect((await h.request('/api/transcript/search/msg_none')).status).toBe(404);
  });

  it('puts the name of the owner into the prompt once one is set', async () => {
    const fake = createFakeLLMProvider({
      providerId: FAKE_PROVIDER,
      modelId: 'm1',
      script: [sendCall('一'), sendCall('二'), sendCall('三'), sendCall('四')],
    });
    const h = await loggedIn({ fakes: [fake.registration] });
    const chat = await seedChat(h);
    await h.request(`/api/personas/${chat.personaId}`, 'PATCH', {
      systemPrompt: '你是{{name}}，主人是{{owner}}。',
    });
    const { entityId } = await addGroupEntity(h, chat, 'G_1');
    const ask = async () => {
      await mentionBot(h, chat, 'G_1');
      await h.services.gateway.whenIdle(entityId);
      const request = fake.capturedRequests.at(-1);
      return {
        preamble: request?.systemSections.preamble,
        earlierTurns: request?.messages.filter((m) => m.role === 'assistant').length,
      };
    };
    const withoutOwner = async () =>
      (await h.json<{ accountsWithoutOwner: string[] }>('/api/overview')).body.accountsWithoutOwner;

    expect((await ask()).preamble).toContain('你是小助手，主人是（名字未知）。');
    expect(await withoutOwner()).toHaveLength(1);

    const { users } = (await h.json<{ users: Array<{ id: string }> }>('/api/users')).body;
    const patch = (body: Record<string, unknown>) =>
      h.request(`/api/users/${users[0]?.id}`, 'PATCH', body);
    await patch({ isOperator: true });
    expect(await withoutOwner()).toEqual([]);
    expect(await ask()).toEqual({
      preamble: expect.stringContaining('主人是小红。'),
      earlierTurns: 0,
    });

    // How she calls the owner is not in the prompt, so her session goes on.
    await patch({ salutation: '红姐' });
    expect((await ask()).earlierTurns).toBe(1);

    await patch({ displayName: '大红' });
    expect(await ask()).toEqual({
      preamble: expect.stringContaining('主人是大红。'),
      earlierTurns: 0,
    });
  });

  it('gives what the owner writes a turn of its own, answered in text', async () => {
    const fake = createFakeLLMProvider({
      providerId: FAKE_PROVIDER,
      modelId: 'm1',
      script: [{ text: '刚才在想晚饭' }],
    });
    const h = await loggedIn({ fakes: [fake.registration] });
    const chat = await seedChat(h);
    const { entityId } = await addGroupEntity(h, chat, 'G_1');
    const url = `/api/entities/${entityId}/owner-messages`;
    // The answer is shown here, so it does not matter whether QQ can be reached.
    Object.assign(chat.adapter, { canReach: async () => false });

    const sent = await h.json<OwnerMessage>(url, 'POST', { text: '怎么不说话' });
    expect(sent.status).toBe(201);
    await h.services.gateway.whenIdle(entityId);
    const page = await h.json<TranscriptPage>(`/api/transcript?entityId=${entityId}`);
    expect(page.body.ownerMessages).toEqual([]);
    const turn = page.body.items.find((i) => i.turn !== null);
    expect(turn?.turn).toMatchObject({ triggerType: 'owner', uncalledSendAnomaly: false });
    expect(turn?.steps.find((s) => s.kind === 'text')).toMatchObject({ text: '刚才在想晚饭' });
    expect(chat.adapter.outbound).toEqual([]);

    expect((await h.request(`${url}/${sent.body.id}`, 'DELETE')).status).toBe(409);
    expect((await h.request(url, 'POST', { text: ' \n' })).status).toBe(400);
    expect(
      (await h.request('/api/entities/ent_missing/owner-messages', 'POST', { text: '在吗' }))
        .status,
    ).toBe(404);
    h.services.gateway.unregisterAdapter(chat.accountId);
    expect((await h.request(url, 'POST', { text: '在吗' })).status).toBe(409);
    await h.request(`/api/entities/${entityId}`, 'PATCH', { enabled: false });
    expect((await h.request(url, 'POST', { text: '在吗' })).status).toBe(409);
    expect(h.services.gateway.ownerMessages(entityId)).toEqual([]);
  });

  it('sends what the owner lets through from a turn that answers the owner', async () => {
    const fake = createFakeLLMProvider({
      providerId: FAKE_PROVIDER,
      modelId: 'm1',
      script: [
        {
          toolCalls: [{ name: 'send_message', arguments: { text: '大家好', continue: true } }],
        },
        sendCall('再说一句'),
        { text: '知道了' },
      ],
    });
    const h = await loggedIn({ fakes: [fake.registration] });
    const chat = await seedChat(h);
    const { entityId } = await addGroupEntity(h, chat, 'G_1');
    const { gateway } = h.services;
    const asked = async () => {
      await vi.waitFor(() => expect(gateway.pendingSend(entityId)).not.toBeNull());
      const page = await h.json<TranscriptPage>(`/api/transcript?entityId=${entityId}`);
      return page.body.approval;
    };
    const answer = (id: string | undefined, approved: boolean) =>
      h.request(`/api/entities/${entityId}/send-approvals/${id}`, 'POST', { approved });

    await h.request(`/api/entities/${entityId}/owner-messages`, 'POST', { text: '打个招呼' });
    const first = await asked();
    expect(first).toMatchObject({ text: '大家好', quote: null, attachments: [] });
    expect(chat.adapter.outbound).toEqual([]);
    expect((await h.request(`/api/entities/${entityId}/send-approvals/x`, 'POST', {})).status).toBe(
      400,
    );
    expect((await answer(first?.id, true)).status).toBe(200);
    expect((await answer(first?.id, false)).status).toBe(409);

    const second = await asked();
    expect(second).toMatchObject({ text: '再说一句' });
    expect((await answer(second?.id, false)).status).toBe(200);
    await gateway.whenIdle(entityId);
    expect(chat.adapter.outbound.map((m) => m.request.text)).toEqual(['大家好']);
    const page = await h.json<TranscriptPage>(`/api/transcript?entityId=${entityId}`);
    expect(page.body.approval).toBeNull();
    const steps = page.body.items.flatMap((i) => i.steps);
    expect(steps.filter((s) => s.kind === 'tool').map((s) => s.result?.bounced)).toEqual([
      false,
      true,
    ]);
    expect(steps.at(-1)).toMatchObject({ kind: 'text', text: '知道了' });
  });

  it('shows a turn step by step while it runs and once it is over', async () => {
    const fake = createFakeLLMProvider({
      providerId: FAKE_PROVIDER,
      modelId: 'm1',
      script: [sendCall('来了'), { hang: true }],
    });
    const h = await loggedIn({ fakes: [fake.registration] });
    const chat = await seedChat(h);
    const { entityId } = await addGroupEntity(h, chat, 'G_1');
    const read = () => h.json<TranscriptPage>(`/api/transcript?entityId=${entityId}`);
    expect((await read()).body.items).toEqual([]);

    await mentionBot(h, chat, 'G_1');
    await h.services.gateway.whenIdle(entityId);
    const done = (await read()).body.items.find((i) => i.turn !== null);
    const shown =
      done?.steps.filter((s) => ['input', 'note', 'tool', 'chat'].includes(s.kind)) ?? [];
    expect(shown.map((s) => s.kind)).toEqual(['input', 'note', 'tool', 'chat']);
    expect(shown[0]).toMatchObject({ text: expect.stringContaining('小助手在吗') });
    expect(shown[2]).toMatchObject({
      name: 'send_message',
      result: { isError: false, bounced: false, messages: 1 },
    });
    expect(shown[3]).toMatchObject({ message: { text: '来了', recalled: false } });

    await mentionBot(h, chat, 'G_1', '还有呢');
    await fake.waitForRequests(2);
    const list = await h.json<{ conversations: TranscriptConversation[] }>(
      '/api/transcript/conversations',
    );
    expect(list.body.conversations).toMatchObject([{ entityId, running: true, preview: '来了' }]);
    const last = (await read()).body.items.at(-1);
    expect(last?.turn).toBeNull();
    expect(last?.steps.at(-1)).toMatchObject({ kind: 'note' });
    expect(last?.steps.at(-2)).toMatchObject({
      kind: 'input',
      text: expect.stringContaining('还有呢'),
    });
  });

  it('streams what an open chat does while its turn runs', async () => {
    const fake = createFakeLLMProvider({
      providerId: FAKE_PROVIDER,
      modelId: 'm1',
      script: [{ hang: true }],
    });
    const h = await loggedIn({ fakes: [fake.registration] });
    const chat = await seedChat(h);
    const { entityId } = await addGroupEntity(h, chat, 'G_1');
    const res = await h.request(`/api/transcript/live?entityId=${entityId}`);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const reader = res.body?.pipeThrough(new TextDecoderStream()).getReader();
    if (!reader) throw new Error('no stream');
    const event = async () => {
      const { value } = await reader.read();
      return JSON.parse(value?.replace(/^data: /, '') ?? '') as Partial<TranscriptLive>;
    };
    expect(await event()).toEqual({
      running: false,
      items: [],
      approval: null,
      writing: [],
      // The chat had a message before she joined.
      queued: expect.stringContaining('大家好'),
      waitingFor: null,
      media: {},
      judgments: {},
      ownerMessages: [],
    });

    await mentionBot(h, chat, 'G_1');
    await fake.waitForRequests(1);
    const seen: Partial<TranscriptLive> = {};
    while (!seen.items) Object.assign(seen, await event());
    expect(seen).toMatchObject({ running: true, queued: null });
    expect(seen.items?.at(-1)?.steps.map((s) => s.kind)).toEqual(['system', 'input', 'note']);
    await reader.cancel();
    expect((await h.request('/api/transcript/live?entityId=ent_none')).status).toBe(404);
  });

  it('refuses a transcript query it cannot answer', async () => {
    const h = await loggedIn();
    expect((await h.request('/api/transcript?entityId=ent_none')).status).toBe(404);
    expect((await h.request('/api/transcript?turnId=trn_none')).status).toBe(404);
    expect((await h.request('/api/transcript')).status).toBe(400);
    expect((await h.request('/api/transcript/message?entityId=e&messageId=58')).status).toBe(400);
    expect((await h.request('/api/transcript?entityId=e&before=a&after=b')).status).toBe(400);
    expect((await h.request('/api/transcript/search?q=%20')).status).toBe(400);
    expect((await h.request('/api/transcript/search?q=a&before=x')).status).toBe(400);
  });
});

describe('runtime invalidation from routes', () => {
  /** One @-mention, answered before it returns. */
  async function answer(h: ServerHarness, chat: Chat, entityId: string, text: string) {
    await mentionBot(h, chat, 'G_1', text);
    await h.services.gateway.whenIdle(entityId);
  }

  it('rebuilds the runtime after a model, model group, entity or sticker edit', async () => {
    const main = createFakeLLMProvider({
      providerId: FAKE_PROVIDER,
      modelId: 'm1',
      script: [sendCall('一'), sendCall('二'), sendCall('四'), sendCall('五')],
    });
    const alt = createFakeLLMProvider({
      providerId: ALT_PROVIDER,
      modelId: 'm1',
      script: [sendCall('三')],
    });
    const h = await loggedIn({ fakes: [main.registration, alt.registration] });
    const chat = await seedChat(h);
    insertProviderRow(h, ALT_PROVIDER, ['m1']);
    const { entityId } = await addGroupEntity(h, chat, 'G_1');
    await answer(h, chat, entityId, '第一轮');

    // The output cap is taken over when the runtime registers the provider.
    const modelId = modelRowId(h, FAKE_PROVIDER, 'm1');
    expect(
      (await h.request(`/api/models/${modelId}`, 'PATCH', { maxOutputTokens: 2048 })).status,
    ).toBe(200);
    await answer(h, chat, entityId, '第二轮');
    expect(main.capturedRequests.map((r) => r.maxTokens)).toEqual([8192, 2048]);

    // The fallback steps are read when the runtime is built.
    expect(
      (
        await h.request(`/api/model-groups/${chat.modelGroupId}`, 'PATCH', {
          roles: { main: [{ providerId: ALT_PROVIDER, modelId: 'm1' }] },
        })
      ).status,
    ).toBe(200);
    await answer(h, chat, entityId, '第三轮');
    expect(alt.capturedRequests).toHaveLength(1);

    const pack = await h.json<{ id: string }>('/api/sticker-packs', 'POST', {
      name: '常用',
      description: '测试用',
    });
    expect(
      (
        await h.request(`/api/personas/${chat.personaId}`, 'PATCH', {
          stickerPackIds: [pack.body.id],
        })
      ).status,
    ).toBe(200);
    const other = await h.json<{ id: string }>('/api/model-groups', 'POST', {
      name: '备用',
      roles: { main: [{ providerId: FAKE_PROVIDER, modelId: 'm1' }] },
    });
    expect(
      (await h.request(`/api/entities/${entityId}`, 'PATCH', { modelGroupId: other.body.id }))
        .status,
    ).toBe(200);
    await answer(h, chat, entityId, '第四轮');
    expect(main.capturedRequests).toHaveLength(3);

    // The sticker list is part of the prompt built with the runtime, which now uses the pack.
    expect(
      (
        await h.request(`/api/sticker-packs/${pack.body.id}/stickers`, 'POST', {
          shortCode: 'happy-01',
          description: '开心',
          uploadId: await h.uploadFile('sticker', await pngBytes()),
        })
      ).status,
    ).toBe(201);
    await answer(h, chat, entityId, '第五轮');
    expect(JSON.stringify(main.capturedRequests[2]?.systemMessages)).not.toContain('happy-01');
    expect(JSON.stringify(main.capturedRequests[3]?.systemMessages)).toContain('happy-01');
  });

  // Fake providers are always among a runtime's dependencies, so a turn cannot show whether the
  // model groups were invalidated; the calls are checked instead.
  it('invalidates every model group that names a changed provider', async () => {
    const h = await loggedIn({
      discoverModels: async () => [
        {
          modelId: 'm2',
          displayName: 'm2',
          category: 'llm',
          visionMode: 'disabled',
          supportsThinking: false,
          contextWindow: 128_000,
        },
      ],
    });
    insertFakeProvider(h);
    insertProviderRow(h, ALT_PROVIDER, ['m1']);
    const naming = await h.json<{ id: string }>('/api/model-groups', 'POST', {
      name: '用到它',
      roles: { main: [{ providerId: FAKE_PROVIDER, modelId: 'm1' }] },
    });
    const unrelated = await h.request('/api/model-groups', 'POST', {
      name: '没用到',
      roles: { main: [{ providerId: ALT_PROVIDER, modelId: 'm1' }] },
    });
    expect(unrelated.status).toBe(201);
    const invalidate = vi.spyOn(h.services.sessionManager, 'invalidate');
    const expectInvalidated = async (call: () => Promise<Response>) => {
      invalidate.mockClear();
      expect((await call()).status).toBeLessThan(300);
      expect(invalidate.mock.calls.map(([scope]) => scope)).toEqual([
        { kind: 'provider', providerId: FAKE_PROVIDER },
        { kind: 'modelGroup', modelGroupId: naming.body.id },
      ]);
    };

    await expectInvalidated(() =>
      h.request(`/api/providers/${FAKE_PROVIDER}`, 'PATCH', { enabled: false }),
    );
    await expectInvalidated(() =>
      h.request(`/api/providers/${FAKE_PROVIDER}`, 'PATCH', { enabled: true }),
    );
    await expectInvalidated(() => h.request(`/api/providers/${FAKE_PROVIDER}/sync-models`, 'POST'));
    await expectInvalidated(() =>
      h.request(`/api/providers/${FAKE_PROVIDER}/models`, 'POST', { modelId: 'm3' }),
    );
    const m1 = modelRowId(h, FAKE_PROVIDER, 'm1');
    await expectInvalidated(() => h.request(`/api/models/${m1}`, 'PATCH', { cacheTtlSec: 60 }));
    await expectInvalidated(() => h.request(`/api/models/${m1}`, 'DELETE'));
  });
});
