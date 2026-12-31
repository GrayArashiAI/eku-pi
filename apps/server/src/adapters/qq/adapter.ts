import { and, asc, eq } from 'drizzle-orm';
import type { Logger } from 'pino';
import WebSocket from 'ws';
import { z } from 'zod';
import { AlertRepository } from '../../db/alerts.js';
import type { DatabaseHandle } from '../../db/database.js';
import { AccountRepository } from '../../db/entities.js';
import { newId } from '../../db/ids.js';
import { accounts, rawInboxEvents } from '../../db/schema.js';
import type { MediaStore } from '../../media/types.js';
import type { ForwardedRecord } from '../../messages/forwarded-record.js';
import type { AppSettingsService } from '../../settings/app-settings.js';
import { type Clock, RealClock, type TimerHandle } from '../../util/clock.js';
import { errorText } from '../../util/error-text.js';
import type { FetchLike } from '../../util/fetch.js';
import type {
  GroupAnnouncementsResult,
  GroupInfoResult,
  GroupReceiveScopeResult,
  InboundMessageHandler,
  OutboundSendRequest,
  OutboundSendResult,
  PlatformAdapter,
  RecallResult,
  ReceiveScopeNotice,
  TypingResult,
} from '../platform.js';
import { qqAvatarUrl } from './avatar.js';
import {
  parseQqReceiveScope,
  type QqCredentials,
  QqCredentialsRefusedError,
  QqRestClient,
} from './client.js';
import { classifyQqWsCloseCode, connectionErrorText, mayIndicateStaleFileInfo } from './errors.js';
import { QqMediaUploader } from './media-upload.js';
import {
  isQqMessageEventType,
  parseForwardedRecord,
  parseQqMemberEvent,
  parseQqMessage,
  qqMemberEventOf,
} from './parser.js';

/** Group and direct messages, and interactions. */
const QQ_BASE_INTENTS = (1 << 25) | (1 << 26);
/** With members coming and going (GROUP_MEMBER_EVENT), which QQ may not grant every bot. */
const QQ_INTENTS = QQ_BASE_INTENTS | (1 << 24);

/**
 * The msg_seq of typing requests counts up from here. QQ drops a request that repeats a message's
 * msg_seq, and her replies to that message count up from 1.
 */
const TYPING_SEQ_START = 1000;

/**
 * How long a new connection may stay silent before its session is ready. Heartbeats start with
 * Hello, so until then nothing else notices a peer that takes the connection and says nothing.
 */
const SESSION_SILENCE_MS = 30_000;
/** The owner is told of an outage once it has lasted this long. */
const OUTAGE_NOTICE_MS = 5 * 60_000;

const receiveScopeEventSchema = z.looseObject({
  group_openid: z.string().min(1),
  recv_msg_setting: z.string(),
});
const groupJoinedEventSchema = z.looseObject({ group_openid: z.string().min(1) });

/** What QQ names in its Hello. */
const HEARTBEAT_MS = 41_250;

/** An interval that cannot be meant would send without a pause, or never notice a dead connection. */
function heartbeatIntervalOf(named: unknown): number {
  return typeof named === 'number' && named >= 1_000 && named <= 600_000 ? named : HEARTBEAT_MS;
}

interface WsPayload {
  op: number;
  d?: unknown;
  s?: number | null;
  t?: string | null;
}

export interface QqOfficialAdapterOptions {
  accountId: string;
  credentials: QqCredentials;
  handle: DatabaseHandle;
  settings: AppSettingsService;
  mediaStore: MediaStore;
  logger: Logger;
  onInboundMessage: InboundMessageHandler;
  onReceiveScope: (notice: ReceiveScopeNotice) => void;
  clock?: Clock;
  fetchImpl?: FetchLike;
  webSocketFactory?: (url: string) => WebSocket;
}

export class QqOfficialAdapter implements PlatformAdapter {
  readonly accountId: string;

  private readonly rest: QqRestClient;
  private readonly uploader: QqMediaUploader;
  private readonly alerts: AlertRepository;
  private readonly accountsRepo: AccountRepository;
  private readonly clock: Clock;
  private readonly wsFactory: (url: string) => WebSocket;

