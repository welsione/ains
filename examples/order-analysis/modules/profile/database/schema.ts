import type { DatabaseConnection } from '../../../../../foundation/runtime/server/database.js';

export function ensureProfileSchema(db: DatabaseConnection): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS profiles (
      tenant_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      address TEXT NOT NULL,
      version INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, app_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS profile_commands (
      tenant_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, app_id, request_id)
    );

    CREATE TABLE IF NOT EXISTS domain_events (
      event_id TEXT PRIMARY KEY,
      schema_version INTEGER NOT NULL,
      type TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      trace_id TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      process_id TEXT,
      payload_json TEXT NOT NULL,
      delivery_status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      delivered_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_domain_events_scope
      ON domain_events (tenant_id, app_id, occurred_at);

    CREATE TABLE IF NOT EXISTS profile_search_index (
      tenant_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      source_version INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, app_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS order_snapshots (
      tenant_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      order_id TEXT NOT NULL,
      shipping_address TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, app_id, order_id)
    );
  `);
}
