import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { type DatabaseHandle, MIGRATIONS_FOLDER } from '../db/database.js';
import * as schema from '../db/schema.js';

/** Creates a database as it was before the migration `tag` came, or before the newest one. */
export function createOlderDatabase(dbPath: string, tag?: string): DatabaseHandle {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-older-migrations-'));
  const sqlite = new Database(dbPath);
  try {
    fs.cpSync(MIGRATIONS_FOLDER, folder, { recursive: true });
    const file = path.join(folder, 'meta', '_journal.json');
    const journal = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      entries: Array<{ tag: string }>;
    };
    const end = journal.entries.findIndex((e) => e.tag === (tag ?? journal.entries.at(-1)?.tag));
    if (end < 0) throw new Error(`No migration ${tag}`);
    fs.writeFileSync(file, JSON.stringify({ ...journal, entries: journal.entries.slice(0, end) }));
    const db = drizzle({ client: sqlite, schema });
    migrate(db, { migrationsFolder: folder });
    return { sqlite, db, close: () => sqlite.close() };
  } catch (err) {
    sqlite.close();
    throw err;
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}