  private ws: WebSocket | null = null;
  private running = false;
  // Bumped by start and stop, so work begun for an earlier run cannot open a socket afterwards.
  private runGeneration = 0;
  // The run whose first session asked for a recheck of the receive scopes.
  private scopesCheckedInRun = 0;
  // op 9 without resume asks for a new session. ws reports the close code the server sends back,
  // not the one passed to close(), so the request is kept until the socket closes.
  private reidentifyOnClose = false;
  // An Identify was sent on the current socket and READY has not come.
  private identifying = false;
  // QQ turned an Identify with the member events down, so this run asks without them.
  private memberEventsRefused = false;
  private typingRequests = 0;
  private heartbeatTimer: TimerHandle | null = null;
  private reconnectTimer: TimerHandle | null = null;
  /** Set while the current socket has no session yet. */
  private sessionTimer: TimerHandle | null = null;
  private heartbeatIntervalMs = HEARTBEAT_MS;
  private awaitingHeartbeatAck = false;
  private sessionId: string | null = null;
  private lastSeq: number | null = null;
  /** accounts.ws_intents */
  private sessionIntents: number | null = null;
  private botPlatformUserId: string | null = null;
  private reconnectAttempt = 0;
  /** The first failure since the last session, until the next one is ready. */
  private outage: { since: number; isReported: boolean } | null = null;
  /** The first thing that went wrong on the current attempt; what follows is a consequence. */
  private failure: string | null = null;
  /** Settles with the credentials check of the last start(); never rejects. */
  private firstCheck: Promise<void> = Promise.resolve();
  /** Whether QQ's API answered the last time it was asked for a connection. */
  private isReachable = false;
  private readonly groupInfoCache = new Map<
    string,
    { result: GroupInfoResult; fetchedAt: number }
  >();
  // The group-info whitelist is account-wide, so one denial answers for every group.
  private groupInfoDenied: { result: GroupInfoResult; at: number } | null = null;

  constructor(private readonly opts: QqOfficialAdapterOptions) {
    this.accountId = opts.accountId;
    this.clock = opts.clock ?? new RealClock();
    this.rest = new QqRestClient({
      credentials: opts.credentials,
      logger: opts.logger,
      requestTimeoutMs: opts.settings.get().qq.requestTimeoutSec * 1000,
      clock: this.clock,
      fetchImpl: opts.fetchImpl,
    });
    this.uploader = new QqMediaUploader({
      accountId: opts.accountId,
      client: this.rest,
      handle: opts.handle,
      mediaStore: opts.mediaStore,
      settings: opts.settings,
      clock: this.clock,
      logger: opts.logger,
    });
    this.alerts = new AlertRepository(opts.handle);
    this.accountsRepo = new AccountRepository(opts.handle);
    this.wsFactory = opts.webSocketFactory ?? ((url) => new WebSocket(url));
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.isReachable = false;
    this.outage = null;
    this.failure = null;
    const generation = ++this.runGeneration;
    // The stored status is that of the last run.
    this.updateAccountStatus('connecting', null);

    // Load persisted session_id, seq, and bot_platform_user_id for crash-safe Resume
    const acc = this.opts.handle.db
      .select()
      .from(accounts)
      .where(eq(accounts.id, this.accountId))
      .get();
    if (acc) {
      this.sessionId = acc.wsSessionId;
      this.lastSeq = acc.wsLastSeq;
      this.sessionIntents = acc.wsIntents;
      this.botPlatformUserId = acc.botPlatformUserId;
    }

    // Events stored before a crash are handed over before new ones arrive, so their order holds.
    this.replayPendingInbox();

    // Check the credentials before connecting, so that a start with wrong ones fails here and the
    // owner who asked for it is told.
    const check = this.rest.getAccessToken(true);
    this.firstCheck = check.then(
      () => {
        if (this.isCurrentRun(generation)) this.isReachable = true;
      },
      () => {},
    );
    try {
      await check;
    } catch (err) {
      // A stop, or a stop and a new start, during the check owns the account status now.
      if (generation !== this.runGeneration) throw err;
      if (!(err instanceof QqCredentialsRefusedError)) {
        // The host may start before its network does, so this failure waits like a lost connection.
        this.connectFailed(err, 'Failed to get a QQ access token');
        return;
      }
      this.stopForRefusedCredentials(err);
      throw err;
    }

    if (generation !== this.runGeneration) return;
    await this.connect(false);
  }

