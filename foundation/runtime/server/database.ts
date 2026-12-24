import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type DatabaseConnection = DatabaseSync;

export interface OpenDatabaseOptions {
  createDirectory?: boolean;
  foreignKeys?: boolean;
  journalMode?: boolean;
  readOnly?: boolean;
  timeoutMs?: number;
}

export function openDatabaseConnection(
  dbPath: string,
  options: OpenDatabaseOptions = {},
): DatabaseConnection {
  if (options.readOnly) {
    const db = new DatabaseSync(dbPath, {
      readOnly: true,
      ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
    });
    db.exec('PRAGMA query_only = ON;');
    db.exec('PRAGMA busy_timeout = 5000;');
    return db;
  }
  if (dbPath !== ':memory:' && options.createDirectory !== false) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath, options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs });
  if (options.foreignKeys !== false) db.exec('PRAGMA foreign_keys = ON;');
  if (dbPath !== ':memory:' && options.journalMode !== false) {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec(`PRAGMA busy_timeout = ${Math.max(0, options.timeoutMs ?? 5000)};`);
  return db;
}

export function ensureColumn(
  db: DatabaseConnection,
  table: string,
  column: string,
  definition: string,
): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((row) => row.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

let savepointSequence = 0;

export function runInTransaction<T>(db: DatabaseConnection, fn: () => T): T {
  if ((db as unknown as { isTransaction?: boolean }).isTransaction) {
    savepointSequence += 1;
    const name = `ains_sp_${savepointSequence}`;
    db.exec(`SAVEPOINT ${name}`);
    try {
      const result = fn();
      db.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      db.exec(`ROLLBACK TO ${name}`);
      db.exec(`RELEASE ${name}`);
      throw error;
    }
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
