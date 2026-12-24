import type { TenantContext } from '../../../foundation/runtime/core/context.js';
import { stableJson } from '../../../foundation/runtime/core/stable-json.js';
import type { DatabaseConnection } from '../../../foundation/runtime/server/database.js';

export interface HeartbeatRecord {
  workerId: string;
  taskTypes: string[];
  lastSeenAt: string;
}

export interface HeartbeatStore {
  touch(context: TenantContext, workerId: string, taskTypes: string[], at: string): void;
  list(context: TenantContext): HeartbeatRecord[];
}

interface HeartbeatRow {
  worker_id: string;
  task_types_json: string;
  last_seen_at: string;
}

export function parseTaskTypes(raw: string): string[] {
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

export function createHeartbeatStore(db: DatabaseConnection): HeartbeatStore {
  return {
    touch(context, workerId, taskTypes, at) {
      db.prepare(
        `INSERT INTO worker_heartbeats
          (tenant_id, app_id, worker_id, task_types_json, last_seen_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, app_id, worker_id)
         DO UPDATE SET task_types_json = excluded.task_types_json,
                       last_seen_at = excluded.last_seen_at`,
      ).run(
        context.tenantId,
        context.appId,
        workerId,
        stableJson(Array.from(new Set(taskTypes)).sort()),
        at,
      );
    },
    list(context) {
      const rows = db
        .prepare(
          `SELECT worker_id, task_types_json, last_seen_at FROM worker_heartbeats
           WHERE tenant_id = ? AND app_id = ?`,
        )
        .all(context.tenantId, context.appId) as unknown as HeartbeatRow[];
      return rows.map((row) => ({
        workerId: row.worker_id,
        taskTypes: parseTaskTypes(row.task_types_json),
        lastSeenAt: row.last_seen_at,
      }));
    },
  };
}
