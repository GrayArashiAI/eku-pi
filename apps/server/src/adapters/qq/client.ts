import { createHash } from 'node:crypto';
import type { ChatType } from '@eku-pi/shared';
import type { Logger } from 'pino';
import { z } from 'zod';
import { type Clock, RealClock } from '../../util/clock.js';
import { errorText } from '../../util/error-text.js';
import type { FetchLike } from '../../util/fetch.js';
import type {
  GroupAnnouncementsResult,
  GroupInfoResult,
  GroupReceiveScope,
  GroupReceiveScopeResult,
  OutboundSendRequest,
  OutboundSendResult,
  RecallResult,
  TypingResult,
} from '../platform.js';
import {
  classifyQqRecallError,
  classifyQqSendError,
  isPreSendNetworkError,
  isQqRefusalToRetry,
} from './errors.js';
import { disarmQqTags, formatQqMarkdown, needsQqMarkdown, plainMentions } from './markdown.js';

const QQ_API_BASE = 'https://api.bot.qq.com';

// QQ refuses a group's info and announcements to bots that are not whitelisted for them.
const QQ_GROUP_INFO_DENIED_CODES: ReadonlySet<number> = new Set([11253, 40012010]);

/** QQ has not taken the part in yet and asks for the confirmation again. */
const QQ_PART_NOT_READY_CODE = 40093001;
/** upload_prepare wants a digest of the file's first bytes, this many of them. */
const QQ_HEAD_DIGEST_BYTES = 10_002_432;
const PART_PUT_ATTEMPTS = 3;
const PART_RETRY_DELAY_MS = 1000;

export interface QqCredentials {
  appId: string;
  appSecret: string;
}

interface TokenCache {
  accessToken: string;
  expiresAt: number;
}

/** A send request after media has been turned into a file_info. */
export type QqSendRequest = Omit<OutboundSendRequest, 'media'> & { fileInfo?: string };

export interface QqUploadInput {
  fileType: 1 | 2 | 3 | 4;
  bytes: Buffer;
  fileName: string;
}

export interface QqUploadResult {
  fileInfo: string;
  /** Seconds the file_info stays valid; 0 means it does not expire. */
  ttlSec: number;
}

/**
 * getAppAccessToken codes that name the credentials or the bot itself: AppID invalid, AppID and
 * AppSecret do not match, no such bot. Trying again cannot help with these. Any other code, such
 * as 100001 for too many requests, comes with the same HTTP 200 and may pass.
 */
const REFUSED_CREDENTIALS_CODES: ReadonlySet<number> = new Set([100007, 100016, 10004]);

/** QQ answered the token request and turned the AppID or AppSecret down. */
export class QqCredentialsRefusedError extends Error {
  override name = 'QqCredentialsRefusedError';
}

/** A rich-media upload QQ refused or that never got an answer. */
export class QqUploadError extends Error {
  override name = 'QqUploadError';
  constructor(
    message: string,
    readonly httpStatus: number | null,
    readonly qqCode: number | undefined,
  ) {
    super(message);
  }
}

const uploadResponseSchema = z.looseObject({
  file_info: z.string().min(1),
  ttl: z.number().int().nonnegative(),
});

const uploadPrepareSchema = z.looseObject({
  upload_id: z.string().min(1),
  parts: z
    .array(
      z.looseObject({
        index: z.number().int(),
        presigned_url: z.string().refine(isHttpsUrl, 'not an https URL'),
        // Sent as a string.
        block_size: z.coerce.number().int().positive(),
      }),
    )
    .min(1),
});

const groupInfoSchema = z.looseObject({
  group_name: z.string().nullish(),
  group_finger_memo: z.string().nullish(),
  group_class_text: z.string().nullish(),
  group_tags: z.array(z.string()).nullish(),
  group_member_num: z.number().int().nonnegative().nullish(),
});