  async stop(options?: { preserveStatus?: boolean }): Promise<void> {
    this.running = false;
    this.runGeneration++;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.close(1000, 'shutdown');
      } catch {
        // ignore close errors
      }
      this.ws = null;
    }
    if (!options?.preserveStatus) {
      this.updateAccountStatus('stopped', null);
    }
  }

  async canReach(): Promise<boolean> {
    await this.firstCheck;
    return this.running && this.isReachable;
  }

  async sendMessage(req: OutboundSendRequest): Promise<OutboundSendResult> {
    const { media, ...rest } = req;
    if (!media) return this.rest.sendMessage(rest);

    const resolved = await this.uploader.resolve(req.chatType, req.platformTargetId, media);
    if (!resolved.ok) return resolved.result;
    const result = await this.rest.sendMessage({ ...rest, fileInfo: resolved.fileInfo });
    if (
      resolved.fromCache &&
      !result.ok &&
      mayIndicateStaleFileInfo(result.errorCategory, result.errorCode)
    ) {
      // The cached file_info may have gone stale. The request's msg_seq is spent, so the caller
      // resends with a new one, and that send misses the cache and uploads again.
      this.uploader.invalidate(resolved.key);
      return { ...result, fileInfoInvalidated: true };
    }
    return result;
  }

  recallMessage(req: Parameters<PlatformAdapter['recallMessage']>[0]): Promise<RecallResult> {
    return this.rest.recallMessage(req.chatType, req.platformTargetId, req.platformMsgId);
  }

  showTyping(req: {
    platformUserId: string;
    platformMsgId: string;
    seconds: number;
  }): Promise<TypingResult> {
    return this.rest.showTyping({
      userOpenid: req.platformUserId,
      platformMsgId: req.platformMsgId,
      msgSeq: TYPING_SEQ_START + this.typingRequests++,
      seconds: req.seconds,
    });
  }

  fetchGroupAnnouncements(
    platformGroupId: string,
    limit: number,
  ): Promise<GroupAnnouncementsResult> {
    return this.rest.getGroupAnnouncements(platformGroupId, limit);
  }

  memberAvatarUrl(platformUserId: string): string {
    return qqAvatarUrl(this.opts.credentials.appId, platformUserId, 640);
  }

  readForwardedRecord(rawContent: string): ForwardedRecord | null {
    return parseForwardedRecord(rawContent, this.knownSelfIds());
  }

  fetchGroupReceiveScope(platformGroupId: string): Promise<GroupReceiveScopeResult> {
    return this.rest.getGroupReceiveScope(platformGroupId);
  }

  async fetchGroupInfo(
    platformGroupId: string,
    options?: { forceRefresh?: boolean },
  ): Promise<GroupInfoResult> {
    const now = this.clock.now();
    const qq = this.opts.settings.get().qq;
    if (!options?.forceRefresh) {
      if (
        this.groupInfoDenied &&
        now - this.groupInfoDenied.at < qq.groupInfoDeniedCacheSec * 1000
      ) {
        return this.groupInfoDenied.result;
      }
      const cached = this.groupInfoCache.get(platformGroupId);
      if (cached) {
        const ttlSec = cached.result.ok ? qq.groupInfoCacheSec : qq.groupInfoRetrySec;
        if (now - cached.fetchedAt < ttlSec * 1000) return cached.result;
      }
    }
    const result = await this.rest.getGroupInfo(platformGroupId);
    if (result.denied) {
      this.groupInfoDenied = { result, at: now };
    } else if (result.ok) {
      this.groupInfoDenied = null;
    }
    this.groupInfoCache.set(platformGroupId, { result, fetchedAt: now });
    return result;
  }

  private clearTimers(): void {
    this.heartbeatTimer?.cancel();
    this.heartbeatTimer = null;
    this.reconnectTimer?.cancel();
    this.reconnectTimer = null;
    this.sessionTimer?.cancel();
    this.sessionTimer = null;
  }

  /** Trying again cannot help until the owner enters other credentials. */
  private stopForRefusedCredentials(err: QqCredentialsRefusedError): void {
    this.running = false;
    this.clearTimers();
    this.updateAccountStatus('error', err.message);
    this.alerts.record({
      code: 'QQ_AUTH_FAILED',
      severity: 'error',
      source: `qq:${this.accountId}`,
      title: 'QQ 拒绝了机器人的凭证，已停止连接，请检查 AppID 和 AppSecret',
      detail: { accountId: this.accountId, error: err.message },
      now: this.clock.now(),
    });
  }

  private updateAccountStatus(status: string, lastError: string | null): void {
    this.opts.handle.db
      .update(accounts)
      .set({ status, lastError, updatedAt: this.clock.now() })
      .where(eq(accounts.id, this.accountId))
      .run();
  }

  private persistSessionCursor(): void {
    this.opts.handle.db
      .update(accounts)
      .set({
        wsSessionId: this.sessionId,
        wsLastSeq: this.lastSeq,
        wsIntents: this.sessionIntents,
        botPlatformUserId: this.botPlatformUserId,
        updatedAt: this.clock.now(),
      })
      .where(eq(accounts.id, this.accountId))
      .run();
  }

  private async connect(forceFreshIdentify: boolean): Promise<void> {
    if (!this.running) return;
    const generation = this.runGeneration;
    this.clearTimers();
    this.failure = null;
    this.updateAccountStatus('connecting', null);

    if (forceFreshIdentify) {
      this.sessionId = null;
      this.lastSeq = null;
      this.sessionIntents = null;
      this.persistSessionCursor();
    }

    let gatewayUrl: string;
    try {
      gatewayUrl = await this.rest.getGatewayUrl();
    } catch (err) {
      if (!this.isCurrentRun(generation)) return;
      this.isReachable = false;
      this.connectFailed(err, 'Failed to fetch QQ gateway URL');
      return;
    }
    // stop() may have run while the gateway URL was fetched.
    if (!this.isCurrentRun(generation)) return;
    this.isReachable = true;

    let ws: WebSocket;
    try {
      ws = this.wsFactory(gatewayUrl);
    } catch (err) {
      this.connectFailed(err, 'Failed to open the QQ gateway WebSocket');
      return;
    }
    this.ws = ws;
    this.awaitingHeartbeatAck = false;
    this.reidentifyOnClose = false;
    this.identifying = false;
    this.awaitSession(ws);

    ws.on('message', (raw) => {
      this.handleRawFrame(ws, raw.toString('utf8')).catch((err: unknown) =>
        this.dropConnection(ws, err),
      );
    });
    ws.on('close', (code) => {
      try {
        this.handleClose(ws, code);
      } catch (err) {
        // The status or the notice could not be written, and nobody else hears of it.
        this.opts.logger.error({ err, accountId: this.accountId }, 'QQ close not recorded');
      }
    });
    ws.on('error', (err) => {
      this.opts.logger.warn({ err, accountId: this.accountId }, 'QQ WebSocket error');
      if (ws === this.ws) this.failure ??= connectionErrorText(err);
    });
  }

  private isCurrentRun(generation: number): boolean {
    return this.running && generation === this.runGeneration;
  }

  private connectFailed(err: unknown, logMessage: string): void {
    this.opts.logger.warn({ err, accountId: this.accountId }, logMessage);
    if (err instanceof QqCredentialsRefusedError) {
      this.stopForRefusedCredentials(err);
      return;
    }
    this.failure ??= connectionErrorText(err);
    this.updateAccountStatus('error', `连接 QQ 失败，会自动重试：${connectionErrorText(err)}`);
    this.scheduleReconnect(false);
  }

  /**
   * Every frame but a heartbeat ACK starts the wait anew: a resume can bring many missed events
   * before RESUMED.
   */
  private awaitSession(ws: WebSocket): void {
    this.sessionTimer?.cancel();
    this.sessionTimer = this.clock.setTimeout(() => {
      this.sessionTimer = null;
      this.dropConnection(ws, new Error('QQ gateway went silent before the session was ready'));
    }, SESSION_SILENCE_MS);
  }

  private sessionReady(): void {
    this.sessionTimer?.cancel();
    this.sessionTimer = null;
    this.reconnectAttempt = 0;
    this.outage = null;
  }

  /**
   * A frame that could not be handled, or none at all, ends the connection. The reconnect resumes
   * from the last stored seq, so QQ sends again a dispatch that was not stored.
   */
  private dropConnection(ws: WebSocket, err: unknown): void {
    this.opts.logger.error(
      { err, accountId: this.accountId },
      'The QQ gateway connection failed; reconnecting',
    );
    if (ws !== this.ws) return;
    this.failure ??= connectionErrorText(err);
    try {
      ws.terminate();
    } catch (terminateErr) {
      this.opts.logger.warn(
        { err: terminateErr, accountId: this.accountId },
        'Failed to terminate the QQ WebSocket',
      );
    }
  }

  private handleClose(ws: WebSocket, code: number): void {
    // A socket left behind by stop() or by a newer connection has nothing left to drive.
    if (ws !== this.ws) return;
    this.clearTimers();
    if (!this.running) return;
    this.failure ??= `QQ closed the gateway connection (${code})`;
    // 4013: invalid intents; 4014: intents without permission.
    if ((code === 4013 || code === 4014) && this.askedForMemberEvents()) {
      this.retryWithoutMemberEvents(ws);
      return;
    }
    const classified = classifyQqWsCloseCode(code);
    const action =
      this.reidentifyOnClose && classified !== 'fatal_stop' ? 'reidentify' : classified;
    this.reidentifyOnClose = false;
    if (code === 4009) {
      this.opts.logger.info(
        { code, action, accountId: this.accountId },
        'QQ WebSocket connection rotated (4009); resuming session',
      );
    } else {
      this.opts.logger.warn({ code, action, accountId: this.accountId }, 'QQ WebSocket closed');
    }

    if (action === 'fatal_stop') {
      this.running = false;
      const msg = `QQ 网关返回致命关闭码 ${code}，已停止自动重连`;
      this.updateAccountStatus('error', msg);
      this.alerts.record({
        code: 'QQ_WS_FATAL_CLOSE',
        severity: 'error',
        source: `qq:${this.accountId}`,
        title: msg,
        detail: { accountId: this.accountId, closeCode: code },
        now: this.clock.now(),
      });
      return;
    }

    if (action === 'reidentify') {
      // First, because a database that cannot be written must not end the retries.
      this.scheduleReconnect(true);
      this.alerts.record({
        code: 'QQ_WS_SESSION_RESET',
        severity: 'warn',
        source: `qq:${this.accountId}`,
        title: `QQ 会话失效 (close=${code})，已重新 Identify，期间可能丢失消息`,
        detail: { accountId: this.accountId, closeCode: code },
        now: this.clock.now(),
      });
      return;
    }

    if (action === 'refresh_token_resume') {
      // A failed refresh still reconnects; a token close code on that connection refreshes again.
      // Refused credentials end it here: the connection would go on using the old token, which QQ
      // has just rejected, until the token expires.
      this.rest
        .getAccessToken(true)
        .catch((err: unknown) => {
          this.opts.logger.warn(
            { err, accountId: this.accountId },
            'QQ access token refresh failed after a token close code',
          );
          if (ws === this.ws && this.running && err instanceof QqCredentialsRefusedError) {
            this.stopForRefusedCredentials(err);
          }
        })
        .then(() => {
          if (ws === this.ws) this.scheduleReconnect(false);
        })
        .catch((err: unknown) => {
          this.opts.logger.error({ err, accountId: this.accountId }, 'QQ close not recorded');
        });
      return;
    }

    this.scheduleReconnect(false);
  }

  private askedForMemberEvents(): boolean {
    return this.identifying && !this.memberEventsRefused;
  }

  /** The READY of the next Identify shows that the member events were all QQ minded. */
  private retryWithoutMemberEvents(ws: WebSocket): void {
    this.memberEventsRefused = true;
    this.abandon(ws);
    this.scheduleReconnect(true);
  }

  /**
   * A session keeps the intents it began with, so one from before QQ_INTENTS changed is replaced
   * by a new one. RESUMED came after everything the old one had missed.
   */
  private renewSession(ws: WebSocket): void {
    this.opts.logger.info({ accountId: this.accountId }, 'New QQ session for changed intents');
    this.abandon(ws);
    this.connect(true).catch((err: unknown) => {
      this.opts.logger.error({ err, accountId: this.accountId }, 'QQ reconnect failed');
      this.failure ??= connectionErrorText(err);
      this.scheduleReconnect(true);
    });
  }

  /** Closes a socket whose close event the adapter is not to act on. */
  private abandon(ws: WebSocket): void {
    this.clearTimers();
    this.ws = null;
    try {
      ws.close(1000, 'new session');
    } catch (err) {
      this.opts.logger.warn({ err, accountId: this.accountId }, 'Failed to close a QQ WebSocket');
    }
  }

  /** Every failed attempt comes through here, so a lasting outage is noticed within a minute. */
  private reportOutage(): void {
    const now = this.clock.now();
    this.outage ??= { since: now, isReported: false };
    if (this.outage.isReported || now - this.outage.since < OUTAGE_NOTICE_MS) return;
    try {
      this.alerts.record({
        code: 'QQ_UNREACHABLE',
        severity: 'warn',
        source: `qq:${this.accountId}`,
        title: '已经超过 5 分钟连不上 QQ，会继续自动重试',
        detail: { accountId: this.accountId, error: this.failure },
        now,
      });
      this.outage.isReported = true;
    } catch (err) {
      // A database that cannot be written must not end the retries; the next one reports.
      this.opts.logger.error({ err, accountId: this.accountId }, 'QQ outage not reported');
    }
  }

  private scheduleReconnect(forceFreshIdentify: boolean): void {
    if (!this.running) return;
    this.reportOutage();
    this.reconnectAttempt++;
    const delayMs = Math.min(60_000, 1_500 * 2 ** Math.min(this.reconnectAttempt - 1, 5));
    this.reconnectTimer = this.clock.setTimeout(() => {
      this.connect(forceFreshIdentify).catch((err: unknown) => {
        this.opts.logger.error({ err, accountId: this.accountId }, 'QQ reconnect failed');
        this.failure ??= connectionErrorText(err);
        this.scheduleReconnect(forceFreshIdentify);
      });
    }, delayMs);
  }

  private sendWs(payload: WsPayload): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  private startHeartbeatLoop(): void {
    this.heartbeatTimer?.cancel();
    const tick = () => {
      if (!this.running || !this.ws) return;
      if (this.awaitingHeartbeatAck) {
        this.opts.logger.warn(
          { accountId: this.accountId },
          'QQ heartbeat ACK missed; reconnecting',
        );
        try {
          this.ws.terminate();
        } catch {
          // ignore
        }
        return;
      }
      this.awaitingHeartbeatAck = true;
      this.sendWs({ op: 1, d: this.lastSeq });
      this.heartbeatTimer = this.clock.setTimeout(tick, this.heartbeatIntervalMs);
    };
    this.heartbeatTimer = this.clock.setTimeout(tick, this.heartbeatIntervalMs);
  }

  /** Whether frames from this socket still belong to the running connection. */
  private isLiveSocket(ws: WebSocket): boolean {
    // Frames that arrive while a socket closes are dropped before their seq is stored, so the
    // resume gets them again; ws keeps emitting them during the close handshake.
    return this.running && ws === this.ws && ws.readyState === WebSocket.OPEN;
  }

  private async handleRawFrame(ws: WebSocket, raw: string): Promise<void> {
    if (!this.isLiveSocket(ws)) return;
    let frame: WsPayload;
    try {
      frame = JSON.parse(raw) as WsPayload;
    } catch {
      return;
    }

    if (this.sessionTimer && frame.op !== 11) this.awaitSession(ws);

    switch (frame.op) {
      case 10: {
        // Hello
        const hello = (frame.d ?? {}) as { heartbeat_interval?: unknown };
        this.heartbeatIntervalMs = heartbeatIntervalOf(hello.heartbeat_interval);
        this.startHeartbeatLoop();
        const token = await this.rest.getAccessToken();
        // The socket may have closed, or the adapter stopped, while the token was fetched.
        if (!this.isLiveSocket(ws)) return;
        if (this.sessionId && this.lastSeq !== null) {
          this.sendWs({
            op: 6,
            d: { token: `QQBot ${token}`, session_id: this.sessionId, seq: this.lastSeq },
          });
        } else {
          this.identifying = true;
          this.sendWs({
            op: 2,
            d: {
              token: `QQBot ${token}`,
              intents: this.memberEventsRefused ? QQ_BASE_INTENTS : QQ_INTENTS,
              shard: [0, 1],
            },
          });
        }
        break;
      }
      case 11: {
        // Heartbeat ACK
        this.awaitingHeartbeatAck = false;
        break;
      }
      case 7: {
        // Server requested Reconnect
        ws.close(4000, 'reconnect requested');
        break;
      }
      case 9: {
        // Invalid Session: resumable=true resumes, resumable=false needs a fresh Identify.
        const resumable = frame.d === true;
        if (!resumable && this.askedForMemberEvents()) {
          this.retryWithoutMemberEvents(ws);
          break;
        }
        if (!resumable) this.reidentifyOnClose = true;
        ws.close(resumable ? 4000 : 4006, 'invalid session');
        break;
      }
      case 0: {
        this.handleDispatch(ws, frame);
        break;
      }
      default:
        break;
    }
  }

  /** Synchronous for messages, so dispatches reach the handler in the order QQ sent them. */
  private handleDispatch(ws: WebSocket, frame: WsPayload): void {
    const eventType = frame.t ?? 'UNKNOWN';
    const seq = typeof frame.s === 'number' ? frame.s : null;
    const data = (frame.d ?? {}) as Record<string, unknown>;

    if (eventType === 'READY') {
      const user = (data.user ?? {}) as { id?: string };
      if (typeof data.session_id === 'string') this.sessionId = data.session_id;
      if (typeof user.id === 'string') this.botPlatformUserId = user.id;
      if (seq !== null) this.lastSeq = seq;
      this.identifying = false;
      this.sessionIntents = QQ_INTENTS;
      this.sessionReady();
      this.persistSessionCursor();
      this.updateAccountStatus('connected', null);
      if (this.memberEventsRefused) this.reportMemberEventsRefused();
      this.recheckReceiveScopes();
      return;
    }

    if (eventType === 'RESUMED') {
      if (seq !== null) this.lastSeq = seq;
      this.sessionReady();
      this.persistSessionCursor();
      this.updateAccountStatus('connected', null);
      // A resume brings the missed events along, so one check per run is enough.
      if (this.scopesCheckedInRun !== this.runGeneration) this.recheckReceiveScopes();
      if (this.sessionIntents !== QQ_INTENTS) this.renewSession(ws);
      return;
    }

    // Every event, unknown types included, is stored before seq advances, so a crash after the
    // seq is persisted can never lose an event that QQ will not resend.
    const inboxId = newId('inb');
    this.opts.handle.db
      .insert(rawInboxEvents)
      .values({
        id: inboxId,
        accountId: this.accountId,
        eventType,
        payloadJson: JSON.stringify(data),
        status: 'pending',
        receivedAt: this.clock.now(),
      })
      .run();

    if (seq !== null) {
      this.lastSeq = seq;
      this.persistSessionCursor();
    }

    if (eventType === 'INTERACTION_CREATE') {
      this.ackInteraction(inboxId, data).catch((err: unknown) => {
        this.opts.logger.error({ err, inboxId }, 'Failed to record a QQ interaction ack');
      });
      return;
    }
    this.processInboxEvent(inboxId, eventType, data);
  }

  private reportMemberEventsRefused(): void {
    this.alerts.record({
      code: 'QQ_MEMBER_EVENTS_REFUSED',
      severity: 'warn',
      source: `qq:${this.accountId}`,
      title: 'QQ 没有给这个机器人开放成员变动，收不到进群和退群',
      detail: { accountId: this.accountId },
      now: this.clock.now(),
    });
  }

  private recheckReceiveScopes(): void {
    this.scopesCheckedInRun = this.runGeneration;
    this.opts.onReceiveScope({ kind: 'recheck', platformGroupId: null });
  }

  private async ackInteraction(inboxId: string, data: Record<string, unknown>): Promise<void> {
    try {
      if (typeof data.id !== 'string' || data.id === '') {
        throw new Error('INTERACTION_CREATE without id');
      }
      await this.rest.ackInteraction(data.id);
      this.markInbox(inboxId, 'processed', null);
    } catch (err) {
      this.markInbox(inboxId, 'failed', err);
      this.opts.logger.error({ err, inboxId }, 'Failed to acknowledge QQ interaction');
    }
  }

  /** The handler stores the message synchronously, so the row is final when this returns. */
  private processInboxEvent(inboxId: string, eventType: string, payload: unknown): void {
    const memberEvent = qqMemberEventOf(eventType);
    try {
      if (isQqMessageEventType(eventType)) {
        const ignored: string[] = [];
        const event = parseQqMessage({
          accountId: this.accountId,
          eventType,
          payload,
          knownSelfIds: this.knownSelfIds(),
          onIgnoredDetail: (detail) => ignored.push(detail),
        });
        if (ignored.length > 0) {
          // The raw payload stays in the inbox row for a closer look.
          this.opts.logger.warn(
            { accountId: this.accountId, eventType, inboxId, ignored },
            'Left malformed optional details out of a QQ message',
          );
        }
        this.opts.onInboundMessage(event);
      } else if (memberEvent !== null) {
        const event = parseQqMemberEvent({ accountId: this.accountId, eventType, payload });
        if (!this.knownSelfIds().has(event.platformUserId)) this.opts.onInboundMessage(event);
      } else if (eventType === 'GROUP_BOT_RECV_SCOPE_CHANGE') {
        const change = receiveScopeEventSchema.parse(payload);
        this.opts.onReceiveScope({
          kind: 'changed',
          platformGroupId: change.group_openid,
          scope: parseQqReceiveScope(change.recv_msg_setting),
        });
      } else if (eventType === 'GROUP_ADD_ROBOT') {
        // Joining again starts from the default setting, without an event about it.
        const { group_openid } = groupJoinedEventSchema.parse(payload);
        this.opts.onReceiveScope({ kind: 'recheck', platformGroupId: group_openid });
      }
      this.markInbox(inboxId, 'processed', null);
    } catch (err) {
      this.markInbox(inboxId, 'failed', err);
      this.opts.logger.error({ err, eventType, inboxId }, 'Failed to process QQ dispatch event');
      this.alerts.record({
        code: 'QQ_EVENT_FAILED',
        severity: 'error',
        source: `qq:${this.accountId}`,
        title: 'QQ 发来的一条消息或事件没能处理，角色看不到它',
        detail: {
          accountId: this.accountId,
          eventType,
          inboxId,
          error: errorText(err),
        },
        countInto: 'unread',
        now: this.clock.now(),
      });
    }
  }

  /**
   * Hands over events stored but never processed, oldest first. Already ingested messages dedupe
   * in the handler. Interactions are only marked: their ack matters within seconds, and a
   * replayed one is always late.
   */
  private replayPendingInbox(): void {
    const rows = this.opts.handle.db
      .select()
      .from(rawInboxEvents)
      .where(
        and(eq(rawInboxEvents.accountId, this.accountId), eq(rawInboxEvents.status, 'pending')),
      )
      .orderBy(asc(rawInboxEvents.receivedAt), asc(rawInboxEvents.id))
      .all();
    for (const row of rows) {
      if (row.eventType === 'INTERACTION_CREATE') {
        this.markInbox(row.id, 'processed', null);
        continue;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(row.payloadJson);
      } catch (err) {
        this.markInbox(row.id, 'failed', err);
        continue;
      }
      this.processInboxEvent(row.id, row.eventType, payload);
    }
    if (rows.length > 0) {
      this.opts.logger.info(
        { accountId: this.accountId, count: rows.length },
        'Replayed pending QQ inbox events',
      );
    }
  }

  private knownSelfIds(): Set<string> {
    const ids = new Set(this.accountsRepo.getSelfMentionIds(this.accountId));
    if (this.botPlatformUserId) ids.add(this.botPlatformUserId);
    return ids;
  }

  private markInbox(inboxId: string, status: 'processed' | 'failed', err: unknown): void {
    this.opts.handle.db
      .update(rawInboxEvents)
      .set({
        status,
        error: err === null ? null : errorText(err),
      })
      .where(eq(rawInboxEvents.id, inboxId))
      .run();
  }
}
