import type { ChatType, MemberRole } from '@eku-pi/shared';
import type {
  InboundAttachment,
  InboundMention,
  InboundMessageEvent,
  InboundMessageHandler,
  OutboundSendRequest,
  OutboundSendResult,
  PlatformAdapter,
  RecallResult,
  SendErrorCategory,
  TypingResult,
} from '../adapters/platform.js';
import { type Clock, RealClock } from '../util/clock.js';

export interface RecordedOutboundMessage {
  request: OutboundSendRequest;
  result: OutboundSendResult;
}

interface QueuedSendFailure {
  category: SendErrorCategory;
  code?: number;
  message?: string;
  passiveRejected?: boolean;
  fileInfoInvalidated?: boolean;
  mayHaveArrived?: boolean;
}

interface InjectCommon {
  platformUserId: string;
  platformUsername: string;
  text: string;
  isBotPlatform?: boolean;
  memberRole?: MemberRole;
  platformMsgId?: string;
  msgIdx?: string;
  refMsgIdx?: string;
  refFallbackText?: string;
  mentions?: InboundMention[];
  selfMentionIds?: string[];
  attachments?: InboundAttachment[];
  /** Defaults to the clock's now. */
  timestamp?: number;
}

/** In-memory PlatformAdapter for the tests. */
export class MockPlatformAdapter implements PlatformAdapter {
  readonly outbound: RecordedOutboundMessage[] = [];
  private msgCounter = 1;
  private nextFailures: QueuedSendFailure[] = [];
  /** The recall requests, in order. */
  readonly recalls: Array<Parameters<PlatformAdapter['recallMessage']>[0]> = [];
  /** The typing requests, in order. */
  readonly typing: Array<Parameters<NonNullable<PlatformAdapter['showTyping']>>[0]> = [];
  /** What the next recalls answer; ok once it is empty. */
  readonly recallAnswers: RecallResult[] = [];

  constructor(
    public readonly accountId: string,
    private readonly onInbound: InboundMessageHandler,
    private readonly clock: Clock = new RealClock(),
  ) {}

  async start(): Promise<void> {}

  async stop(): Promise<void> {}

  queueSendFailure(
    category: SendErrorCategory,
    code?: number,
    message?: string,
    extra?: {
      passiveRejected?: boolean;
      fileInfoInvalidated?: boolean;
      mayHaveArrived?: boolean;
    },
  ): void {
    this.nextFailures.push({ category, code, message, ...extra });
  }

  /** Builds and delivers a group event; returns it so tests can inject the same event again. */
  injectGroupMessage(
    input: InjectCommon & {
      platformGroupId: string;
      isAtBot?: boolean;
      /** Defaults to 'group'; injectDirectMessage builds the usual DM shape. */
      chatType?: ChatType;
      /** Overrides the event type derived from isAtBot. */
      eventType?: string;
    },
  ): InboundMessageEvent {
    const event = this.buildEvent(input, {
      chatType: input.chatType ?? 'group',
      platformGroupId: input.platformGroupId,
      eventType:
        input.eventType ?? (input.isAtBot ? 'GROUP_AT_MESSAGE_CREATE' : 'GROUP_MESSAGE_CREATE'),
      isAtBot: input.isAtBot ?? false,
    });
    this.onInbound(event);
    return event;
  }

  /** Builds and delivers a direct message; the group id uses the `dm:` form parsers produce. */
  injectDirectMessage(input: InjectCommon): InboundMessageEvent {
    const event = this.buildEvent(input, {
      chatType: 'dm',
      platformGroupId: `dm:${input.platformUserId}`,
      eventType: 'C2C_MESSAGE_CREATE',
      isAtBot: false,
    });
    this.onInbound(event);
    return event;
  }

  async sendMessage(req: OutboundSendRequest): Promise<OutboundSendResult> {
    const queuedErr = this.nextFailures.shift();
    if (queuedErr) {
      const result: OutboundSendResult = {
        ok: false,
        sentAt: this.clock.now(),
        usedMarkdown: false,
        errorCategory: queuedErr.category,
        errorCode: queuedErr.code,
        errorMessage: queuedErr.message ?? queuedErr.category,
        ...(queuedErr.passiveRejected ? { passiveRejected: true } : {}),
        ...(queuedErr.fileInfoInvalidated ? { fileInfoInvalidated: true } : {}),
        ...(queuedErr.mayHaveArrived ? { mayHaveArrived: true } : {}),
      };
      this.outbound.push({ request: req, result });
      return result;
    }

    const seq = this.msgCounter++;
    const result: OutboundSendResult = {
      ok: true,
      platformMsgId: `mock_out_${seq}`,
      refIdx: `REFIDX_OUT_${seq}`,
      sentAt: this.clock.now(),
      usedMarkdown: req.allowMarkdown && (req.mentions?.length ?? 0) > 0,
    };
    this.outbound.push({ request: req, result });
    return result;
  }

  async recallMessage(req: Parameters<PlatformAdapter['recallMessage']>[0]): Promise<RecallResult> {
    this.recalls.push(req);
    return this.recallAnswers.shift() ?? { ok: true };
  }

  async showTyping(
    req: Parameters<NonNullable<PlatformAdapter['showTyping']>>[0],
  ): Promise<TypingResult> {
    this.typing.push(req);
    return { ok: true };
  }

  private buildEvent(
    input: InjectCommon,
    target: { chatType: ChatType; platformGroupId: string; eventType: string; isAtBot: boolean },
  ): InboundMessageEvent {
    const seq = this.msgCounter++;
    return {
      accountId: this.accountId,
      eventType: target.eventType,
      chatType: target.chatType,
      platformGroupId: target.platformGroupId,
      platformMsgId: input.platformMsgId ?? `mock_in_${seq}`,
      platformUserId: input.platformUserId,
      platformUsername: input.platformUsername,
      ...(input.memberRole !== undefined ? { memberRole: input.memberRole } : {}),
      isBotPlatform: input.isBotPlatform ?? false,
      isAtBot: target.isAtBot,
      msgIdx: input.msgIdx ?? `REFIDX_IN_${seq}`,
      ...(input.refMsgIdx !== undefined ? { refMsgIdx: input.refMsgIdx } : {}),
      ...(input.refFallbackText !== undefined ? { refFallbackText: input.refFallbackText } : {}),
      rawContent: input.text,
      normalizedContent: input.text,
      mentions: input.mentions ?? [],
      selfMentionIds: input.selfMentionIds ?? [],
      attachments: input.attachments ?? [],
      timestamp: input.timestamp ?? this.clock.now(),
    };
  }
}
