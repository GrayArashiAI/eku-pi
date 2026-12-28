import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { type BetterSQLite3Database, drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { StartupError } from '../config/env.js';
import * as schema from './schema.js';

type AppDb = BetterSQLite3Database<typeof schema>;

export interface DatabaseHandle {
  sqlite: Database.Database;
  db: AppDb;
  close(): void;
}

// src/db and dist/db sit at the same depth, so this resolves to apps/server/drizzle
// both under tsx/vitest and in the compiled build.
export const MIGRATIONS_FOLDER = path.resolve(import.meta.dirname, '../../drizzle');

/**
 * migrate() passes over migrations it does not know, so an older build would run on a newer
 * schema. Times are compared instead of hashes, which change with a file's line endings.
 */
function refuseNewerDatabase(sqlite: Database.Database, dbPath: string): void {
  const hasMigrations = sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'")
    .get();
  if (!hasMigrations) return;
  const { newest } = sqlite
    .prepare('SELECT max(created_at) AS newest FROM __drizzle_migrations')
    .get() as { newest: number | null };
  const known = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER }).at(-1)?.folderMillis;
  if (newest !== null && known !== undefined && Number(newest) > known) {
    throw new StartupError(
      `${dbPath} was migrated by a newer version of Eku π; run that version or a later one, or restore a backup made before the upgrade`,
    );
  }
}

export function openDatabase(dbPath: string): DatabaseHandle {
  const inMemory = dbPath === ':memory:';
  if (!inMemory) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const sqlite = new Database(dbPath);
  try {
    if (!inMemory) {
      // An in-memory database cannot use WAL; SQLite keeps journal_mode=memory there.
      sqlite.pragma('journal_mode = WAL');
    }
    sqlite.pragma('busy_timeout = 5000');
    sqlite.pragma('synchronous = NORMAL');

    const db = drizzle({ client: sqlite, schema });

    // migrate() wraps all pending migrations in one transaction, where SQLite ignores
    // PRAGMA foreign_keys. drizzle-kit rebuilds tables with DROP TABLE + RENAME; with
    // foreign keys on, that DROP runs the ON DELETE CASCADE actions of child tables.
    sqlite.pragma('foreign_keys = OFF');
    // migrate() reports a missing journal without the path it looked in.
    if (!fs.existsSync(path.join(MIGRATIONS_FOLDER, 'meta', '_journal.json'))) {
      throw new Error(`Migrations folder not found: ${MIGRATIONS_FOLDER}`);
    }
    refuseNewerDatabase(sqlite, dbPath);
    migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
    const violations = sqlite.pragma('foreign_key_check') as unknown[];
    if (violations.length > 0) {
      throw new Error(`Foreign key violations after migration: ${JSON.stringify(violations)}`);
    }
    sqlite.pragma('foreign_keys = ON');

    return {
      sqlite,
      db,
      close() {
        sqlite.close();
      },
    };
  } catch (err) {
    sqlite.close();
    throw err;
  }
}

/** Hashes of the migrations applied to the database, oldest first. */
function appliedMigrationHashes(sqlite: Database.Database): string[] {
  const rows = sqlite
    .prepare('SELECT hash FROM __drizzle_migrations ORDER BY created_at, rowid')
    .all() as Array<{ hash: string }>;
  return rows.map((r) => r.hash);
}

/**
 * Opens a database the server owns without migrating it, so a tool never changes the schema
 * under a running server. Throws unless exactly this build's migrations are applied. Read-only
 * handles cannot write at all; SQLite refuses it.
 */
export function openExistingDatabase(dbPath: string, opts: { readonly: boolean }): DatabaseHandle {
  const sqlite = new Database(dbPath, { readonly: opts.readonly, fileMustExist: true });
  try {
    sqlite.pragma('busy_timeout = 5000');
    sqlite.pragma('foreign_keys = ON');
    const applied = appliedMigrationHashes(sqlite);
    const expected = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER }).map((m) => m.hash);
    if (applied.join() !== expected.join()) {
      throw new Error(
        `${dbPath} has ${applied.length} migrations applied and this build ${expected.length}, or they differ; use the build that matches the server`,
      );
    }
    return {
      sqlite,
      db: drizzle({ client: sqlite, schema }),
      close() {
        sqlite.close();
      },
    };
  } catch (err) {
    sqlite.close();
    throw err;
  }
}
