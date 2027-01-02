import * as schema from '../db/schema.js';
import type { ClonePlan } from './clone.js';

/** How memory:dryrun builds its clone, per table. */
export const DRYRUN_PLAN: ClonePlan = {
  /**
   * Configuration and identities the extractor, the gate and the model clients read, and the
   * picture tables: the message view matches pictures against stickers (send variants through
   * media_links) and owner descriptions, and renders stored descriptions. In foreign-key order.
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
    schema.mediaItems,
    schema.mediaLinks,
    schema.stickerPacks,
    schema.stickers,
  ],
  /**
   * The book: its spans and entries, each span's rows from the before-context of its next batch
   * to its end (with the rows they quote), and those rows' media.
   */
  filtered: [schema.memorySpans, schema.memories, schema.messages, schema.messageMedia],
  /**
   * What the run writes itself (memory logs and their entry links, usage, alerts) or never reads:
   * sessions, turns, the inbox, judgment data, description work, caches, wakeups and the app's
   * own secrets.
   */
  uncopied: [
    schema.authSessions,
    schema.alerts,
    schema.rawInboxEvents,
    schema.systemPromptVersions,
    schema.turnSnapshots,
    schema.usageLedger,
    schema.mediaDescribeLogs,
    schema.mediaPendingUpdates,
    schema.ownerFiles,
    schema.ownerMessages,
    schema.personaStickerPacks,
    schema.skills,
    schema.personaSkills,
    schema.memoryLogs,
    schema.memoryLogEntries,
    schema.judgmentConfigVersions,
    schema.judgmentQuestionTemplates,
    schema.judgmentLogs,
    schema.judgmentPoints,
    schema.wakeups,
    schema.urlCache,
    schema.appSecrets,
    schema.handledEnvKeys,
    schema.qqFileInfoCache,
  ],
};
