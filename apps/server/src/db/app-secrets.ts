import { and, eq, isNull } from 'drizzle-orm';
import { SecretCipher } from '../config/crypto.js';
import type { DatabaseHandle } from './database.js';
import { appSecrets } from './schema.js';

export type AppSecretKey = 'bilibili_sessdata';

export interface AppSecretInfo {
  mask: string;
  /** When the value was set. */
  updatedAt: number;
  /** Set when the service that takes the secret refused it; a new value clears it. */
  invalidAt: number | null;
}

/** Secrets the app itself holds, encrypted with the master key; the mask is all that is shown. */
export class AppSecretRepository {
  constructor(
    private readonly handle: DatabaseHandle,
    private readonly cipher: SecretCipher,
  ) {}

  get(key: AppSecretKey): (AppSecretInfo & { secret: string }) | null {
    const row = this.handle.db.select().from(appSecrets).where(eq(appSecrets.key, key)).get();
    if (!row) return null;
    return { secret: this.cipher.decrypt(row.secretEnc), ...info(row) };
  }

  /** Never decrypts, so a status page cannot leak the value. */
  describe(key: AppSecretKey): AppSecretInfo | null {
    const row = this.handle.db.select().from(appSecrets).where(eq(appSecrets.key, key)).get();
    return row ? info(row) : null;
  }

  /** Stores a new value and clears the invalid mark. */
  set(key: AppSecretKey, secret: string, now: number): void {
    const fields = {
      secretEnc: this.cipher.encrypt(secret),
      secretMask: SecretCipher.mask(secret),
      invalidAt: null,
      updatedAt: now,
    };
    this.handle.db
      .insert(appSecrets)
      .values({ key, ...fields, createdAt: now })
      .onConflictDoUpdate({ target: appSecrets.key, set: fields })
      .run();
  }

  /** True when a value was stored. */
  delete(key: AppSecretKey): boolean {
    return this.handle.db.delete(appSecrets).where(eq(appSecrets.key, key)).run().changes > 0;
  }

  /**
   * True only when this call marked the value set at `updatedAt` invalid while it was still
   * valid. A value set since then is a different one and is left alone. updated_at stays the
   * time the value was set.
   */
  markInvalid(key: AppSecretKey, updatedAt: number, now: number): boolean {
    const res = this.handle.db
      .update(appSecrets)
      .set({ invalidAt: now })
      .where(
        and(
          eq(appSecrets.key, key),
          eq(appSecrets.updatedAt, updatedAt),
          isNull(appSecrets.invalidAt),
        ),
      )
      .run();
    return res.changes > 0;
  }
}

function info(row: typeof appSecrets.$inferSelect): AppSecretInfo {
  return { mask: row.secretMask, updatedAt: row.updatedAt, invalidAt: row.invalidAt };
}