const announcementsSchema = z.looseObject({
  announces: z
    .array(
      z.looseObject({
        type: z.string().nullish(),
        content: z.string().nullish(),
        publish_time: z.string().nullish(),
        pinned: z.boolean().nullish(),
        publisher_name: z.string().nullish(),
        images: z.array(z.string()).nullish(),
      }),
    )
    .nullish(),
  next_cursor: z.string().nullish(),
});

const botStateSchema = z.looseObject({ recv_msg_setting: z.string() });

/** The values of recv_msg_setting; QQ does not say what mention_and_context delivers. */
export function parseQqReceiveScope(setting: string): GroupReceiveScope {
  if (setting === 'all') return 'all';
  return setting === 'only_mention' ? 'at_only' : 'unclear';
}

const errorBodySchema = z.looseObject({
  code: z.number().optional(),
  message: z.string().optional(),
});

function parseJsonObject(rawText: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(rawText);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function errorInfo(body: Record<string, unknown> | null): { code?: number; message?: string } {
  const parsed = errorBodySchema.safeParse(body ?? {});
  return parsed.success ? parsed.data : {};
}

function isHttpsUrl(url: string): boolean {
  return URL.canParse(url) && new URL(url).protocol === 'https:';
}

function hexDigest(algorithm: 'md5' | 'sha1', bytes: Buffer): string {
  return createHash(algorithm).update(bytes).digest('hex');
}

/** The answer to an upload request QQ took. */
interface UploadReply {
  status: number;
  body: Record<string, unknown> | null;
}

function parseUploadReply<T extends z.ZodType>(schema: T, reply: UploadReply): z.infer<T> {
  const parsed = schema.safeParse(reply.body);
  if (parsed.success) return parsed.data;
  throw new QqUploadError(
    `QQ media upload returned an unexpected body: ${z.prettifyError(parsed.error)}`,
    reply.status,
    undefined,
  );
}

function uploadedFile(reply: UploadReply): QqUploadResult {
  const { file_info, ttl } = parseUploadReply(uploadResponseSchema, reply);
  return { fileInfo: file_info, ttlSec: ttl };
}

/** An authorized request's answer; `refused` when QQ did not do what was asked. */
interface QqReply {
  refused: boolean;
  body: Record<string, unknown> | null;
  code?: number;
  /** What went wrong, for logs; empty when nothing did. */
  error: string;
}

function chatPath(chatType: ChatType, targetId: string): string {
  const id = encodeURIComponent(targetId);
  return chatType === 'group' ? `/v2/groups/${id}` : `/v2/users/${id}`;
}

export interface QqRestClientOptions {
  credentials: QqCredentials;
  logger: Logger;
  requestTimeoutMs: number;
  clock?: Clock;
  fetchImpl?: FetchLike;
}

export class QqRestClient {
  private tokenCache: TokenCache | null = null;
  private tokenPromise: Promise<string> | null = null;
  private readonly creds: QqCredentials;
  private readonly logger: Logger;
  private readonly clock: Clock;
  private readonly fetchImpl: FetchLike;
  private readonly requestTimeoutMs: number;

  constructor(opts: QqRestClientOptions) {
    this.creds = opts.credentials;
    this.logger = opts.logger;
    this.clock = opts.clock ?? new RealClock();
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.requestTimeoutMs = opts.requestTimeoutMs;
  }

  /**
   * Every QQ request goes through here. QQ can accept a connection and never answer, and the
   * caller may hold an entity's turn or the /start route while it waits; the signal also bounds
   * reading the response body.
   */
  private request(path: string, init: RequestInit): Promise<Response> {
    return this.fetchImpl(`${QQ_API_BASE}${path}`, {
      ...init,
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
  }

  async getAccessToken(forceRefresh = false): Promise<string> {
    // QQ rotates token within the final 60s; old token remains valid during that window
    if (!forceRefresh && this.tokenCache && this.tokenCache.expiresAt - this.clock.now() > 60_000) {
      return this.tokenCache.accessToken;
    }
    if (this.tokenPromise) return this.tokenPromise;

    this.tokenPromise = this.fetchAccessToken().finally(() => {
      this.tokenPromise = null;
    });
    return this.tokenPromise;
  }

  private async fetchAccessToken(): Promise<string> {
    const res = await this.request('/app/getAppAccessToken', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        appId: this.creds.appId,
        clientSecret: this.creds.appSecret,
      }),
    });

    const data = (await res.json()) as {
      access_token?: string;
      expires_in?: number | string;
      code?: number;
      message?: string;
    };

    // QQ returns HTTP 200 with error `code` when credentials are invalid
    if (!res.ok || (data.code !== undefined && data.code !== 0) || !data.access_token) {
      const text = `QQ getAppAccessToken failed (http=${res.status}, code=${data.code ?? 'none'}): ${data.message ?? 'missing access_token'}`;
      throw data.code !== undefined && REFUSED_CREDENTIALS_CODES.has(data.code)
        ? new QqCredentialsRefusedError(`QQ 拒绝了机器人的凭证，请检查 AppID 和 AppSecret：${text}`)
        : new Error(text);
    }

    const expiresInSec = Number(data.expires_in ?? 7200);
    this.tokenCache = {
      accessToken: data.access_token,
      expiresAt: this.clock.now() + expiresInSec * 1000,
    };
    return data.access_token;
  }

  async getGatewayUrl(): Promise<string> {
    const token = await this.getAccessToken();
    const res = await this.request('/gateway', {
      method: 'GET',
      headers: { Authorization: `QQBot ${token}` },
    });
    const data = (await res.json()) as { url?: string; code?: number; message?: string };
    if (!res.ok || !data.url) {
      throw new Error(`QQ GET /gateway failed (${res.status}): ${data.message ?? 'missing url'}`);
    }
    return data.url;
  }

  async ackInteraction(interactionId: string): Promise<void> {
    const token = await this.getAccessToken();
    const res = await this.request(`/interactions/${encodeURIComponent(interactionId)}`, {
      method: 'PUT',
      headers: {
        Authorization: `QQBot ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ code: 0 }),
    });
    if (!res.ok) {
      throw new Error(`QQ interaction ack failed (${res.status})`);
    }
  }

  /** One authorized request, with `json` as its body when given. Throws when no answer comes. */
  private async call(
    method: 'GET' | 'DELETE' | 'POST',
    path: string,
    json?: Record<string, unknown>,
  ): Promise<QqReply> {
    const token = await this.getAccessToken();
    const res = await this.request(path, {
      method,
      headers: {
        Authorization: `QQBot ${token}`,
        ...(json ? { 'content-type': 'application/json' } : {}),
      },
      ...(json ? { body: JSON.stringify(json) } : {}),
    });
    const rawText = await res.text();
    const body = parseJsonObject(rawText);
    const { code, message } = errorInfo(body);
    const refused = !res.ok || (code !== undefined && code !== 0);
    return {
      refused,
      body,
      ...(code !== undefined ? { code } : {}),
      error: refused ? (message ?? (rawText || `HTTP ${res.status}`)) : '',
    };
  }

  /** DELETE /v2/{groups,users}/{openid}/messages/{message_id}. Never throws. */
  async recallMessage(
    chatType: ChatType,
    targetId: string,
    platformMsgId: string,
  ): Promise<RecallResult> {
    try {
      const reply = await this.call(
        'DELETE',
        `${chatPath(chatType, targetId)}/messages/${encodeURIComponent(platformMsgId)}`,
      );
      if (!reply.refused) return { ok: true };
      return {
        ok: false,
        reason: classifyQqRecallError(reply.code),
        ...(reply.code !== undefined ? { code: reply.code } : {}),
        error: reply.error,
      };
    } catch (err) {
      return {
        ok: false,
        reason: 'failed',
        error: errorText(err),
      };
    }
  }

  /**
   * POST /v2/users/{openid}/messages with msg_type 6: 「对方正在输入」 for `seconds` (1 to 60),
   * taken back with 0. Never throws.
   */
  async showTyping(req: {
    userOpenid: string;
    platformMsgId: string;
    msgSeq: number;
    seconds: number;
  }): Promise<TypingResult> {
    try {
      const reply = await this.call('POST', `${chatPath('dm', req.userOpenid)}/messages`, {
        msg_type: 6,
        input_notify:
          req.seconds > 0 ? { input_type: 1, input_second: req.seconds } : { input_type: 2 },
        msg_id: req.platformMsgId,
        msg_seq: req.msgSeq,
      });
      if (!reply.refused) return { ok: true };
      return {
        ok: false,
        ...(reply.code !== undefined ? { code: reply.code } : {}),
        error: reply.error,
      };
    } catch (err) {
      return { ok: false, error: errorText(err) };
    }
  }

  /** GET /v2/groups/{group_openid}/announces, the first page. Never throws. */
  async getGroupAnnouncements(
    groupOpenid: string,
    limit: number,
  ): Promise<GroupAnnouncementsResult> {
    try {
      const reply = await this.call(
        'GET',
        `/v2/groups/${encodeURIComponent(groupOpenid)}/announces?limit=${limit}`,
      );
      if (reply.refused) {
        return {
          ok: false,
          denied: reply.code !== undefined && QQ_GROUP_INFO_DENIED_CODES.has(reply.code),
          ...(reply.code !== undefined ? { code: reply.code } : {}),
          error: reply.error,
        };
      }
      const parsed = announcementsSchema.safeParse(reply.body);
      if (!parsed.success) {
        return {
          ok: false,
          denied: false,
          error: `QQ announcements came with an unexpected body: ${z.prettifyError(parsed.error)}`,
        };
      }
      return {
        ok: true,
        announcements: (parsed.data.announces ?? []).map((a) => {
          const publishedAt = Date.parse(a.publish_time ?? '');
          return {
            kind: a.type === 'instruction' ? 'instruction' : 'announcement',
            text: a.content ?? '',
            publishedAt: Number.isNaN(publishedAt) ? null : publishedAt,
            publisherName: a.publisher_name?.trim() || null,
            pinned: a.pinned ?? false,
            images: (a.images ?? []).filter(isHttpsUrl),
          };
        }),
        hasMore: Boolean(parsed.data.next_cursor),
      };
    } catch (err) {
      return {
        ok: false,
        denied: false,
        error: errorText(err),
      };
    }
  }

  /** GET /v2/groups/{group_openid}/info. Errors, including whitelist denials, come back as ok: false. */
  async getGroupInfo(groupOpenid: string): Promise<GroupInfoResult> {
    try {
      const reply = await this.call('GET', `/v2/groups/${encodeURIComponent(groupOpenid)}/info`);
      if (reply.refused) {
        const { code } = reply;
        const denied = code !== undefined && QQ_GROUP_INFO_DENIED_CODES.has(code);
        const error = denied
          ? `当前 QQ 机器人尚未开通获取群资料接口权限 (${code})`
          : code === 40011028
            ? '未找到对应群信息或机器人已不在该群 (40011028)'
            : reply.error;
        return {
          ok: false,
          ...(denied ? { denied } : {}),
          error,
        };
      }

      const parsed = groupInfoSchema.safeParse(reply.body);
      if (!parsed.success) {
        return {
          ok: false,
          error: `QQ group info returned an unexpected body: ${z.prettifyError(parsed.error)}`,
        };
      }
      const data = parsed.data;
      return {
        ok: true,
        groupName: data.group_name?.trim() || undefined,
        description: data.group_finger_memo?.trim() || undefined,
        category: data.group_class_text?.trim() || undefined,
        tags: (data.group_tags ?? []).map((t) => t.trim()).filter((t) => t !== ''),
        memberNum: data.group_member_num ?? undefined,
      };
    } catch (err) {
      return {
        ok: false,
        error: errorText(err),
      };
    }
  }

  /** GET /v2/groups/{group_openid}/bot_state: how the group has set the bot up. */
  async getGroupReceiveScope(groupOpenid: string): Promise<GroupReceiveScopeResult> {
    try {
      const reply = await this.call(
        'GET',
        `/v2/groups/${encodeURIComponent(groupOpenid)}/bot_state`,
      );
      if (reply.refused) {
        return {
          ok: false,
          ...(reply.code !== undefined ? { code: reply.code } : {}),
          error: reply.error,
        };
      }
      const parsed = botStateSchema.safeParse(reply.body);
      if (!parsed.success) {
        return {
          ok: false,
          error: `QQ bot state came with an unexpected body: ${z.prettifyError(parsed.error)}`,
        };
      }
      return { ok: true, scope: parseQqReceiveScope(parsed.data.recv_msg_setting) };
    } catch (err) {
      return { ok: false, error: errorText(err) };
    }
  }

  /**
   * Uploads in one request, which QQ takes up to about 10 MB, and returns the file_info without
   * sending a message (srv_send_msg: false). QQ requires file_name for a binary upload.
   */
  async uploadRichMedia(
    chatType: ChatType,
    targetId: string,
    media: QqUploadInput,
  ): Promise<QqUploadResult> {
    return uploadedFile(
      await this.uploadCall(`${chatPath(chatType, targetId)}/files`, {
        file_type: media.fileType,
        file_data: media.bytes.toString('base64'),
        file_name: media.fileName,
        srv_send_msg: false,
      }),
    );
  }

  /**
   * Uploads a file too large for one request: QQ names a storage URL for each part, every part
   * is put there and confirmed, and a last request makes a file_info of them.
   */
  async uploadInParts(
    chatType: ChatType,
    targetId: string,
    media: QqUploadInput,
  ): Promise<QqUploadResult> {
    const { bytes } = media;
    const chat = chatPath(chatType, targetId);
    const prepared = parseUploadReply(
      uploadPrepareSchema,
      await this.uploadCall(`${chat}/upload_prepare`, {
        file_type: media.fileType,
        file_name: media.fileName,
        file_size: bytes.byteLength,
        md5: hexDigest('md5', bytes),
        sha1: hexDigest('sha1', bytes),
        md5_10m: hexDigest('md5', bytes.subarray(0, QQ_HEAD_DIGEST_BYTES)),
      }),
    );
    let offset = 0;
    for (const part of [...prepared.parts].sort((a, b) => a.index - b.index)) {
      const piece = bytes.subarray(offset, offset + part.block_size);
      offset += piece.byteLength;
      await this.putPart(part.presigned_url, piece);
      await this.confirmPart(chat, {
        upload_id: prepared.upload_id,
        part_index: part.index,
        block_size: piece.byteLength,
        md5: hexDigest('md5', piece),
      });
    }
    if (offset !== bytes.byteLength) {
      throw new QqUploadError(
        `QQ asked for ${offset} of the file's ${bytes.byteLength} bytes`,
        null,
        undefined,
      );
    }
    return uploadedFile(await this.uploadCall(`${chat}/files`, { upload_id: prepared.upload_id }));
  }

  /** One POST of an upload. A token refresh or body read that fails got no answer either. */
  private async uploadCall(path: string, payload: object): Promise<UploadReply> {
    let res: Response;
    let rawText: string;
    try {
      const token = await this.getAccessToken();
      res = await this.request(path, {
        method: 'POST',
        headers: {
          Authorization: `QQBot ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      rawText = await res.text();
    } catch (err) {
      throw new QqUploadError(`QQ media upload failed: ${errorText(err)}`, null, undefined);
    }
    const body = parseJsonObject(rawText);
    const { code, message } = errorInfo(body);
    if (!res.ok || (code !== undefined && code !== 0)) {
      throw new QqUploadError(
        `QQ media upload failed (${res.status}, code=${code ?? 'none'}): ${message ?? rawText}`,
        res.status,
        code,
      );
    }
    return { status: res.status, body };
  }

  /** Puts a part to its storage URL, again after a failure that may pass. The URL is a credential. */
  private async putPart(url: string, piece: Buffer): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      let status: number | null = null;
      let reason: string;
      try {
        const res = await this.fetchImpl(url, {
          method: 'PUT',
          body: new Uint8Array(piece),
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        });
        await res.arrayBuffer();
        if (res.ok) return;
        status = res.status;
        reason = `HTTP ${res.status}`;
      } catch (err) {
        reason = errorText(err);
      }
      const mayPass = status === null || status >= 500;
      if (!mayPass || attempt === PART_PUT_ATTEMPTS) {
        throw new QqUploadError(`QQ media part upload failed: ${reason}`, status, undefined);
      }
      await this.clock.sleep(PART_RETRY_DELAY_MS);
    }
  }

  /** Confirms a part, for as long as a request may take while QQ has not taken it in. */
  private async confirmPart(chat: string, part: Record<string, unknown>): Promise<void> {
    const deadline = this.clock.now() + this.requestTimeoutMs;
    while (true) {
      try {
        await this.uploadCall(`${chat}/upload_part_finish`, part);
        return;
      } catch (err) {
        const notReady = err instanceof QqUploadError && err.qqCode === QQ_PART_NOT_READY_CODE;
        if (!notReady || this.clock.now() >= deadline) throw err;
      }
      await this.clock.sleep(PART_RETRY_DELAY_MS);
    }
  }

  /**
   * Sends one message. A rejected passive token falls back to an active message and the result
   * carries passiveRejected. A markdown rejection is returned as is: a resend must use a new
   * msg_seq, and only the caller can allocate one.
   */
  async sendMessage(req: QqSendRequest): Promise<OutboundSendResult> {
    const messagesPath = `${chatPath(req.chatType, req.platformTargetId)}/messages`;
    const { fileInfo, card } = req;
    // Plain text gets it once more below: a name joined to its @ can make a tag of its own.
    const text = disarmQqTags(req.text ?? '');
    if (card && (fileInfo !== undefined || text)) {
      throw new Error('A card is sent as a message of its own');
    }
    const useMarkdown =
      fileInfo === undefined && !card && req.allowMarkdown && needsQqMarkdown(text);

    const buildBody = (includePassive: boolean): Record<string, unknown> => {
      const payload: Record<string, unknown> = {};
      if (fileInfo !== undefined) {
        payload.msg_type = 7;
        payload.media = { file_info: fileInfo };
        if (text) payload.content = disarmQqTags(plainMentions(text, req.mentions));
      } else if (card) {
        payload.msg_type = 8;
        payload.card = {
          type: 'tuwen',
          content: {
            title: disarmQqTags(card.title),
            description: disarmQqTags(card.description),
            url: card.url,
            pic_url: card.coverUrl,
          },
        };
      } else if (useMarkdown) {
        payload.msg_type = 2;
        payload.markdown = {
          content: formatQqMarkdown(text, req.mentions),
        };
      } else {
        payload.msg_type = 0;
        payload.content = disarmQqTags(plainMentions(text, req.mentions));
      }

      if (includePassive && req.passiveToken) {
        payload.msg_id = req.passiveToken.platformMsgId;
        payload.msg_seq = req.passiveToken.msgSeq;
      }
      if (req.replyToRefIdx) {
        payload.message_reference = { message_id: req.replyToRefIdx };
      }
      return payload;
    };

    const attempt = async (includePassive: boolean): Promise<OutboundSendResult> => {
      const body = buildBody(includePassive);
      const isActive = !includePassive || !req.passiveToken;
      const maxAttempts = 3;
      // Some try reached QQ and got no clear answer.
      let mayHaveArrived = false;

      for (let tries = 1; ; tries++) {
        let isSending = false;
        try {
          const token = await this.getAccessToken();
          isSending = true;
          const res = await this.request(messagesPath, {
            method: 'POST',
            headers: {
              Authorization: `QQBot ${token}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify(body),
          });

          const rawText = await res.text();
          const data = (parseJsonObject(rawText) ?? { message: rawText }) as {
            id?: string;
            timestamp?: string | number;
            code?: number;
            message?: string;
            ext_info?: { ref_idx?: string };
          };

          const hasErrorCode = data.code !== undefined && data.code !== 0;
          // QQ returns HTTP 201/202 with error payload (304023/304024) when awaiting moderation
          if (res.ok && !hasErrorCode) {
            const parsedTs =
              typeof data.timestamp === 'number'
                ? data.timestamp > 1e12
                  ? data.timestamp
                  : data.timestamp * 1000
                : data.timestamp
                  ? Date.parse(data.timestamp)
                  : Number.NaN;
            return {
              ok: true,
              platformMsgId: data.id,
              refIdx: data.ext_info?.ref_idx,
              sentAt: Number.isFinite(parsedTs) ? parsedTs : this.clock.now(),
              usedMarkdown: useMarkdown,
            };
          }

          const category = classifyQqSendError(
            res.status,
            data.code,
            data.message ?? '',
            useMarkdown,
          );
          if (category === 'duplicate_success') {
            // An earlier try with this msg_seq was delivered. QQ returns neither the message id
            // nor its ref_idx, so the caller cannot make the message quotable.
            return {
              ok: true,
              sentAt: this.clock.now(),
              usedMarkdown: useMarkdown,
            };
          }

          const isRefusal = isQqRefusalToRetry(res.status, data.code);
          // A final refusal also settles an earlier try: had that one arrived, QQ would have
          // reported the reused msg_seq instead. A rate limit says nothing about it.
          if (category !== 'retryable') mayHaveArrived = false;
          else if (!isRefusal) mayHaveArrived = true;
          // A passive resend reuses msg_seq, so QQ dedupes it. An active message has nothing to
          // dedupe on, so it is resent only after QQ said it refused it.
          if (category === 'retryable' && tries < maxAttempts && (!isActive || isRefusal)) {
            await this.clock.sleep(500 * tries);
            continue;
          }

          return {
            ok: false,
            sentAt: this.clock.now(),
            usedMarkdown: useMarkdown,
            errorCategory: category,
            errorCode: data.code,
            errorMessage: data.message ?? `HTTP ${res.status}`,
            ...(mayHaveArrived ? { mayHaveArrived } : {}),
          };
        } catch (err) {
          if (isSending && !isPreSendNetworkError(err)) mayHaveArrived = true;
          // NEVER retry active messages after connection left host; ONLY retry pre-connect DNS/refused or passive (idempotent via msg_seq)
          const safeToRetry = !isActive || isPreSendNetworkError(err);
          if (safeToRetry && tries < maxAttempts) {
            this.logger.warn(
              { err, tries, isActive },
              'Retrying QQ sendMessage after safe network error',
            );
            await this.clock.sleep(500 * tries);
            continue;
          }
          return {
            ok: false,
            sentAt: this.clock.now(),
            usedMarkdown: useMarkdown,
            errorCategory: safeToRetry ? 'retryable' : 'permanent_reject',
            errorMessage: errorText(err),
            ...(mayHaveArrived ? { mayHaveArrived } : {}),
          };
        }
      }
    };

    const first = await attempt(true);
    if (first.ok || first.errorCategory !== 'passive_expired' || !req.passiveToken) {
      return first;
    }

    // The passive token is dead in QQ's eyes; the active message decides the outcome.
    this.logger.info(
      { target: req.platformTargetId, code: first.errorCode },
      'QQ passive reply rejected; falling back to active message',
    );
    const active = await attempt(false);
    return { ...active, passiveRejected: true };
  }
}
