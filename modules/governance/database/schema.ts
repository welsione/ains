import type { DatabaseConnection } from '../../../foundation/runtime/server/database.js';

export function ensureGovernanceSchema(db: DatabaseConnection): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS worker_heartbeats (
      tenant_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      worker_id TEXT NOT NULL,
      task_types_json TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, app_id, worker_id)
    );
  `);
}
