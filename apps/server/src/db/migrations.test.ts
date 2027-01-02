import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOlderDatabase } from '../test-harness/older-database.js';
import { type DatabaseHandle, MIGRATIONS_FOLDER, openDatabase } from './database.js';
import { newId } from './ids.js';
import { MessageRepository } from './messages.js';
import * as schema from './schema.js';
import { accounts, groups, mediaItems } from './schema.js';

const NOW = 1_797_000_000_000;

const MIGRATION_COUNT = (
  JSON.parse(fs.readFileSync(path.join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8')) as {
    entries: unknown[];
  }
).entries.length;

function seedGroup(handle: DatabaseHandle): { accountId: string; groupId: string } {
  const accountId = newId('acc');
  const groupId = newId('grp');
  handle.db
    .insert(accounts)
    .values({
      id: accountId,
      platform: 'mock',
      name: 'bot',
      credentialsEnc: 'x',
      createdAt: NOW,
      updatedAt: NOW,
    })
    .run();
  handle.db.insert(groups).values({ id: groupId, createdAt: NOW, updatedAt: NOW }).run();
  return { accountId, groupId };
}

function ftsHits(handle: DatabaseHandle, term: string): string[] {
  const rows = handle.sqlite
    .prepare(
      `SELECT m.id FROM messages_fts f JOIN messages m ON m.pk = f.rowid
       WHERE f.normalized_content MATCH ? ORDER BY m.seq`,
    )
    .all(`"${term}"`) as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

describe('migrations', () => {
  let handle: DatabaseHandle | null = null;
  let tmpDir: string | null = null;

  afterEach(() => {
    handle?.close();
    handle = null;
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  });

  it('applies every migration to an in-memory database with foreign keys on', () => {
    handle = openDatabase(':memory:');
    const applied = handle.sqlite
      .prepare('SELECT count(*) AS n FROM __drizzle_migrations')
      .get() as {
      n: number;
    };
    expect(applied.n).toBe(MIGRATION_COUNT);
    expect(handle.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    const names = (
      handle.sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'trigger')")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'messages_fts',
        'trg_messages_fts_ai',
        'trg_messages_fts_ad',
        'trg_messages_fts_au',
      ]),
    );
  });

  it('keeps the FTS index in step with inserts, updates and deletes', () => {
    handle = openDatabase(':memory:');
    const { accountId, groupId } = seedGroup(handle);
    const repo = new MessageRepository(handle);
    const { id } = repo.insertMessage(
      {
        id: newId('msg'),
        groupId,
        accountId,
        direction: 'in',
        normalizedContent: '我今天想吃闪电泡芙',
        createdAt: NOW,
      },
      [],
    );
    expect(ftsHits(handle, '闪电泡芙')).toEqual([id]);

    handle.sqlite
      .prepare('UPDATE messages SET normalized_content = ? WHERE id = ?')
      .run('改吃抹茶蛋糕了', id);
    expect(ftsHits(handle, '闪电泡芙')).toEqual([]);
    expect(ftsHits(handle, '抹茶蛋糕')).toEqual([id]);

    handle.sqlite.prepare('DELETE FROM messages WHERE id = ?').run(id);
    expect(ftsHits(handle, '抹茶蛋糕')).toEqual([]);
    const check = () =>
      handle?.sqlite
        .prepare("INSERT INTO messages_fts(messages_fts) VALUES ('integrity-check')")
        .run();
    expect(check).not.toThrow();
  });

  it('reopens a file database without applying anything again', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-pi-migrations-'));
    const dbPath = path.join(tmpDir, 'nested', 'eku-pi.db');
    const first = openDatabase(dbPath);
    expect(first.sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    const { accountId, groupId } = seedGroup(first);
    new MessageRepository(first).insertMessage(
      {
        id: 'msg_reopen',
        groupId,
        accountId,
        direction: 'in',
        normalizedContent: '重新打开以后还能搜到',
        createdAt: NOW,
      },
      [],
    );
    first.close();

    handle = openDatabase(dbPath);
    const applied = handle.sqlite
      .prepare('SELECT count(*) AS n FROM __drizzle_migrations')
      .get() as {
      n: number;
    };
    expect(applied.n).toBe(MIGRATION_COUNT);
    expect(ftsHits(handle, '还能搜到')).toEqual(['msg_reopen']);
  });

  it('describes animations again that were refused only for all their frames together', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-pi-migrations-'));
    const dbPath = path.join(tmpDir, 'eku-pi.db');
    const before = createOlderDatabase(dbPath, '0001_describe_long_gifs');
    const refused = (id: string, patch: Partial<typeof mediaItems.$inferInsert> = {}) =>
      before.db
        .insert(mediaItems)
        .values({
          contentId: id,
          hashType: 'md5',
          mediaKind: 'gif',
          mimeType: 'image/gif',
          byteSize: 1,
          width: 480,
          height: 640,
          frameCount: 120,
          analysisError: 'decode_budget',
          describeStatus: 'unsupported',
          lastSeenAt: NOW,
          createdAt: NOW,
          ...patch,
        })
        .run();
    refused('new');
    refused('described', { autoDescription: '一只猫' });
    refused('failed', { describeFailedAt: NOW });
    refused('huge', { width: 5000, height: 5000 });
    refused('webp', { mimeType: 'image/webp' });
    refused('unconverted', { mimeType: 'image/webp', analysisError: 'webp_convert_failed' });
    refused('broken', { analysisError: 'unreadable' });
    before.close();

    handle = openDatabase(dbPath);
    const states = handle.db
      .select({
        id: mediaItems.contentId,
        error: mediaItems.analysisError,
        status: mediaItems.describeStatus,
      })
      .from(mediaItems)
      .all();
    expect(Object.fromEntries(states.map((s) => [s.id, [s.error, s.status]]))).toEqual({
      new: [null, 'none'],
      described: [null, 'ok'],
      failed: [null, 'failed'],
      huge: ['decode_budget', 'unsupported'],
      webp: ['webp_convert_failed', 'none'],
      unconverted: ['webp_convert_failed', 'none'],
      broken: ['unreadable', 'unsupported'],
    });
  });

  it('tells private chats from groups by their mappings', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eku-pi-migrations-'));
    const dbPath = path.join(tmpDir, 'eku-pi.db');
    const before = createOlderDatabase(dbPath, '0005_group_chat_type');
    const run = (sql: string) => before.sqlite.prepare(sql).run();
    run(
      `INSERT INTO accounts (id, platform, name, credentials_enc, created_at, updated_at)
       VALUES ('a', 'mock', 'a', 'x', 1, 1), ('b', 'mock', 'b', 'x', 1, 1)`,
    );
    run(
      `INSERT INTO groups (id, name, notes, last_message_seq, last_user_short_id, created_at, updated_at)
       VALUES ('group', '群', '备注', 7, 3, 1, 2), ('dm', '', NULL, 0, 0, 1, 1),
         ('dm_twice', '', NULL, 0, 0, 1, 1), ('mixed', '', NULL, 0, 0, 1, 1),
         ('left', '', NULL, 0, 0, 1, 1)`,
    );
    run(
      `INSERT INTO group_mappings (id, group_id, account_id, platform_group_id, last_seen_at)
       VALUES ('1', 'group', 'a', 'dmx', 1), ('2', 'dm', 'a', 'dm:1', 1),
         ('3', 'dm_twice', 'a', 'dm:2', 1), ('4', 'dm_twice', 'b', 'dm:2', 1),
         ('5', 'mixed', 'a', 'dm:3', 1), ('6', 'mixed', 'b', 'G', 1)`,
    );
    before.close();

    handle = openDatabase(dbPath);
    const rows = handle.db.select().from(groups).all();
    expect(Object.fromEntries(rows.map((g) => [g.id, g.chatType]))).toEqual({
      group: 'group',
      dm: 'dm',
      dm_twice: 'dm',
      mixed: 'group',
      left: 'group',
    });
    expect(rows.find((g) => g.id === 'group')).toEqual({
      id: 'group',
      name: '群',
      chatType: 'group',
      notes: '备注',
      lastMessageSeq: 7,
      lastUserShortId: 3,
      createdAt: 1,
      updatedAt: 2,
    });
  });

  it('never rebuilds messages, which would drop the triggers of the FTS index', () => {
    const journal = JSON.parse(
      fs.readFileSync(path.join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8'),
    ) as { entries: Array<{ idx: number; tag: string }> };
    for (const entry of journal.entries.filter((e) => e.idx > 0)) {
      const migration = fs.readFileSync(path.join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), 'utf8');
      expect(migration, entry.tag).not.toContain('__new_messages');
    }
  });

  it('checks memories and spans, and takes their rows along when what they belong to goes', () => {
    handle = openDatabase(':memory:');
    const db = handle.sqlite;
    const run = (sql: string) => db.prepare(sql).run();
    run(
      `INSERT INTO accounts (id, platform, name, credentials_enc, created_at, updated_at)
       VALUES ('acc_1', 'mock', 'bot', 'x', ${NOW}, ${NOW})`,
    );
    run(`INSERT INTO groups (id, created_at, updated_at) VALUES ('grp_1', ${NOW}, ${NOW})`);
    run(
      `INSERT INTO personas (id, name, created_at, updated_at)
       VALUES ('per_1', 'p', ${NOW}, ${NOW}), ('per_2', 'q', ${NOW}, ${NOW})`,
    );
    const memory = (id: string, aboutGroup: 0 | 1, about: string) =>
      run(
        `INSERT INTO memories (id, group_id, persona_id, category, content, about_group,
           about_user_ids_json, source_last_msg_at, last_reviewed_at, half_life_factor, origin,
           created_at, updated_at)
         VALUES ('${id}', 'grp_1', 'per_1', 'personal', 'x', ${aboutGroup}, '${about}',
           ${NOW}, ${NOW}, 90, 'extracted', ${NOW}, ${NOW})`,
      );
    expect(() => memory('mem_none', 0, '[]')).toThrow(/memories_about_present/);
    expect(() => memory('mem_both', 1, '["usr_1"]')).toThrow(/memories_about_exclusive/);
    memory('mem_group', 1, '[]');
    memory('mem_user', 0, '["usr_1"]');

    const span = (id: string, persona: string, seqs: string) =>
      run(
        `INSERT INTO memory_spans (id, group_id, account_id, persona_id, start_after_seq, end_seq,
           extracted_to_seq, release_to_seq, created_at, updated_at)
         VALUES ('${id}', 'grp_1', 'acc_1', '${persona}', ${seqs}, ${NOW}, ${NOW})`,
      );
    span('msp_open', 'per_2', '0, NULL, 0, 3');
    expect(() => span('msp_open2', 'per_2', '3, NULL, 3, 3')).toThrow(/UNIQUE/);
    span('msp_closed', 'per_2', '0, 5, 2, 5');
    expect(() => span('msp_bad_order', 'per_2', '4, 9, 3, 5')).toThrow(/memory_spans_order/);
    expect(() => span('msp_past_end', 'per_2', '0, 4, 0, 5')).toThrow(/memory_spans_end/);

    run(
      `INSERT INTO memory_logs (id, group_id, persona_id, action, created_at)
       VALUES ('mlog_1', 'grp_1', 'per_1', 'forget', ${NOW}), ('mlog_2', 'grp_1', 'per_1', 'trim', ${NOW})`,
    );
    run(
      `INSERT INTO memory_log_entries (log_id, memory_id)
       VALUES ('mlog_1', 'mem_group'), ('mlog_1', 'mem_user'), ('mlog_2', 'mem_user')`,
    );
    const links = () =>
      db
        .prepare('SELECT log_id AS log, memory_id AS memory FROM memory_log_entries ORDER BY 1, 2')
        .all();
    run("DELETE FROM memories WHERE id = 'mem_group'");
    expect(links()).toEqual([
      { log: 'mlog_1', memory: 'mem_user' },
      { log: 'mlog_2', memory: 'mem_user' },
    ]);
    run("DELETE FROM memory_logs WHERE id = 'mlog_2'");
    expect(links()).toEqual([{ log: 'mlog_1', memory: 'mem_user' }]);

    // A deleted persona leaves its spans as bounds; a deleted account takes its spans along.
    run("DELETE FROM personas WHERE id = 'per_2'");
    expect(db.prepare('SELECT DISTINCT persona_id AS p FROM memory_spans').all()).toEqual([
      { p: null },
    ]);
    run("DELETE FROM accounts WHERE id = 'acc_1'");
    expect(db.prepare('SELECT count(*) AS n FROM memory_spans').get()).toEqual({ n: 0 });
  });

  it('has no schema change missing from the generated migrations', async () => {
    const { generateSQLiteDrizzleJson, generateSQLiteMigration } = await import('drizzle-kit/api');
    const journal = JSON.parse(
      fs.readFileSync(path.join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8'),
    ) as { entries: Array<{ idx: number }> };
    const last = journal.entries.at(-1);
    if (!last) throw new Error('empty migration journal');
    const prev = JSON.parse(
      fs.readFileSync(
        path.join(MIGRATIONS_FOLDER, 'meta', `${String(last.idx).padStart(4, '0')}_snapshot.json`),
        'utf8',
      ),
    );
    const cur = await generateSQLiteDrizzleJson(schema);
    expect(await generateSQLiteMigration(prev, cur)).toEqual([]);
  });
});
