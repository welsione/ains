import type { TenantContext } from '../../../foundation/runtime/core/context.js';
import type { DatabaseConnection } from '../../../foundation/runtime/server/database.js';

export interface TaskStateCounts {
  queuedTasks: number;
  backoffTasks: number;
  leasedTasks: number;
  expiredTasks: number;
  activeTasks: number;
}

export interface TaskStatsProvider {
  activeTasksByCapability(context: TenantContext): Map<string, number>;
  taskStateCountsByCapability?(
    context: TenantContext,
    observedAt: string,
  ): Map<string, TaskStateCounts>;
}

export function emptyTaskStateCounts(): TaskStateCounts {
  return {
    queuedTasks: 0,
    backoffTasks: 0,
    leasedTasks: 0,
    expiredTasks: 0,
    activeTasks: 0,
  };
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
    taskStateCountsByCapability(context, observedAt) {
      // Queue wait deadlines and lease deadlines are classified read-only against
      // one observedAt; a queued task past its wait deadline counts as expired
      // before queued/backoff so scans never change the reported split.
      const rows = db
        .prepare(
          `SELECT capability_key, capability_version,
                  SUM(CASE WHEN state = 'QUEUED'
                            AND (queue_deadline_at IS NULL OR queue_deadline_at > ?)
                            AND available_at > ? THEN 1 ELSE 0 END) AS backoff,
                  SUM(CASE WHEN state = 'QUEUED'
                            AND (queue_deadline_at IS NULL OR queue_deadline_at > ?)
                            AND available_at <= ? THEN 1 ELSE 0 END) AS queued,
                  SUM(CASE WHEN (state = 'LEASED' AND deadline_at IS NOT NULL AND deadline_at <= ?)
                            OR (state = 'QUEUED' AND queue_deadline_at IS NOT NULL AND queue_deadline_at <= ?)
                           THEN 1 ELSE 0 END) AS expired,
                  SUM(CASE WHEN state = 'LEASED' AND (deadline_at IS NULL OR deadline_at > ?)
                           THEN 1 ELSE 0 END) AS leased
           FROM tasks
           WHERE tenant_id = ? AND app_id = ?
             AND state IN ('QUEUED', 'LEASED')
             AND capability_key IS NOT NULL AND capability_version IS NOT NULL
           GROUP BY capability_key, capability_version`,
        )
        .all(
          observedAt,
          observedAt,
          observedAt,
          observedAt,
          observedAt,
          observedAt,
          observedAt,
          context.tenantId,
          context.appId,
        ) as Array<{
        capability_key: string;
        capability_version: number;
        backoff: number;
        queued: number;
        expired: number;
        leased: number;
      }>;
      return new Map(
        rows.map((row) => {
          const queuedTasks = Number(row.queued ?? 0);
          const backoffTasks = Number(row.backoff ?? 0);
          const leasedTasks = Number(row.leased ?? 0);
          const expiredTasks = Number(row.expired ?? 0);
          return [
            `${row.capability_key}@${Number(row.capability_version)}`,
            {
              queuedTasks,
              backoffTasks,
              leasedTasks,
              expiredTasks,
              activeTasks: queuedTasks + backoffTasks + leasedTasks + expiredTasks,
            },
          ];
        }),
      );
    },
  };
}
