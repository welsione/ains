import type { TenantContext } from '../../../foundation/runtime/core/context.js';
import type { DatabaseConnection } from '../../../foundation/runtime/server/database.js';

export interface TaskStatsProvider {
  activeTasksByCapability(context: TenantContext): Map<string, number>;
}

export function createTaskStatsProvider(db: DatabaseConnection): TaskStatsProvider {
  return {
    activeTasksByCapability(context) {
      const rows = db
        .prepare(
          `SELECT capability_key, capability_version, COUNT(*) AS count FROM tasks
           WHERE tenant_id = ? AND app_id = ? AND state IN ('QUEUED', 'LEASED')
             AND capability_key IS NOT NULL AND capability_version IS NOT NULL
           GROUP BY capability_key, capability_version`,
        )
        .all(context.tenantId, context.appId) as Array<{
        capability_key: string;
        capability_version: number;
        count: number;
      }>;
      return new Map(
        rows.map((row) => [
          `${row.capability_key}@${Number(row.capability_version)}`,
          Number(row.count),
        ]),
      );
    },
  };
}
