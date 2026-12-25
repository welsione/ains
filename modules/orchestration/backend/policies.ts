import { randomUUID } from 'node:crypto';
import type { TenantContext } from '../../../foundation/runtime/core/context.js';
import type { DatabaseConnection } from '../../../foundation/runtime/server/database.js';
import { normalizeEnvironmentName } from '../database/schema.js';

export type LifecycleState = 'ACTIVE' | 'DEPRECATED' | 'RETIRED';
export type PolicyTargetType = 'service' | 'capability' | 'instance';
export type PolicyRowType = PolicyTargetType | 'drain';

export interface PolicyRow {
  targetType: PolicyRowType;
  targetId: string;
  paused: boolean;
  draining: boolean;
  updatedRevision: number;
  actor: string;
  reason: string | null;
  updatedAt: string;
}

export interface PauseLayer {
  targetType: PolicyTargetType;
  targetId: string;
  code: 'SERVICE_PAUSED' | 'CAPABILITY_PAUSED' | 'INSTANCE_PAUSED';
  reason: string | null;
  actor: string;
  updatedAt: string;
  updatedRevision: number;
}

export interface LifecycleRecord {
  ref: string;
  lifecycle: LifecycleState;
  updatedRevision: number;
  actor: string;
  reason: string | null;
  updatedAt: string;
}

export interface PolicyWriteMeta {
  actor: string;
  reason: string | null;
  at: string;
}

interface PolicyDbRow {
  target_type: PolicyRowType;
  target_id: string;
  paused: number;
  draining: number;
  updated_revision: number;
  actor: string;
  reason: string | null;
  updated_at: string;
}

function mapPolicy(row: PolicyDbRow): PolicyRow {
  return {
    targetType: row.target_type,
    targetId: row.target_id,
    paused: Number(row.paused) === 1,
    draining: Number(row.draining) === 1,
    updatedRevision: Number(row.updated_revision),
    actor: row.actor,
    reason: row.reason,
    updatedAt: row.updated_at,
  };
}

/**
 * Append-only policy facts for a scope. Every mutation advances the scope
 * revision so change previews can reject stale confirmations; reads never
 * create rows so observation views stay side-effect free.
 */
export class RuntimePolicies {
  private readonly db: DatabaseConnection;
  private readonly environment: string;
  private readonly now: () => Date;

  constructor(options: {
    db: DatabaseConnection;
    environment?: string;
    now?: () => Date;
  }) {
    this.db = options.db;
    this.environment = normalizeEnvironmentName(options.environment ?? 'local');
    this.now = options.now ?? (() => new Date());
  }

  getRevision(context: TenantContext): number {
    const row = this.db
      .prepare(
        `SELECT revision FROM policy_scopes
         WHERE environment = ? AND tenant_id = ? AND app_id = ?`,
      )
      .get(this.environment, context.tenantId, context.appId) as
      | { revision: number }
      | undefined;
    return row ? Number(row.revision) : 0;
  }

  nextRevision(context: TenantContext): number {
    const at = this.now().toISOString();
    this.db
      .prepare(
        `INSERT INTO policy_scopes (environment, tenant_id, app_id, revision, updated_at)
         VALUES (?, ?, ?, 1, ?)
         ON CONFLICT (environment, tenant_id, app_id)
         DO UPDATE SET revision = policy_scopes.revision + 1, updated_at = excluded.updated_at`,
      )
      .run(this.environment, context.tenantId, context.appId, at);
    return this.getRevision(context);
  }

