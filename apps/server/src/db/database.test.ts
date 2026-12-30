import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { VERSION } from '../version.js';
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

  /** A database that lacks the newest migration. */
  function olderDatabase(): string {
    const dbPath = path.join(dir, 'eku-pi.db');
    const handle = openDatabase(dbPath);
    expect(handle.backup).toBeNull();
    handle.sqlite
      .prepare(
        'DELETE FROM __drizzle_migrations WHERE created_at = (SELECT max(created_at) FROM __drizzle_migrations)',
      )
      .run();
    handle.close();
    return dbPath;
  }

  const migrationCount = (sqlite: Database.Database) =>
    sqlite.prepare('SELECT count(*) FROM __drizzle_migrations').pluck().get() as number;

  it('copies the database before an upgrade, and only then', () => {
    const dbPath = olderDatabase();
    const upgraded = openDatabase(dbPath);
    const backup = path.join(dir, 'backups', `eku-pi-before-${VERSION}.db`);
    expect(upgraded.backup).toBe(backup);
    const copy = new Database(backup, { readonly: true });
    expect(copy.pragma('quick_check', { simple: true })).toBe('ok');
    expect(migrationCount(copy)).toBe(migrationCount(upgraded.sqlite) - 1);
    copy.close();
    upgraded.close();

    const again = openDatabase(dbPath);
    expect(again.backup).toBeNull();
    again.close();
  });

  it('keeps the three newest copies and leaves other files alone', () => {
    const dbPath = olderDatabase();
    const backups = path.join(dir, 'backups');
    fs.mkdirSync(backups);
    // The names sort against their age.
    const names = ['0.0.9', '0.0.8', '0.0.7'].map((v) => `eku-pi-before-${v}.db`);
    for (const [i, name] of [...names, 'mine.db'].entries()) {
      fs.writeFileSync(path.join(backups, name), '');
      fs.utimesSync(path.join(backups, name), 1000 + i, 1000 + i);
    }
    // What an interrupted attempt leaves behind.
    fs.writeFileSync(path.join(backups, `eku-pi-before-${VERSION}.db.part`), 'half');
    openDatabase(dbPath).close();
    expect(fs.readdirSync(backups).sort()).toEqual(
      [`eku-pi-before-${VERSION}.db`, ...names.slice(1), 'mine.db'].sort(),
    );
  });

  it('does not upgrade without a copy', () => {
    const dbPath = olderDatabase();
    // A file where the folder should be.
    fs.writeFileSync(path.join(dir, 'backups'), '');
    expect(() => openDatabase(dbPath)).toThrow(/Cannot back up the database to .*not upgraded/);
    const sqlite = new Database(dbPath);
    const before = migrationCount(sqlite);
    sqlite.close();
    fs.rmSync(path.join(dir, 'backups'));
    const upgraded = openDatabase(dbPath);
    expect(migrationCount(upgraded.sqlite)).toBe(before + 1);
    upgraded.close();
  });
});
