import {
  LIVE_ITEMS,
  type SendApproval,
  type TranscriptItem,
  type TranscriptLive,
} from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import type { DatabaseHandle } from '../db/database.js';
import { EntityRepository, type EntityRow } from '../db/entities.js';
import { MessageRepository, viewOf } from '../db/messages.js';
import { personas } from '../db/schema.js';
import type { EntityGatewaySnapshot } from '../gateway/gateway.js';
import type { PendingSend } from '../gateway/send-approvals.js';
import type { GatewayPhase } from '../gateway/state.js';
import { waitingChat } from '../gateway/turn-input.js';
import type { MessageViewBuilder } from '../messages/message-view.js';
import type { LiveSession } from '../pi/session-manager.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { Clock } from '../util/clock.js';
import { inputsOf, type TranscriptReader } from './transcript.js';

/** Waiting messages are read again this often, since the descriptions of their pictures come in. */
const QUEUE_REFRESH_MS = 2000;
/** How often it is looked up what became of the shown messages. */
const JUDGMENTS_REFRESH_MS = 1000;

/** The chime phase waits for the chat to go quiet, the waiting one for the sender to finish. */
const WAITING_FOR: Record<GatewayPhase, TranscriptLive['waitingFor']> = {
  idle: null,
  chime: 'quiet',
  waiting: 'pause',
  running: 'turn',
};

export interface LiveTranscriptDeps {
  handle: DatabaseHandle;
  reader: TranscriptReader;
  viewBuilder: MessageViewBuilder;
  isRunning: (entityId: string) => boolean;
  live: (entityId: string) => LiveSession;
  pendingSend: (entityId: string) => PendingSend | null;
  gateway: (entityId: string) => Pick<EntityGatewaySnapshot, 'phase' | 'retrying'>;
  settings: AppSettingsService;
  clock: Clock;
}

/** Follows the end of one chat for one open page, and says what changed since the last look. */
export class LiveTranscript {
  private readonly entityRepo: EntityRepository;
  private readonly messageRepo: MessageRepository;
  /** What the page has, as JSON: a part by its name, an item by its key. */
  private readonly sent = new Map<string, string>();
  private tail: { version: string; items: TranscriptItem[] } | null = null;
  private queue: { key: string; readAt: number; xml: string | null } | null = null;
  private approval: SendApproval | null = null;
  private judged: {
    key: string;
    readAt: number;
    judgments: TranscriptLive['judgments'];
  } | null = null;

  constructor(
    private readonly deps: LiveTranscriptDeps,
    private readonly entityId: string,
  ) {
    this.entityRepo = new EntityRepository(deps.handle);
    this.messageRepo = new MessageRepository(deps.handle);
  }

  /** The parts that changed; every part the first time. undefined once the entity is gone. */
  async next(): Promise<Partial<TranscriptLive> | undefined> {
    const { reader } = this.deps;
    const entity = this.entityRepo.get(this.entityId);
    if (!entity) return undefined;
    // Read in one go, so an answer is either still being written or already an entry.
    const live = this.deps.live(entity.id);
    const running = this.deps.isRunning(entity.id);
    const writing = reader.writing(entity.id, live);
    const queued = this.queued(entity, live);

    const update: Partial<TranscriptLive> = {};
    const version = await reader.versionOf(entity.id, live);
    let { tail } = this;
    if (version !== tail?.version) {
      const page = await reader.page(entity.id, { limit: LIVE_ITEMS }, live);
      if (!page) return undefined;
      const items = page.items.filter((item) => this.changed(item.key, item));
      if (items.length > 0 || !tail) Object.assign(update, { items, media: page.media });
      tail = { version, items: page.items };
      this.tail = tail;
    }
    const parts = {
      running,
      writing,
      queued,
      waitingFor: queued === null ? null : this.waitingFor(entity.id),
      judgments: this.judgments(entity, tail, queued),
      ownerMessages: reader.unshownOwnerMessages(entity.id, tail.items),
      approval: this.approvalOf(entity),
    };
    for (const [name, value] of Object.entries(parts)) {
      if (this.changed(name, value)) Object.assign(update, { [name]: value });
    }
    if (update.queued) {
      update.media = { ...update.media, ...reader.mediaOf([update.queued]) };
    }
    return update;
  }

  /** What a waiting message shows stays the same. */
  private approvalOf(entity: EntityRow): SendApproval | null {
    if (this.approval?.id !== this.deps.pendingSend(entity.id)?.id) {
      this.approval = this.deps.reader.approvalOf(entity);
    }
    return this.approval;
  }

  private waitingFor(entityId: string): TranscriptLive['waitingFor'] {
    const { phase, retrying } = this.deps.gateway(entityId);
    return retrying ? 'turn' : WAITING_FOR[phase];
  }

  private changed(name: string, value: unknown): boolean {
    const json = JSON.stringify(value);
    if (this.sent.get(name) === json) return false;
    this.sent.set(name, json);
    return true;
  }

  private judgments(
    entity: EntityRow,
    tail: { version: string; items: TranscriptItem[] },
    queued: string | null,
  ): TranscriptLive['judgments'] {
    const key = `${tail.version} ${queued}`;
    const now = this.deps.clock.now();
    if (this.judged?.key === key && now - this.judged.readAt < JUDGMENTS_REFRESH_MS) {
      return this.judged.judgments;
    }
    const texts = [...inputsOf(tail.items), ...(queued === null ? [] : [queued])];
    const judgments = this.deps.reader.judgmentsIn(entity, texts);
    this.judged = { key, readAt: now, judgments };
    return judgments;
  }

  /** The messages the next turn, or the running one's next request, will bring in. */
  private queued(entity: EntityRow, live: LiveSession): string | null {
    if (!entity.enabled) return null;
    const view = viewOf(entity);
    const afterSeq = live.receivedToSeq ?? entity.lastDeliveredSeq;
    const toSeq = this.messageRepo.maxInboundSeqInView(view);
    if (toSeq <= (afterSeq ?? 0)) return null;
    const key = `${afterSeq}-${toSeq}`;
    const now = this.deps.clock.now();
    if (this.queue?.key === key && now - this.queue.readAt < QUEUE_REFRESH_MS) {
      return this.queue.xml;
    }
    const settings = this.deps.settings.get();
    const { rows } = this.messageRepo.listInView(view, {
      afterSeq,
      toSeq,
      limit:
        afterSeq === null
          ? settings.gateway.initialContextMessages
          : settings.gateway.maxDeliveredMessages,
      excludeOutbound: afterSeq !== null,
    });
    const persona = this.deps.handle.db
      .select({ name: personas.name })
      .from(personas)
      .where(eq(personas.id, entity.personaId))
      .get();
    const xml = waitingChat({
      rows,
      viewBuilder: this.deps.viewBuilder,
      ctx: { view, selfDisplayName: persona?.name ?? '' },
      timeZone: settings.timeZone,
      maxOcrChars: settings.media.maxOcrChars,
    });
    this.queue = { key, readAt: now, xml };
    return xml;
  }
}
