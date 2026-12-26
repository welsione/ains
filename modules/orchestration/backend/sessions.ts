import { randomBytes, randomUUID } from 'node:crypto';
import type { TenantContext } from '../../../foundation/runtime/core/context.js';
import type { AuthenticatedContext } from '../../../foundation/runtime/server/auth.js';
import { badRequest, conflict, HttpError, notFound } from '../../../foundation/runtime/core/errors.js';
import { stableJson } from '../../../foundation/runtime/core/stable-json.js';
import {
  contractDigestFor,
  fullContractDigest,
  sha256Hex,
} from '../../../foundation/runtime/contracts/digest.js';
import type { ContractRegistry } from '../../../foundation/runtime/contracts/schema-registry.js';
import type { DatabaseConnection } from '../../../foundation/runtime/server/database.js';
import { runInTransaction } from '../../../foundation/runtime/server/database.js';
import { assertDatabaseEnvironment } from '../database/schema.js';
import type { CapabilityRegistry } from '../../governance/backend/public.js';
import { resolveFullCapabilityRef } from '../../governance/backend/public.js';
import type { WorkerSessionRegisterV2 } from '../../../.ains/generated/modules/orchestration/contracts/worker-session-register/v2.js';
import type { WorkerPollV2 } from '../../../.ains/generated/modules/orchestration/contracts/worker-poll/v2.js';
import type { WorkerHeartbeatV2 } from '../../../.ains/generated/modules/orchestration/contracts/worker-heartbeat/v2.js';
import type { WorkerSessionCloseV2 } from '../../../.ains/generated/modules/orchestration/contracts/worker-session-close/v2.js';
import type { WorkerSessionViewV2 } from '../../../.ains/generated/modules/orchestration/contracts/worker-session-view/v2.js';
import type { InstanceViewV2 } from '../../../.ains/generated/modules/orchestration/contracts/instance-view/v2.js';
import type { InstancesResponseV2 } from '../../../.ains/generated/modules/orchestration/contracts/instances-response/v2.js';
import {
  HEARTBEAT_EXPIRE_TTL_MS,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_ONLINE_TTL_MS,
  evaluateCapabilityEligibility,
  sessionRuntimeState,
  type EligibilityBinding,
  type EligibilityLease,
  type EligibilitySession,
  type SessionRuntimeState,
} from './eligibility.js';
import {
  buildLocalReleaseManifest,
  resolveReleaseBinding,
  type ReleaseDigestFormat,
  type ReleaseManifest,
} from './releases.js';
import type { RuntimePolicies } from './policies.js';
import { WorkflowRuntime } from './workflow-runtime.js';
import { WorkflowRegistry } from './workflow-registry.js';
import type { TaskQueueNotifier } from './notifier.js';

export interface WorkerScope {
  tenantId: string;
  appId: string;
}

export interface LocalWorkerPrincipal {
  principalId: string;
  token: string;
  scopes: WorkerScope[];
  releases?: string[];
  storageScope?: string;
}

export interface LocalWorkerIdentityConfig {
  mode: 'local';
  principals: LocalWorkerPrincipal[];
}

export interface AuthenticatedWorker {
  principal: LocalWorkerPrincipal;
  context: AuthenticatedContext;
}

export interface SessionServiceOptions {
  db: DatabaseConnection;
  contracts: ContractRegistry;
  capabilities: CapabilityRegistry;
  environment?: string;
  now?: () => Date;
  identity?: LocalWorkerIdentityConfig;
  releases?: ReleaseManifest[];
  heartbeatIntervalMs?: number;
  onlineTtlMs?: number;
  expireTtlMs?: number;
  receiptTtlMs?: number;
  policies?: RuntimePolicies;
  runtime?: Pick<WorkflowRuntime, 'sweepTimeouts'>;
  notifier?: TaskQueueNotifier;
}

export interface LeasedTaskView {
  id: string;
  processId: string;
  tenantId: string;
  appId: string;
  stepId: string;
  taskType: string;
  capabilityKey: string;
  capabilityVersion: number;
  operationId: string | null;
  attempt: number;
  input: Record<string, unknown>;
  deadlineAt: string;
  traceId: string;
  workflowId: string;
  workflowVersion: number;
  sessionId: string;
  leaseToken: string;
}

export interface PollResponse {
  task: LeasedTaskView | null;
  nextPollAfterMs: number;
}

export interface HeartbeatResponse {
  observedAt: string;
  sessionId: string;
  generation: number;
  seq: number;
  state: 'ONLINE';
  online: boolean;
  freeSlots: number;
  heartbeatIntervalMs: number;
  onlineTtlMs: number;
  expireTtlMs: number;
}

interface SessionRow {
  session_id: string;
  environment: string;
  tenant_id: string;
  app_id: string;
  instance_id: string;
  boot_id: string;
  release_id: string;
  principal_id: string;
  storage_scope: string;
  generation: number;
  max_concurrency: number;
  free_slots: number;
  registration_digest: string;
  last_seq: number;
  status: string;
  registered_at: string;
  last_seen_at: string | null;
  closed_at: string | null;
  replaced_by: string | null;
  updated_at: string;
}

interface BindingRow {
  session_id: string;
  ref: string;
  capability_key: string;
  capability_version: number;
  digest_format: string;
  contract_digest: string;
  readiness: 'UNKNOWN' | 'READY' | 'NOT_READY';
  reason: string | null;
  local_concurrency: number | null;
}

interface LeaseRow {
  worker_id: string | null;
  capability_key: string | null;
  capability_version: number | null;
}

interface SessionTaskRow {
  id: string;
  process_id: string;
  tenant_id: string;
  app_id: string;
  step_id: string;
  task_type: string;
  capability_key: string | null;
  capability_version: number | null;
  operation_id: string | null;
  attempt: number;
  state: string;
  input_json: string;
  timeout_ms: number;
  available_at: string;
  deadline_at: string | null;
  storage_scope: string | null;
  created_at: string;
  resolved_json: string | null;
  trace_id: string;
  workflow_id: string;
  workflow_version: number;
}

interface PreparedCandidate {
  row: SessionTaskRow;
  ref: string;
  binding: BindingRow;
}

