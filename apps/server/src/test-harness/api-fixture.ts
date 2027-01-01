import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSandboxApp, createUnavailableRunner } from '@eku-pi/sandbox';
import { SANDBOX_VERSION_HEADER } from '@eku-pi/shared';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect } from 'vitest';
import { newId } from '../db/ids.js';
import { groupMappings, providerModels, providers } from '../db/schema.js';
import type { FakeLLMResponsePlan } from './fake-llm.js';
import { noiseImage } from './media-fixtures.js';
import { MockPlatformAdapter } from './mock-adapter.js';
import {
  createServerHarness,
  type ServerHarness,
  type ServerHarnessOptions,
  TEST_SANDBOX_TOKEN,
} from './server-harness.js';

export const FAKE_PROVIDER = 'prv_fake';

let tmpDir: string;
const harnesses: ServerHarness[] = [];

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-api-'));
});

afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

type FixtureOptions = Omit<ServerHarnessOptions, 'dataDir' | 'sandboxFetch'> & {
  /** Nothing answers at the sandbox's address. */
  sandboxDown?: boolean;
  /** Answers a request in the sandbox's place. */
  sandboxAnswer?: (route: string) => Response | undefined;
  /** The version the sandbox answers with, when not this one; null for none at all. */
  sandboxVersion?: () => string | null;
};

export async function harness({
  sandboxDown = false,
  sandboxAnswer,
  sandboxVersion,
  ...opts
}: FixtureOptions = {}): Promise<ServerHarness> {
  const workspacesRoot = path.join(tmpDir, 'workspaces');
  fs.mkdirSync(workspacesRoot, { recursive: true });
  const sandbox = createSandboxApp({
    workspacesRoot,
    authToken: TEST_SANDBOX_TOKEN,
    runner: createUnavailableRunner('no isolation in tests'),
    maxReadBytes: 1_000_000,
  });
  const h = await createServerHarness({
    dataDir: tmpDir,
    sandboxFetch: async (url, init) => {
      if (sandboxDown) throw new TypeError('fetch failed');
      const answer = sandboxAnswer?.(new URL(url).pathname);
      if (answer) return answer;
      const res = await sandbox.request(url, init);
      const version = sandboxVersion?.();
      if (version === null) res.headers.delete(SANDBOX_VERSION_HEADER);
      else if (version !== undefined) res.headers.set(SANDBOX_VERSION_HEADER, version);
      return res;
    },
    ...opts,
  });
  harnesses.push(h);
  return h;
}

export async function loggedIn(opts: FixtureOptions = {}) {
  const h = await harness(opts);
  await h.login();
  return h;
}

export const sendCall = (text: string): FakeLLMResponsePlan => ({
  toolCalls: [{ name: 'send_message', arguments: { text } }],
});

/** A small real PNG: sticker uploads are decoded, so header-only bytes are refused. */
export function pngBytes(seed = 1): Promise<Buffer> {
  return noiseImage(seed, { width: 32, height: 24 });
}

/** A provider row with one chat model; a fake registration under the same id serves it. */
export function insertProviderRow(h: ServerHarness, providerId: string, modelIds: string[]): void {
  const now = h.clock.now();
  h.handle.db
    .insert(providers)
    .values({
      id: providerId,
      name: providerId,
      kind: 'openai_compat',
      createdAt: now,
      updatedAt: now,
    })
    .run();
  for (const modelId of modelIds) {
    h.handle.db
      .insert(providerModels)
      .values({
        id: newId('mdl'),
        providerId,
        modelId,
        displayName: modelId,
        contextWindow: 128_000,
        maxOutputTokens: 8192,
      })
      .run();
  }
}

export function insertFakeProvider(h: ServerHarness): void {
  insertProviderRow(h, FAKE_PROVIDER, ['m1']);
}

/** An account served by a mock adapter, plus a persona and a model group on the fake provider. */
export async function seedChat(h: ServerHarness) {
  insertFakeProvider(h);
  const account = await h.json<{ id: string }>('/api/accounts', 'POST', {
    name: '测试号',
    appId: '100',
    appSecret: 'sec',
  });
  const persona = await h.json<{ id: string }>('/api/personas', 'POST', {
    name: '小助手',
    // Memory would take answers of the chat's script.
    capabilities: { workspace: 'off', memoryEnabled: false },
  });
  const modelGroup = await h.json<{ id: string }>('/api/model-groups', 'POST', {
    name: '默认',
    roles: { main: [{ providerId: FAKE_PROVIDER, modelId: 'm1' }] },
  });
  const accountId = account.body.id;
  const adapter = new MockPlatformAdapter(
    accountId,
    (event) => {
      h.services.gateway.ingest(event);
    },
    h.clock,
  );
  h.services.gateway.registerAdapter(adapter);
  return {
    accountId,
    personaId: persona.body.id,
    modelGroupId: modelGroup.body.id,
    adapter,
  };
}

export type Chat = Awaited<ReturnType<typeof seedChat>>;

export function groupIdOf(h: ServerHarness, accountId: string, platformGroupId: string): string {
  const row = h.handle.db
    .select({ groupId: groupMappings.groupId })
    .from(groupMappings)
    .where(
      and(
        eq(groupMappings.accountId, accountId),
        eq(groupMappings.platformGroupId, platformGroupId),
      ),
    )
    .get();
  if (!row) throw new Error(`no mapping for ${platformGroupId}`);
  return row.groupId;
}

/** A plain message makes the group known to the account; then the entity is created over HTTP. */
export async function addGroupEntity(h: ServerHarness, chat: Chat, platformGroupId: string) {
  chat.adapter.injectGroupMessage({
    platformGroupId,
    platformUserId: 'U1',
    platformUsername: '小红',
    text: '大家好',
  });
  const groupId = groupIdOf(h, chat.accountId, platformGroupId);
  const res = await h.json<{ id: string }>('/api/entities', 'POST', {
    accountId: chat.accountId,
    groupId,
    personaId: chat.personaId,
    modelGroupId: chat.modelGroupId,
  });
  expect(res.status).toBe(201);
  return { groupId, entityId: res.body.id };
}

/** @-mentions the bot and passes the wait for the speaker, so the gateway starts a turn. */
export async function mentionBot(
  h: ServerHarness,
  chat: Chat,
  platformGroupId: string,
  text = '小助手在吗',
) {
  chat.adapter.injectGroupMessage({
    platformGroupId,
    platformUserId: 'U1',
    platformUsername: '小红',
    text,
    isAtBot: true,
  });
  await h.clock.advanceBy(3000);
}
