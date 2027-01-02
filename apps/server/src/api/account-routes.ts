import { createAccountSchema, updateAccountSchema } from '@eku-pi/shared';
import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { AccountCredentialsError, readAccountCredentials } from '../adapters/qq/credentials.js';
import type { SecretCipher } from '../config/crypto.js';
import { keepNamesOfAccount } from '../db/chat-name.js';
import type { DatabaseHandle } from '../db/database.js';
import { newId } from '../db/ids.js';
import { accounts, entities } from '../db/schema.js';
import type { Gateway } from '../gateway/gateway.js';
import type { EntitySessionManager } from '../pi/session-manager.js';
import type { Clock } from '../util/clock.js';
import { HttpError } from '../util/http-error.js';
import { readJson } from './http.js';
import { retireEntity } from './retire-entity.js';

interface AccountRouteDeps {
  handle: DatabaseHandle;
  cipher: SecretCipher;
  gateway: Gateway;
  sessionManager: EntitySessionManager;
  onStartAccount: (accountId: string) => Promise<void>;
  onStopAccount: (accountId: string) => Promise<void>;
  clock: Clock;
}

/** The bot accounts. */
export function registerAccountRoutes(app: Hono, deps: AccountRouteDeps): void {
  const { clock } = deps;

  /** The account's stored AppID; null when its credentials cannot be read. */
  const storedAppId = (credentialsEnc: string): string | null => {
    try {
      return readAccountCredentials(deps.cipher, credentialsEnc).appId;
    } catch (err) {
      if (err instanceof AccountCredentialsError) return null;
      throw err;
    }
  };

  /**
   * Two accounts of one bot would push each other off QQ's connection and keep two records of
   * every chat. An account whose credentials cannot be read is passed over.
   */
  const requireUnusedAppId = (appId: string, exceptId: string | null) => {
    for (const row of deps.handle.db.select().from(accounts).all()) {
      if (row.id === exceptId || storedAppId(row.credentialsEnc) !== appId) continue;
      throw new HttpError(409, `这个 AppID 已经添加过了，是账号「${row.name}」`);
    }
  };

  // A row whose credentials cannot be read is listed with the reason, so the owner can re-enter
  // them instead of seeing an empty AppID.
  app.get('/api/accounts', (c) => {
    const rows = deps.handle.db.select().from(accounts).all();
    return c.json({
      accounts: rows.map(
        ({ credentialsEnc, wsSessionId, wsLastSeq, wsIntents, selfMentionIdsJson, ...safe }) => {
          try {
            const { appId } = readAccountCredentials(deps.cipher, credentialsEnc);
            return { ...safe, appId, credentialsError: null };
          } catch (err) {
            if (!(err instanceof AccountCredentialsError)) throw err;
            return { ...safe, appId: null, credentialsError: err.message };
          }
        },
      ),
    });
  });

  app.post('/api/accounts', async (c) => {
    const body = createAccountSchema.parse(await readJson(c));
    requireUnusedAppId(body.appId, null);
    const now = clock.now();
    const id = newId('acc');
    deps.handle.db
      .insert(accounts)
      .values({
        id,
        platform: 'qq_official',
        name: body.name,
        credentialsEnc: deps.cipher.encrypt(
          JSON.stringify({ appId: body.appId, appSecret: body.appSecret }),
        ),
        markdownEnabled: body.markdownEnabled,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return c.json({ id }, 201);
  });

  app.patch('/api/accounts/:id', async (c) => {
    const id = c.req.param('id');
    const body = updateAccountSchema.parse(await readJson(c));
    const existing = requireAccount(deps.handle, id);
    if (body.appId !== undefined) requireUnusedAppId(body.appId, id);

    let credsEnc = existing.credentialsEnc;
    if (body.appId !== undefined && body.appSecret !== undefined) {
      // Both given: the stored pair is replaced without being read, which is also how
      // credentials that no longer decrypt are repaired.
      credsEnc = deps.cipher.encrypt(
        JSON.stringify({ appId: body.appId, appSecret: body.appSecret }),
      );
    } else if (body.appId !== undefined || body.appSecret !== undefined) {
      let prev: { appId: string; appSecret: string };
      try {
        prev = readAccountCredentials(deps.cipher, existing.credentialsEnc);
      } catch (err) {
        if (!(err instanceof AccountCredentialsError)) throw err;
        return c.json({ error: '原凭证无法读取，请同时填写 AppID 和 AppSecret' }, 400);
      }
      credsEnc = deps.cipher.encrypt(
        JSON.stringify({
          appId: body.appId ?? prev.appId,
          appSecret: body.appSecret ?? prev.appSecret,
        }),
      );
    }

    deps.handle.db
      .update(accounts)
      .set({
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.markdownEnabled !== undefined ? { markdownEnabled: body.markdownEnabled } : {}),
        credentialsEnc: credsEnc,
        updatedAt: clock.now(),
      })
      .where(eq(accounts.id, id))
      .run();
    if (body.markdownEnabled !== undefined && body.markdownEnabled !== existing.markdownEnabled) {
      // send_message offers `at` only on accounts that may send Markdown.
      for (const entity of deps.handle.db
        .select({ id: entities.id })
        .from(entities)
        .where(eq(entities.accountId, id))
        .all()) {
        deps.sessionManager.invalidate({ kind: 'entity', entityId: entity.id });
      }
    }
    return c.json({ ok: true });
  });

  app.post('/api/accounts/:id/start', async (c) => {
    const id = c.req.param('id');
    requireAccount(deps.handle, id);
    await deps.onStartAccount(id);
    return c.json({ ok: true });
  });

  app.post('/api/accounts/:id/stop', async (c) => {
    const id = c.req.param('id');
    requireAccount(deps.handle, id);
    await deps.onStopAccount(id);
    return c.json({ ok: true });
  });

  // Chat history keeps its rows with account_id NULL; the account's entities go with it.
  app.delete('/api/accounts/:id', async (c) => {
    const id = c.req.param('id');
    requireAccount(deps.handle, id);
    await deps.onStopAccount(id);
    deps.gateway.unregisterAdapter(id);
    for (const entity of deps.handle.db
      .select({ id: entities.id })
      .from(entities)
      .where(eq(entities.accountId, id))
      .all()) {
      await retireEntity(deps, entity.id);
    }
    deps.handle.db.transaction(
      (tx) => {
        keepNamesOfAccount(tx, id, clock.now());
        tx.delete(accounts).where(eq(accounts.id, id)).run();
      },
      { behavior: 'immediate' },
    );
    return c.json({ ok: true });
  });
}

export function requireAccount(handle: DatabaseHandle, id: string) {
  const row = handle.db.select().from(accounts).where(eq(accounts.id, id)).get();
  if (!row) throw new HttpError(404, '账号不存在');
  return row;
}
