import { randomUUID } from 'node:crypto';
import { badRequest, conflict, HttpError, notFound } from '../../../foundation/runtime/core/errors.js';
import { stableJson } from '../../../foundation/runtime/core/stable-json.js';
import { runInTransaction } from '../../../foundation/runtime/server/database.js';
import type { DatabaseConnection } from '../../../foundation/runtime/server/database.js';
import { sha256Hex } from '../../../foundation/runtime/contracts/digest.js';
import {
  DEPLOYMENT_ACTIONS,
  type DeploymentAction,
  type DeploymentAdapter,
} from '../../../foundation/console/contracts/adapters.js';
import type {
  AuditQuery,
  CommandPreviewInput,
  CommandPreviewResult,
  CommandResult,
  CommandStatus,
  CommandSubmitInput,
  CommandTransition,
  CommandView,
  ConsoleActionDescriptor,
  ConsoleAuditEvent,
  ConsoleCommandProvider,
  ConsolePrincipal,
  ConsoleScope,
} from '../../../foundation/console/contracts/commands.js';
import type { PolicyManagementService } from './management.js';
import type { RuntimePolicies } from './policies.js';
import type { WorkflowRuntime } from './workflow-runtime.js';

interface PolicyDescriptor extends ConsoleActionDescriptor {
  domainAction: 'pause' | 'resume' | 'drain' | 'undrain' | 'deprecate' | 'retire';
}

const POLICY_DESCRIPTORS: PolicyDescriptor[] = [
  { action: 'capability.pause', domainAction: 'pause', targetType: 'capability', label: '暂停能力版本', permission: 'policy.pause' },
  { action: 'capability.resume', domainAction: 'resume', targetType: 'capability', label: '恢复能力版本', permission: 'policy.resume' },
  { action: 'capability.deprecate', domainAction: 'deprecate', targetType: 'capability', label: '弃用能力版本', permission: 'capability.publish' },
  { action: 'capability.retire', domainAction: 'retire', targetType: 'capability', label: '退役能力版本', permission: 'capability.publish' },
  { action: 'instance.drain', domainAction: 'drain', targetType: 'instance', label: '排空实例', permission: 'instance.drain' },
  { action: 'instance.undrain', domainAction: 'undrain', targetType: 'instance', label: '取消排空', permission: 'instance.undrain' },
];

const PROCESS_DESCRIPTOR: ConsoleActionDescriptor = {
  action: 'process.cancel',
  targetType: 'process',
  label: '取消运行中流程',
  permission: 'process.cancel',
};