interface NormalizedBinding {
  ref: string;
  key: string;
  version: number;
  digestFormat: ReleaseDigestFormat;
  contractDigest: string;
  localConcurrency: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export class WorkerSessionService {
  private readonly db: DatabaseConnection;
  private readonly contracts: ContractRegistry;
  private readonly capabilities: CapabilityRegistry;
  private readonly environment: string;
  private readonly now: () => Date;
  private readonly releases: ReleaseManifest[];
  private readonly heartbeatIntervalMs: number;
  private readonly onlineTtlMs: number;
  private readonly expireTtlMs: number;
  private readonly receiptTtlMs: number;
  private readonly policies: RuntimePolicies | undefined;
  private readonly sweepRuntime: Pick<WorkflowRuntime, 'sweepTimeouts'>;
  private readonly notifier: TaskQueueNotifier | undefined;

  constructor(options: SessionServiceOptions) {
    this.db = options.db;
    this.contracts = options.contracts;
    this.capabilities = options.capabilities;
    this.now = options.now ?? (() => new Date());
    this.environment = assertDatabaseEnvironment(this.db, options.environment ?? 'local', {
      now: this.now,
    });
    this.releases =
      options.releases ?? [buildLocalReleaseManifest(options.capabilities.list())];
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    this.onlineTtlMs = options.onlineTtlMs ?? HEARTBEAT_ONLINE_TTL_MS;
    this.expireTtlMs = options.expireTtlMs ?? HEARTBEAT_EXPIRE_TTL_MS;
    this.receiptTtlMs = options.receiptTtlMs ?? 600_000;
    this.policies = options.policies;
    this.notifier = options.notifier;
    this.sweepRuntime =
      options.runtime ??
      new WorkflowRuntime({
        db: this.db,
        registry: new WorkflowRegistry(this.contracts, [], this.capabilities),
        contracts: this.contracts,
        capabilities: this.capabilities,
        environment: this.environment,
        notifier: this.notifier,
        now: this.now,
      });
  }

  private timestamp(): string {
    return this.now().toISOString();
  }

  private audit(
    scope: TenantContext,
    actor: string,
    type: string,
    options: {
      targetType?: string;
      targetId?: string | null;
      reason?: string | null;
      before?: unknown;
      after?: unknown;
      at?: string;
    } = {},
  ): void {
    const at = options.at ?? this.timestamp();
    this.db
      .prepare(
        `INSERT INTO management_events
          (event_id, environment, tenant_id, app_id, type, actor, target_type, target_id,
           reason, before_json, after_json, trace_id, occurred_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `evt_${randomUUID()}`,
        this.environment,
        scope.tenantId,
        scope.appId,
        type,
        actor,
        options.targetType ?? null,
        options.targetId ?? null,
        options.reason ?? null,
        options.before === undefined ? null : stableJson(options.before),
        options.after === undefined ? null : stableJson(options.after),
        randomUUID(),
        at,
        at,
      );
  }

  private authRejection(
    scope: TenantContext,
    actor: string,
    status: number,
    code: string,
    message: string,
    reason: string,
  ): never {
    this.audit(scope, actor, 'worker.auth_rejected', {
      targetType: 'worker-identity',
      targetId: actor === 'anonymous' ? null : actor,
      reason,
    });
    throw new HttpError(status, code, message);
  }

  authenticate(context: AuthenticatedContext): AuthenticatedWorker {
    if (!context.roles?.includes('worker')) {
      throw new HttpError(403, 'WORKER_FORBIDDEN', 'Worker role required');
    }
    const principalId = (context.principalId ?? context.userId ?? '').trim();
    if (!principalId) {
      this.authRejection(
        context,
        'anonymous',
        401,
        'WORKER_UNAUTHENTICATED',
        'Worker principal is required',
        'principal_missing',
      );
    }
    if (!context.tenantId?.trim() || !context.appId?.trim()) {
      this.authRejection(
        context,
        principalId,
        401,
        'WORKER_SCOPE_REQUIRED',
        'Worker scope is required',
        'scope_missing',
      );
    }
    const releases = context.releases ? [...context.releases] : undefined;
    const storageScope = context.storageScope;
    const principal: LocalWorkerPrincipal = {
      principalId,
      token: '',
      scopes: [{ tenantId: context.tenantId, appId: context.appId }],
      ...(releases !== undefined ? { releases } : {}),
      ...(storageScope !== undefined ? { storageScope } : {}),
    };
    return {
      principal,
      context: {
        tenantId: context.tenantId,
        appId: context.appId,
        userId: principalId,
        roles: context.roles,
        principalId,
        ...(releases !== undefined ? { releases } : {}),
        ...(storageScope !== undefined ? { storageScope } : {}),
      },
    };
  }

  private validateRegistration(input: unknown): WorkerSessionRegisterV2 {
    const failures = this.contracts.validate('worker-session-register.v2', input);
    if (failures.length > 0) {
      throw badRequest('INVALID_BINDINGS', 'Invalid worker session registration', failures);
    }
    return input as WorkerSessionRegisterV2;
  }

  private normalizeRegistration(
    request: WorkerSessionRegisterV2,
    principal: LocalWorkerPrincipal,
  ): {
    release: ReleaseManifest;
    bindings: NormalizedBinding[];
    digest: string;
  } {
    const release = this.releases.find((candidate) => candidate.releaseId === request.releaseId);
    if (!release) {
      throw new HttpError(
        403,
        'RELEASE_NOT_AUTHORIZED',
        `Release ${request.releaseId} is not in the trusted build manifest`,
      );
    }
    if (principal.releases && !principal.releases.includes(request.releaseId)) {
      throw new HttpError(
        403,
        'RELEASE_NOT_AUTHORIZED',
        `Worker identity is not authorized for release ${request.releaseId}`,
      );
    }
    const seen = new Set<string>();
    const bindings: NormalizedBinding[] = [];
    for (const requested of request.bindings) {
      if (!resolveFullCapabilityRef(requested.ref, (ref) => this.capabilities.has(ref))) {
        throw badRequest(
          'INVALID_BINDINGS',
          `Unknown or malformed capability reference: ${requested.ref}`,
        );
      }
      if (seen.has(requested.ref)) {
        throw badRequest('INVALID_BINDINGS', `Duplicate capability binding: ${requested.ref}`);
      }
      seen.add(requested.ref);
      const resolved = resolveReleaseBinding(
        release,
        {
          ref: requested.ref,
          digestFormat: requested.digestFormat,
          contractDigest: requested.contractDigest,
          localConcurrency: requested.localConcurrency,
        },
        this.capabilities,
      );
      if (!resolved.ok) {
        throw new HttpError(resolved.status, resolved.code, resolved.message);
      }
      bindings.push({
        ref: resolved.ref,
        key: resolved.key,
        version: resolved.version,
        digestFormat: resolved.digestFormat,
        contractDigest: resolved.contractDigest,
        localConcurrency: Math.min(
          resolved.localConcurrency ?? request.maxConcurrency,
          request.maxConcurrency,
        ),
      });
    }
    bindings.sort((left, right) => left.ref.localeCompare(right.ref));
    const normalized = {
      instanceId: request.instanceId,
      bootId: request.bootId,
      releaseId: request.releaseId,
      maxConcurrency: request.maxConcurrency,
      bindings: bindings.map((binding) => ({
        ref: binding.ref,
        digestFormat: binding.digestFormat,
        contractDigest: binding.contractDigest,
        localConcurrency: binding.localConcurrency,
      })),
    };
    return {
      release,
      bindings,
      digest: `${stableJson(normalized)}`,
    };
  }

  private sessionRow(sessionId: string): SessionRow | undefined {
    return this.db
      .prepare('SELECT * FROM worker_sessions WHERE session_id = ?')
      .get(sessionId) as SessionRow | undefined;
  }

  private sessionRowsForInstance(instanceId: string, context: TenantContext): SessionRow[] {
    return this.db
      .prepare(
        `SELECT * FROM worker_sessions
         WHERE environment = ? AND tenant_id = ? AND app_id = ? AND instance_id = ?
         ORDER BY generation DESC`,
      )
      .all(
        this.environment,
        context.tenantId,
        context.appId,
        instanceId,
      ) as unknown as SessionRow[];
  }

  private bindingsForSession(sessionId: string): BindingRow[] {
    return this.db
      .prepare('SELECT * FROM session_capabilities WHERE session_id = ? ORDER BY ref')
      .all(sessionId) as unknown as BindingRow[];
  }

  private runtimeOptions(): { onlineTtlMs: number; expireTtlMs: number } {
    return { onlineTtlMs: this.onlineTtlMs, expireTtlMs: this.expireTtlMs };
  }

  private runtimeOf(row: SessionRow, nowMs: number) {
    return sessionRuntimeState(
      {
        status: row.status,
        registeredAt: row.registered_at,
        lastSeenAt: row.last_seen_at,
      },
      nowMs,
      this.runtimeOptions(),
    );
  }

  private viewOf(row: SessionRow): WorkerSessionViewV2 {
    const runtime = this.runtimeOf(row, this.now().getTime());
    const bindings = this.bindingsForSession(row.session_id);
    return {
      sessionId: row.session_id,
      instanceId: row.instance_id,
      bootId: row.boot_id,
      releaseId: row.release_id,
      generation: row.generation,
      maxConcurrency: row.max_concurrency,
      freeSlots: row.free_slots,
      state: runtime.state,
      online: runtime.online,
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      onlineTtlMs: this.onlineTtlMs,
      expireTtlMs: this.expireTtlMs,
      registeredAt: row.registered_at,
      lastSeenAt: row.last_seen_at,
      closedAt: row.closed_at,
      bindings: bindings.map((binding) => ({
        ref: binding.ref,
        digestFormat: binding.digest_format,
        contractDigest: binding.contract_digest,
        readiness: binding.readiness,
        reason: binding.reason,
        localConcurrency: binding.local_concurrency ?? row.max_concurrency,
      })),
    };
  }

  register(worker: AuthenticatedWorker, input: unknown): WorkerSessionViewV2 {
    let request: WorkerSessionRegisterV2;
    let normalized: { release: ReleaseManifest; bindings: NormalizedBinding[]; digest: string };
    try {
      request = this.validateRegistration(input);
      normalized = this.normalizeRegistration(request, worker.principal);
    } catch (error) {
      if (error instanceof HttpError) {
        this.audit(worker.context, worker.principal.principalId, 'session.registration_rejected', {
          targetType: 'worker-instance',
          targetId: isRecord(input) && typeof input.instanceId === 'string' ? input.instanceId : null,
          reason: error.code,
        });
      }
      throw error;
    }

    const registrationDigest = sha256Hex(normalized.digest);
    const now = this.now();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const scope = worker.context;

    const result = runInTransaction<{ value: WorkerSessionViewV2 } | { error: HttpError }>(this.db, () => {
      const history = this.sessionRowsForInstance(request.instanceId, scope);
      const latest = history[0];
      const sameBoot = history.find((row) => row.boot_id === request.bootId);
      let replaceTarget: SessionRow | null = null;

      if (latest) {
        const latestRuntime = this.runtimeOf(latest, nowMs);
        if (latest.status === 'ACTIVE' && latestRuntime.state !== 'EXPIRED') {
          if (latest.principal_id !== worker.principal.principalId) {
            this.audit(scope, worker.principal.principalId, 'session.access_denied', {
              targetType: 'worker-session',
              targetId: latest.session_id,
              reason: 'principal_mismatch',
            });
            return {
              error: new HttpError(
                403,
                'SESSION_FORBIDDEN',
                'Worker session belongs to another identity',
              ),
            };
          }
          if (latest.boot_id === request.bootId) {
            if (latest.registration_digest === registrationDigest) {
              return { value: this.viewOf(latest) };
            }
            this.audit(scope, worker.principal.principalId, 'session.registration_rejected', {
              targetType: 'worker-session',
              targetId: latest.session_id,
              reason: 'SESSION_CONFLICT',
            });
            return {
              error: conflict(
                'SESSION_CONFLICT',
                'Boot id was already registered with different parameters',
              ),
            };
          }
          if (sameBoot && sameBoot.generation < latest.generation) {
            this.audit(scope, worker.principal.principalId, 'session.registration_rejected', {
              targetType: 'worker-instance',
              targetId: request.instanceId,
              reason: 'SESSION_REPLACED',
            });
            return {
              error: conflict(
                'SESSION_REPLACED',
                'This boot id has been replaced by a newer session and cannot take over again',
              ),
            };
          }
          replaceTarget = latest;
        } else {
          if (latest.status === 'ACTIVE' && latestRuntime.state === 'EXPIRED') {
            const expiresAt = new Date(
              Date.parse(latestRuntime.lastActivityAt) + this.expireTtlMs,
            ).toISOString();
            this.db
              .prepare(
                `UPDATE worker_sessions SET status = 'EXPIRED', closed_at = ?, updated_at = ?
                 WHERE session_id = ? AND status = 'ACTIVE'`,
              )
              .run(expiresAt, nowIso, latest.session_id);
            this.audit(scope, latest.principal_id, 'session.expired', {
              targetType: 'worker-session',
              targetId: latest.session_id,
              reason: 'HEARTBEAT_EXPIRED',
              before: { status: 'ACTIVE', generation: latest.generation },
              after: { status: 'EXPIRED' },
              at: expiresAt,
            });
          }
          if (sameBoot && latest && sameBoot.session_id !== latest.session_id && sameBoot.generation < latest.generation) {
            this.audit(scope, worker.principal.principalId, 'session.registration_rejected', {
              targetType: 'worker-instance',
              targetId: request.instanceId,
              reason: 'SESSION_REPLACED',
            });
            return {
              error: conflict(
                'SESSION_REPLACED',
                'This boot id has been replaced by a newer session and cannot take over again',
              ),
            };
          }
        }
      }

      const generation = (latest?.generation ?? 0) + 1;
      const sessionId = randomUUID();
      if (replaceTarget) {
        this.db
          .prepare(
            `UPDATE worker_sessions
             SET status = 'REPLACED', closed_at = ?, replaced_by = ?, updated_at = ?
             WHERE session_id = ? AND status = 'ACTIVE'`,
          )
          .run(nowIso, sessionId, nowIso, replaceTarget.session_id);
        this.audit(scope, worker.principal.principalId, 'session.replaced', {
          targetType: 'worker-session',
          targetId: replaceTarget.session_id,
          reason: 'new_boot',
          before: {
            status: 'ACTIVE',
            generation: replaceTarget.generation,
            bootId: replaceTarget.boot_id,
          },
          after: { replacedBy: sessionId, generation, bootId: request.bootId },
        });
      }
      this.db
        .prepare(
          `INSERT INTO worker_sessions
            (session_id, environment, tenant_id, app_id, instance_id, boot_id, release_id,
             principal_id, storage_scope, generation, max_concurrency, free_slots,
             registration_digest, last_seq, status, registered_at, last_seen_at,
             closed_at, replaced_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'ACTIVE', ?, NULL, NULL, NULL, ?)`,
        )
        .run(
          sessionId,
          this.environment,
          scope.tenantId,
          scope.appId,
          request.instanceId,
          request.bootId,
          request.releaseId,
          worker.principal.principalId,
          worker.principal.storageScope ?? 'local',
          generation,
          request.maxConcurrency,
          request.maxConcurrency,
          registrationDigest,
          nowIso,
          nowIso,
        );
      for (const binding of normalized.bindings) {
        this.db
          .prepare(
            `INSERT INTO session_capabilities
              (session_id, environment, tenant_id, app_id, ref, capability_key,
               capability_version, digest_format, contract_digest, readiness, reason, local_concurrency)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'UNKNOWN', 'NOT_REPORTED', ?)`,
          )
          .run(
            sessionId,
            this.environment,
            scope.tenantId,
            scope.appId,
            binding.ref,
            binding.key,
            binding.version,
            binding.digestFormat,
            binding.contractDigest,
            binding.localConcurrency,
          );
      }
      this.audit(scope, worker.principal.principalId, 'session.registered', {
        targetType: 'worker-session',
        targetId: sessionId,
        after: {
          instanceId: request.instanceId,
          bootId: request.bootId,
          releaseId: request.releaseId,
          generation,
          bindings: normalized.bindings.map((binding) => binding.ref),
        },
      });
      return { value: this.viewOf(this.sessionRow(sessionId) as SessionRow) };
    });
    if ('error' in result) throw result.error;
    return result.value;
  }

  private resolveSessionAccess(
    worker: AuthenticatedWorker,
    sessionId: string,
    row: SessionRow | undefined,
  ): { row: SessionRow } | { error: HttpError } {
    if (!row || row.environment !== this.environment) {
      this.audit(worker.context, worker.principal.principalId, 'session.access_denied', {
        targetType: 'worker-session',
        targetId: sessionId,
        reason: 'not_found_in_scope',
      });
      return { error: notFound('worker session') };
    }
    if (
      row.tenant_id !== worker.context.tenantId ||
      row.app_id !== worker.context.appId
    ) {
      this.audit(worker.context, worker.principal.principalId, 'session.access_denied', {
        targetType: 'worker-session',
        targetId: sessionId,
        reason: 'scope_mismatch',
      });
      return { error: notFound('worker session') };
    }
    if (row.principal_id !== worker.principal.principalId) {
      this.audit(worker.context, worker.principal.principalId, 'session.access_denied', {
        targetType: 'worker-session',
        targetId: sessionId,
        reason: 'principal_mismatch',
      });
      return {
        error: new HttpError(403, 'SESSION_FORBIDDEN', 'Worker session belongs to another identity'),
      };
    }
    return { row };
  }

  private staleSessionError(row: SessionRow): HttpError {
    if (row.status === 'REPLACED') {
      return conflict('SESSION_REPLACED', 'Worker session has been replaced by a newer generation');
    }
    if (row.status === 'EXPIRED') {
      return conflict('SESSION_EXPIRED', 'Worker session expired; register again');
    }
    return conflict('SESSION_CLOSED', 'Worker session is closed');
  }

  private expireRow(row: SessionRow, nowIso: string, nowMs: number): void {
    const runtime = sessionRuntimeState(
      {
        status: row.status,
        registeredAt: row.registered_at,
        lastSeenAt: row.last_seen_at,
      },
      nowMs,
      this.runtimeOptions(),
    );
    const expiresAt = new Date(Date.parse(runtime.lastActivityAt) + this.expireTtlMs).toISOString();
    this.db
      .prepare(
        `UPDATE worker_sessions SET status = 'EXPIRED', closed_at = ?, updated_at = ?
         WHERE session_id = ? AND status = 'ACTIVE'`,
      )
      .run(expiresAt, nowIso, row.session_id);
    this.audit(
      { tenantId: row.tenant_id, appId: row.app_id, userId: row.principal_id },
      row.principal_id,
      'session.expired',
      {
        targetType: 'worker-session',
        targetId: row.session_id,
        reason: 'HEARTBEAT_EXPIRED',
        before: { status: 'ACTIVE', generation: row.generation },
        after: { status: 'EXPIRED' },
        at: expiresAt,
      },
    );
  }

  heartbeat(
    worker: AuthenticatedWorker,
    sessionId: string,
    input: unknown,
  ): HeartbeatResponse {
    const failures = this.contracts.validate('worker-heartbeat.v2', input);
    if (failures.length > 0) {
      throw badRequest('INVALID_HEARTBEAT', 'Invalid worker heartbeat', failures);
    }
    const heartbeat = input as WorkerHeartbeatV2;
    const now = this.now();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();

    const result = runInTransaction<
      { value: HeartbeatResponse } | { error: HttpError }
    >(this.db, () => {
      const access = this.resolveSessionAccess(worker, sessionId, this.sessionRow(sessionId));
      if ('error' in access) return access;
      const row = access.row;
      if (row.status === 'ACTIVE') {
        const runtime = this.runtimeOf(row, nowMs);
        if (runtime.state === 'EXPIRED') {
          this.expireRow(row, nowIso, nowMs);
          return {
            error: conflict('SESSION_EXPIRED', 'Worker session expired; register again'),
          };
        }
      } else {
        this.audit(worker.context, worker.principal.principalId, 'session.heartbeat_rejected', {
          targetType: 'worker-session',
          targetId: sessionId,
          reason: row.status,
        });
        return { error: this.staleSessionError(row) };
      }
      if (heartbeat.generation !== row.generation) {
        this.audit(worker.context, worker.principal.principalId, 'session.heartbeat_rejected', {
          targetType: 'worker-session',
          targetId: sessionId,
          reason: 'STALE_SESSION_GENERATION',
        });
        return {
          error: conflict(
            'STALE_SESSION_GENERATION',
            'Heartbeat generation does not match the active session',
          ),
        };
      }
      if (heartbeat.seq <= row.last_seq) {
        this.audit(worker.context, worker.principal.principalId, 'session.heartbeat_rejected', {
          targetType: 'worker-session',
          targetId: sessionId,
          reason: 'STALE_HEARTBEAT',
        });
        return {
          error: conflict(
            'STALE_HEARTBEAT',
            'Heartbeat sequence is not newer than the accepted one',
          ),
        };
      }

      const existingBindings = this.bindingsForSession(sessionId);
      const bindingsByRef = new Map(existingBindings.map((binding) => [binding.ref, binding]));
      let snapshot: Map<
        string,
        NonNullable<WorkerHeartbeatV2['bindings']>[number]
      > | null = null;
      if (heartbeat.bindings !== undefined) {
        snapshot = new Map();
        for (const binding of heartbeat.bindings) {
          if (!bindingsByRef.has(binding.ref)) {
            this.audit(worker.context, worker.principal.principalId, 'session.heartbeat_rejected', {
              targetType: 'worker-session',
              targetId: sessionId,
              reason: 'CAPABILITY_NOT_BOUND',
            });
            return {
              error: badRequest(
                'INVALID_BINDINGS',
                `Heartbeat cannot add capability binding: ${binding.ref}`,
              ),
            };
          }
          if (snapshot.has(binding.ref)) {
            return {
              error: badRequest(
                'INVALID_BINDINGS',
                `Duplicate heartbeat binding: ${binding.ref}`,
              ),
            };
          }
          snapshot.set(binding.ref, binding);
        }
      }

      const previousRuntime = this.runtimeOf(row, nowMs);
      const freeSlots = Math.min(heartbeat.freeSlots, row.max_concurrency);
      const updated = this.db
        .prepare(
          `UPDATE worker_sessions
           SET last_seq = ?, last_seen_at = ?, free_slots = ?, updated_at = ?
           WHERE session_id = ? AND status = 'ACTIVE' AND generation = ? AND last_seq < ?`,
        )
        .run(
          heartbeat.seq,
          nowIso,
          freeSlots,
          nowIso,
          sessionId,
          heartbeat.generation,
          heartbeat.seq,
        );
      if (Number(updated.changes) !== 1) {
        return {
          error: conflict('STALE_HEARTBEAT', 'Heartbeat lost a concurrent sequence update'),
        };
      }
      if (snapshot) {
        for (const binding of existingBindings) {
          const reported = snapshot.get(binding.ref);
          if (reported) {
            const localConcurrency =
              reported.localConcurrency === undefined
                ? (binding.local_concurrency ?? row.max_concurrency)
                : Math.min(reported.localConcurrency, row.max_concurrency);
            this.db
              .prepare(
                `UPDATE session_capabilities
                 SET readiness = ?, reason = ?, local_concurrency = ?
                 WHERE session_id = ? AND ref = ?`,
              )
              .run(
                reported.readiness,
                reported.reason ?? null,
                localConcurrency,
                sessionId,
                binding.ref,
              );
          } else {
            this.db
              .prepare(
                `UPDATE session_capabilities SET readiness = 'UNKNOWN', reason = 'NOT_REPORTED'
                 WHERE session_id = ? AND ref = ?`,
              )
              .run(sessionId, binding.ref);
          }
        }
      }
      if (previousRuntime.state === 'STALE') {
        this.audit(worker.context, worker.principal.principalId, 'session.recovered', {
          targetType: 'worker-session',
          targetId: sessionId,
        });
      }
      return {
        value: {
          observedAt: nowIso,
          sessionId,
          generation: row.generation,
          seq: heartbeat.seq,
          state: 'ONLINE',
          online: true,
          freeSlots,
          heartbeatIntervalMs: this.heartbeatIntervalMs,
          onlineTtlMs: this.onlineTtlMs,
          expireTtlMs: this.expireTtlMs,
        },
      };
    });
    if ('error' in result) throw result.error;
    return result.value;
  }

  close(worker: AuthenticatedWorker, sessionId: string, input: unknown): WorkerSessionViewV2 {
    const failures = this.contracts.validate('worker-session-close.v2', input);
    if (failures.length > 0) {
      throw badRequest('INVALID_CLOSE', 'Invalid worker session close request', failures);
    }
    const request = input as WorkerSessionCloseV2;
    const now = this.now();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const result = runInTransaction<
      { value: WorkerSessionViewV2 } | { error: HttpError }
    >(this.db, () => {
      const access = this.resolveSessionAccess(worker, sessionId, this.sessionRow(sessionId));
      if ('error' in access) return access;
      const row = access.row;
      if (row.status === 'CLOSED' && row.generation === request.generation) {
        return { value: this.viewOf(row) };
      }
      if (row.status === 'ACTIVE') {
        const runtime = this.runtimeOf(row, nowMs);
        if (runtime.state === 'EXPIRED') {
          this.expireRow(row, nowIso, nowMs);
          return {
            error: conflict('SESSION_EXPIRED', 'Worker session expired; register again'),
          };
        }
      } else {
        return { error: this.staleSessionError(row) };
      }
      if (request.generation !== row.generation) {
        return {
          error: conflict(
            'STALE_SESSION_GENERATION',
            'Close generation does not match the active session',
          ),
        };
      }
      const active = this.db
        .prepare(
          `SELECT COUNT(*) AS count FROM tasks
           WHERE tenant_id = ? AND app_id = ? AND state = 'LEASED'
             AND (deadline_at IS NULL OR deadline_at > ?)
             AND (session_id = ? OR (session_id IS NULL AND worker_id = ?))`,
        )
        .get(
          row.tenant_id,
          row.app_id,
          nowIso,
          sessionId,
          row.instance_id,
        ) as { count: number };
      if (Number(active.count) > 0) {
        this.audit(worker.context, worker.principal.principalId, 'session.close_rejected', {
          targetType: 'worker-session',
          targetId: sessionId,
          reason: 'ACTIVE_LEASES_REMAIN',
        });
        return {
          error: conflict(
            'ACTIVE_LEASES_REMAIN',
            'Worker session still holds active leases',
            { activeLeases: Number(active.count) },
          ),
        };
      }
      this.db
        .prepare(
          `UPDATE worker_sessions SET status = 'CLOSED', closed_at = ?, updated_at = ?
           WHERE session_id = ? AND status = 'ACTIVE' AND generation = ?`,
        )
        .run(nowIso, nowIso, sessionId, request.generation);
      this.audit(worker.context, worker.principal.principalId, 'session.closed', {
        targetType: 'worker-session',
        targetId: sessionId,
        reason: request.reason ?? null,
        before: { status: 'ACTIVE', generation: row.generation },
        after: { status: 'CLOSED' },
      });
      return { value: this.viewOf(this.sessionRow(sessionId) as SessionRow) };
    });
    if ('error' in result) throw result.error;
    return result.value;
  }

  private preparePollCandidates(params: {
    row: SessionRow;
    bindings: BindingRow[];
    bindingByRef: Map<string, BindingRow>;
    allowedSet: Set<string>;
    request: WorkerPollV2;
    scope: TenantContext;
    nowMs: number;
    nowIso: string;
  }): PreparedCandidate[] {
    const { row, bindings, bindingByRef, allowedSet, request, scope, nowMs, nowIso } = params;
    const leaseRows = this.db
      .prepare(
        `SELECT worker_id, session_id, capability_key, capability_version FROM tasks
         WHERE tenant_id = ? AND app_id = ? AND state = 'LEASED'
           AND (deadline_at IS NULL OR deadline_at > ?)`,
      )
      .all(scope.tenantId, scope.appId, nowIso) as unknown as Array<{
      worker_id: string | null;
      session_id: string | null;
      capability_key: string | null;
      capability_version: number | null;
    }>;
    const instanceLeases: EligibilityLease[] = [];
    for (const lease of leaseRows) {
      if (
        lease.worker_id !== row.instance_id ||
        !lease.capability_key ||
        lease.capability_version === null
      ) {
        continue;
      }
      instanceLeases.push({
        instanceId: row.instance_id,
        ref: `${lease.capability_key}@${lease.capability_version}`,
      });
    }

    const candidates = this.db
      .prepare(
        `SELECT t.id, t.process_id, t.tenant_id, t.app_id, t.step_id, t.task_type,
                t.capability_key, t.capability_version, t.operation_id, t.attempt,
                t.state, t.input_json, t.timeout_ms, t.available_at, t.deadline_at,
                t.storage_scope, t.created_at, p.resolved_json AS resolved_json,
                p.trace_id AS trace_id, p.workflow_id AS workflow_id,
                p.workflow_version AS workflow_version
         FROM tasks t
         JOIN processes p ON p.id = t.process_id
         WHERE t.tenant_id = ? AND t.app_id = ? AND t.state = 'QUEUED'
           AND t.available_at <= ?
           AND (t.queue_deadline_at IS NULL OR t.queue_deadline_at > ?)
           AND t.capability_key IS NOT NULL AND t.capability_version IS NOT NULL
         ORDER BY t.available_at ASC, t.created_at ASC, t.id ASC`,
      )
      .all(scope.tenantId, scope.appId, nowIso, nowIso) as unknown as SessionTaskRow[];

    const prepared: PreparedCandidate[] = [];
    for (const candidate of candidates) {
      const ref = `${candidate.capability_key}@${candidate.capability_version}`;
      if (!allowedSet.has(ref)) continue;
      if (
        candidate.storage_scope !== null &&
        candidate.storage_scope !== undefined &&
        candidate.storage_scope !== row.storage_scope
      ) {
        continue;
      }
      const binding = bindingByRef.get(ref);
      if (!binding || binding.readiness !== 'READY') continue;
      if (!this.capabilities.has(ref)) continue;
      const contract = this.capabilities.getByRef(ref);
      const expected = contractDigestFor(contract, binding.digest_format);
      if (!expected || expected !== binding.contract_digest) continue;
      const resolved = candidate.resolved_json
        ? (JSON.parse(candidate.resolved_json) as {
            capabilities?: Array<{ stepId: string; ref: string; contractDigest: string }>;
          })
        : null;
      const pin = resolved?.capabilities?.find(
        (candidatePin) => candidatePin.stepId === candidate.step_id,
      );
      if (!pin || pin.ref !== ref || pin.contractDigest !== fullContractDigest(contract)) {
        continue;
      }
      const paused = this.policies?.isPaused(
        scope,
        ref,
        contract.owner,
        row.instance_id,
      ) ?? { paused: false, reasons: [] };
      const draining = this.policies?.isDraining(scope, row.instance_id) ?? false;
      const snapshot: EligibilitySession = {
        sessionId: row.session_id,
        instanceId: row.instance_id,
        generation: row.generation,
        status: row.status,
        registeredAt: row.registered_at,
        lastSeenAt: row.last_seen_at,
        freeSlots: row.free_slots,
        maxConcurrency: row.max_concurrency,
        draining,
        bindings: bindings.map((item) => ({
          ref: item.ref,
          key: item.capability_key,
          version: Number(item.capability_version),
          digestFormat: item.digest_format,
          contractDigest: item.contract_digest,
          readiness: item.readiness,
          reason: item.reason,
          localConcurrency: item.local_concurrency ?? row.max_concurrency,
        })),
      };
      const eligibility = evaluateCapabilityEligibility({
        ref,
        expectedDigests: { [binding.digest_format]: expected },
        policy: {
          paused: paused.paused,
          reason: paused.reasons[0]?.code ?? null,
        },
        sessions: [snapshot],
        leases: instanceLeases,
        nowMs,
        requestFreeSlots: request.freeSlots,
      });
      if (!eligibility.dispatchable) continue;
      prepared.push({ row: candidate, ref, binding });
    }
    return prepared;
  }

  poll(worker: AuthenticatedWorker, sessionId: string, input: unknown): PollResponse {
    if (isRecord(input) && Object.hasOwn(input, 'refs') && Array.isArray(input.refs) && input.refs.length === 0) {
      throw badRequest('INVALID_BINDINGS', 'refs must not be an empty array');
    }
    const failures = this.contracts.validate('worker-poll.v2', input);
    if (failures.length > 0) {
      throw badRequest('INVALID_POLL', 'Invalid worker poll request', failures);
    }
    const request = input as WorkerPollV2;
    if (request.refs !== undefined) {
      const seen = new Set<string>();
      for (const ref of request.refs) {
        if (seen.has(ref)) {
          throw badRequest('INVALID_BINDINGS', `Duplicate poll filter reference: ${ref}`);
        }
        seen.add(ref);
      }
    }
    const now = this.now();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const scope = worker.context;
    // Sweep expired leases outside the lease transaction so a v2-only worker
    // recovers crashed attempts without requiring a management read request.
    // Only an authenticated ONLINE session triggers recovery; rejected polls
    // remain side-effect free.
    const preflight = this.sessionRow(sessionId);
    const preflightOnline =
      preflight !== undefined &&
      preflight.environment === this.environment &&
      preflight.tenant_id === scope.tenantId &&
      preflight.app_id === scope.appId &&
      preflight.principal_id === worker.principal.principalId &&
      preflight.status === 'ACTIVE' &&
      this.runtimeOf(preflight, nowMs).state === 'ONLINE';
    if (preflightOnline && request.refs !== undefined) {
      const bindings = this.bindingsForSession(sessionId);
      const registered = new Set(bindings.map((binding) => binding.ref));
      const invalid = request.refs.filter((ref) => !registered.has(ref));
      if (invalid.length > 0) {
        this.audit(scope, worker.principal.principalId, 'session.poll_rejected', {
          targetType: 'worker-session',
          targetId: sessionId,
          reason: 'BINDING_NOT_AUTHORIZED',
        });
        throw badRequest(
          'INVALID_BINDINGS',
          `Poll filter references bindings not registered on this session: ${invalid.join(', ')}`,
        );
      }
    }
    if (preflightOnline) {
      this.sweepRuntime.sweepTimeouts({
        tenantId: scope.tenantId,
        appId: scope.appId,
      });
    }

    const requestDigest = sha256Hex(
      stableJson({
        sessionId,
        requestId: request.requestId,
        freeSlots: request.freeSlots,
        refs: request.refs === undefined ? null : [...request.refs].sort(),
        waitMs: request.waitMs === undefined ? null : request.waitMs,
      }),
    );

    // Read-only fast path: an idle poll must not open a write transaction or
    // persist a request receipt.
    const fastSessionReady =
      preflight !== undefined &&
      preflight.environment === this.environment &&
      preflight.tenant_id === scope.tenantId &&
      preflight.app_id === scope.appId &&
      preflight.principal_id === worker.principal.principalId &&
      preflight.status === 'ACTIVE' &&
      this.runtimeOf(preflight, nowMs).state === 'ONLINE';
    if (fastSessionReady && preflight) {
      const bindings = this.bindingsForSession(sessionId);
      const bindingByRef = new Map(bindings.map((binding) => [binding.ref, binding]));
      const allowedSet = new Set(
        request.refs === undefined ? bindings.map((binding) => binding.ref) : request.refs,
      );
      const receipt = this.db
        .prepare(
          `SELECT request_digest, response_json, expires_at FROM request_receipts
           WHERE environment = ? AND tenant_id = ? AND app_id = ? AND principal_id = ?
             AND action = 'session.poll' AND request_id = ?`,
        )
        .get(
          this.environment,
          scope.tenantId,
          scope.appId,
          worker.principal.principalId,
          request.requestId,
        ) as { request_digest: string; response_json: string; expires_at: string } | undefined;
      if (!receipt) {
        const candidates = this.preparePollCandidates({
          row: preflight,
          bindings,
          bindingByRef,
          allowedSet,
          request,
          scope,
          nowMs,
          nowIso,
        });
        if (candidates.length === 0) {
          return { task: null, nextPollAfterMs: 0 };
        }
      } else if (receipt.request_digest === requestDigest && receipt.expires_at > nowIso) {
        const stored = JSON.parse(receipt.response_json) as PollResponse;
        if (!stored.task) return stored;
        const task = this.db
          .prepare(
            `SELECT id, state, session_id, lease_token_hash, deadline_at FROM tasks
             WHERE id = ? AND tenant_id = ? AND app_id = ?`,
          )
          .get(stored.task.id, scope.tenantId, scope.appId) as
          | {
              id: string;
              state: string;
              session_id: string | null;
              lease_token_hash: string | null;
              deadline_at: string | null;
            }
          | undefined;
        if (
          task &&
          task.state === 'LEASED' &&
          task.session_id === sessionId &&
          task.lease_token_hash === sha256Hex(stored.task.leaseToken) &&
          task.deadline_at &&
          task.deadline_at > nowIso
        ) {
          return stored;
        }
      }
    }

    const result = runInTransaction<{ value: PollResponse } | { error: HttpError }>(this.db, () => {
      const access = this.resolveSessionAccess(worker, sessionId, this.sessionRow(sessionId));
      if ('error' in access) return access;
      const row = access.row;
      if (row.status !== 'ACTIVE') {
        return { error: this.staleSessionError(row) };
      }
      const runtime = this.runtimeOf(row, nowMs);
      if (runtime.state === 'EXPIRED') {
        this.expireRow(row, nowIso, nowMs);
        return {
          error: conflict('SESSION_EXPIRED', 'Worker session expired; register again'),
        };
      }
      if (runtime.state === 'STARTING') {
        return {
          error: conflict('SESSION_NOT_STARTED', 'Worker session has not reported a heartbeat yet'),
        };
      }
      if (runtime.state === 'STALE') {
        this.audit(scope, worker.principal.principalId, 'session.poll_rejected', {
          targetType: 'worker-session',
          targetId: sessionId,
          reason: 'HEARTBEAT_STALE',
        });
        return {
          error: conflict('HEARTBEAT_STALE', 'Worker session heartbeat is stale; send a heartbeat first'),
        };
      }

      const bindings = this.bindingsForSession(sessionId);
      const bindingByRef = new Map(bindings.map((binding) => [binding.ref, binding]));
      let allowedRefs: string[];
      if (request.refs === undefined) {
        allowedRefs = bindings.map((binding) => binding.ref).sort();
      } else {
        const invalid: string[] = [];
        for (const ref of request.refs) {
          if (!bindingByRef.has(ref)) invalid.push(ref);
        }
        if (invalid.length > 0) {
          this.audit(scope, worker.principal.principalId, 'session.poll_rejected', {
            targetType: 'worker-session',
            targetId: sessionId,
            reason: 'BINDING_NOT_AUTHORIZED',
          });
          return {
            error: badRequest(
              'INVALID_BINDINGS',
              `Poll filter references bindings not registered on this session: ${invalid.join(', ')}`,
            ),
          };
        }
        allowedRefs = [...request.refs].sort();
      }
      const allowedSet = new Set(allowedRefs);
      const receipt = this.db
        .prepare(
          `SELECT request_digest, response_json, expires_at FROM request_receipts
           WHERE environment = ? AND tenant_id = ? AND app_id = ? AND principal_id = ?
             AND action = 'session.poll' AND request_id = ?`,
        )
        .get(
          this.environment,
          scope.tenantId,
          scope.appId,
          worker.principal.principalId,
          request.requestId,
        ) as { request_digest: string; response_json: string; expires_at: string } | undefined;
      if (receipt) {
        if (receipt.request_digest !== requestDigest) {
          this.audit(scope, worker.principal.principalId, 'session.poll_rejected', {
            targetType: 'worker-session',
            targetId: sessionId,
            reason: 'REQUEST_CONFLICT',
          });
          return {
            error: conflict(
              'REQUEST_CONFLICT',
              'Poll request id was already used with different parameters',
            ),
          };
        }
        if (receipt.expires_at <= nowIso) {
          return { error: conflict('REQUEST_EXPIRED', 'Poll request replay window expired') };
        }
        const stored = JSON.parse(receipt.response_json) as PollResponse;
        if (stored.task) {
          const task = this.db
            .prepare(
              `SELECT id, state, session_id, lease_token_hash, deadline_at FROM tasks
               WHERE id = ? AND tenant_id = ? AND app_id = ?`,
            )
            .get(stored.task.id, scope.tenantId, scope.appId) as
            | {
                id: string;
                state: string;
                session_id: string | null;
                lease_token_hash: string | null;
                deadline_at: string | null;
              }
            | undefined;
          if (
            !task ||
            task.state !== 'LEASED' ||
            task.session_id !== sessionId ||
            task.lease_token_hash !== sha256Hex(stored.task.leaseToken) ||
            !task.deadline_at ||
            task.deadline_at <= nowIso
          ) {
            return {
              error: conflict(
                'LEASE_EXPIRED',
                'Original lease from this poll request is no longer active; use a new requestId',
              ),
            };
          }
        }
        return { value: stored };
      }

      const prepared = this.preparePollCandidates({
        row,
        bindings,
        bindingByRef,
        allowedSet,
        request,
        scope,
        nowMs,
        nowIso,
      });

      let response: PollResponse = { task: null, nextPollAfterMs: 0 };
      for (const candidate of prepared) {
        const leaseToken = randomBytes(24).toString('base64url');
        const deadlineAt = new Date(nowMs + candidate.row.timeout_ms).toISOString();
        const updated = this.db
          .prepare(
            `UPDATE tasks
             SET state = 'LEASED', worker_id = ?, session_id = ?, lease_token_hash = ?,
                 deadline_at = ?, storage_scope = ?, updated_at = ?
             WHERE id = ? AND state = 'QUEUED' AND available_at <= ?`,
          )
          .run(
            row.instance_id,
            sessionId,
            sha256Hex(leaseToken),
            deadlineAt,
            row.storage_scope,
            nowIso,
            candidate.row.id,
            nowIso,
          );
        if (Number(updated.changes) !== 1) continue;
        this.db
          .prepare(
            `INSERT INTO events
              (event_id, schema_version, process_id, tenant_id, app_id, type, payload_json, occurred_at, created_at)
             VALUES (?, 1, ?, ?, ?, 'task.leased', ?, ?, ?)`,
          )
          .run(
            randomUUID(),
            candidate.row.process_id,
            scope.tenantId,
            scope.appId,
            stableJson({
              taskId: candidate.row.id,
              stepId: candidate.row.step_id,
              taskType: candidate.row.task_type,
              capabilityKey: candidate.row.capability_key,
              capabilityVersion: candidate.row.capability_version,
              attempt: candidate.row.attempt,
              operationId: candidate.row.operation_id,
              workerId: row.instance_id,
              sessionId,
            }),
            nowIso,
            nowIso,
          );
        response = {
          task: {
            id: candidate.row.id,
            processId: candidate.row.process_id,
            tenantId: candidate.row.tenant_id,
            appId: candidate.row.app_id,
            stepId: candidate.row.step_id,
            taskType: candidate.row.task_type,
            capabilityKey: String(candidate.row.capability_key),
            capabilityVersion: Number(candidate.row.capability_version),
            operationId: candidate.row.operation_id,
            attempt: candidate.row.attempt,
            input: JSON.parse(candidate.row.input_json) as Record<string, unknown>,
            deadlineAt,
            traceId: candidate.row.trace_id,
            workflowId: candidate.row.workflow_id,
            workflowVersion: candidate.row.workflow_version,
            sessionId,
            leaseToken,
          },
          nextPollAfterMs: 0,
        };
        break;
      }
      if (response.task !== null) {
        this.db
          .prepare(
            `INSERT INTO request_receipts
              (environment, tenant_id, app_id, principal_id, action, request_id,
               request_digest, response_json, expires_at, created_at)
             VALUES (?, ?, ?, ?, 'session.poll', ?, ?, ?, ?, ?)`,
          )
          .run(
            this.environment,
            scope.tenantId,
            scope.appId,
            worker.principal.principalId,
            request.requestId,
            requestDigest,
            stableJson(response),
            new Date(nowMs + this.receiptTtlMs).toISOString(),
            nowIso,
          );
      }
      return { value: response };
    });
    if ('error' in result) throw result.error;
    return result.value;
  }

  async pollWait(
    worker: AuthenticatedWorker,
    sessionId: string,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<PollResponse> {
    const first = this.poll(worker, sessionId, input);
    if (first.task !== null) return first;
    const rawWaitMs =
      isRecord(input) && typeof input.waitMs === 'number' ? input.waitMs : 0;
    const waitMs = Math.min(Math.max(Math.floor(rawWaitMs), 0), 30_000);
    if (waitMs <= 0 || !this.notifier) return first;
    const outcome = await this.notifier.waitForWork(
      worker.context.tenantId,
      worker.context.appId,
      waitMs,
      signal,
    );
    if (outcome !== 'notified') return { task: null, nextPollAfterMs: 0 };
    return this.poll(worker, sessionId, input);
  }

  cleanupExpired(options: { limit?: number } = {}): {
    requestReceipts: number;
    changePreviews: number;
  } {
    const rawLimit = options.limit ?? 200;
    const limit =
      typeof rawLimit === 'number' && Number.isSafeInteger(rawLimit) && rawLimit > 0
        ? Math.min(rawLimit, 1000)
        : 200;
    const nowIso = this.timestamp();
    const hasReceipts = this.db
      .prepare('SELECT 1 AS found FROM request_receipts WHERE expires_at <= ? LIMIT 1')
      .get(nowIso);
    const hasPreviews = this.db
      .prepare('SELECT 1 AS found FROM change_previews WHERE expires_at <= ? LIMIT 1')
      .get(nowIso);
    let requestReceipts = 0;
    let changePreviews = 0;
    if (!hasReceipts && !hasPreviews) {
      return { requestReceipts, changePreviews };
    }
    runInTransaction(this.db, () => {
      if (hasReceipts) {
        const deleted = this.db
          .prepare(
            `DELETE FROM request_receipts
             WHERE rowid IN (
               SELECT rowid FROM request_receipts
               WHERE expires_at <= ?
               ORDER BY expires_at ASC, rowid ASC
               LIMIT ?
             )`,
          )
          .run(nowIso, limit);
        requestReceipts = Number(deleted.changes);
      }
      if (hasPreviews) {
        const deleted = this.db
          .prepare(
            `DELETE FROM change_previews
             WHERE preview_id IN (
               SELECT preview_id FROM change_previews
               WHERE expires_at <= ?
               ORDER BY expires_at ASC, preview_id ASC
               LIMIT ?
             )`,
          )
          .run(nowIso, limit);
        changePreviews = Number(deleted.changes);
      }
    });
    return { requestReceipts, changePreviews };
  }

  assertReportAccess(worker: AuthenticatedWorker, taskId: string, sessionId: unknown): string {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw badRequest('INVALID_REPORT', 'sessionId is required');
    }
    const access = this.resolveSessionAccess(worker, sessionId, this.sessionRow(sessionId));
    if ('error' in access) throw access.error;
    const task = this.db
      .prepare('SELECT id, tenant_id, app_id, session_id FROM tasks WHERE id = ?')
      .get(taskId) as
      | { id: string; tenant_id: string; app_id: string; session_id: string | null }
      | undefined;
    if (
      !task ||
      task.tenant_id !== worker.context.tenantId ||
      task.app_id !== worker.context.appId
    ) {
      this.audit(worker.context, worker.principal.principalId, 'report.rejected', {
        targetType: 'task',
        targetId: taskId,
        reason: 'not_found_in_scope',
      });
      throw notFound('task');
    }
    if (task.session_id !== sessionId) {
      this.audit(worker.context, worker.principal.principalId, 'report.rejected', {
        targetType: 'task',
        targetId: taskId,
        reason: 'SESSION_MISMATCH',
      });
      throw conflict(
        'SESSION_MISMATCH',
        'Task lease was not issued to the reporting worker session',
      );
    }
    return sessionId;
  }

  listInstances(context: TenantContext, serviceId?: string): InstancesResponseV2 {
    const now = this.now();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const sessions = this.db
      .prepare(
        `SELECT * FROM worker_sessions
         WHERE environment = ? AND tenant_id = ? AND app_id = ?
         ORDER BY instance_id ASC, generation DESC`,
      )
      .all(this.environment, context.tenantId, context.appId) as unknown as SessionRow[];
    const byInstance = new Map<string, SessionRow>();
    for (const session of sessions) {
      if (!byInstance.has(session.instance_id)) byInstance.set(session.instance_id, session);
    }
    const leaseRows = this.db
      .prepare(
        `SELECT worker_id, capability_key, capability_version FROM tasks
         WHERE tenant_id = ? AND app_id = ? AND state = 'LEASED'
           AND (deadline_at IS NULL OR deadline_at > ?)`,
      )
      .all(context.tenantId, context.appId, nowIso) as unknown as LeaseRow[];
    const leasesByInstance = new Map<string, EligibilityLease[]>();
    for (const lease of leaseRows) {
      if (!lease.worker_id || !lease.capability_key || lease.capability_version === null) continue;
      const list = leasesByInstance.get(lease.worker_id) ?? [];
      list.push({
        instanceId: lease.worker_id,
        ref: `${lease.capability_key}@${lease.capability_version}`,
      });
      leasesByInstance.set(lease.worker_id, list);
    }

    const items: InstanceViewV2[] = [];
    for (const row of byInstance.values()) {
      const bindings = this.bindingsForSession(row.session_id);
      const runtime = this.runtimeOf(row, nowMs);
      const instanceLeases = leasesByInstance.get(row.instance_id) ?? [];
      const activeLeases = instanceLeases.length;
      const remainingSlots = Math.max(0, row.max_concurrency - activeLeases);
      const draining = this.policies?.isDraining(context, row.instance_id) ?? false;
      const sessionSnapshot: EligibilitySession = {
        sessionId: row.session_id,
        instanceId: row.instance_id,
        generation: row.generation,
        status: row.status,
        registeredAt: row.registered_at,
        lastSeenAt: row.last_seen_at,
        freeSlots: row.free_slots,
        maxConcurrency: row.max_concurrency,
        draining,
        bindings: bindings.map((binding) => ({
          ref: binding.ref,
          key: binding.capability_key,
          version: Number(binding.capability_version),
          digestFormat: binding.digest_format,
          contractDigest: binding.contract_digest,
          readiness: binding.readiness,
          reason: binding.reason,
          localConcurrency: binding.local_concurrency ?? row.max_concurrency,
        })),
      };
      const serviceIds = new Set<string>();
      const viewBindings = bindings.map((binding) => {
        const contract = this.capabilities.has(binding.ref)
          ? this.capabilities.getByRef(binding.ref)
          : null;
        if (contract) serviceIds.add(contract.owner);
        const expected = contract
          ? contractDigestFor(contract, binding.digest_format) ?? undefined
          : undefined;
        const paused = this.policies?.isPaused(
          context,
          binding.ref,
          contract?.owner ?? '',
          row.instance_id,
        ) ?? { paused: false, reasons: [] };
        const eligibility = evaluateCapabilityEligibility({
          ref: binding.ref,
          expectedDigests:
            expected === undefined ? undefined : { [binding.digest_format]: expected },
          policy: {
            paused: paused.paused,
            reason: paused.reasons[0]?.code ?? null,
          },
          sessions: [sessionSnapshot],
          leases: instanceLeases,
          nowMs,
        });
        const evaluated = eligibility.sessions[0];
        return {
          ref: binding.ref,
          key: binding.capability_key,
          version: Number(binding.capability_version),
          serviceId: contract?.owner ?? null,
          readiness: binding.readiness,
          reason: binding.reason,
          localConcurrency: binding.local_concurrency ?? row.max_concurrency,
          eligible: evaluated?.eligible ?? false,
          blockedReasons: evaluated?.reasons ?? [],
          remainingSlots: evaluated?.remainingSlots ?? 0,
        };
      });
      if (serviceId && !serviceIds.has(serviceId)) continue;
      items.push({
        instanceId: row.instance_id,
        sessionId: row.session_id,
        bootId: row.boot_id,
        releaseId: row.release_id,
        generation: row.generation,
        state: runtime.state,
        online: runtime.online,
        heartbeatAgeMs: runtime.ageMs,
        lastSeenAt: row.last_seen_at,
        registeredAt: row.registered_at,
        closedAt: row.closed_at,
        maxConcurrency: row.max_concurrency,
        freeSlots: row.free_slots,
        activeLeases,
        remainingSlots,
        serviceIds: Array.from(serviceIds).sort(),
        bindings: viewBindings,
      });
    }

    const countState = (states: SessionRuntimeState[]) =>
      items.filter((item) => states.includes(item.state)).length;
    return {
      observedAt: nowIso,
      items,
      summary: {
        total: items.length,
        online: countState(['ONLINE']),
        stale: countState(['STALE']),
        expired: countState(['EXPIRED']),
        closed: countState(['CLOSED', 'REPLACED']),
        busy: items.filter((item) => item.online && item.remainingSlots === 0).length,
      },
    };
  }

  eligibilitySessions(context: TenantContext): EligibilitySession[] {
    const sessions = this.db
      .prepare(
        `SELECT * FROM worker_sessions
         WHERE environment = ? AND tenant_id = ? AND app_id = ?`,
      )
      .all(this.environment, context.tenantId, context.appId) as unknown as SessionRow[];
    return sessions
      .filter((row) => row.status === 'ACTIVE')
      .map((row) => ({
        sessionId: row.session_id,
        instanceId: row.instance_id,
        generation: row.generation,
        status: row.status,
        registeredAt: row.registered_at,
        lastSeenAt: row.last_seen_at,
        freeSlots: row.free_slots,
        maxConcurrency: row.max_concurrency,
        bindings: this.bindingsForSession(row.session_id).map((binding) => ({
          ref: binding.ref,
          key: binding.capability_key,
          version: Number(binding.capability_version),
          digestFormat: binding.digest_format,
          contractDigest: binding.contract_digest,
          readiness: binding.readiness,
          reason: binding.reason,
          localConcurrency: binding.local_concurrency ?? row.max_concurrency,
        })),
      }));
  }


  onlineWorkers(context: TenantContext): Array<{
    workerId: string;
    lastSeenAt: string;
    refs: string[];
  }> {
    const nowMs = this.now().getTime();
    const rows = this.db
      .prepare(
        `SELECT * FROM worker_sessions
         WHERE environment = ? AND tenant_id = ? AND app_id = ? AND status = 'ACTIVE'`,
      )
      .all(this.environment, context.tenantId, context.appId) as unknown as SessionRow[];
    const workers: Array<{
      workerId: string;
      lastSeenAt: string;
      refs: string[];
    }> = [];
    for (const row of rows) {
      if (this.runtimeOf(row, nowMs).state !== 'ONLINE') continue;
      const refs = this.bindingsForSession(row.session_id)
        .filter((binding) => binding.readiness === 'READY')
        .map((binding) => binding.ref)
        .sort();
      workers.push({
        workerId: row.instance_id,
        lastSeenAt: row.last_seen_at ?? row.registered_at,
        refs,
      });
    }
    return workers;
  }

  onlineRefs(context: TenantContext): string[] {
    const refs = new Set<string>();
    for (const worker of this.onlineWorkers(context)) {
      for (const ref of worker.refs) refs.add(ref);
    }
    return Array.from(refs).sort();
  }

  observedAt(): string {
    return this.now().toISOString();
  }

  environmentName(): string {
    return this.environment;
  }

  diagnoseCapability(ref: string, context: TenantContext) {
    const now = this.now();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    if (!this.capabilities.has(ref)) {
      return {
        ref,
        observedAt: nowIso,
        dispatchable: false,
        reason: 'CAPABILITY_NOT_FOUND',
        candidates: 0,
        ready: 0,
        availableSlots: 0,
        excluded: [] as Array<{ reason: string; count: number }>,
      };
    }
    const contract = this.capabilities.getByRef(ref);
    const expectedDigests: Record<string, string> = {};
    for (const format of ['execution-v2', 'full-v1']) {
      const digest = contractDigestFor(contract, format);
      if (digest) expectedDigests[format] = digest;
    }
    const baseSessions = this.eligibilitySessions(context);
    const sessions = baseSessions.map((session) => {
      const paused = this.policies?.isPaused(
        context,
        ref,
        contract.owner,
        session.instanceId,
      ) ?? { paused: false, reasons: [] };
      return {
        ...session,
        draining: this.policies?.isDraining(context, session.instanceId) ?? false,
        policy:
          paused.paused
            ? { paused: true, reason: paused.reasons[0]?.code ?? 'CAPABILITY_PAUSED' }
            : undefined,
      };
    });
    const leaseRows = this.db
      .prepare(
        `SELECT worker_id, capability_key, capability_version FROM tasks
         WHERE tenant_id = ? AND app_id = ? AND state = 'LEASED'
           AND (deadline_at IS NULL OR deadline_at > ?)`,
      )
      .all(context.tenantId, context.appId, nowIso) as unknown as LeaseRow[];
    const leases: EligibilityLease[] = [];
    for (const lease of leaseRows) {
      if (!lease.worker_id || !lease.capability_key || lease.capability_version === null) continue;
      leases.push({
        instanceId: lease.worker_id,
        ref: `${lease.capability_key}@${lease.capability_version}`,
      });
    }
    const result = evaluateCapabilityEligibility({
      ref,
      expectedDigests,
      sessions,
      leases,
      nowMs,
    });
    return {
      ref,
      observedAt: nowIso,
      dispatchable: result.dispatchable,
      reason: result.reason,
      candidates: sessions.length,
      ready: result.readyInstances,
      availableSlots: result.availableSlots,
      excluded: result.excluded,
    };
  }
}
