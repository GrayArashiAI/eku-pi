import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from './database.js';

describe('openDatabase', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-db-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('opens its own database again and refuses one a newer version migrated', () => {
    const dbPath = path.join(dir, 'eku-pi.db');
    openDatabase(dbPath).close();

    const same = openDatabase(dbPath);
    same.sqlite
      .prepare(
        `INSERT INTO __drizzle_migrations (hash, created_at)
         SELECT 'from-the-future', max(created_at) + 1 FROM __drizzle_migrations`,
      )
      .run();
    same.close();

    expect(() => openDatabase(dbPath)).toThrow(/migrated by a newer version.*restore a backup/);
  });

  it('does not mind that an applied migration has another hash', () => {
    const dbPath = path.join(dir, 'eku-pi.db');
    const first = openDatabase(dbPath);
    first.sqlite.prepare("UPDATE __drizzle_migrations SET hash = hash || 'x'").run();
    first.close();
    openDatabase(dbPath).close();
  });
});
