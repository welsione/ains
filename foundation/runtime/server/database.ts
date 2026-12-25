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

const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const MAX_BUSY_TIMEOUT_MS = 300_000;
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

export function normalizeBusyTimeoutMs(
  value: unknown,
  fallback = DEFAULT_BUSY_TIMEOUT_MS,
): number {
  const safeFallback =
    typeof fallback === 'number' &&
    Number.isSafeInteger(fallback) &&
    fallback >= 1 &&
    fallback <= MAX_BUSY_TIMEOUT_MS
      ? fallback
      : DEFAULT_BUSY_TIMEOUT_MS;
  if (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= MAX_BUSY_TIMEOUT_MS
  ) {
    return value;
  }
  return safeFallback;
}

function isSqliteBusyError(error: unknown): boolean {
  const candidate = error as { errcode?: unknown; message?: unknown } | null;
  if (candidate && (Number(candidate.errcode) === 5 || Number(candidate.errcode) === 6)) {
    return true;
  }
  const message = candidate && typeof candidate.message === 'string' ? candidate.message : '';
  return /database is locked|SQLITE_BUSY/i.test(message);
}

function enableWal(db: DatabaseConnection, timeoutMs: number): void {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      db.prepare('PRAGMA journal_mode = WAL').get();
      return;
    } catch (error) {
      if (!isSqliteBusyError(error) || Date.now() >= deadline) throw error;
      const remaining = Math.max(1, deadline - Date.now());
      Atomics.wait(sleepBuffer, 0, 0, Math.min(20, remaining));
    }
  }
}

export function openDatabaseConnection(
  dbPath: string,
  options: OpenDatabaseOptions = {},
): DatabaseConnection {
  const busyTimeoutMs = normalizeBusyTimeoutMs(options.timeoutMs);
  if (options.readOnly) {
    const db = new DatabaseSync(dbPath, {
      readOnly: true,
      timeout: busyTimeoutMs,
    });
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    db.exec('PRAGMA query_only = ON;');
    return db;
  }
  if (dbPath !== ':memory:' && options.createDirectory !== false) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath, { timeout: busyTimeoutMs });
  if (options.foreignKeys !== false) db.exec('PRAGMA foreign_keys = ON;');
  // Configure the busy wait before WAL so concurrent cold opens wait for the
  // journal-mode transition instead of failing with database is locked.
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
  if (dbPath !== ':memory:' && options.journalMode !== false) {
    enableWal(db, busyTimeoutMs);
  }
  return db;
}

function tableHasColumn(db: DatabaseConnection, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return columns.some((row) => row.name === column);
}

export function ensureColumn(
  db: DatabaseConnection,
  table: string,
  column: string,
  definition: string,
): void {
  if (tableHasColumn(db, table, column)) return;
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/duplicate column name/i.test(message) && tableHasColumn(db, table, column)) {
      return;
    }
    throw error;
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