const DEPLOYMENT_LABELS: Record<DeploymentAction, string> = {
  restart: '重启部署实例',
  scale: '调整部署副本',
  rollout: '发布部署版本',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseJson(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

interface CommandRow {
  command_id: string;
  environment: string;
  tenant_id: string;
  app_id: string;
  action: string;
  target_type: string;
  target_id: string;
  actor: string;
  idempotency_key: string;
  request_digest: string;
  preview_id: string;
  expected_revision: number;
  status: CommandStatus;
  reason: string | null;
  result_json: string | null;
  error_code: string | null;
  audit_event_id: string | null;
  created_at: string;
  updated_at: string;
}

interface PreviewRow {
  preview_id: string;
  environment: string;
  tenant_id: string;
  app_id: string;
  actor: string;
  action: string;
  target_type: string;
  target_id: string;
  params_json: string;
  base_revision: number;
  expires_at: string;
  created_at: string;
}

export interface ConsoleCommandServiceOptions {
  db: DatabaseConnection;
  environment?: string;
  now?: () => Date;
  scope: ConsoleScope;
  policies: RuntimePolicies;
  management: PolicyManagementService;
  runtime: WorkflowRuntime;
  deploymentAdapters?: DeploymentAdapter[];
  deploymentTimeoutMs?: number;
}

export interface DeploymentObservationAdapter {
  adapterId: string;
  targets: ReturnType<DeploymentAdapter['listTargets']>;
}

/**
 * Console command boundary: identities, permissions, previews and the persistent
 * command ledger are enforced here; domain mutations stay in the governance /
 * orchestration handlers.
 */
export class ConsoleCommandService implements ConsoleCommandProvider {
  private readonly db: DatabaseConnection;
  private readonly environment: string;
  private readonly now: () => Date;
  private readonly scope: ConsoleScope;
  private readonly policies: RuntimePolicies;
  private readonly management: PolicyManagementService;
  private readonly runtime: WorkflowRuntime;
  private readonly deploymentAdapters: DeploymentAdapter[];
  private readonly deploymentTimeoutMs: number;

  constructor(options: ConsoleCommandServiceOptions) {
    this.db = options.db;
    this.environment = options.environment ?? 'local';
    this.now = options.now ?? (() => new Date());
    this.scope = options.scope;
    this.policies = options.policies;
    this.management = options.management;
    this.runtime = options.runtime;
    this.deploymentAdapters = options.deploymentAdapters ?? [];
    this.deploymentTimeoutMs = options.deploymentTimeoutMs ?? 5_000;
  }

  actions(): ConsoleActionDescriptor[] {
    const descriptors: ConsoleActionDescriptor[] = [
      ...POLICY_DESCRIPTORS.map(({ domainAction: _domainAction, ...descriptor }) => descriptor),
      PROCESS_DESCRIPTOR,
    ];
    if (this.deploymentAdapters.length > 0) {
      for (const action of DEPLOYMENT_ACTIONS) {
        descriptors.push({
          action: `deployment.${action}`,
          targetType: 'deployment',
          label: DEPLOYMENT_LABELS[action],
          permission: 'deployment.operate',
        });
      }
    }
    return descriptors;
  }

  deploymentTargets(): DeploymentObservationAdapter[] {
    return this.deploymentAdapters.map((adapter) => ({
      adapterId: adapter.adapterId,
      targets: adapter.listTargets(this.scope),
    }));
  }

  private context(actor: ConsolePrincipal) {
    return { tenantId: this.scope.tenantId, appId: this.scope.appId, userId: actor.id };
  }

  private assertScope(actor: ConsolePrincipal): void {
    if (
      actor.scope.tenantId !== this.scope.tenantId ||
      actor.scope.appId !== this.scope.appId
    ) {
      throw new HttpError(403, 'SCOPE_FORBIDDEN', 'Identity scope does not match this console scope');
    }
  }

  private assertPermission(actor: ConsolePrincipal, permission: string): void {
    if (!actor.permissions.includes(permission)) {
      throw new HttpError(403, 'FORBIDDEN', `Identity lacks permission ${permission}`);
    }
  }

  private descriptorForPreviewRow(row: { action: string; target_type: string }):
    | PolicyDescriptor
    | ConsoleActionDescriptor
    | undefined {
    const policy = POLICY_DESCRIPTORS.find(
      (item) => item.domainAction === row.action && item.targetType === row.target_type,
    );
    if (policy) return policy;
    if (row.action === PROCESS_DESCRIPTOR.action) return PROCESS_DESCRIPTOR;
    if (row.action.startsWith('deployment.') && row.target_type === 'deployment') {
      const deploymentAction = row.action.slice('deployment.'.length) as DeploymentAction;
      if (DEPLOYMENT_ACTIONS.includes(deploymentAction)) {
        return {
          action: row.action,
          targetType: 'deployment',
          label: DEPLOYMENT_LABELS[deploymentAction],
          permission: 'deployment.operate',
        };
      }
    }
    return undefined;
  }

  private validateDeploymentParams(
    action: DeploymentAction,
    params: unknown,
  ): Record<string, unknown> {
    if (params === undefined) return {};
    if (!isRecord(params)) throw badRequest('INVALID_PARAMS', 'params must be an object');
    const allowed: Record<DeploymentAction, string[]> = {
      restart: [],
      scale: ['replicas'],
      rollout: ['revision'],
    };
    for (const key of Object.keys(params)) {
      if (!allowed[action].includes(key)) {
        throw badRequest('INVALID_PARAMS', `Parameter is not allowed for ${action}: ${key}`);
      }
    }
    if (action === 'scale') {
      const replicas = params.replicas;
      if (!Number.isInteger(replicas) || (replicas as number) < 0 || (replicas as number) > 100) {
        throw badRequest('INVALID_PARAMS', 'replicas must be an integer between 0 and 100');
      }
    }
    if (action === 'rollout') {
      const revision = params.revision;
      if (typeof revision !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(revision)) {
        throw badRequest('INVALID_PARAMS', 'revision must be a short tag');
      }
    }
    return { ...params };
  }

  private insertPreview(row: {
    previewId: string;
    actor: string;
    action: string;
    targetType: string;
    targetId: string;
    params: unknown;
    baseRevision: number;
    expiresAt: string;
    createdAt: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO change_previews
          (preview_id, environment, tenant_id, app_id, actor, action, target_type,
           target_id, params_json, base_revision, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.previewId,
        this.environment,
        this.scope.tenantId,
        this.scope.appId,
        row.actor,
        row.action,
        row.targetType,
        row.targetId,
        stableJson(row.params),
        row.baseRevision,
        row.expiresAt,
        row.createdAt,
      );
  }

  async preview(
    input: CommandPreviewInput,
    actor: ConsolePrincipal,
  ): Promise<CommandPreviewResult> {
    this.assertScope(actor);
    if (
      !isRecord(input) ||
      typeof input.action !== 'string' ||
      typeof input.targetType !== 'string' ||
      typeof input.targetId !== 'string' ||
      input.targetId.length === 0 ||
      (input.reason !== undefined && typeof input.reason !== 'string') ||
      (input.params !== undefined && !isRecord(input.params))
    ) {
      throw badRequest('INVALID_COMMAND', 'action, targetType and targetId are required');
    }
    const descriptor = this.actions().find(
      (item) => item.action === input.action && item.targetType === input.targetType,
    );
    if (!descriptor) {
      throw badRequest('UNKNOWN_ACTION', `Unsupported command action: ${input.action}`);
    }
    this.assertPermission(actor, descriptor.permission);
    const context = this.context(actor);
    const now = this.now();
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + 300_000).toISOString();
    const policy = POLICY_DESCRIPTORS.find((item) => item.action === descriptor.action);
    if (policy) {
      const preview = this.management.previewChange(actor.id, context, {
        action: policy.domainAction,
        targetType: input.targetType,
        targetId: input.targetId,
        reason: input.reason,
        params: input.params,
      }) as Record<string, any>;
      const impact = preview.impact;
      return {
        previewId: preview.previewId,
        action: policy.action,
        targetType: input.targetType,
        targetId: input.targetId,
        revision: Number(preview.revision),
        expiresAt: preview.expiresAt,
        allowed: Boolean(preview.allowed),
        summary: {
          description: `${policy.label}：${input.targetId}`,
          impact,
        },
        blockers: (impact.blockers ?? []).map((blocker: any) => ({
          code: String(blocker.code),
          message: String(blocker.message),
          details: blocker.details,
        })),
      };
    }
    if (descriptor.action === PROCESS_DESCRIPTOR.action) {
      if (input.params !== undefined && Object.keys(input.params).length > 0) {
        throw badRequest('INVALID_PARAMS', 'process.cancel does not accept parameters');
      }
      const row = this.db
        .prepare(
          `SELECT id, workflow_id, workflow_version, business_key, state, current_step
           FROM processes WHERE id = ? AND tenant_id = ? AND app_id = ?`,
        )
        .get(input.targetId, this.scope.tenantId, this.scope.appId) as
        | {
            id: string;
            workflow_id: string;
            workflow_version: number;
            business_key: string;
            state: string;
            current_step: string | null;
          }
        | undefined;
      if (!row) throw notFound('process');
      const blockers =
        row.state === 'RUNNING'
          ? []
          : [{ code: 'PROCESS_ALREADY_FINALIZED', message: `Process is ${row.state} and cannot be cancelled` }];
      const revision = this.policies.getRevision(context);
      const previewId = randomUUID();
      this.insertPreview({
        previewId,
        actor: actor.id,
        action: PROCESS_DESCRIPTOR.action,
        targetType: 'process',
        targetId: input.targetId,
        params: { params: {}, reason: input.reason ?? null },
        baseRevision: revision,
        expiresAt,
        createdAt: nowIso,
      });
      return {
        previewId,
        action: PROCESS_DESCRIPTOR.action,
        targetType: 'process',
        targetId: input.targetId,
        revision,
        expiresAt,
        allowed: blockers.length === 0,
        summary: {
          description: `取消流程：${row.business_key}`,
          processId: row.id,
          workflowId: row.workflow_id,
          workflowVersion: row.workflow_version,
          businessKey: row.business_key,
          state: row.state,
          currentStep: row.current_step,
        },
        blockers,
      };
    }
    // Deployment action
    const deploymentAction = descriptor.action.slice('deployment.'.length) as DeploymentAction;
    const params = this.validateDeploymentParams(deploymentAction, input.params);
    const adapter = this.deploymentAdapters.find((candidate) =>
      candidate.listTargets(this.scope).some((target) => target.deploymentId === input.targetId),
    );
    if (!adapter) throw notFound('deployment target');
    const plan = adapter.plan(
      { action: deploymentAction, targetId: input.targetId, params },
      this.scope,
    );
    const blockers = plan.blockers ?? [];
    const revision = this.policies.getRevision(context);
    const previewId = randomUUID();
    this.insertPreview({
      previewId,
      actor: actor.id,
      action: descriptor.action,
      targetType: 'deployment',
      targetId: input.targetId,
      params: { adapterId: adapter.adapterId, params, reason: input.reason ?? null },
      baseRevision: revision,
      expiresAt,
      createdAt: nowIso,
    });
    return {
      previewId,
      action: descriptor.action,
      targetType: 'deployment',
      targetId: input.targetId,
      revision,
      expiresAt,
      allowed: blockers.length === 0,
      summary: {
        description: `${descriptor.label}：${input.targetId}`,
        adapterId: adapter.adapterId,
        action: deploymentAction,
        params,
        ...plan.summary,
      },
      blockers: blockers.map((blocker) => ({
        code: blocker.code,
        message: blocker.message,
        details: blocker.details,
      })),
    };
  }

  private rowByKey(actorId: string, idempotencyKey: string): CommandRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM console_commands
         WHERE environment = ? AND tenant_id = ? AND app_id = ? AND actor = ? AND idempotency_key = ?`,
      )
      .get(
        this.environment,
        this.scope.tenantId,
        this.scope.appId,
        actorId,
        idempotencyKey,
      ) as CommandRow | undefined;
  }

  private rowById(commandId: string): CommandRow | undefined {
    return this.db
      .prepare('SELECT * FROM console_commands WHERE command_id = ?')
      .get(commandId) as CommandRow | undefined;
  }

  private transitions(commandId: string): CommandTransition[] {
    const rows = this.db
      .prepare(
        `SELECT status, detail_json, occurred_at FROM console_command_transitions
         WHERE command_id = ? ORDER BY id ASC`,
      )
      .all(commandId) as Array<{ status: CommandStatus; detail_json: string | null; occurred_at: string }>;
    return rows.map((row) => ({
      at: row.occurred_at,
      status: row.status,
      ...(row.detail_json ? { detail: parseJson(row.detail_json) } : {}),
    }));
  }

  private viewOf(row: CommandRow): CommandView {
    return {
      commandId: row.command_id,
      action: row.action,
      targetType: row.target_type,
      targetId: row.target_id,
      status: row.status,
      idempotencyKey: row.idempotency_key,
      actor: row.actor,
      scope: { tenantId: row.tenant_id, appId: row.app_id },
      reason: row.reason,
      previewId: row.preview_id,
      expectedRevision: Number(row.expected_revision),
      result: parseJson(row.result_json),
      errorCode: row.error_code,
      auditEventId: row.audit_event_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      transitions: this.transitions(row.command_id),
    };
  }

  private resultOf(row: CommandRow, duplicate: boolean): CommandResult {
    const result = parseJson(row.result_json) as Record<string, unknown> | null;
    return {
      commandId: row.command_id,
      status: row.status,
      duplicate,
      action: row.action,
      targetType: row.target_type,
      targetId: row.target_id,
      revision:
        result && typeof result.revision === 'number' ? (result.revision as number) : null,
      result: result ?? null,
      errorCode: row.error_code,
      auditEventId: row.audit_event_id,
    };
  }

  private insertCommand(
    commandId: string,
    actor: ConsolePrincipal,
    input: CommandSubmitInput,
    preview: PreviewRow,
    descriptor: ConsoleActionDescriptor,
    digest: string,
    createdAt: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO console_commands
          (command_id, environment, tenant_id, app_id, action, target_type, target_id,
           actor, idempotency_key, request_digest, preview_id, expected_revision,
           status, reason, result_json, error_code, audit_event_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RUNNING', ?, NULL, NULL, NULL, ?, ?)`,
      )
      .run(
        commandId,
        this.environment,
        this.scope.tenantId,
        this.scope.appId,
        descriptor.action,
        preview.target_type,
        preview.target_id,
        actor.id,
        input.idempotencyKey,
        digest,
        preview.preview_id,
        Number(preview.base_revision),
        input.reason ?? null,
        createdAt,
        createdAt,
      );
    const transition = this.db.prepare(
      `INSERT INTO console_command_transitions (command_id, status, detail_json, occurred_at)
       VALUES (?, ?, ?, ?)`,
    );
    transition.run(commandId, 'ACCEPTED', null, createdAt);
    transition.run(commandId, 'RUNNING', null, createdAt);
  }

  private recordFailure(
    commandId: string,
    actor: ConsolePrincipal,
    descriptor: ConsoleActionDescriptor,
    targetId: string,
    error: HttpError,
    at: string,
  ): void {
    const auditEventId = this.policies.audit(
      { tenantId: this.scope.tenantId, appId: this.scope.appId, userId: actor.id },
      {
        actor: actor.id,
        type: 'command.failed',
        targetType: descriptor.targetType,
        targetId,
        reason: error.code,
        after: { commandId, action: descriptor.action, errorCode: error.code },
        at,
      },
    );
    this.db
      .prepare(
        `UPDATE console_commands
         SET status = 'FAILED', error_code = ?, audit_event_id = ?, updated_at = ?
         WHERE command_id = ?`,
      )
      .run(error.code, auditEventId, at, commandId);
    this.db
      .prepare(
        `INSERT INTO console_command_transitions (command_id, status, detail_json, occurred_at)
         VALUES (?, 'FAILED', ?, ?)`,
      )
      .run(
        commandId,
        stableJson({ errorCode: error.code, details: error.details ?? null }),
        at,
      );
  }

  async submit(
    input: CommandSubmitInput,
    actor: ConsolePrincipal,
  ): Promise<CommandResult> {
    this.assertScope(actor);
    if (
      !isRecord(input) ||
      typeof input.previewId !== 'string' ||
      input.previewId.length === 0 ||
      typeof input.idempotencyKey !== 'string' ||
      input.idempotencyKey.length === 0 ||
      input.idempotencyKey.length > 200 ||
      (input.reason !== undefined && typeof input.reason !== 'string')
    ) {
      throw badRequest('INVALID_COMMAND', 'previewId and idempotencyKey are required');
    }
    const digest = sha256Hex(
      stableJson({
        previewId: input.previewId,
        idempotencyKey: input.idempotencyKey,
        reason: input.reason ?? null,
      }),
    );
    const context = this.context(actor);
    const nowIso = this.now().toISOString();

    const outcome = runInTransaction<
      | { kind: 'result'; result: CommandResult }
      | { kind: 'error'; error: HttpError; commandId: string }
      | { kind: 'deployment'; commandId: string; adapter: DeploymentAdapter; action: DeploymentAction; params: Record<string, unknown>; descriptor: ConsoleActionDescriptor; targetId: string }
    >(this.db, () => {
      const existing = this.rowByKey(actor.id, input.idempotencyKey);
      if (existing) {
        if (existing.request_digest !== digest) {
          throw conflict(
            'IDEMPOTENCY_CONFLICT',
            'Idempotency key was already used with different command content',
          );
        }
        return { kind: 'result', result: this.resultOf(existing, true) };
      }
      const preview = this.db
        .prepare(
          `SELECT * FROM change_previews
           WHERE preview_id = ? AND environment = ? AND tenant_id = ? AND app_id = ?`,
        )
        .get(input.previewId, this.environment, this.scope.tenantId, this.scope.appId) as
        | PreviewRow
        | undefined;
      if (!preview) throw notFound('command preview');
      if (preview.actor !== actor.id) {
        throw new HttpError(403, 'PREVIEW_FORBIDDEN', 'Preview belongs to another identity');
      }
      if (preview.expires_at <= nowIso) {
        throw conflict('PREVIEW_STALE', 'Command preview has expired');
      }
      const descriptor = this.descriptorForPreviewRow(preview);
      if (!descriptor) throw badRequest('UNKNOWN_ACTION', 'Preview action is not supported');
      this.assertPermission(actor, descriptor.permission);
      const currentRevision = this.policies.getRevision(context);
      if (currentRevision !== Number(preview.base_revision)) {
        throw conflict(
          'PREVIEW_STALE',
          'Scope revision changed after preview; preview again before submitting',
        );
      }
      const commandId = randomUUID();
      const policy = POLICY_DESCRIPTORS.find((item) => item.action === descriptor.action);
      if (policy) {
        this.insertCommand(commandId, actor, input, preview, descriptor, digest, nowIso);
        try {
          const result = this.management.applyChange(actor.id, context, {
            previewId: preview.preview_id,
            requestId: input.idempotencyKey,
            reason: input.reason,
          });
          this.db
            .prepare(
              `UPDATE console_commands
               SET status = 'SUCCEEDED', result_json = ?, audit_event_id = ?, updated_at = ?
               WHERE command_id = ?`,
            )
            .run(
              stableJson(result),
              typeof result.auditEventId === 'string' ? result.auditEventId : null,
              nowIso,
              commandId,
            );
          this.db
            .prepare(
              `INSERT INTO console_command_transitions (command_id, status, detail_json, occurred_at)
               VALUES (?, 'SUCCEEDED', ?, ?)`,
            )
            .run(
              commandId,
              stableJson({ revision: result.revision, auditEventId: result.auditEventId ?? null }),
              nowIso,
            );
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
          this.recordFailure(commandId, actor, descriptor, preview.target_id, error, nowIso);
          return { kind: 'error', error, commandId };
        }
        return { kind: 'result', result: this.resultOf(this.rowById(commandId) as CommandRow, false) };
      }
      if (descriptor.action === PROCESS_DESCRIPTOR.action) {
        this.insertCommand(commandId, actor, input, preview, descriptor, digest, nowIso);
        try {
          const process = this.runtime.cancelProcess(
            preview.target_id,
            context,
            input.reason ?? 'cancelled from operations console',
          );
          const auditEventId = this.policies.audit(context, {
            actor: actor.id,
            type: 'process.cancelled',
            targetType: 'process',
            targetId: preview.target_id,
            reason: input.reason ?? null,
            before: { state: 'RUNNING' },
            after: { state: 'CANCELLED', processId: process.id, commandId },
            at: nowIso,
          });
          const result = { processId: process.id, state: process.state };
          this.db
            .prepare(
              `UPDATE console_commands
               SET status = 'SUCCEEDED', result_json = ?, audit_event_id = ?, updated_at = ?
               WHERE command_id = ?`,
            )
            .run(stableJson(result), auditEventId, nowIso, commandId);
          this.db
            .prepare(
              `INSERT INTO console_command_transitions (command_id, status, detail_json, occurred_at)
               VALUES (?, 'SUCCEEDED', ?, ?)`,
            )
            .run(commandId, stableJson({ state: process.state }), nowIso);
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
          this.recordFailure(commandId, actor, descriptor, preview.target_id, error, nowIso);
          return { kind: 'error', error, commandId };
        }
        return { kind: 'result', result: this.resultOf(this.rowById(commandId) as CommandRow, false) };
      }
      // Deployment adapters run outside the ledger transaction to avoid holding
      // a write transaction across external I/O. The command is persisted as
      // RUNNING first so retries see it instead of executing twice.
      const paramsRecord = parseJson(preview.params_json) as {
        adapterId?: string;
        params?: unknown;
      } | null;
      const adapter = this.deploymentAdapters.find(
        (candidate) => candidate.adapterId === paramsRecord?.adapterId,
      );
      if (!adapter) throw notFound('deployment adapter');
      const deploymentAction = descriptor.action.slice('deployment.'.length) as DeploymentAction;
      const params = this.validateDeploymentParams(deploymentAction, paramsRecord?.params);
      const target = adapter
        .listTargets(this.scope)
        .find((candidate) => candidate.deploymentId === preview.target_id);
      if (!target) throw notFound('deployment target');
      this.insertCommand(commandId, actor, input, preview, descriptor, digest, nowIso);
      return {
        kind: 'deployment',
        commandId,
        adapter,
        action: deploymentAction,
        params,
        descriptor,
        targetId: preview.target_id,
      };
    });

    if (outcome.kind === 'error') {
      throw new HttpError(
        outcome.error.status,
        outcome.error.code,
        outcome.error.message,
        { ...(isRecord(outcome.error.details) ? outcome.error.details : {}), commandId: outcome.commandId },
      );
    }
    if (outcome.kind === 'result') return outcome.result;

    const { commandId, adapter, action, params, descriptor, targetId } = outcome;
    let final: {
      status: CommandStatus;
      result: unknown;
      errorCode: string | null;
    };
    try {
      const execution = Promise.resolve(
        adapter.execute(
          {
            commandId,
            action,
            targetId,
            params,
            timeoutMs: this.deploymentTimeoutMs,
          },
          this.scope,
        ),
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('DEPLOYMENT_ADAPTER_TIMEOUT')),
          this.deploymentTimeoutMs,
        );
      });
      const executed = await Promise.race([execution, timeout]);
      if (timer) clearTimeout(timer);
      final = {
        status:
          executed.status === 'SUCCEEDED'
            ? 'SUCCEEDED'
            : executed.status === 'PENDING_RECONCILIATION'
              ? 'PENDING_RECONCILIATION'
              : 'FAILED',
        result: executed.result ?? null,
        errorCode: executed.status === 'FAILED' ? executed.errorCode ?? 'DEPLOYMENT_FAILED' : null,
      };
    } catch (error) {
      final = {
        status: 'PENDING_RECONCILIATION',
        result: {
          reason: error instanceof Error ? error.message : String(error),
        },
        errorCode: 'ADAPTER_RESULT_UNKNOWN',
      };
    }
    const at = this.now().toISOString();
    runInTransaction(this.db, () => {
      const auditType =
        final.status === 'PENDING_RECONCILIATION'
          ? 'command.outcome_unknown'
          : final.status === 'SUCCEEDED'
            ? 'deployment.command.succeeded'
            : 'command.failed';
      const auditEventId = this.policies.audit(context, {
        actor: actor.id,
        type: auditType,
        targetType: descriptor.targetType,
        targetId,
        reason: final.errorCode ?? null,
        after: {
          commandId,
          action: descriptor.action,
          status: final.status,
          params,
          result: final.result,
        },
        at,
      });
      this.db
        .prepare(
          `UPDATE console_commands
           SET status = ?, result_json = ?, error_code = ?, audit_event_id = ?, updated_at = ?
           WHERE command_id = ?`,
        )
        .run(
          final.status,
          final.result === null ? null : stableJson(final.result),
          final.errorCode,
          auditEventId,
          at,
          commandId,
        );
      this.db
        .prepare(
          `INSERT INTO console_command_transitions (command_id, status, detail_json, occurred_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(
          commandId,
          final.status,
          stableJson({ errorCode: final.errorCode, result: final.result }),
          at,
        );
    });
    return this.resultOf(this.rowById(commandId) as CommandRow, false);
  }

  command(commandId: string, actor: ConsolePrincipal): CommandView | undefined {
    if (!this.canReadCommands(actor)) {
      throw new HttpError(403, 'FORBIDDEN', 'Identity lacks permission command.read');
    }
    const row = this.rowById(commandId);
    if (
      !row ||
      row.environment !== this.environment ||
      row.tenant_id !== actor.scope.tenantId ||
      row.app_id !== actor.scope.appId
    ) {
      return undefined;
    }
    return this.viewOf(row);
  }

  commands(actor: ConsolePrincipal, limit = 50): CommandView[] {
    if (!this.canReadCommands(actor)) {
      throw new HttpError(403, 'FORBIDDEN', 'Identity lacks permission command.read');
    }
    const bounded = Math.max(1, Math.min(200, Number.isInteger(limit) ? limit : 50));
    const rows = this.db
      .prepare(
        `SELECT * FROM console_commands
         WHERE environment = ? AND tenant_id = ? AND app_id = ?
         ORDER BY created_at DESC, command_id DESC LIMIT ?`,
      )
      .all(this.environment, actor.scope.tenantId, actor.scope.appId, bounded) as unknown as CommandRow[];
    return rows.map((row) => this.viewOf(row));
  }

  private canReadCommands(actor: ConsolePrincipal): boolean {
    return actor.permissions.includes('command.read');
  }

  audit(actor: ConsolePrincipal, query: AuditQuery = {}): ConsoleAuditEvent[] {
    if (!actor.permissions.includes('audit.read')) {
      throw new HttpError(403, 'FORBIDDEN', 'Identity lacks permission audit.read');
    }
    const context = this.context(actor);
    const events = this.management.listAuditEvents(context, {
      targetType: query.targetType,
      targetId: query.targetId,
      type: query.type,
      actor: query.actor,
      limit: query.limit,
    });
    return events.map((event) => ({
      eventId: String(event.eventId),
      type: String(event.type),
      actor: String(event.actor),
      targetType: (event.targetType as string | null) ?? null,
      targetId: (event.targetId as string | null) ?? null,
      reason: (event.reason as string | null) ?? null,
      before: event.before ?? null,
      after: event.after ?? null,
      traceId: String(event.traceId),
      occurredAt: String(event.occurredAt),
    }));
  }
}
