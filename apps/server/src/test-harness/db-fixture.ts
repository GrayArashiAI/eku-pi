import { eq } from 'drizzle-orm';
import { afterEach, beforeEach } from 'vitest';
import { type DatabaseHandle, openDatabase } from '../db/database.js';
import { EntityRepository } from '../db/entities.js';
import { IdentityRepository } from '../db/identity.js';
import { newId } from '../db/ids.js';
import {
  type EntityViewKey,
  MessageRepository,
  type NewMessage,
  type NewMessageMedia,
} from '../db/messages.js';
import { accounts, entities, groups, memories, modelGroups, personas } from '../db/schema.js';

export const NOW = 1_797_000_000_000;

// Opened for every test of a file that imports this module.
export let handle: DatabaseHandle;
export let identity: IdentityRepository;
export let repo: MessageRepository;
export let entityRepo: EntityRepository;

beforeEach(() => {
  handle = openDatabase(':memory:');
  identity = new IdentityRepository(handle);
  repo = new MessageRepository(handle);
  entityRepo = new EntityRepository(handle);
});

afterEach(() => {
  handle.close();
});

export function addAccount(name = 'bot'): string {
  const id = newId('acc');
  handle.db
    .insert(accounts)
    .values({
      id,
      platform: 'mock',
      name,
      credentialsEnc: 'x',
      createdAt: NOW,
      updatedAt: NOW,
    })
    .run();
  return id;
}

export function addPersona(): string {
  const id = newId('per');
  handle.db.insert(personas).values({ id, name: '小助手', createdAt: NOW, updatedAt: NOW }).run();
  return id;
}

export function addModelGroup(): string {
  const id = newId('mg');
  handle.db.insert(modelGroups).values({ id, name: 'mg', createdAt: NOW, updatedAt: NOW }).run();
  return id;
}

export function addGroup(accountId: string, platformGroupId: string): string {
  return identity.resolveOrCreateGroup({ accountId, platformGroupId, now: NOW }).groupId;
}

export function addEntity(
  accountId: string,
  groupId: string,
  personaId: string,
  modelGroupId: string,
  lastDeliveredSeq: number | null = null,
): string {
  const id = newId('ent');
  handle.db
    .insert(entities)
    .values({
      id,
      accountId,
      groupId,
      personaId,
      modelGroupId,
      lastDeliveredSeq,
      activePiSessionPath: `/sessions/${id}.jsonl`,
      createdAt: NOW,
      updatedAt: NOW,
    })
    .run();
  return id;
}

export function addUser(
  accountId: string,
  platformUserId: string,
  username = platformUserId,
): string {
  return identity.resolveOrCreateUser({
    accountId,
    platformUserId,
    platformUsername: username,
    now: NOW,
  }).userId;
}

export let msgCounter = 0;
export function insert(
  view: EntityViewKey,
  overrides: Partial<NewMessage> = {},
  media: NewMessageMedia[] = [],
) {
  msgCounter += 1;
  return repo.insertMessage(
    {
      id: newId('msg'),
      groupId: view.groupId,
      accountId: view.accountId,
      platformMsgId: `pm-${msgCounter}`,
      direction: 'in',
      normalizedContent: `消息 ${msgCounter}`,
      createdAt: NOW + msgCounter,
      ...overrides,
    },
    media,
  );
}

export function groupCounter(groupId: string) {
  const row = handle.db.select().from(groups).where(eq(groups.id, groupId)).get();
  if (!row) throw new Error('group missing');
  return row;
}

export function addMemory(
  groupId: string,
  personaId: string,
  about: string[] = [],
  names: Record<string, string> = {},
): string {
  const id = newId('mem');
  handle.db
    .insert(memories)
    .values({
      id,
      groupId,
      personaId,
      category: 'personal',
      content: '喜欢吃甜食',
      aboutGroup: about.length === 0,
      aboutUserIdsJson: JSON.stringify(about),
      aboutNamesJson: JSON.stringify(names),
      origin: 'extracted',
      sourceLastMsgAt: NOW,
      lastReviewedAt: NOW,
      halfLifeFactor: 1,
      createdAt: NOW,
      updatedAt: NOW,
    })
    .run();
  return id;
}
