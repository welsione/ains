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

    CREATE TABLE IF NOT EXISTS worker_sessions (
      session_id TEXT PRIMARY KEY,
      environment TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      boot_id TEXT NOT NULL,
      release_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      storage_scope TEXT NOT NULL DEFAULT 'local',
      generation INTEGER NOT NULL,
      max_concurrency INTEGER NOT NULL,
      free_slots INTEGER NOT NULL,
      registration_digest TEXT NOT NULL,
      last_seq INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      registered_at TEXT NOT NULL,
      last_seen_at TEXT,
      closed_at TEXT,
      replaced_by TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE (environment, tenant_id, app_id, instance_id, generation)
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_worker_sessions_active_instance
      ON worker_sessions (environment, tenant_id, app_id, instance_id)
      WHERE status = 'ACTIVE';

    CREATE INDEX IF NOT EXISTS idx_worker_sessions_scope
      ON worker_sessions (environment, tenant_id, app_id, instance_id, generation DESC);

    CREATE TABLE IF NOT EXISTS session_capabilities (
      session_id TEXT NOT NULL REFERENCES worker_sessions(session_id),
      environment TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      ref TEXT NOT NULL,
      capability_key TEXT NOT NULL,
      capability_version INTEGER NOT NULL,
      digest_format TEXT NOT NULL,
      contract_digest TEXT NOT NULL,
      readiness TEXT NOT NULL DEFAULT 'UNKNOWN',
      reason TEXT,
      local_concurrency INTEGER,
      PRIMARY KEY (session_id, ref)
    );

    CREATE INDEX IF NOT EXISTS idx_session_capabilities_scope_ref
      ON session_capabilities (environment, tenant_id, app_id, ref);

    CREATE TABLE IF NOT EXISTS management_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      environment TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      type TEXT NOT NULL,
      actor TEXT NOT NULL,
      target_type TEXT,
      target_id TEXT,
      reason TEXT,
      before_json TEXT,
      after_json TEXT,
      trace_id TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_management_events_scope
      ON management_events (environment, tenant_id, app_id, occurred_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS reconciliation_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id TEXT NOT NULL UNIQUE,
      environment TEXT NOT NULL DEFAULT 'local',
      tenant_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      process_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      operation_id TEXT,
      capability_key TEXT,
      capability_version INTEGER,
      kind TEXT NOT NULL,
      reason TEXT NOT NULL,
      evidence_json TEXT,
      status TEXT NOT NULL DEFAULT 'OPEN',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_reconciliation_scope
      ON reconciliation_items (environment, tenant_id, app_id, status, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_reconciliation_task
      ON reconciliation_items (task_id, attempt);

    CREATE TABLE IF NOT EXISTS request_receipts (
      environment TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      action TEXT NOT NULL,
      request_id TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      response_json TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (environment, tenant_id, app_id, principal_id, action, request_id)
    );

    CREATE TABLE IF NOT EXISTS policy_scopes (
      environment TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (environment, tenant_id, app_id)
    );

    CREATE TABLE IF NOT EXISTS runtime_policies (
      environment TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      paused INTEGER NOT NULL DEFAULT 0,
      draining INTEGER NOT NULL DEFAULT 0,
      updated_revision INTEGER NOT NULL DEFAULT 0,
      actor TEXT NOT NULL,
      reason TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (environment, tenant_id, app_id, target_type, target_id)
    );

    CREATE INDEX IF NOT EXISTS idx_runtime_policies_scope
      ON runtime_policies (environment, tenant_id, app_id, target_type);

    CREATE TABLE IF NOT EXISTS capability_lifecycle (
      environment TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      ref TEXT NOT NULL,
      lifecycle TEXT NOT NULL,
      updated_revision INTEGER NOT NULL DEFAULT 0,
      actor TEXT NOT NULL,
      reason TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (environment, tenant_id, app_id, ref)
    );

    CREATE TABLE IF NOT EXISTS change_previews (
      preview_id TEXT PRIMARY KEY,
      environment TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      params_json TEXT NOT NULL,
      blockers_json TEXT,
      base_revision INTEGER NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      consumed_at TEXT,
      consumed_command_id TEXT
    );

    CREATE TABLE IF NOT EXISTS console_commands (
      command_id TEXT PRIMARY KEY,
      environment TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      preview_id TEXT NOT NULL,
      expected_revision INTEGER NOT NULL,
      status TEXT NOT NULL,
      reason TEXT,
      result_json TEXT,
      error_code TEXT,
      audit_event_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (environment, tenant_id, app_id, actor, idempotency_key)
    );

    CREATE TABLE IF NOT EXISTS console_command_transitions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      command_id TEXT NOT NULL,
      status TEXT NOT NULL,
      detail_json TEXT,
      occurred_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_console_command_transitions
      ON console_command_transitions (command_id, id);
  `);

  // Migration for databases created by the previous demo version.
  ensureColumn(db, 'processes', 'resolved_json', 'TEXT');
  ensureColumn(db, 'tasks', 'capability_key', 'TEXT');
  ensureColumn(db, 'tasks', 'capability_version', 'INTEGER');
  ensureColumn(db, 'tasks', 'operation_id', 'TEXT');
  ensureColumn(db, 'tasks', 'execution_json', 'TEXT');
  ensureColumn(db, 'tasks', 'usage_json', 'TEXT');
  ensureColumn(db, 'tasks', 'reserved_tokens', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'tasks', 'session_id', 'TEXT');
  ensureColumn(db, 'tasks', 'lease_token_hash', 'TEXT');
  ensureColumn(db, 'tasks', 'report_digest', 'TEXT');
  ensureColumn(db, 'tasks', 'queue_deadline_at', 'TEXT');
  ensureColumn(db, 'tasks', 'storage_scope', 'TEXT');
  ensureColumn(db, 'tasks', 'cancel_requested_at', 'TEXT');
  ensureColumn(db, 'tasks', 'last_diagnosis_json', 'TEXT');
  ensureColumn(db, 'worker_sessions', 'storage_scope', "TEXT NOT NULL DEFAULT 'local'");
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_tasks_scope_capability_created
      ON tasks (tenant_id, app_id, capability_key, capability_version, created_at DESC, id DESC);
  `);
  ensureColumn(db, 'events', 'event_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'events', 'schema_version', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'events', 'occurred_at', "TEXT NOT NULL DEFAULT ''");
  db.exec(`
    UPDATE events SET occurred_at = created_at WHERE occurred_at = '';
    UPDATE events SET event_id = 'legacy-' || id WHERE event_id = '';
  `);

  // Console command previews: preserve existing databases and historical duplicate
  // command rows. Mark already-consumed previews from the earliest command row and
  // use consumed_at as an atomic one-time claim instead of rebuilding the table.
  ensureColumn(db, 'change_previews', 'blockers_json', 'TEXT');
  ensureColumn(db, 'change_previews', 'consumed_at', 'TEXT');
  ensureColumn(db, 'change_previews', 'consumed_command_id', 'TEXT');
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_console_commands_preview
      ON console_commands (preview_id);
    UPDATE change_previews
    SET consumed_at = (
          SELECT MIN(c.created_at) FROM console_commands c
          WHERE c.preview_id = change_previews.preview_id
            AND c.environment = change_previews.environment
            AND c.tenant_id = change_previews.tenant_id
            AND c.app_id = change_previews.app_id
        ),
        consumed_command_id = (
          SELECT c.command_id FROM console_commands c
          WHERE c.preview_id = change_previews.preview_id
            AND c.environment = change_previews.environment
            AND c.tenant_id = change_previews.tenant_id
            AND c.app_id = change_previews.app_id
          ORDER BY c.created_at ASC, c.command_id ASC
          LIMIT 1
        )
    WHERE consumed_at IS NULL
      AND EXISTS (
        SELECT 1 FROM console_commands c
        WHERE c.preview_id = change_previews.preview_id
          AND c.environment = change_previews.environment
          AND c.tenant_id = change_previews.tenant_id
          AND c.app_id = change_previews.app_id
      );
  `);
}
