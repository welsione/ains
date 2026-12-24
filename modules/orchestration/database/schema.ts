import type { DatabaseConnection } from '../../../foundation/runtime/server/database.js';
import { ensureColumn } from '../../../foundation/runtime/server/database.js';

export function ensureOrchestrationSchema(db: DatabaseConnection): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS processes (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      workflow_version INTEGER NOT NULL,
      definition_json TEXT NOT NULL,
      resolved_json TEXT,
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
      capability_key TEXT,
      capability_version INTEGER,
      operation_id TEXT,
      attempt INTEGER NOT NULL,
      state TEXT NOT NULL,
      input_json TEXT NOT NULL,
      output_json TEXT,
      error_json TEXT,
      execution_json TEXT,
      usage_json TEXT,
      reserved_tokens INTEGER NOT NULL DEFAULT 0,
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
    CREATE INDEX IF NOT EXISTS idx_tasks_scope_created
      ON tasks (tenant_id, app_id, created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_tasks_scope_state_created
      ON tasks (tenant_id, app_id, state, created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_tasks_scope_capability_created
      ON tasks (tenant_id, app_id, capability_key, capability_version, created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_tasks_scope_worker_created
      ON tasks (tenant_id, app_id, worker_id, created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_tasks_scope_updated
      ON tasks (tenant_id, app_id, updated_at, id);
    CREATE INDEX IF NOT EXISTS idx_processes_scope_updated
      ON processes (tenant_id, app_id, updated_at);

    CREATE TRIGGER IF NOT EXISTS tasks_immutable_key
      BEFORE UPDATE OF id, created_at ON tasks
      WHEN NEW.id IS NOT OLD.id OR NEW.created_at IS NOT OLD.created_at
      BEGIN
        SELECT RAISE(ABORT, 'tasks id and created_at are immutable');
      END;

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL DEFAULT '',
      schema_version INTEGER NOT NULL DEFAULT 1,
      process_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      occurred_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_events_process
      ON events (process_id, id);

    CREATE TABLE IF NOT EXISTS resource_usage (
      tenant_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      resource TEXT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      reserved INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (tenant_id, app_id, resource)
    );
  `);

  // Migration for databases created by the previous demo version.
  ensureColumn(db, 'processes', 'resolved_json', 'TEXT');
  ensureColumn(db, 'tasks', 'capability_key', 'TEXT');
  ensureColumn(db, 'tasks', 'capability_version', 'INTEGER');
  ensureColumn(db, 'tasks', 'operation_id', 'TEXT');
  ensureColumn(db, 'tasks', 'execution_json', 'TEXT');
  ensureColumn(db, 'tasks', 'usage_json', 'TEXT');
  ensureColumn(db, 'tasks', 'reserved_tokens', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'events', 'event_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'events', 'schema_version', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'events', 'occurred_at', "TEXT NOT NULL DEFAULT ''");
  db.exec(`
    UPDATE events SET occurred_at = created_at WHERE occurred_at = '';
    UPDATE events SET event_id = 'legacy-' || id WHERE event_id = '';
  `);
}
