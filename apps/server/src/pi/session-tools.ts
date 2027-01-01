import {
  createEditToolDefinition,
  defineTool,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import type {
  AlertCode,
  AlertSeverity,
  ChatType,
  PersonaCapabilities,
  SandboxHealthStatus,
} from '@eku-pi/shared';
import { asc, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { PlatformAdapter } from '../adapters/platform.js';
import type { AudioTranscriber } from '../bilibili/audio.js';
import type { BilibiliService } from '../bilibili/service.js';
import type { DatabaseHandle } from '../db/database.js';
import type { EntityRow } from '../db/entities.js';
import { type EntityViewKey, MessageRepository } from '../db/messages.js';
import { personaStickerPacks, stickers } from '../db/schema.js';
import type { WakeupRepository } from '../db/wakeups.js';
import type { DouyinChapterReader } from '../douyin/chapters.js';
import type { DouyinPostReader } from '../douyin/posts.js';
import type { MediaDescriptionService } from '../media/describe/service.js';
import type { ForwardedMedia } from '../media/forwarded-media.js';
import type { MediaFiles } from '../media/media-files.js';
import type { OpenedMedia } from '../media/opened-media.js';
import type { SendPreparer } from '../media/send-prep.js';
import { recordPendingMedia } from '../media/turn-media.js';
import { visualMatchConfig } from '../media/visual-match.js';
import { RECALL_MEMORY_TOOL } from '../memory/note.js';
import type { MemoryToolsPort } from '../memory/recall-service.js';
import type { PageReader } from '../net/page-reader.js';
import type { WebSearchClient } from '../providers/search/client.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { PersonaSkill, SkillLibrary } from '../skills/library.js';
import { createBilibiliTools } from '../tools/bilibili.js';
import { createDouyinPostTool } from '../tools/douyin-post.js';
import { createFetchUrlTool } from '../tools/fetch-url.js';
import { createGroupInfoTool, type GroupInfoOffer } from '../tools/group-info.js';
import { createInspectMediaTool, type InspectTurnPort } from '../tools/inspect-media.js';
import { LinkCards } from '../tools/link-card.js';
import { MediaIdResolver } from '../tools/media-id.js';
import { createOpenForwardTool } from '../tools/open-forward.js';
import { createReadChatTool, READ_CHAT_TOOL } from '../tools/read-chat.js';
import { createRecallMemoryTool, type MemoryToolTurn } from '../tools/recall-memory.js';
import { createRememberTool, REMEMBER_TOOL } from '../tools/remember.js';
import { createScheduleWakeupTool } from '../tools/schedule-wakeup.js';
import {
  createSendMessageTool,
  SEND_MESSAGE_TOOL,
  type SendMessageOffer,
} from '../tools/send-message.js';
import { createStaySilentTool } from '../tools/stay-silent.js';
import { createUnsendMessageTool } from '../tools/unsend-message.js';
import { createWebSearchTool } from '../tools/web-search.js';
import { WorkspaceFiles } from '../tools/workspace-files.js';
import { createXPostTool } from '../tools/x-post.js';
import type { Clock } from '../util/clock.js';
import type { ToolTime } from '../util/tool-budget.js';
import type { WakeupService } from '../wakeup/service.js';
import type { XPostReader } from '../x/posts.js';
import { createSandboxBashTool } from './bash-tool.js';
import { createEntityReadTool, createEntityWriteTool } from './file-tools.js';
import type { StickerCatalogEntry } from './prompt-builder.js';
import type { SandboxClient, SandboxClientFactory, SandboxHealth } from './sandbox-types.js';
import { createCompositeReadOperations } from './skills.js';
import type { TurnState } from './turn-state.js';

/** Whether bash can be offered. */
export function isolates(health: SandboxHealthStatus): boolean {
  return health.reachable && health.isolation.available;
}

/** Raises an alert about an entity. */
type RecordAlert = (
  code: AlertCode,
  severity: AlertSeverity,
  entityId: string,
  title: string,
  detail: Record<string, unknown>,
) => void;

export interface SessionToolsOptions {
  handle: DatabaseHandle;
  settings: AppSettingsService;
  logger: Logger;
  /** The skills added from GitHub. Absent: there are none. */
  skills?: Pick<SkillLibrary, 'enabledFor'>;
  sandbox: { clientFactory: SandboxClientFactory; health: SandboxHealth };
  getAdapter: (accountId: string) => PlatformAdapter | undefined;
  /** Picks the file send_message uploads for a sticker or a resent attachment. */
  sendPrep: SendPreparer;
  /** What models see of stored pictures: the turn's images and inspect_media's. */
  files: MediaFiles;
  /** Answers inspect_media about videos, and about pictures when the step cannot see images. */
  describer: Pick<MediaDescriptionService, 'ask' | 'isAvailable' | 'noteStored'>;
  /** The pictures entities open and the workspace files they send. */
  openedMedia: Pick<OpenedMedia, 'open' | 'addFile' | 'lineOf' | 'resolve'>;
  forwardedMedia: Pick<ForwardedMedia, 'open'>;
  /** Behind recall_memory and remember, which a persona with memory on gets. */
  memoryTools: MemoryToolsPort;
  /**
   * Behind the tools that reach outside (web_search, fetch_url, x_post, douyin_post and the
   * Bilibili tools) and schedule_wakeup.
   */
  external: {
    search: WebSearchClient;
    pages: Pick<PageReader, 'read' | 'preview'>;
    xPosts: Pick<XPostReader, 'read'>;
    douyin: {
      posts: Pick<DouyinPostReader, 'read'>;
      chapters: Pick<DouyinChapterReader, 'read'>;
    };
    bilibili: Pick<BilibiliService, 'available' | 'hasLogin' | 'videoInfo' | 'search' | 'speech'>;
    audio: Pick<AudioTranscriber, 'available'>;
    wakeups: { service: WakeupService; repo: WakeupRepository };
  };
}

/** Builds what a runtime offers its model: the tools, and what they depend on. */
export class SessionTools {
  constructor(
    private readonly opts: SessionToolsOptions,
    private readonly clock: Clock,
    private readonly recordAlert: RecordAlert,
  ) {}

  skillsOf(entity: EntityRow): PersonaSkill[] {
    return this.opts.skills?.enabledFor(entity.personaId) ?? [];
  }

  loadStickers(personaId: string): {
    stickers: StickerCatalogEntry[];
    packIds: Set<string>;
  } {
    const links = this.opts.handle.db
      .select()
      .from(personaStickerPacks)
      .where(eq(personaStickerPacks.personaId, personaId))
      .all()
      .sort((a, b) => a.sortOrder - b.sortOrder);
    const list: StickerCatalogEntry[] = [];
    for (const link of links) {
      const packStickers = this.opts.handle.db
        .select()
        .from(stickers)
        .where(eq(stickers.packId, link.packId))
        .orderBy(asc(stickers.shortCode))
        .all();
      for (const s of packStickers)
        list.push({ shortCode: s.shortCode, description: s.description });
    }
    return { stickers: list, packIds: new Set(links.map((l) => l.packId)) };
  }

  /**
   * Whether the entity can open pictures and videos, from the web and from forwarded records, and
   * what group_info can look up. They are only worth opening when something tells the model what
   * they show: a description, or a model that sees.
   */
  async openedMediaOffer(
    entity: EntityRow,
    capabilities: PersonaCapabilities,
    chat: { chatType: ChatType; platformTargetId: string; mainSeesImages: boolean },
  ): Promise<{ fromWeb: boolean; forwards: boolean; groupInfo: GroupInfoOffer }> {
    const adapter = this.opts.getAdapter(entity.accountId);
    const visible =
      this.opts.describer.isAvailable(entity.modelGroupId) ||
      (chat.mainSeesImages && capabilities.mediaInspectEnabled);
    const fromWeb = capabilities.fetchUrlEnabled && visible;
    const forwards =
      capabilities.mediaInspectEnabled && visible && adapter?.readForwardedRecord !== undefined;
    const avatars = capabilities.groupInfoEnabled && visible;
    if (!capabilities.groupInfoEnabled || chat.chatType !== 'group') {
      return { fromWeb, forwards, groupInfo: { info: false, announcements: false, avatars } };
    }
    // Asked once per runtime: QQ grants each request to a bot by itself. Any failure but a refusal
    // may be gone by the time the tool is called.
    const [info, announcements] = await Promise.all([
      adapter?.fetchGroupInfo?.(chat.platformTargetId),
      adapter?.fetchGroupAnnouncements?.(chat.platformTargetId, 1),
    ]);
    return {
      fromWeb,
      forwards,
      groupInfo: {
        info: info !== undefined && !info.denied,
        announcements: announcements !== undefined && (announcements.ok || !announcements.denied),
        avatars,
      },
    };
  }

  async buildTools(input: {
    entity: EntityRow;
    capabilities: PersonaCapabilities;
    chatType: ChatType;
    platformTargetId: string;
    sendOffer: SendMessageOffer;
    groupInfoOffer: GroupInfoOffer;
    opensFromWeb: boolean;
    opensForwards: boolean;
    mainSeesImages: boolean;
    webSearch: boolean;
    personaName: string;
    view: EntityViewKey;
    cwd: string;
    currentTurn: () => TurnState | null;
    inspectTurn: () => InspectTurnPort;
    toolTime: ToolTime;
  }): Promise<ToolDefinition[]> {
    const { entity, capabilities, chatType, platformTargetId, sendOffer, groupInfoOffer } = input;
    const { opensFromWeb, webSearch, view, cwd, currentTurn, toolTime } = input;
    const accountId = entity.accountId;
    const getAdapter = () => {
      const adapter = this.opts.getAdapter(accountId);
      if (!adapter) throw new Error(`No running adapter for account ${accountId}`);
      return adapter;
    };
    // Resolved per call, so a restarted adapter is used without rebuilding the runtime.
    const adapter: Pick<PlatformAdapter, 'sendMessage' | 'recallMessage'> = {
      sendMessage: (req) => getAdapter().sendMessage(req),
      recallMessage: (req) => getAdapter().recallMessage(req),
    };

    const workspace = capabilities.workspace !== 'off';
    let sandboxClient: SandboxClient | null = null;
    const sandbox = () => {
      sandboxClient ??= this.opts.sandbox.clientFactory({ entityId: entity.id });
      return sandboxClient;
    };

    const turnFor = (toolName: string): TurnState => {
      const turn = currentTurn();
      if (!turn) throw new Error(`${toolName} called outside a turn`);
      return turn;
    };

    const { search, pages, xPosts, douyin, bilibili, audio, wakeups } = this.opts.external;
    const { openedMedia, describer } = this.opts;
    const mediaIds = new MediaIdResolver({
      messages: new MessageRepository(this.opts.handle),
      opened: openedMedia,
      entityId: entity.id,
    });
    const tools: ToolDefinition[] = [
      defineTool(
        createSendMessageTool({
          handle: this.opts.handle,
          adapter,
          sendPrep: this.opts.sendPrep,
          cards: new LinkCards({ bilibili, pages, time: toolTime, clock: this.clock }),
          mediaIds,
          files: sendOffer.files
            ? new WorkspaceFiles({
                read: sandbox(),
                cwd,
                library: openedMedia,
                describer,
                awaitDescription: (ref) =>
                  recordPendingMedia(this.opts.handle, entity.id, [ref], this.clock.now()),
              })
            : null,
          clock: this.clock,
          logger: this.opts.logger,
          offer: sendOffer,
          getTurnContext: () => turnFor(SEND_MESSAGE_TOOL).sendCtx,
        }),
      ),
      createStaySilentTool(),
      defineTool(
        createReadChatTool({
          handle: this.opts.handle,
          clock: this.clock,
          view,
          selfDisplayName: input.personaName,
          getTimeZone: () => this.opts.settings.get().timeZone,
          maxOcrChars: this.opts.settings.get().media.maxOcrChars,
          visualMatch: () => visualMatchConfig(this.opts.settings.get().media),
          getSeenToSeq: () => turnFor(READ_CHAT_TOOL).seenToSeq,
          raiseSeenToSeq: (seq) => {
            const turn = turnFor(READ_CHAT_TOOL);
            turn.seenToSeq = Math.max(turn.seenToSeq, seq);
          },
        }),
      ),
    ];

    if (workspace || this.skillsOf(entity).length > 0) {
      tools.push(
        defineTool(
          createEntityReadTool(cwd, {
            operations: createCompositeReadOperations(
              () => this.skillsOf(entity),
              workspace ? sandbox().createReadOperations() : null,
            ),
            workspace,
            hasBash: () => tools.some((tool) => tool.name === 'bash'),
          }),
        ),
      );
    }

    if (capabilities.allowUnsend) {
      tools.push(
        defineTool(
          createUnsendMessageTool({
            handle: this.opts.handle,
            adapter,
            clock: this.clock,
            logger: this.opts.logger,
            view,
            chatType,
            platformTargetId,
          }),
        ),
      );
    }

    const canInspect = input.mainSeesImages || describer.isAvailable(entity.modelGroupId);
    if (capabilities.mediaInspectEnabled && canInspect) {
      tools.push(
        defineTool(
          createInspectMediaTool({
            handle: this.opts.handle,
            files: this.opts.files,
            describer,
            mediaIds,
            opensMedia: sendOffer.openedMedia,
            getTurn: input.inspectTurn,
          }),
        ),
      );
    }

    if (input.opensForwards) {
      tools.push(
        defineTool(
          createOpenForwardTool({
            handle: this.opts.handle,
            readRecord: (rawContent) => getAdapter().readForwardedRecord?.(rawContent) ?? null,
            opener: this.opts.forwardedMedia,
            entityId: entity.id,
            view,
            selfDisplayName: input.personaName,
            settings: this.opts.settings,
            time: toolTime,
          }),
        ),
      );
    }

    if (groupInfoOffer.info || groupInfoOffer.announcements || groupInfoOffer.avatars) {
      tools.push(
        defineTool(
          createGroupInfoTool({
            handle: this.opts.handle,
            // Asked anew: a member may have just changed what she is asked to look at.
            fetchInfo: () =>
              getAdapter().fetchGroupInfo?.(platformTargetId, { forceRefresh: true }),
            fetchAnnouncements: (limit) =>
              getAdapter().fetchGroupAnnouncements?.(platformTargetId, limit),
            avatarUrl: (platformUserId) => getAdapter().memberAvatarUrl?.(platformUserId),
            opener: openedMedia,
            entityId: entity.id,
            view,
            offer: groupInfoOffer,
            opensPictures: opensFromWeb,
            settings: this.opts.settings,
            time: toolTime,
            logger: this.opts.logger,
          }),
        ),
      );
    }

    if (capabilities.memoryEnabled) {
      tools.push(...this.memoryTools(entity, turnFor));
    }

    if (workspace) {
      tools.push(
        defineTool(createEntityWriteTool(cwd, sandbox().createWriteOperations())),
        defineTool(createEditToolDefinition(cwd, { operations: sandbox().createEditOperations() })),
      );
    }

    if (capabilities.workspace === 'commands') {
      const health = await this.opts.sandbox.health.get();
      if (health.reachable && isolates(health)) {
        const operations = sandbox().createBashOperations();
        const browser = health.commandBrowser;
        tools.push(defineTool(createSandboxBashTool(cwd, operations, { browser })));
      } else {
        const reason = health.reachable ? health.isolation.reason : health.error;
        this.opts.logger.warn(
          { entityId: entity.id, reason },
          'sandbox isolation unavailable; bash disabled',
        );
        this.recordAlert(
          'SANDBOX_ISOLATION_UNAVAILABLE',
          'warn',
          entity.id,
          '沙盒隔离不可用，bash 工具未启用',
          { reachable: health.reachable, reason },
        );
      }
    }

    const scope = {
      entityId: entity.id,
      groupId: entity.groupId,
      modelGroupId: entity.modelGroupId,
    };
    // Only the probe result counts: a cooldown or a failed run never changes the tool set.
    const bilibiliTools = capabilities.bilibiliEnabled && bilibili.available();
    if (webSearch) {
      tools.push(
        defineTool(
          createWebSearchTool({
            client: search,
            scope,
            settings: this.opts.settings,
            pictures: opensFromWeb && search.findsPictures(entity.modelGroupId),
            time: toolTime,
          }),
        ),
      );
    }
    if (capabilities.fetchUrlEnabled) {
      tools.push(
        defineTool(
          createFetchUrlTool({
            reader: pages,
            settings: this.opts.settings,
            bilibiliTools,
            xPostTool: capabilities.xPostEnabled,
            douyinTool: capabilities.douyinEnabled,
            media: opensFromWeb ? { opener: openedMedia, entityId: entity.id } : null,
            time: toolTime,
          }),
        ),
      );
    }
    if (capabilities.xPostEnabled) {
      tools.push(
        defineTool(
          createXPostTool({
            reader: xPosts,
            settings: this.opts.settings,
            opensMedia: opensFromWeb,
            time: toolTime,
          }),
        ),
      );
    }
    if (capabilities.douyinEnabled) {
      tools.push(
        defineTool(
          createDouyinPostTool({
            ...douyin,
            settings: this.opts.settings,
            opensMedia: opensFromWeb,
            time: toolTime,
          }),
        ),
      );
    }
    if (bilibiliTools) {
      const transcription = audio.available(entity.modelGroupId);
      tools.push(
        ...createBilibiliTools({
          service: bilibili,
          scope,
          settings: this.opts.settings,
          subtitles: transcription || bilibili.hasLogin(),
          transcription,
          webSearch,
          time: toolTime,
          clock: this.clock,
        }),
      );
    }
    if (capabilities.wakeupEnabled) {
      tools.push(
        defineTool(
          createScheduleWakeupTool({
            service: wakeups.service,
            repo: wakeups.repo,
            entityId: entity.id,
            settings: this.opts.settings,
            // The turn's taint includes steers from strangers, so a change made after one is
            // checked when the wakeup is delivered.
            currentTurn: () => {
              const turn = currentTurn();
              return turn && { triggeredByNonOperator: turn.sendCtx.triggeredByNonOperator };
            },
          }),
        ),
      );
    }
    return tools;
  }

  /**
   * remember, and recall_memory when the entity's model group has a memory_recall step: without
   * one the tool is left out (with an alert), so the prompt and the note never point to it.
   */
  private memoryTools(
    entity: EntityRow,
    turnFor: (toolName: string) => TurnState,
  ): ToolDefinition[] {
    const maxChars = this.opts.settings.get().memory.entryMaxChars;
    const memory = this.opts.memoryTools;
    const turnPort = (toolName: string): MemoryToolTurn => {
      const turn = turnFor(toolName);
      return {
        turnId: turn.input.turnId,
        seenToSeq: turn.seenToSeq,
        deliveredFromSeq: turn.input.delivered?.fromSeq ?? null,
        addRecalled: (ids) => {
          for (const id of ids) turn.recalledMemoryIds.add(id);
        },
      };
    };
    const tools: ToolDefinition[] = [];
    if (memory.isRecallConfigured(entity)) {
      tools.push(
        defineTool(
          createRecallMemoryTool({
            entity,
            memory,
            maxChars,
            getTurn: () => turnPort(RECALL_MEMORY_TOOL),
          }),
        ),
      );
    } else {
      this.recordAlert(
        'MEMORY_RECALL_UNCONFIGURED',
        'info',
        entity.id,
        '记忆检索模型未配置，recall_memory 工具未启用',
        { modelGroupId: entity.modelGroupId },
      );
    }
    tools.push(
      defineTool(
        createRememberTool({ entity, memory, maxChars, getTurn: () => turnPort(REMEMBER_TOOL) }),
      ),
    );
    return tools;
  }
}
