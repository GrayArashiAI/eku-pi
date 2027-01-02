import * as schema from '../db/schema.js';
import type { ClonePlan } from './clone.js';

/** How judgment:replay builds its clone, per table. */
export const REPLAY_PLAN: ClonePlan = {
  /**
   * Copied whole: configuration, identities and the content-addressed stores the replayed gateway
   * and engine read. In foreign-key order, so the copy runs with foreign keys on. media_links come
   * with media_items: frame sheets are found through them, and sticker recognition matches send
   * variants.
   */
  whole: [
    schema.appSettings,
    schema.providers,
    schema.providerModels,
    schema.modelGroups,
    schema.modelRolePositions,
    schema.personas,
    schema.accounts,
    schema.users,
    schema.userMappings,
    schema.groups,
    schema.groupMappings,
    schema.groupMemberProfiles,
    schema.entities,
    schema.systemPromptVersions,
    schema.mediaItems,
    schema.mediaLinks,
    schema.stickerPacks,
    schema.stickers,
    schema.personaStickerPacks,
    schema.judgmentConfigVersions,
    schema.judgmentQuestionTemplates,
  ],
  /**
   * Copied in part: the entity view's messages before the replayed range (as far back as the pace,
   * input and context reads reach), their media rows, and the entity's turn snapshots among them.
   */
  filtered: [schema.messages, schema.messageMedia, schema.turnSnapshots],
  /**
   * Not copied: what the replay writes itself (judgment logs and points, usage, alerts) or never
   * reads (sessions, inbox, memory books with their spans and logs, wakeups, caches, the app's own
   * secrets, describe logs, skills, and the pending description updates of turns the replay does
   * not run with a describer).
   */
  uncopied: [
    schema.authSessions,
    schema.alerts,
    schema.rawInboxEvents,
    schema.usageLedger,
    schema.memories,
    schema.memorySpans,
    schema.memoryLogs,
    schema.memoryLogEntries,
    schema.judgmentLogs,
    schema.judgmentPoints,
    schema.wakeups,
    schema.urlCache,
    schema.appSecrets,
    schema.handledEnvKeys,
    schema.qqFileInfoCache,
    schema.skills,
    schema.personaSkills,
    schema.mediaDescribeLogs,
    schema.mediaPendingUpdates,
    schema.ownerFiles,
    schema.ownerMessages,
  ],
};