  listPolicies(context: TenantContext): PolicyRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM runtime_policies
         WHERE environment = ? AND tenant_id = ? AND app_id = ?
         ORDER BY target_type ASC, target_id ASC`,
      )
      .all(this.environment, context.tenantId, context.appId) as unknown as PolicyDbRow[];
    return rows.map(mapPolicy);
  }

  getPoliciesFor(
    context: TenantContext,
    ref: string,
    owner: string,
    instanceId: string | null,
  ): PauseLayer[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM runtime_policies
         WHERE environment = ? AND tenant_id = ? AND app_id = ? AND paused = 1
           AND ((target_type = 'capability' AND target_id = ?)
             OR (target_type = 'service' AND target_id = ?)
             OR (target_type = 'instance' AND target_id = ?))`,
      )
      .all(
        this.environment,
        context.tenantId,
        context.appId,
        ref,
        owner,
        instanceId ?? '',
      ) as unknown as PolicyDbRow[];
    return rows.map((row) => ({
      targetType: row.target_type as PolicyTargetType,
      targetId: row.target_id,
      code:
        row.target_type === 'capability'
          ? 'CAPABILITY_PAUSED'
          : row.target_type === 'service'
            ? 'SERVICE_PAUSED'
            : 'INSTANCE_PAUSED',
      reason: row.reason,
      actor: row.actor,
      updatedAt: row.updated_at,
      updatedRevision: Number(row.updated_revision),
    }));
  }

  isPaused(
    context: TenantContext,
    ref: string,
    owner: string,
    instanceId: string | null = null,
  ): { paused: boolean; reasons: PauseLayer[] } {
    const reasons = this.getPoliciesFor(context, ref, owner, instanceId);
    return { paused: reasons.length > 0, reasons };
  }

  isDraining(context: TenantContext, instanceId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT draining FROM runtime_policies
         WHERE environment = ? AND tenant_id = ? AND app_id = ?
           AND target_type = 'drain' AND target_id = ?`,
      )
      .get(this.environment, context.tenantId, context.appId, instanceId) as
      | { draining: number }
      | undefined;
    return Boolean(row && Number(row.draining) === 1);
  }

  lifecycleOf(
    context: TenantContext,
    ref: string,
    fallbackStatus: string = 'ACTIVE',
  ): LifecycleState {
    const row = this.db
      .prepare(
        `SELECT lifecycle FROM capability_lifecycle
         WHERE environment = ? AND tenant_id = ? AND app_id = ? AND ref = ?`,
      )
      .get(this.environment, context.tenantId, context.appId, ref) as
      | { lifecycle: LifecycleState }
      | undefined;
    if (row) return row.lifecycle;
    return fallbackStatus === 'DEPRECATED' ? 'DEPRECATED' : 'ACTIVE';
  }

  listLifecycles(context: TenantContext): Map<string, LifecycleRecord> {
    const rows = this.db
      .prepare(
        `SELECT * FROM capability_lifecycle
         WHERE environment = ? AND tenant_id = ? AND app_id = ?`,
      )
      .all(this.environment, context.tenantId, context.appId) as Array<{
      ref: string;
      lifecycle: LifecycleState;
      updated_revision: number;
      actor: string;
      reason: string | null;
      updated_at: string;
    }>;
    return new Map(
      rows.map((row) => [
        row.ref,
        {
          ref: row.ref,
          lifecycle: row.lifecycle,
          updatedRevision: Number(row.updated_revision),
          actor: row.actor,
          reason: row.reason,
          updatedAt: row.updated_at,
        },
      ]),
    );
  }

  writePolicy(
    context: TenantContext,
    targetType: PolicyRowType,
    targetId: string,
    update: { paused?: boolean; draining?: boolean },
    meta: PolicyWriteMeta & { revision: number },
  ): { before: PolicyRow | null; after: PolicyRow } {
    const existingRaw = this.db
      .prepare(
        `SELECT * FROM runtime_policies
         WHERE environment = ? AND tenant_id = ? AND app_id = ?
           AND target_type = ? AND target_id = ?`,
      )
      .get(
        this.environment,
        context.tenantId,
        context.appId,
        targetType,
        targetId,
      ) as PolicyDbRow | undefined;
    const before = existingRaw ? mapPolicy(existingRaw) : null;
    const paused = update.paused === undefined ? (before?.paused ? 1 : 0) : update.paused ? 1 : 0;
    const draining =
      update.draining === undefined ? (before?.draining ? 1 : 0) : update.draining ? 1 : 0;
    this.db
      .prepare(
        `INSERT INTO runtime_policies
          (environment, tenant_id, app_id, target_type, target_id, paused, draining,
           updated_revision, actor, reason, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (environment, tenant_id, app_id, target_type, target_id)
         DO UPDATE SET paused = excluded.paused, draining = excluded.draining,
                       updated_revision = excluded.updated_revision,
                       actor = excluded.actor, reason = excluded.reason,
                       updated_at = excluded.updated_at`,
      )
      .run(
        this.environment,
        context.tenantId,
        context.appId,
        targetType,
        targetId,
        paused,
        draining,
        meta.revision,
        meta.actor,
        meta.reason,
        meta.at,
      );
    return {
      before,
      after: {
        targetType,
        targetId,
        paused: paused === 1,
        draining: draining === 1,
        updatedRevision: meta.revision,
        actor: meta.actor,
        reason: meta.reason,
        updatedAt: meta.at,
      },
    };
  }

  writeLifecycle(
    context: TenantContext,
    ref: string,
    lifecycle: LifecycleState,
    meta: PolicyWriteMeta & { revision: number },
  ): { before: LifecycleRecord | null; after: LifecycleRecord } {
    const existingRaw = this.db
      .prepare(
        `SELECT * FROM capability_lifecycle
         WHERE environment = ? AND tenant_id = ? AND app_id = ? AND ref = ?`,
      )
      .get(this.environment, context.tenantId, context.appId, ref) as
      | {
          ref: string;
          lifecycle: LifecycleState;
          updated_revision: number;
          actor: string;
          reason: string | null;
          updated_at: string;
        }
      | undefined;
    const before = existingRaw
      ? {
          ref: existingRaw.ref,
          lifecycle: existingRaw.lifecycle,
          updatedRevision: Number(existingRaw.updated_revision),
          actor: existingRaw.actor,
          reason: existingRaw.reason,
          updatedAt: existingRaw.updated_at,
        }
      : null;
    this.db
      .prepare(
        `INSERT INTO capability_lifecycle
          (environment, tenant_id, app_id, ref, lifecycle, updated_revision, actor, reason, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (environment, tenant_id, app_id, ref)
         DO UPDATE SET lifecycle = excluded.lifecycle,
                       updated_revision = excluded.updated_revision,
                       actor = excluded.actor, reason = excluded.reason,
                       updated_at = excluded.updated_at`,
      )
      .run(
        this.environment,
        context.tenantId,
        context.appId,
        ref,
        lifecycle,
        meta.revision,
        meta.actor,
        meta.reason,
        meta.at,
      );
    return {
      before,
      after: {
        ref,
        lifecycle,
        updatedRevision: meta.revision,
        actor: meta.actor,
        reason: meta.reason,
        updatedAt: meta.at,
      },
    };
  }

  audit(
    context: TenantContext,
    event: {
      actor: string;
      type: string;
      targetType?: string | null;
      targetId?: string | null;
      reason?: string | null;
      before?: unknown;
      after?: unknown;
      at?: string;
    },
  ): string {
    const at = event.at ?? this.now().toISOString();
    const eventId = `evt_${randomUUID()}`;
    this.db
      .prepare(
        `INSERT INTO management_events
          (event_id, environment, tenant_id, app_id, type, actor, target_type, target_id,
           reason, before_json, after_json, trace_id, occurred_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        eventId,
        this.environment,
        context.tenantId,
        context.appId,
        event.type,
        event.actor,
        event.targetType ?? null,
        event.targetId ?? null,
        event.reason ?? null,
        event.before === undefined ? null : JSON.stringify(event.before),
        event.after === undefined ? null : JSON.stringify(event.after),
        randomUUID(),
        at,
        at,
      );
    return eventId;
  }
}
