import fs from 'node:fs';
import type Database from 'better-sqlite3';
import { getTableName, is } from 'drizzle-orm';
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core';
import * as schema from '../db/schema.js';

/**
 * How a tool builds its clone of the live database, per table. Every table of schema.ts is in
 * exactly one class of each plan (a unit test checks it), so a new table forces a decision in
 * every tool that clones.
 */
export interface ClonePlan {
  /** Copied whole, in foreign-key order. */
  whole: readonly SQLiteTable[];
  /** Copied in part; the tool selects the rows. */
  filtered: readonly SQLiteTable[];
  /** Never copied. */
  uncopied: readonly SQLiteTable[];
}

/** A WHERE clause over one table and its parameters. */
export interface RowFilter {
  sql: string;
  params: readonly unknown[];
}

/** Every table schema.ts declares, by name. */
export function schemaTableNames(): string[] {
  return Object.values(schema as Record<string, unknown>).flatMap((value) =>
    is(value, SQLiteTable) ? [getTableName(value)] : [],
  );
}

/** Copies the rows `where` selects, column by column as schema.ts declares them. */
export function copyRows(
  source: Database.Database,
  clone: Database.Database,
  table: SQLiteTable,
  where: RowFilter | null,
): void {
  const name = `"${getTableName(table)}"`;
  const names = getTableConfig(table).columns.map((c) => `"${c.name}"`);
  const columns = names.join(', ');
  const select = source
    .prepare(`SELECT ${columns} FROM ${name}${where === null ? '' : ` WHERE ${where.sql}`}`)
    .raw();
  const insert = clone.prepare(
    `INSERT INTO ${name} (${columns}) VALUES (${names.map(() => '?').join(', ')})`,
  );
  for (const row of select.iterate(...(where?.params ?? []))) insert.run(row as unknown[]);
}

/** Deletes a clone with its WAL and shared-memory files. */
export function removeDatabaseFiles(dbPath: string): void {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${dbPath}${suffix}`, { force: true });
}
