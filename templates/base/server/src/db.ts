import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS processes (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      workflow_version INTEGER NOT NULL,
      definition_json TEXT NOT NULL,
      business_key TEXT NOT NULL,
      state TEXT NOT NULL,
      current_step TEXT,
      input_json TEXT NOT NULL,
      output_json TEXT,
      error_json TEXT,
      trace_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (tenant_id, app_id, workflow_id, business_key)
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      process_id TEXT NOT NULL REFERENCES processes(id),
      tenant_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      task_type TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      state TEXT NOT NULL,
      input_json TEXT NOT NULL,
      output_json TEXT,
      error_json TEXT,
      worker_id TEXT,
      available_at TEXT NOT NULL,
      deadline_at TEXT,
      timeout_ms INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_tasks_poll
      ON tasks (state, task_type, available_at);
    CREATE INDEX IF NOT EXISTS idx_tasks_process
      ON tasks (process_id, created_at);

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      process_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_events_process
      ON events (process_id, id);
  `);
  return db;
}
