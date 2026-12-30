import { cutText, type OwnerMessage, type SendApproval, sanitizeDisplayName } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import { chatNameOf } from '../db/chat-name.js';
import type { DatabaseHandle } from '../db/database.js';
import type { EntityRow } from '../db/entities.js';
import { accounts, entities, modelGroups, personas } from '../db/schema.js';
import { oneLine } from '../util/text.js';
import type { Draft } from './owner-result.js';
import { draftOf } from './read-owner-result.js';

const MAX_REQUEST_CHARS = 100;

export interface OpsChat {
  id: string;
  name: string;
  type: string;
  enabled: boolean;
  /** The platform delivers only the messages that mention her. */
  atOnly: boolean;
  account: string;
  character: string;
  modelGroup: string;
  /** A model judges each message. Without that, a group gets answers to @s, quotes and her name. */
  judged: boolean;
  /** What waits for the owner's word, with the 后台消息 that led to it. She answers nobody meanwhile. */
  draft: (Draft & { message: { id: string; text: string } }) | null;
}

export interface OpsChatDeps {
  handle: DatabaseHandle;
  isJudged: (entity: EntityRow) => boolean;
  approvalOf: (entity: EntityRow) => SendApproval | null;
  ownerMessages: (entityId: string) => readonly OwnerMessage[];
}

export function readChats(deps: OpsChatDeps): OpsChat[] {
  return deps.handle.db
    .select({
      entity: entities,
      account: accounts.name,
      character: personas.name,
      modelGroup: modelGroups.name,
    })
    .from(entities)
    .innerJoin(accounts, eq(accounts.id, entities.accountId))
    .innerJoin(personas, eq(personas.id, entities.personaId))
    .innerJoin(modelGroups, eq(modelGroups.id, entities.modelGroupId))
    .orderBy(entities.createdAt)
    .all()
    .map(({ entity, ...names }) => ({
      id: entity.id,
      name: sanitizeDisplayName(chatNameOf(deps.handle, entity.groupId).name),
      type: entity.chatType,
      enabled: entity.enabled,
      atOnly: entity.isAtOnlyGroup,
      ...names,
      judged: deps.isJudged(entity),
      draft: waitingDraft(deps, entity),
    }));
}

function waitingDraft(deps: OpsChatDeps, entity: EntityRow): OpsChat['draft'] {
  const approval = deps.approvalOf(entity);
  const asked = deps.ownerMessages(entity.id).find((m) => m.status === 'running');
  if (!approval || !asked) return null;
  const text = cutText(oneLine(asked.text), MAX_REQUEST_CHARS);
  return { ...draftOf(approval), message: { id: asked.id, text } };
}
