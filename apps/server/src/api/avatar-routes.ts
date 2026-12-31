import { and, desc, eq } from 'drizzle-orm';
import type { Env, Hono } from 'hono';
import type { Logger } from 'pino';
import { z } from 'zod';
import { qqAvatarUrl } from '../adapters/qq/avatar.js';
import { AccountCredentialsError, readAccountCredentials } from '../adapters/qq/credentials.js';
import type { AuthService } from '../auth/service.js';
import type { SecretCipher } from '../config/crypto.js';
import type { DatabaseHandle } from '../db/database.js';
import { accounts, groupMemberProfiles, userMappings } from '../db/schema.js';
import { detectMimeFromMagic } from '../media/store.js';
import { parseUserShortId } from '../messages/message-view.js';
import { SafeFetchError, type SafeFetcher } from '../net/safe-fetch.js';
import type { AppSettingsService } from '../settings/app-settings.js';
import type { Clock } from '../util/clock.js';
import { HttpError } from '../util/http-error.js';

export interface AvatarRouteDeps {
  handle: DatabaseHandle;
  cipher: SecretCipher;
  auth: Pick<AuthService, 'resolvePrincipal' | 'fetchFromProvider'>;
  fetcher: Pick<SafeFetcher, 'fetch'>;
  settings: AppSettingsService;
  logger: Logger;
  clock: Clock;
}

const DAY_MS = 86_400_000;
/** A few kB each. */
const KEPT_PICTURES = 500;
const LIMITS = { timeoutMs: 10_000, maxBytes: 1_000_000, maxRedirects: 2, allowedPorts: [443] };

/** Who a picture is of: an openid and the account that knows it. */
interface Subject {
  openid: string;
  platform: string;
  credentialsEnc: string;
}

interface Picture {
  mime: string;
  body: Buffer;
}

const selfIdsSchema = z.array(z.string());

/** Avatars for the web UI. The server fetches them, so the browser never asks QQ or others itself. */
export function registerAvatarRoutes<E extends Env>(
  app: Hono<E>,
  { handle, cipher, auth, fetcher, settings, logger, clock }: AvatarRouteDeps,
): void {
  const { db } = handle;

  const urlOf = ({ openid, platform, credentialsEnc }: Subject): string | null => {
    if (platform !== 'qq_official') return null;
    try {
      return qqAvatarUrl(readAccountCredentials(cipher, credentialsEnc).appId, openid, 100);
    } catch (err) {
      if (err instanceof AccountCredentialsError) return null;
      throw err;
    }
  };

  const pictureIn = (body: Buffer): Picture => {
    const mime = detectMimeFromMagic(body);
    if (!mime?.startsWith('image/')) throw new HttpError(502, '头像没有取到');
    return { mime, body };
  };

  const download = async (url: string): Promise<Picture> => {
    let body: Buffer;
    try {
      const res = await fetcher.fetch({
        url,
        accept: 'image',
        limits: LIMITS,
        userAgent: settings.get().fetchUrl.userAgent,
      });
      if (res.kind !== 'body') throw new Error('The avatar fetch got a redirect back');
      body = res.body;
    } catch (err) {
      if (err instanceof SafeFetchError) {
        logger.info({ reason: err.reason }, 'An avatar could not be fetched');
        throw new HttpError(502, '头像没有取到');
      }
      throw err;
    }
    return pictureIn(body);
  };

  const downloadOwn = async (url: string): Promise<Picture> => {
    let found: Awaited<ReturnType<typeof auth.fetchFromProvider>>;
    try {
      found = await auth.fetchFromProvider(url, LIMITS);
    } catch (err) {
      logger.info({ err }, 'The avatar at the login provider could not be fetched');
      throw new HttpError(502, '头像没有取到');
    }
    return 'elsewhere' in found ? download(found.elsewhere) : pictureIn(found.body);
  };

  // One page asks for the same person under several addresses at once. Oldest first.
  const pictures = new Map<string, { at: number; picture: Promise<Picture> }>();
  const pictureAt = (url: string, get: typeof download): Promise<Picture> => {
    const kept = pictures.get(url);
    if (kept && clock.now() - kept.at < DAY_MS) return kept.picture;
    const picture = get(url);
    pictures.delete(url);
    pictures.set(url, { at: clock.now(), picture });
    picture.catch(() => {
      if (pictures.get(url)?.picture === picture) pictures.delete(url);
    });
    const [oldest] = pictures.keys();
    if (pictures.size > KEPT_PICTURES && oldest !== undefined) pictures.delete(oldest);
    return picture;
  };

  const send = async (url: string | null | undefined, get = download): Promise<Response> => {
    if (!url) throw new HttpError(404, '没有头像');
    const { mime, body } = await pictureAt(url, get);
    return new Response(body, {
      headers: {
        'content-type': mime,
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'",
        'cache-control': 'private, max-age=86400',
      },
    });
  };

  const respond = (subject: Subject | undefined) => send(subject && urlOf(subject));

  /** Of the account that is logged in here. */
  app.get('/api/me/avatar', (c) => send(auth.resolvePrincipal(c)?.pictureUrl, downloadOwn));

  /** By the id a user was seen under last. */
  const userSubject = (userId: string): Subject | undefined =>
    db
      .select({
        openid: userMappings.platformUserId,
        platform: accounts.platform,
        credentialsEnc: accounts.credentialsEnc,
      })
      .from(userMappings)
      .innerJoin(accounts, eq(accounts.id, userMappings.accountId))
      .where(eq(userMappings.userId, userId))
      .orderBy(desc(userMappings.lastSeenAt))
      .get();

  app.get('/api/users/:id/avatar', (c) => respond(userSubject(c.req.param('id'))));

  /** `uid` is the short id the chat's text shows, such as u3. */
  app.get('/api/groups/:id/members/:uid/avatar', (c) => {
    const shortId = parseUserShortId(c.req.param('uid'));
    const member =
      shortId === null
        ? undefined
        : db
            .select({ userId: groupMemberProfiles.userId })
            .from(groupMemberProfiles)
            .where(
              and(
                eq(groupMemberProfiles.groupId, c.req.param('id')),
                eq(groupMemberProfiles.shortId, shortId),
              ),
            )
            .get();
    return respond(member && userSubject(member.userId));
  });

  app.get('/api/accounts/:id/avatar', (c) => {
    const account = db
      .select()
      .from(accounts)
      .where(eq(accounts.id, c.req.param('id')))
      .get();
    if (!account) return respond(undefined);
    // A bot learns its own openid from the first message that @s it.
    const openid = selfIdsSchema.parse(JSON.parse(account.selfMentionIdsJson)).at(-1);
    return respond(openid === undefined ? undefined : { ...account, openid });
  });
}
