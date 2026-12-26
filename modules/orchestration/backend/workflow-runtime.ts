import { createHash, randomUUID } from 'node:crypto';
import type { TenantContext } from '../../../foundation/runtime/core/context.js';
import { assertTenantContext } from '../../../foundation/runtime/core/context.js';
import {
  badRequest,
  conflict,
  contractError,
  HttpError,
  notFound,
} from '../../../foundation/runtime/core/errors.js';
import {
  parseJson,
  readPath,
  stableJson,
} from '../../../foundation/runtime/core/stable-json.js';
import type { ContractRegistry, ValidationFailure } from '../../../foundation/runtime/contracts/schema-registry.js';
import {
  contractDigestFor,
  fullContractDigest,
  sha256Hex,
  stableDigest,
} from '../../../foundation/runtime/contracts/digest.js';
import type { DatabaseConnection } from '../../../foundation/runtime/server/database.js';
import { runInTransaction } from '../../../foundation/runtime/server/database.js';
import { assertDatabaseEnvironment } from '../database/schema.js';
import type { TaskReportV2 } from '../../../.ains/generated/modules/orchestration/contracts/task-report/v2.js';
import {
  evaluateCapabilityEligibility,
  type EligibilityBinding,
  type EligibilityLease,
  type EligibilitySession,
} from './eligibility.js';
import type { RuntimePolicies } from './policies.js';
import {
  isCapabilityDefinition,
  isCapabilityStep,
  type CapabilityDefinition,
  type CapabilityWorkflowStep,
  type EventRecord,
  type ExecutionMetadata,
  type JsonSchema,
  type PolledTask,
  type ProcessRecord,
  type ProcessState,
  type ResolvedCapabilityPin,
  type ResolvedWorkflowManifest,
  type TaskError,
  type TaskRecord,
  type TaskReport,
  type TaskState,
  type UsageMetadata,
  type WorkflowContext,
  type WorkflowDefinition,
  type WorkflowStep,
} from './types.js';
import type { WorkflowRegistry } from './workflow-registry.js';
import type { TaskQueueNotifier } from './notifier.js';
import { legacyMatch, validateLegacyTaskTypes } from './task-selectors.js';
import type { TaskSelector } from '../../governance/backend/public.js';

export interface HeartbeatStoreLike {
  touch(context: TenantContext, workerId: string, taskTypes: string[], at: string): void;
}

export interface CapabilityRegistryLike {
  getByRef(ref: string): CapabilityDefinition;
  has(ref: string): boolean;
  validateSchema(schema: JsonSchema, data: unknown): ValidationFailure[];
}

interface ProcessRow {
  id: string;
  tenant_id: string;
  app_id: string;
  workflow_id: string;
  workflow_version: number;
  definition_json: string;
  resolved_json: string | null;
  business_key: string;
  state: ProcessState;
  current_step: string | null;
  input_json: string;
  output_json: string | null;
  error_json: string | null;
  trace_id: string;
  created_at: string;
  updated_at: string;
}

interface TaskRow {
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
  state: TaskState;
  input_json: string;
  output_json: string | null;
  error_json: string | null;
  execution_json: string | null;
  usage_json: string | null;
  reserved_tokens: number;
  worker_id: string | null;
  session_id?: string | null;
  lease_token_hash?: string | null;
  report_digest?: string | null;
  available_at: string;
  deadline_at: string | null;
  queue_deadline_at?: string | null;
  storage_scope?: string | null;
  cancel_requested_at?: string | null;
  last_diagnosis_json?: string | null;
  timeout_ms: number;
  created_at: string;
  updated_at: string;
  trace_id: string;
  workflow_id: string;
  workflow_version: number;
}

interface EventRow {
  id: number;
  event_id: string;
  schema_version: number;
  process_id: string;
  tenant_id: string;
  app_id: string;
  type: string;
  payload_json: string;
  occurred_at: string;
  created_at: string;
}

interface ReconciliationItemRow {
  id: number;
  item_id: string;
  environment: string;
  tenant_id: string;
  app_id: string;
  process_id: string;
  task_id: string;
  attempt: number;
  operation_id: string | null;
  capability_key: string | null;
  capability_version: number | null;
  kind: string;
  reason: string;
  evidence_json: string | null;
  status: string;
  resolution_json: string | null;
  resolved_at: string | null;
  resolved_by: string | null;
  created_at: string;
  updated_at: string;
}

export type ReconciliationResolution =
  | 'CONFIRMED_SUCCEEDED'
  | 'CONFIRMED_FAILED'
  | 'RETRY';

export interface ReconcileItemInput {
  resolution: ReconciliationResolution;
  output?: Record<string, unknown>;
  error?: TaskError;
  reason?: string;
  idempotencyKey?: string;
}

export interface ReconciliationItemView {
  itemId: string;
  processId: string;
  taskId: string;
  attempt: number;
  operationId: string | null;
  capabilityKey: string | null;
  capabilityVersion: number | null;
  kind: string;
  reason: string;
  evidence: unknown | null;
  status: string;
  resolution: string | null;
  resolutionDetails: Record<string, unknown> | null;
  resolvedAt: string | null;
  resolvedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ReconcileItemResult {
  item: ReconciliationItemView;
  process: ProcessRecord;
  idempotent: boolean;
}

export interface StartResult {
  process: ProcessRecord;
  idempotent: boolean;
}

export interface RuntimeOptions {
  db: DatabaseConnection;
  registry: WorkflowRegistry;
  contracts: ContractRegistry;
  capabilities: CapabilityRegistryLike;
  heartbeatStore?: HeartbeatStoreLike;
  modelTokenBudgets?: Record<string, number>;
  defaultModelTokenBudget?: number;
  queueWaitMs?: number;
  environment?: string;
  policies?: RuntimePolicies;
  notifier?: TaskQueueNotifier;
  onTaskEnqueued?: (tenantId: string, appId: string) => void;
  now?: () => Date;
}

export interface ReportResult {
  task: TaskRecord;
  process: ProcessRecord;
  duplicate: boolean;
}

export interface ResourceUsageView {
  resource: 'modelTokens';
  used: number;
  reserved: number;
  budget: number;
}

type EnqueueResult =
  | { ok: true; taskId: string }
  | { ok: false; error: TaskError };

function digest(value: unknown): string {
  return createHash('sha256').update(stableJson(value)).digest('hex');
}

const DEFAULT_SWEEP_BATCH_SIZE = 100;

function normalizeSweepBatchSize(value: unknown): number {
  if (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= 1000
  ) {
    return value;
  }
  return DEFAULT_SWEEP_BATCH_SIZE;
}

function mapProcess(row: ProcessRow): ProcessRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    appId: row.app_id,
    workflowId: row.workflow_id,
    workflowVersion: row.workflow_version,
    definition: JSON.parse(row.definition_json) as WorkflowDefinition,
    resolved: parseJson<ResolvedWorkflowManifest | null>(row.resolved_json, null),
    businessKey: row.business_key,
    state: row.state,
    currentStep: row.current_step,
    input: parseJson<Record<string, unknown>>(row.input_json, {}),
    output: parseJson<unknown | null>(row.output_json, null),
    error: parseJson<TaskError | null>(row.error_json, null),
    traceId: row.trace_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapTask(row: TaskRow): TaskRecord {
  return {
    id: row.id,
    processId: row.process_id,
    tenantId: row.tenant_id,
    appId: row.app_id,
    stepId: row.step_id,
    taskType: row.task_type,
    capabilityKey: row.capability_key,
    capabilityVersion: row.capability_version,
    operationId: row.operation_id,
    attempt: row.attempt,
    state: row.state,
    input: parseJson<Record<string, unknown>>(row.input_json, {}),
    output: parseJson<unknown | null>(row.output_json, null),
    error: parseJson<TaskError | null>(row.error_json, null),
    workerId: row.worker_id,
    execution: parseJson<ExecutionMetadata | null>(row.execution_json, null),
    usage: parseJson<UsageMetadata | null>(row.usage_json, null),
    reservedTokens: row.reserved_tokens,
    availableAt: row.available_at,
    deadlineAt: row.deadline_at,
    queueDeadlineAt: row.queue_deadline_at ?? null,
    timeoutMs: row.timeout_ms,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    traceId: row.trace_id,
    workflowId: row.workflow_id,
    workflowVersion: row.workflow_version,
  };
}

function mapEvent(row: EventRow): EventRecord {
  return {
    id: row.id,
    eventId: row.event_id,
    schemaVersion: row.schema_version,
    processId: row.process_id,
    tenantId: row.tenant_id,
    appId: row.app_id,
    type: row.type,
    payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
    occurredAt: row.occurred_at,
    createdAt: row.created_at,
  };
}

function mapReconciliationItem(row: ReconciliationItemRow): ReconciliationItemView {
  const details = parseJson<Record<string, unknown> | null>(row.resolution_json, null);
  return {
    itemId: row.item_id,
    processId: row.process_id,
    taskId: row.task_id,
    attempt: row.attempt,
    operationId: row.operation_id,
    capabilityKey: row.capability_key,
    capabilityVersion: row.capability_version,
    kind: row.kind,
    reason: row.reason,
    evidence: parseJson<unknown | null>(row.evidence_json, null),
    status: row.status,
    resolution:
      details && typeof details.resolution === 'string' ? details.resolution : null,
    resolutionDetails: details,
    resolvedAt: row.resolved_at,
    resolvedBy: row.resolved_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function capabilityPinFor(
  process: ProcessRow,
  stepId: string,
): ResolvedCapabilityPin | undefined {
  const resolved = parseJson<ResolvedWorkflowManifest | null>(process.resolved_json, null);
  return resolved?.capabilities.find((pin) => pin.stepId === stepId);
}

export class WorkflowRuntime {
  private readonly db: DatabaseConnection;
  private readonly registry: WorkflowRegistry;
  private readonly contracts: ContractRegistry;
  private readonly capabilities: CapabilityRegistryLike;
  private readonly heartbeatStore: HeartbeatStoreLike | undefined;
  private readonly now: () => Date;
  private readonly modelTokenBudgets: Record<string, number>;
  private readonly defaultModelTokenBudget: number;
  private readonly queueWaitMs: number;
  private readonly environment: string;
  private readonly policies: RuntimePolicies | undefined;
  private readonly notifier: TaskQueueNotifier | undefined;
  private readonly onTaskEnqueued:
    | ((tenantId: string, appId: string) => void)
    | undefined;

  constructor(options: RuntimeOptions) {
    this.db = options.db;
    this.registry = options.registry;
    this.contracts = options.contracts;
    this.capabilities = options.capabilities;
    this.heartbeatStore = options.heartbeatStore;
    this.now = options.now ?? (() => new Date());
    this.modelTokenBudgets = options.modelTokenBudgets ?? {};
    const envBudget = Number(process.env.DEMO_MODEL_TOKEN_BUDGET ?? 2400);
    this.defaultModelTokenBudget =
      options.defaultModelTokenBudget ?? (Number.isFinite(envBudget) && envBudget > 0 ? envBudget : 2400);
    const envQueueWait = Number(process.env.AINS_QUEUE_WAIT_MS ?? 300_000);
    const queueWait = options.queueWaitMs ?? (Number.isFinite(envQueueWait) && envQueueWait > 0 ? envQueueWait : 300_000);
    this.queueWaitMs = Math.max(1, queueWait);
    this.environment = assertDatabaseEnvironment(
      this.db,
      options.environment ?? process.env.AINS_ENVIRONMENT ?? 'local',
      { now: this.now },
    );
    this.policies = options.policies;
    this.notifier = options.notifier;
    this.onTaskEnqueued = options.onTaskEnqueued;
  }

  private notifyTaskQueued(tenantId: string, appId: string, availableAt?: string): void {
    if (this.notifier) {
      const delayMs =
        availableAt === undefined ? 0 : Date.parse(availableAt) - this.now().getTime();
      if (Number.isFinite(delayMs) && delayMs > 0) {
        this.notifier.notifyAt(tenantId, appId, delayMs);
      } else {
        this.notifier.notify(tenantId, appId);
      }
    }
    this.onTaskEnqueued?.(tenantId, appId);
  }

  private timestamp(): string {
    return this.now().toISOString();
  }

  private addEvent(
    processId: string,
    ctx: WorkflowContext,
    type: string,
    payload: Record<string, unknown>,
    at: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO events
          (event_id, schema_version, process_id, tenant_id, app_id, type, payload_json, occurred_at, created_at)
         VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        processId,
        ctx.tenantId,
        ctx.appId,
        type,
        stableJson(payload),
        at,
        at,
      );
  }

  private getProcessRow(processId: string): ProcessRow | undefined {
    return this.db
      .prepare('SELECT * FROM processes WHERE id = ?')
      .get(processId) as ProcessRow | undefined;
  }

  private getTaskRow(taskId: string):
    | (TaskRow & { trace_id: string; workflow_id: string; workflow_version: number })
    | undefined {
    return this.db
      .prepare(
        `SELECT t.*, p.trace_id AS trace_id, p.workflow_id AS workflow_id,
                p.workflow_version AS workflow_version
         FROM tasks t JOIN processes p ON p.id = t.process_id
         WHERE t.id = ?`,
      )
      .get(taskId) as
      | (TaskRow & { trace_id: string; workflow_id: string; workflow_version: number })
      | undefined;
  }

  private assertOwned<T extends { tenant_id: string; app_id: string }>(
    row: T | undefined,
    ctx: WorkflowContext,
    what: string,
  ): T {
    if (!row || row.tenant_id !== ctx.tenantId || row.app_id !== ctx.appId) {
      throw notFound(what);
    }
    return row;
  }

  private stepFor(definition: WorkflowDefinition, stepId: string): WorkflowStep {
    const step = definition.steps.find((candidate) => candidate.id === stepId);
    if (!step) {
      throw new HttpError(
        500,
        'DEFINITION_DRIFT',
        `Step ${stepId} is missing from workflow ${definition.id}@${definition.version}`,
      );
    }
    return step;
  }

  private buildResolvedManifest(
    definition: WorkflowDefinition,
    at: string,
  ): ResolvedWorkflowManifest {
    const pins: ResolvedCapabilityPin[] = [];
    const seenContracts = new Map<string, string>();
    for (const step of definition.steps) {
      if (!isCapabilityStep(step)) continue;
      const contract: CapabilityDefinition = this.capabilities.getByRef(step.use);
      const ref = `${contract.key}@${contract.version}`;
      let contractDigest = seenContracts.get(ref);
      if (!contractDigest) {
        contractDigest = digest(contract);
        seenContracts.set(ref, contractDigest);
      }
      pins.push({
        stepId: step.id,
        ref,
        capabilityKey: contract.key,
        capabilityVersion: contract.version,
        contractDigest,
        contract,
      });
    }
    return {
      definitionDigest: digest(definition),
      resolvedAt: at,
      capabilities: pins,
    };
  }

  private resourceBudget(tenantId: string, appId: string): number {
    return this.modelTokenBudgets[`${tenantId}:${appId}`] ?? this.defaultModelTokenBudget;
  }

  private reserveTokens(
    tenantId: string,
    appId: string,
    amount: number,
  ): boolean {
    if (amount <= 0) return true;
    const current = this.db
      .prepare(
        `SELECT used, reserved FROM resource_usage
         WHERE tenant_id = ? AND app_id = ? AND resource = 'modelTokens'`,
      )
      .get(tenantId, appId) as { used: number; reserved: number } | undefined;
    const used = current?.used ?? 0;
    const reserved = current?.reserved ?? 0;
    if (used + reserved + amount > this.resourceBudget(tenantId, appId)) return false;
    this.db
      .prepare(
        `INSERT INTO resource_usage (tenant_id, app_id, resource, used, reserved)
         VALUES (?, ?, 'modelTokens', 0, ?)
         ON CONFLICT (tenant_id, app_id, resource)
         DO UPDATE SET reserved = resource_usage.reserved + excluded.reserved`,
      )
      .run(tenantId, appId, amount);
    return true;
  }

  private chargeReservation(task: TaskRow, usage: UsageMetadata | null): void {
    const reserved = task.reserved_tokens ?? 0;
    if (reserved <= 0) return;
    const actual = Math.max(0, usage?.modelTokens ?? 0);
    this.db
      .prepare(
        `UPDATE resource_usage
         SET reserved = MAX(0, reserved - ?), used = used + ?
         WHERE tenant_id = ? AND app_id = ? AND resource = 'modelTokens'`,
      )
      .run(reserved, actual, task.tenant_id, task.app_id);
  }

  private releaseProcessReservations(processId: string): void {
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, app_id, reserved_tokens FROM tasks
         WHERE process_id = ? AND reserved_tokens > 0`,
      )
      .all(processId) as Array<{
      id: string;
      tenant_id: string;
      app_id: string;
      reserved_tokens: number;
    }>;
    for (const row of rows) {
      this.db
        .prepare(
          `UPDATE resource_usage SET reserved = MAX(0, reserved - ?)
           WHERE tenant_id = ? AND app_id = ? AND resource = 'modelTokens'`,
        )
        .run(row.reserved_tokens, row.tenant_id, row.app_id);
      this.db
        .prepare('UPDATE tasks SET reserved_tokens = 0 WHERE id = ?')
        .run(row.id);
    }
  }

  private enqueueTask(
    process: ProcessRow,
    step: WorkflowStep,
    attempt: number,
    inputJson: string,
    availableAt: string,
    at: string,
    storageScope: string | null = null,
  ): EnqueueResult {
    let capabilityKey: string | null = null;
    let capabilityVersion: number | null = null;
    let operationId: string | null = null;
    let reservedTokens = 0;
    const queueDeadlineAt = new Date(
      new Date(availableAt).getTime() + this.queueWaitMs,
    ).toISOString();

    if (isCapabilityStep(step)) {
      const pin = capabilityPinFor(process, step.id);
      if (!pin) {
        return {
          ok: false,
          error: {
            code: 'DEFINITION_DRIFT',
            message: `Capability pin missing for step ${step.id}`,
            retryable: false,
          },
        };
      }
      capabilityKey = pin.capabilityKey;
      capabilityVersion = pin.capabilityVersion;
      operationId = `op_${process.id}_${step.id}`;
      const requested = pin.contract.resources?.modelTokens ?? 0;
      if (!this.reserveTokens(process.tenant_id, process.app_id, requested)) {
        return {
          ok: false,
          error: {
            code: 'RESOURCE_QUOTA_EXCEEDED',
            message: `modelTokens quota exhausted for ${pin.ref} in tenant=${process.tenant_id}, app=${process.app_id}`,
            retryable: false,
          },
        };
      }
      reservedTokens = requested;
    }

    const taskId = randomUUID();
    const taskType = isCapabilityStep(step) ? (capabilityKey as string) : step.task;
    this.db
      .prepare(
        `INSERT INTO tasks
          (id, process_id, tenant_id, app_id, step_id, task_type, capability_key,
           capability_version, operation_id, attempt, state, input_json, output_json,
           error_json, execution_json, usage_json, reserved_tokens, worker_id,
           available_at, deadline_at, queue_deadline_at, storage_scope, timeout_ms,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'QUEUED', ?, NULL, NULL, NULL, NULL, ?, NULL, ?, NULL, ?, ?, ?, ?, ?)`,
      )
      .run(
        taskId,
        process.id,
        process.tenant_id,
        process.app_id,
        step.id,
        taskType,
        capabilityKey,
        capabilityVersion,
        operationId,
        attempt,
        inputJson,
        reservedTokens,
        availableAt,
        queueDeadlineAt,
        storageScope,
        step.timeoutMs ?? 30_000,
        at,
        at,
      );
    this.addEvent(
      process.id,
      { tenantId: process.tenant_id, appId: process.app_id },
      'task.queued',
      {
        taskId,
        stepId: step.id,
        taskType,
        attempt,
        operationId,
        availableAt,
      },
      at,
    );
    this.notifyTaskQueued(process.tenant_id, process.app_id, availableAt);
    return { ok: true, taskId };
  }

  private buildBoundInput(
    process: ProcessRow,
    definition: WorkflowDefinition,
    step: CapabilityWorkflowStep,
    stepOutputs: Map<string, unknown>,
  ): Record<string, unknown> {
    const processInput = parseJson<Record<string, unknown>>(process.input_json, {});
    const result: Record<string, unknown> = {};
    for (const [targetField, expression] of Object.entries(step.input)) {
      const match = expression.match(/^\$(input|[a-z][a-z0-9-]*)\.([A-Za-z_][A-Za-z0-9_.-]*)$/);
      if (!match) {
        throw contractError(
          'CONTRACT_VIOLATION',
          `Invalid workflow binding ${step.id}.input.${targetField}: ${expression}`,
        );
      }
      const [, sourceName, sourcePath] = match;
      const source =
        sourceName === 'input'
          ? processInput
          : stepOutputs.get(sourceName);
      if (source === undefined) {
        throw contractError(
          'CONTRACT_VIOLATION',
          `Missing source step output for ${step.id}.input.${targetField}: ${expression}`,
        );
      }
      const value = readPath(source, sourcePath);
      if (value === undefined) {
        throw contractError(
          'CONTRACT_VIOLATION',
          `Binding ${step.id}.input.${targetField} has no value at ${expression}`,
        );
      }
      result[targetField] = value;
    }
    const pin = capabilityPinFor(process, step.id);
    if (!pin) {
      throw contractError('CONTRACT_VIOLATION', `Capability pin missing for ${step.id}`);
    }
    const issues = this.capabilities.validateSchema(pin.contract.inputSchema, result);
    if (issues.length > 0) {
      throw contractError(
        'CONTRACT_VIOLATION',
        `Assembled input for ${step.id} violates ${pin.ref} inputSchema`,
        issues,
      );
    }
    // Stable key order is used for persisted task inputs and retries.
    return JSON.parse(stableJson(result)) as Record<string, unknown>;
  }

  private loadSucceededStepOutputs(processId: string): Map<string, unknown> {
    const rows = this.db
      .prepare(
        `SELECT step_id, output_json FROM tasks
         WHERE process_id = ? AND state = 'SUCCEEDED' AND output_json IS NOT NULL
         ORDER BY updated_at ASC, created_at ASC`,
      )
      .all(processId) as Array<{ step_id: string; output_json: string }>;
    const outputs = new Map<string, unknown>();
    for (const row of rows) {
      outputs.set(row.step_id, JSON.parse(row.output_json) as unknown);
    }
    return outputs;
  }

  private failProcess(process: ProcessRow, error: TaskError, at: string): void {
    const updated = this.db
      .prepare(
        `UPDATE processes
         SET state = 'FAILED', error_json = ?, updated_at = ?
         WHERE id = ? AND state IN ('RUNNING', 'PENDING_RECONCILIATION')`,
      )
      .run(stableJson(error), at, process.id);
    if (Number(updated.changes) === 1) {
      this.releaseProcessReservations(process.id);
      this.addEvent(
        process.id,
        { tenantId: process.tenant_id, appId: process.app_id },
        'process.failed',
        { error },
        at,
      );
    }
  }

  private advanceAfterStepSuccess(
    task: TaskRow,
    process: ProcessRow,
    definition: WorkflowDefinition,
    step: WorkflowStep,
    outputJson: string,
    ctx: WorkflowContext,
    at: string,
  ): { failures: unknown; message: string } | null {
    if (step.next === null) {
      this.db
        .prepare(
          `UPDATE processes
           SET state = 'COMPLETED', current_step = NULL, output_json = ?, error_json = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(outputJson, at, process.id);
      this.addEvent(process.id, ctx, 'process.completed', {}, at);
      return null;
    }
    const nextStep = this.stepFor(definition, step.next);
    this.db
      .prepare(`UPDATE processes SET current_step = ?, updated_at = ? WHERE id = ?`)
      .run(nextStep.id, at, process.id);
    let nextInputJson = outputJson;
    if (isCapabilityStep(nextStep)) {
      const outputs = this.loadSucceededStepOutputs(process.id);
      outputs.set(step.id, JSON.parse(outputJson) as unknown);
      try {
        const nextInput = this.buildBoundInput(process, definition, nextStep, outputs);
        nextInputJson = stableJson(nextInput);
      } catch (error) {
        const taskError: TaskError = {
          code: 'CONTRACT_VIOLATION',
          message: error instanceof Error ? error.message : String(error),
          retryable: false,
        };
        this.failProcess(process, taskError, at);
        return {
          failures: (error as { details?: unknown }).details ?? [],
          message: taskError.message,
        };
      }
    }
    const enqueued = this.enqueueTask(
      process,
      nextStep,
      1,
      nextInputJson,
      at,
      at,
      task.storage_scope ?? null,
    );
    if (!enqueued.ok) this.failProcess(process, enqueued.error, at);
    return null;
  }

  startProcess(params: {
    workflowId: string;
    version?: number;
    businessKey: string;
    input: unknown;
    context: WorkflowContext;
  }): StartResult {
    assertTenantContext(params.context);
    if (!params.businessKey?.trim()) {
      throw badRequest('BUSINESS_KEY_REQUIRED', 'businessKey is required');
    }
    const inputJson = stableJson(params.input);
    const at = this.timestamp();
    const { tenantId, appId } = params.context;

    return runInTransaction(this.db, () => {
      const existing = this.db
        .prepare(
          `SELECT * FROM processes
           WHERE tenant_id = ? AND app_id = ? AND workflow_id = ? AND business_key = ?`,
        )
        .get(tenantId, appId, params.workflowId, params.businessKey) as ProcessRow | undefined;

      if (existing) {
        if (params.version !== undefined && params.version !== existing.workflow_version) {
          throw conflict(
            'IDEMPOTENCY_VERSION_CONFLICT',
            'businessKey was already used with a different workflow version',
            { processId: existing.id, workflowVersion: existing.workflow_version },
          );
        }
        if (existing.input_json !== inputJson) {
          throw conflict(
            'IDEMPOTENCY_KEY_REUSED',
            'businessKey was already used with a different input',
            { processId: existing.id },
          );
        }
        return { process: mapProcess(existing), idempotent: true };
      }

      // Resolve the definition only after checking an existing businessKey: an
      // omitted-version retry must keep the original version even if v3 is published.
      const definition = this.registry.get(params.workflowId, params.version);
      this.contracts.assertValid(definition.inputSchema, params.input, 'workflow input');
      const resolved = isCapabilityDefinition(definition)
        ? this.buildResolvedManifest(definition, at)
        : null;
      if (resolved && this.policies) {
        for (const pin of resolved.capabilities) {
          const paused = this.policies.isPaused(
            params.context,
            pin.ref,
            pin.contract.owner,
            null,
          );
          if (paused.paused) {
            throw conflict(
              'CAPABILITY_PAUSED',
              `Capability ${pin.ref} is paused and cannot be used by a new process`,
              { ref: pin.ref, reasons: paused.reasons.map((reason) => reason.code) },
            );
          }
          const lifecycle = this.policies.lifecycleOf(
            params.context,
            pin.ref,
            pin.contract.status,
          );
          if (lifecycle !== 'ACTIVE') {
            throw conflict(
              lifecycle === 'RETIRED' ? 'CAPABILITY_RETIRED' : 'CAPABILITY_DEPRECATED',
              `Capability ${pin.ref} lifecycle is ${lifecycle}; new processes cannot bind it`,
              { ref: pin.ref, lifecycle },
            );
          }
        }
      }
      const processId = randomUUID();
      const traceId = randomUUID();
      const firstStep = definition.steps[0];
      this.db
        .prepare(
          `INSERT INTO processes
            (id, tenant_id, app_id, workflow_id, workflow_version, definition_json, resolved_json,
             business_key, state, current_step, input_json, output_json, error_json,
             trace_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'RUNNING', ?, ?, NULL, NULL, ?, ?, ?)`,
        )
        .run(
          processId,
          tenantId,
          appId,
          definition.id,
          definition.version,
          stableJson(definition),
          resolved ? stableJson(resolved) : null,
          params.businessKey,
          firstStep.id,
          inputJson,
          traceId,
          at,
          at,
        );

      this.addEvent(
        processId,
        params.context,
        'process.started',
        {
          workflowId: definition.id,
          workflowVersion: definition.version,
          businessKey: params.businessKey,
          definitionDigest: resolved?.definitionDigest ?? null,
          capabilities: resolved?.capabilities.map((pin) => ({
            stepId: pin.stepId,
            ref: pin.ref,
            contractDigest: pin.contractDigest,
          })) ?? [],
        },
        at,
      );

      const process = this.getProcessRow(processId)!;
      let firstTaskInput: Record<string, unknown>;
      try {
        firstTaskInput = isCapabilityStep(firstStep)
          ? this.buildBoundInput(process, definition, firstStep, new Map())
          : (params.input as Record<string, unknown>);
      } catch (error) {
        this.failProcess(
          process,
          {
            code: 'CONTRACT_VIOLATION',
            message: error instanceof Error ? error.message : String(error),
            retryable: false,
          },
          at,
        );
        return { process: mapProcess(this.getProcessRow(processId)!), idempotent: false };
      }
      const enqueued = this.enqueueTask(
        process,
        firstStep,
        1,
        stableJson(firstTaskInput),
        at,
        at,
      );
      if (!enqueued.ok) this.failProcess(process, enqueued.error, at);
      return { process: mapProcess(this.getProcessRow(processId)!), idempotent: false };
    });
  }

  pollTask(params: {
    workerId: string;
    taskTypes: string[];
    context: WorkflowContext;
  }): PolledTask | null {
    assertTenantContext(params.context);
    if (!params.workerId?.trim()) {
      throw badRequest('WORKER_ID_REQUIRED', 'workerId is required');
    }
    // Validate the whole declaration before touching heartbeats, sweeps or tasks.
    const selectors = validateLegacyTaskTypes(params.taskTypes, this.capabilities);
    const { tenantId, appId } = params.context;
    this.sweepTimeouts({ tenantId, appId });
    const nowIso = this.timestamp();

    return runInTransaction(this.db, () => {
      this.heartbeatStore?.touch(
        { tenantId, appId },
        params.workerId,
        Array.from(new Set(params.taskTypes)).sort(),
        nowIso,
      );

      const candidates = this.db
        .prepare(
          `SELECT t.*, p.trace_id AS trace_id, p.workflow_id AS workflow_id,
                  p.workflow_version AS workflow_version, p.resolved_json AS resolved_json
           FROM tasks t JOIN processes p ON p.id = t.process_id
           WHERE t.tenant_id = ? AND t.app_id = ? AND t.state = 'QUEUED'
             AND t.capability_key IS NULL
             AND t.available_at <= ?
             AND (t.queue_deadline_at IS NULL OR t.queue_deadline_at > ?)
           ORDER BY t.available_at ASC, t.created_at ASC, t.id ASC`,
        )
        .all(tenantId, appId, nowIso, nowIso) as unknown as Array<
        TaskRow & {
          trace_id: string;
          workflow_id: string;
          workflow_version: number;
          resolved_json: string | null;
        }
      >;

      // Skip queue heads whose exact version, contract digest or legacy shape
      // does not match this declaration.
      const row = candidates.find((candidate) => {
        if (candidate.capability_key !== null) return false;
        if (!selectors.some((selector) => this.selectorMatches(candidate, selector))) {
          return false;
        }
        if (
          this.policies &&
          candidate.capability_key &&
          candidate.capability_version !== null
        ) {
          const ref = `${candidate.capability_key}@${candidate.capability_version}`;
          const contract = this.capabilities.has(ref)
            ? this.capabilities.getByRef(ref)
            : null;
          const paused = this.policies.isPaused(
            params.context,
            ref,
            contract?.owner ?? '',
            params.workerId,
          );
          if (paused.paused) return false;
        }
        return true;
      });
      if (!row) return null;

      const deadlineAt = new Date(this.now().getTime() + row.timeout_ms).toISOString();
      const updated = this.db
        .prepare(
          `UPDATE tasks
           SET state = 'LEASED', worker_id = ?, deadline_at = ?, updated_at = ?
           WHERE id = ? AND state = 'QUEUED'`,
        )
        .run(params.workerId, deadlineAt, nowIso, row.id);
      if (Number(updated.changes) !== 1) return null;

      this.addEvent(
        row.process_id,
        params.context,
        'task.leased',
        {
          taskId: row.id,
          stepId: row.step_id,
          taskType: row.task_type,
          attempt: row.attempt,
          operationId: row.operation_id,
          workerId: params.workerId,
        },
        nowIso,
      );

      return {
        id: row.id,
        processId: row.process_id,
        tenantId: row.tenant_id,
        appId: row.app_id,
        stepId: row.step_id,
        taskType: row.task_type,
        capabilityKey: row.capability_key,
        capabilityVersion: row.capability_version,
        operationId: row.operation_id,
        attempt: row.attempt,
        input: parseJson<Record<string, unknown>>(row.input_json, {}),
        deadlineAt,
        traceId: row.trace_id,
        workflowId: row.workflow_id,
        workflowVersion: row.workflow_version,
      };
    });
  }

  private selectorMatches(
    task: TaskRow & { resolved_json: string | null },
    selector: TaskSelector,
  ): boolean {
    if (!legacyMatch(task, selector)) return false;
    if (selector.kind === 'legacy') return true;
    const resolved = parseJson<ResolvedWorkflowManifest | null>(task.resolved_json, null);
    const pin = resolved?.capabilities.find((candidate) => candidate.stepId === task.step_id);
    if (!pin || pin.ref !== selector.ref) return false;
    if (!this.capabilities.has(selector.ref)) return false;
    const contract = this.capabilities.getByRef(selector.ref);
    return pin.contractDigest === digest(contract);
  }

  private validateReportedError(
    task: TaskRow,
    process: ProcessRow,
    report: TaskReport,
  ): TaskError {
    const error = report.error;
    if (!error) {
      return {
        code: 'CONTRACT_VIOLATION',
        message: 'FAILED report must contain an error',
        retryable: false,
      };
    }
    if (!task.capability_key) return error;
    const pin = capabilityPinFor(process, task.step_id);
    if (!pin) return error;
    const declared = pin.contract.errors.find((candidate) => candidate.code === error.code);
    if (!declared) {
      return {
        code: 'CONTRACT_VIOLATION',
        message: `Error code ${error.code} is not declared by ${pin.ref}`,
        retryable: false,
      };
    }
    if (declared.retryable !== error.retryable) {
      return {
        code: 'CONTRACT_VIOLATION',
        message: `Error ${error.code} retryable must be ${String(declared.retryable)} in ${pin.ref}`,
        retryable: false,
      };
    }
    return error;
  }

  reportTask(taskId: string, report: TaskReport, ctx: WorkflowContext): ReportResult {
    assertTenantContext(ctx);
    this.contracts.assertValid('task-report', report, 'task report');
    this.sweepTimeouts({ tenantId: ctx.tenantId, appId: ctx.appId });

    let contractViolation: { failures: unknown; message: string } | null = null;
    let cancelledSettlement: ReportResult | null = null;

    const result = runInTransaction(this.db, () => {
      const task = this.assertOwned(this.getTaskRow(taskId), ctx, 'task');
      if (task.session_id || task.capability_key !== null) {
        throw conflict(
          'SESSION_BOUND_TASK',
          'Task lease is bound to a worker session or capability; use POST /api/v2/tasks/{taskId}/report',
        );
      }
      const process = this.getProcessRow(task.process_id)!;

      if (report.attempt !== task.attempt) {
        throw conflict('STALE_ATTEMPT', 'report attempt does not match the leased task attempt', {
          expected: task.attempt,
          received: report.attempt,
          taskState: task.state,
        });
      }

      if (task.state !== 'LEASED') {
        if (
          (task.state === 'SUCCEEDED' && report.status === 'SUCCEEDED') ||
          (task.state === 'FAILED' && report.status === 'FAILED')
        ) {
          return { task: mapTask(task), process: mapProcess(process), duplicate: true };
        }
        throw conflict('TASK_NOT_LEASED', `task is ${task.state}, not LEASED`, {
          taskState: task.state,
        });
      }

      const nowDate = this.now();
      if (task.deadline_at && nowDate.getTime() >= Date.parse(task.deadline_at)) {
        throw conflict('LEASE_EXPIRED', 'task lease expired before the report arrived', {
          deadlineAt: task.deadline_at,
        });
      }
      const at = nowDate.toISOString();
      if (process.state === 'CANCELLED' || task.cancel_requested_at) {
        this.chargeReservation(task, report.usage ?? null);
        this.db
          .prepare(
            `UPDATE tasks
             SET state = 'CANCELLED', reserved_tokens = 0,
                 output_json = COALESCE(?, output_json),
                 error_json = COALESCE(?, error_json),
                 execution_json = COALESCE(?, execution_json),
                 usage_json = COALESCE(?, usage_json),
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(
            report.status === 'SUCCEEDED' && report.output !== undefined
              ? stableJson(report.output)
              : null,
            report.status === 'FAILED' && report.error ? stableJson(report.error) : null,
            report.execution ? stableJson(report.execution) : null,
            report.usage ? stableJson(report.usage) : null,
            at,
            task.id,
          );
        this.addEvent(
          process.id,
          ctx,
          'task.late_result_after_cancel',
          {
            taskId: task.id,
            stepId: task.step_id,
            attempt: task.attempt,
            operationId: task.operation_id,
            status: report.status,
          },
          at,
        );
        cancelledSettlement = {
          task: mapTask(this.getTaskRow(task.id)!),
          process: mapProcess(this.getProcessRow(process.id)!),
          duplicate: false,
        };
        return cancelledSettlement;
      }

      const definition = JSON.parse(process.definition_json) as WorkflowDefinition;
      const step = this.stepFor(definition, task.step_id);

      if (report.status === 'FAILED') {
        const error = this.validateReportedError(task, process, report);
        this.chargeReservation(task, report.usage ?? null);
        this.failTask(task, process, step, error, { timedOut: false }, at, {
          execution: report.execution ?? null,
          usage: report.usage ?? null,
        });
        return {
          task: mapTask(this.getTaskRow(task.id)!),
          process: mapProcess(this.getProcessRow(process.id)!),
          duplicate: false,
        };
      }

      const failures = task.capability_key
        ? this.capabilities.validateSchema(
            capabilityPinFor(process, task.step_id)?.contract.outputSchema ?? {},
            report.output,
          )
        : this.contracts.validate(
            isCapabilityStep(step) ? '' : step.outputSchema,
            report.output,
          );
      if (failures.length > 0) {
        const pin = capabilityPinFor(process, task.step_id);
        const error: TaskError = {
          code: 'CONTRACT_VIOLATION',
          message: `output violates ${pin?.ref ?? (isCapabilityStep(step) ? '' : step.outputSchema)}`,
          retryable: false,
        };
        this.chargeReservation(task, report.usage ?? null);
        this.failTask(task, process, step, error, { timedOut: false }, at, {
          execution: report.execution ?? null,
          usage: report.usage ?? null,
        });
        contractViolation = { failures, message: error.message };
        return {
          task: mapTask(this.getTaskRow(task.id)!),
          process: mapProcess(this.getProcessRow(process.id)!),
          duplicate: false,
        };
      }

      const outputJson = stableJson(report.output);
      this.db
        .prepare(
          `UPDATE tasks
           SET state = 'SUCCEEDED', output_json = ?, error_json = NULL,
               execution_json = ?, usage_json = ?, reserved_tokens = 0, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          outputJson,
          report.execution ? stableJson(report.execution) : null,
          report.usage ? stableJson(report.usage) : null,
          at,
          task.id,
        );
      this.chargeReservation(task, report.usage ?? null);
      this.addEvent(
        process.id,
        ctx,
        'task.succeeded',
        {
          taskId: task.id,
          stepId: task.step_id,
          taskType: task.task_type,
          attempt: task.attempt,
          operationId: task.operation_id,
          execution: report.execution ?? null,
          usage: report.usage ?? null,
        },
        at,
      );

      const violation = this.advanceAfterStepSuccess(
        task,
        process,
        definition,
        step,
        outputJson,
        ctx,
        at,
      );
      if (violation) contractViolation = violation;

      return {
        task: mapTask(this.getTaskRow(task.id)!),
        process: mapProcess(this.getProcessRow(process.id)!),
        duplicate: false,
      };
    });

    if (contractViolation) {
      throw contractError(
        'CONTRACT_VIOLATION',
        (contractViolation as { message: string }).message,
        { failures: (contractViolation as { failures: unknown }).failures },
      );
    }
    if (cancelledSettlement) {
      throw conflict(
        'TASK_CANCELLED',
        'task was cancelled; late result was recorded but cannot advance the process',
      );
    }
    return result;
  }

  reportTaskV2(taskId: string, report: TaskReportV2, ctx: WorkflowContext): ReportResult {
    assertTenantContext(ctx);
    this.contracts.assertValid('task-report.v2', report, 'task report');
    this.sweepTimeouts({ tenantId: ctx.tenantId, appId: ctx.appId });

    let contractViolation: { failures: unknown; message: string } | null = null;

    const result = runInTransaction(this.db, () => {
      const task = this.assertOwned(this.getTaskRow(taskId), ctx, 'task');
      const process = this.getProcessRow(task.process_id)!;
      if (task.session_id !== report.sessionId) {
        throw conflict(
          'SESSION_MISMATCH',
          'Task lease was not issued to the reporting worker session',
        );
      }
      if (!task.lease_token_hash || sha256Hex(report.leaseToken) !== task.lease_token_hash) {
        throw conflict('STALE_LEASE', 'Lease token does not match the issued task lease');
      }
      if (report.attempt !== task.attempt) {
        throw conflict('STALE_ATTEMPT', 'report attempt does not match the leased task attempt', {
          expected: task.attempt,
          received: report.attempt,
          taskState: task.state,
        });
      }
      const reportDigest = stableDigest({
        sessionId: report.sessionId,
        attempt: report.attempt,
        leaseToken: report.leaseToken,
        status: report.status,
        output: report.output ?? null,
        error: report.error ?? null,
        execution: report.execution ?? null,
        usage: report.usage ?? null,
      });

      if (task.state !== 'LEASED') {
        if (task.report_digest) {
          if (
            task.report_digest === reportDigest &&
            (task.state === 'CANCELLED' ||
              (task.state === 'SUCCEEDED' && report.status === 'SUCCEEDED') ||
              (task.state === 'FAILED' && report.status === 'FAILED'))
          ) {
            return {
              task: mapTask(task),
              process: mapProcess(process),
              duplicate: true,
            };
          }
          throw conflict(
            'REPORT_CONFLICT',
            'Task report was already committed with different content',
          );
        }
        throw conflict('STALE_LEASE', `task is ${task.state}, not LEASED`, {
          taskState: task.state,
        });
      }

      const nowDate = this.now();
      const nowIso = nowDate.toISOString();
      if (task.deadline_at && nowDate.getTime() >= Date.parse(task.deadline_at)) {
        throw conflict('LEASE_EXPIRED', 'task lease expired before the report arrived', {
          deadlineAt: task.deadline_at,
        });
      }

      const definition = JSON.parse(process.definition_json) as WorkflowDefinition;
      const step = this.stepFor(definition, task.step_id);
      const pin = capabilityPinFor(process, task.step_id);
      if (!pin) {
        throw contractError('CONTRACT_MISMATCH', `Capability pin missing for ${task.step_id}`);
      }
      const expectedRuntime = pin.contract.runtime;
      if (!report.execution) {
        throw contractError(
          'CONTRACT_MISMATCH',
          `Execution metadata is required for ${pin.ref}`,
        );
      }
      const executionMatches =
        report.execution.implementationVersion === expectedRuntime.implementationVersion &&
        report.execution.configVersion === expectedRuntime.configVersion &&
        (expectedRuntime.modelVersion === undefined ||
          report.execution.modelVersion === expectedRuntime.modelVersion) &&
        (expectedRuntime.promptVersion === undefined ||
          report.execution.promptVersion === expectedRuntime.promptVersion);
      if (!executionMatches) {
        throw contractError(
          'CONTRACT_MISMATCH',
          `Reported execution does not match pinned runtime for ${pin.ref}`,
          { expected: expectedRuntime, received: report.execution },
        );
      }
      if (task.reserved_tokens > 0 && report.usage?.modelTokens === undefined) {
        throw contractError(
          'USAGE_REQUIRED',
          `Usage metadata is required for ${pin.ref} because it reserves modelTokens`,
        );
      }

      if (process.state === 'CANCELLED' || task.cancel_requested_at) {
        this.chargeReservation(task, report.usage ?? null);
        let lateError: TaskError | null = null;
        if (report.status === 'FAILED') {
          lateError = this.validateReportedError(task, process, report);
        } else {
          const failures = this.capabilities.validateSchema(
            pin.contract.outputSchema,
            report.output,
          );
          if (failures.length > 0) {
            lateError = {
              code: 'CONTRACT_VIOLATION',
              message: `output violates ${pin.ref}`,
              retryable: false,
            };
            contractViolation = { failures, message: lateError.message };
          }
        }
        this.db
          .prepare(
            `UPDATE tasks
             SET state = 'CANCELLED', output_json = ?, error_json = ?,
                 execution_json = ?, usage_json = ?, reserved_tokens = 0,
                 report_digest = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            lateError === null && report.status === 'SUCCEEDED'
              ? stableJson(report.output)
              : null,
            lateError ? stableJson(lateError) : null,
            report.execution ? stableJson(report.execution) : null,
            report.usage ? stableJson(report.usage) : null,
            reportDigest,
            nowIso,
            task.id,
          );
        this.addEvent(
          process.id,
          ctx,
          'task.late_result_after_cancel',
          {
            taskId: task.id,
            stepId: task.step_id,
            attempt: task.attempt,
            operationId: task.operation_id,
            status: report.status,
            errorCode: lateError?.code ?? null,
          },
          nowIso,
        );
        return {
          task: mapTask(this.getTaskRow(task.id)!),
          process: mapProcess(this.getProcessRow(process.id)!),
          duplicate: false,
        };
      }

      if (report.status === 'FAILED') {
        const error = this.validateReportedError(task, process, report);
        this.chargeReservation(task, report.usage ?? null);
        this.failTask(task, process, step, error, { timedOut: false }, nowIso, {
          execution: report.execution ?? null,
          usage: report.usage ?? null,
        });
        this.db
          .prepare('UPDATE tasks SET report_digest = ? WHERE id = ?')
          .run(reportDigest, task.id);
        return {
          task: mapTask(this.getTaskRow(task.id)!),
          process: mapProcess(this.getProcessRow(process.id)!),
          duplicate: false,
        };
      }

      const failures = this.capabilities.validateSchema(
        pin.contract.outputSchema,
        report.output,
      );
      if (failures.length > 0) {
        const error: TaskError = {
          code: 'CONTRACT_VIOLATION',
          message: `output violates ${pin.ref}`,
          retryable: false,
        };
        this.chargeReservation(task, report.usage ?? null);
        this.failTask(task, process, step, error, { timedOut: false }, nowIso, {
          execution: report.execution ?? null,
          usage: report.usage ?? null,
        });
        this.db
          .prepare('UPDATE tasks SET report_digest = ? WHERE id = ?')
          .run(reportDigest, task.id);
        contractViolation = { failures, message: error.message };
        return {
          task: mapTask(this.getTaskRow(task.id)!),
          process: mapProcess(this.getProcessRow(process.id)!),
          duplicate: false,
        };
      }

      const outputJson = stableJson(report.output);
      this.db
        .prepare(
          `UPDATE tasks
           SET state = 'SUCCEEDED', output_json = ?, error_json = NULL,
               execution_json = ?, usage_json = ?, reserved_tokens = 0,
               report_digest = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          outputJson,
          report.execution ? stableJson(report.execution) : null,
          report.usage ? stableJson(report.usage) : null,
          reportDigest,
          nowIso,
          task.id,
        );
      this.chargeReservation(task, report.usage ?? null);
      this.addEvent(
        process.id,
        ctx,
        'task.succeeded',
        {
          taskId: task.id,
          stepId: task.step_id,
          taskType: task.task_type,
          attempt: task.attempt,
          operationId: task.operation_id,
          execution: report.execution ?? null,
          usage: report.usage ?? null,
        },
        nowIso,
      );

      const violation = this.advanceAfterStepSuccess(
        task,
        process,
        definition,
        step,
        outputJson,
        ctx,
        nowIso,
      );
      if (violation) contractViolation = violation;

      return {
        task: mapTask(this.getTaskRow(task.id)!),
        process: mapProcess(this.getProcessRow(process.id)!),
        duplicate: false,
      };
    });

    if (contractViolation) {
      const violation = contractViolation as { failures: unknown; message: string };
      throw contractError('CONTRACT_VIOLATION', violation.message, {
        failures: violation.failures,
      });
    }
    return result;
  }

  private failTask(
    task: TaskRow,
    process: ProcessRow,
    step: WorkflowStep,
    error: TaskError,
    options: { timedOut: boolean },
    at: string,
    metadata: {
      execution: ExecutionMetadata | null;
      usage: UsageMetadata | null;
    } = { execution: null, usage: null },
  ): void {
      const taskState: TaskState = options.timedOut ? 'TIMED_OUT' : 'FAILED';
    this.db
      .prepare(
        `UPDATE tasks
         SET state = ?, error_json = ?, execution_json = COALESCE(?, execution_json),
             usage_json = COALESCE(?, usage_json), reserved_tokens = 0, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        taskState,
        stableJson(error),
        metadata.execution ? stableJson(metadata.execution) : null,
        metadata.usage ? stableJson(metadata.usage) : null,
        at,
        task.id,
      );
    this.addEvent(
      process.id,
      { tenantId: process.tenant_id, appId: process.app_id },
      options.timedOut ? 'task.timed_out' : 'task.failed',
      {
        taskId: task.id,
        stepId: task.step_id,
        taskType: task.task_type,
        attempt: task.attempt,
        operationId: task.operation_id,
        error,
      },
      at,
    );

    const maxAttempts = step.retry?.maxAttempts ?? 1;
    const canRetry = error.retryable && task.attempt < maxAttempts;
    if (canRetry) {
      const backoffMs = (step.retry?.backoffMs ?? 0) * 2 ** (task.attempt - 1);
      const availableAt = new Date(this.now().getTime() + backoffMs).toISOString();
      const enqueued = this.enqueueTask(
        process,
        step,
        task.attempt + 1,
        task.input_json,
        availableAt,
        at,
        task.storage_scope ?? null,
      );
      if (!enqueued.ok) {
        this.failProcess(process, enqueued.error, at);
        return;
      }
      this.addEvent(
        process.id,
        { tenantId: process.tenant_id, appId: process.app_id },
        'task.retry_scheduled',
        {
          stepId: task.step_id,
          failedAttempt: task.attempt,
          nextAttempt: task.attempt + 1,
          operationId: task.operation_id,
          availableAt,
        },
        at,
      );
      this.db
        .prepare('UPDATE processes SET updated_at = ? WHERE id = ?')
        .run(at, process.id);
      return;
    }

    this.failProcess(process, error, at);
  }

  sweepTimeouts(
    scope?: { tenantId: string; appId: string },
    options: { batchSize?: number } = {},
  ): void {
    const batchSize = normalizeSweepBatchSize(options.batchSize);
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    let leasedCursor: { deadlineAt: string; id: string } | undefined;
    let queuedCursor: { queueDeadlineAt: string; id: string } | undefined;
    let leasedDone = false;
    let queuedDone = false;

    while (!leasedDone || !queuedDone) {
      const leased = leasedDone
        ? []
        : this.selectExpiredLeased(scope, nowIso, batchSize, leasedCursor);
      const queued = queuedDone
        ? []
        : this.selectExpiredQueued(scope, nowIso, batchSize, queuedCursor);

      if (leased.length === 0) {
        leasedDone = true;
      } else {
        const last = leased[leased.length - 1]!;
        leasedCursor = { deadlineAt: last.deadline_at, id: last.id };
        if (leased.length < batchSize) leasedDone = true;
      }
      if (queued.length === 0) {
        queuedDone = true;
      } else {
        const last = queued[queued.length - 1]!;
        queuedCursor = { queueDeadlineAt: last.queue_deadline_at, id: last.id };
        if (queued.length < batchSize) queuedDone = true;
      }
      if (leased.length === 0 && queued.length === 0) break;

      runInTransaction(this.db, () => {
        for (const item of leased) {
          this.processExpiredLeasedTask(item.id, nowIso, scope);
        }
        for (const item of queued) {
          this.processExpiredQueuedTask(item.id, nowMs, nowIso, scope);
        }
      });
    }
  }

  private selectExpiredLeased(
    scope: { tenantId: string; appId: string } | undefined,
    nowIso: string,
    batchSize: number,
    cursor: { deadlineAt: string; id: string } | undefined,
  ): Array<{ id: string; deadline_at: string }> {
    if (scope) {
      if (cursor) {
        return this.db
          .prepare(
            `SELECT id, deadline_at FROM tasks INDEXED BY idx_tasks_scope_leased_deadline
             WHERE tenant_id = ? AND app_id = ? AND state = 'LEASED'
               AND deadline_at IS NOT NULL AND deadline_at <= ?
               AND (deadline_at > ? OR (deadline_at = ? AND id > ?))
             ORDER BY deadline_at ASC, id ASC LIMIT ?`,
          )
          .all(
            scope.tenantId,
            scope.appId,
            nowIso,
            cursor.deadlineAt,
            cursor.deadlineAt,
            cursor.id,
            batchSize,
          ) as Array<{ id: string; deadline_at: string }>;
      }
      return this.db
        .prepare(
          `SELECT id, deadline_at FROM tasks INDEXED BY idx_tasks_scope_leased_deadline
           WHERE tenant_id = ? AND app_id = ? AND state = 'LEASED'
             AND deadline_at IS NOT NULL AND deadline_at <= ?
           ORDER BY deadline_at ASC, id ASC LIMIT ?`,
        )
        .all(scope.tenantId, scope.appId, nowIso, batchSize) as Array<{
        id: string;
        deadline_at: string;
      }>;
    }
    if (cursor) {
      return this.db
        .prepare(
          `SELECT id, deadline_at FROM tasks INDEXED BY idx_tasks_leased_deadline
           WHERE state = 'LEASED' AND deadline_at IS NOT NULL AND deadline_at <= ?
             AND (deadline_at > ? OR (deadline_at = ? AND id > ?))
           ORDER BY deadline_at ASC, id ASC LIMIT ?`,
        )
        .all(
          nowIso,
          cursor.deadlineAt,
          cursor.deadlineAt,
          cursor.id,
          batchSize,
        ) as Array<{ id: string; deadline_at: string }>;
    }
    return this.db
      .prepare(
        `SELECT id, deadline_at FROM tasks INDEXED BY idx_tasks_leased_deadline
         WHERE state = 'LEASED' AND deadline_at IS NOT NULL AND deadline_at <= ?
         ORDER BY deadline_at ASC, id ASC LIMIT ?`,
      )
      .all(nowIso, batchSize) as Array<{ id: string; deadline_at: string }>;
  }

  private selectExpiredQueued(
    scope: { tenantId: string; appId: string } | undefined,
    nowIso: string,
    batchSize: number,
    cursor: { queueDeadlineAt: string; id: string } | undefined,
  ): Array<{ id: string; queue_deadline_at: string }> {
    if (scope) {
      if (cursor) {
        return this.db
          .prepare(
            `SELECT id, queue_deadline_at FROM tasks INDEXED BY idx_tasks_scope_queued_deadline
             WHERE tenant_id = ? AND app_id = ? AND state = 'QUEUED'
               AND queue_deadline_at IS NOT NULL AND queue_deadline_at <= ?
               AND (queue_deadline_at > ? OR (queue_deadline_at = ? AND id > ?))
             ORDER BY queue_deadline_at ASC, id ASC LIMIT ?`,
          )
          .all(
            scope.tenantId,
            scope.appId,
            nowIso,
            cursor.queueDeadlineAt,
            cursor.queueDeadlineAt,
            cursor.id,
            batchSize,
          ) as Array<{ id: string; queue_deadline_at: string }>;
      }
      return this.db
        .prepare(
          `SELECT id, queue_deadline_at FROM tasks INDEXED BY idx_tasks_scope_queued_deadline
           WHERE tenant_id = ? AND app_id = ? AND state = 'QUEUED'
             AND queue_deadline_at IS NOT NULL AND queue_deadline_at <= ?
           ORDER BY queue_deadline_at ASC, id ASC LIMIT ?`,
        )
        .all(scope.tenantId, scope.appId, nowIso, batchSize) as Array<{
        id: string;
        queue_deadline_at: string;
      }>;
    }
    if (cursor) {
      return this.db
        .prepare(
          `SELECT id, queue_deadline_at FROM tasks INDEXED BY idx_tasks_queued_deadline
           WHERE state = 'QUEUED' AND queue_deadline_at IS NOT NULL AND queue_deadline_at <= ?
             AND (queue_deadline_at > ? OR (queue_deadline_at = ? AND id > ?))
           ORDER BY queue_deadline_at ASC, id ASC LIMIT ?`,
        )
        .all(
          nowIso,
          cursor.queueDeadlineAt,
          cursor.queueDeadlineAt,
          cursor.id,
          batchSize,
        ) as Array<{ id: string; queue_deadline_at: string }>;
    }
    return this.db
      .prepare(
        `SELECT id, queue_deadline_at FROM tasks INDEXED BY idx_tasks_queued_deadline
         WHERE state = 'QUEUED' AND queue_deadline_at IS NOT NULL AND queue_deadline_at <= ?
         ORDER BY queue_deadline_at ASC, id ASC LIMIT ?`,
      )
      .all(nowIso, batchSize) as Array<{ id: string; queue_deadline_at: string }>;
  }

  private processExpiredLeasedTask(
    taskId: string,
    nowIso: string,
    scope: { tenantId: string; appId: string } | undefined,
  ): void {
    const task = this.getTaskRow(taskId);
    if (!task || task.state !== 'LEASED') return;
    if (
      scope &&
      (task.tenant_id !== scope.tenantId || task.app_id !== scope.appId)
    ) {
      return;
    }
    if (!task.deadline_at || task.deadline_at > nowIso) return;
    const process = this.getProcessRow(task.process_id);
    if (!process) return;
    if (
      scope &&
      (process.tenant_id !== scope.tenantId || process.app_id !== scope.appId)
    ) {
      return;
    }
    const pin = capabilityPinFor(process, task.step_id);

    if (process.state === 'CANCELLED' || task.cancel_requested_at) {
      if (pin?.contract.effects.kind === 'EXTERNAL_WRITE') {
        const error: TaskError = {
          code: 'OUTCOME_UNKNOWN',
          message: `cancelled external write ${pin.ref} outcome unknown`,
          retryable: false,
        };
        const items = this.createReconciliationItems(
          task,
          process,
          {
            reason: 'CANCELLED_DURING_EXECUTION',
            capabilityRef: pin.ref,
            effects: pin.contract.effects,
          },
          nowIso,
        );
        this.db
          .prepare(
            `UPDATE tasks SET state = 'CANCELLED', error_json = ?, updated_at = ? WHERE id = ?`,
          )
          .run(stableJson(error), nowIso, task.id);
        this.addEvent(
          process.id,
          { tenantId: process.tenant_id, appId: process.app_id },
          'task.cancelled',
          {
            taskId: task.id,
            stepId: task.step_id,
            attempt: task.attempt,
            operationId: task.operation_id,
            outcome: 'OUTCOME_UNKNOWN',
            reconciliationItemIds: items,
          },
          nowIso,
        );
        this.releaseProcessReservations(process.id);
      } else {
        this.chargeReservation(task, null);
        this.db
          .prepare(
            `UPDATE tasks SET state = 'CANCELLED', reserved_tokens = 0, updated_at = ?
             WHERE id = ?`,
          )
          .run(nowIso, task.id);
        this.addEvent(
          process.id,
          { tenantId: process.tenant_id, appId: process.app_id },
          'task.cancelled',
          {
            taskId: task.id,
            stepId: task.step_id,
            attempt: task.attempt,
            operationId: task.operation_id,
          },
          nowIso,
        );
      }
      return;
    }

    if (process.state !== 'RUNNING') return;
    if (pin?.contract.effects.kind === 'EXTERNAL_WRITE') {
      const error: TaskError = {
        code: 'OUTCOME_UNKNOWN',
        message: `external write ${pin.ref} outcome unknown after ${task.timeout_ms}ms timeout`,
        retryable: false,
      };
      const items = this.createReconciliationItems(
        task,
        process,
        {
          reason: 'EXECUTION_TIMEOUT',
          capabilityRef: pin.ref,
          effects: pin.contract.effects,
        },
        nowIso,
      );
      this.db
        .prepare(
          `UPDATE tasks SET state = 'TIMED_OUT', error_json = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(stableJson(error), nowIso, task.id);
      this.addEvent(
        process.id,
        { tenantId: process.tenant_id, appId: process.app_id },
        'task.timed_out',
        {
          taskId: task.id,
          stepId: task.step_id,
          taskType: task.task_type,
          attempt: task.attempt,
          operationId: task.operation_id,
          error,
          reconciliationItemIds: items,
        },
        nowIso,
      );
      this.releaseProcessReservations(process.id);
      const transitioned = this.db
        .prepare(
          `UPDATE processes
           SET state = 'PENDING_RECONCILIATION', current_step = ?, error_json = ?, updated_at = ?
           WHERE id = ? AND state = 'RUNNING'`,
        )
        .run(task.step_id, stableJson(error), nowIso, process.id);
      if (Number(transitioned.changes) === 1) {
        this.addEvent(
          process.id,
          { tenantId: process.tenant_id, appId: process.app_id },
          'process.pending_reconciliation',
          {
            taskId: task.id,
            stepId: task.step_id,
            attempt: task.attempt,
            operationId: task.operation_id,
            error,
            reconciliationItemIds: items,
          },
          nowIso,
        );
      }
      return;
    }

    const definition = JSON.parse(process.definition_json) as WorkflowDefinition;
    const step = this.stepFor(definition, task.step_id);
    const error: TaskError = {
      code: 'TASK_TIMEOUT',
      message: `task exceeded ${task.timeout_ms}ms timeout`,
      retryable: true,
    };
    this.chargeReservation(task, null);
    this.failTask(task, process, step, error, { timedOut: true }, nowIso);
  }

  private processExpiredQueuedTask(
    taskId: string,
    nowMs: number,
    nowIso: string,
    scope: { tenantId: string; appId: string } | undefined,
  ): void {
    const task = this.getTaskRow(taskId);
    if (!task || task.state !== 'QUEUED') return;
    if (
      scope &&
      (task.tenant_id !== scope.tenantId || task.app_id !== scope.appId)
    ) {
      return;
    }
    if (!task.queue_deadline_at || task.queue_deadline_at > nowIso) return;
    const process = this.getProcessRow(task.process_id);
    if (!process || process.state !== 'RUNNING') return;
    if (
      scope &&
      (process.tenant_id !== scope.tenantId || process.app_id !== scope.appId)
    ) {
      return;
    }
    const pin = capabilityPinFor(process, task.step_id);
    const ref =
      task.capability_key && task.capability_version !== null
        ? `${task.capability_key}@${task.capability_version}`
        : pin?.ref ?? null;
    const diagnosis = ref
      ? this.diagnoseCapabilityRow(ref, task.tenant_id, task.app_id, nowMs, nowIso)
      : {
          ref: null,
          observedAt: nowIso,
          dispatchable: false,
          reason: 'LEGACY_TASK',
          candidates: 0,
          ready: 0,
          availableSlots: 0,
          excluded: [],
        };
    const error: TaskError = {
      code: 'QUEUE_WAIT_EXCEEDED',
      message: `task waited past queue deadline ${task.queue_deadline_at}`,
      retryable: false,
    };
    this.chargeReservation(task, { modelTokens: 0 });
    this.db
      .prepare(
        `UPDATE tasks
         SET state = 'TIMED_OUT', error_json = ?, reserved_tokens = 0,
             last_diagnosis_json = ?, updated_at = ?
         WHERE id = ? AND state = 'QUEUED'`,
      )
      .run(
        stableJson(error),
        stableJson({ ...diagnosis, lastBlockedAt: nowIso }),
        nowIso,
        task.id,
      );
    this.addEvent(
      process.id,
      { tenantId: process.tenant_id, appId: process.app_id },
      'task.queue_wait_exceeded',
      {
        taskId: task.id,
        stepId: task.step_id,
        taskType: task.task_type,
        attempt: task.attempt,
        operationId: task.operation_id,
        queueDeadlineAt: task.queue_deadline_at,
        error,
        lastDiagnosis: diagnosis,
      },
      nowIso,
    );
    this.failProcess(process, error, nowIso);
  }
  private diagnoseCapabilityRow(
    ref: string,
    tenantId: string,
    appId: string,
    nowMs: number,
    nowIso: string,
  ) {
    const sessionRows = this.db
      .prepare(
        `SELECT * FROM worker_sessions
         WHERE environment = ? AND tenant_id = ? AND app_id = ? AND status = 'ACTIVE'`,
      )
      .all(this.environment, tenantId, appId) as Array<Record<string, unknown>>;
    const sessions: EligibilitySession[] = [];
    for (const row of sessionRows) {
      const bindingRows = this.db
        .prepare('SELECT * FROM session_capabilities WHERE session_id = ?')
        .all(row.session_id as string) as Array<Record<string, unknown>>;
      sessions.push({
        sessionId: row.session_id as string,
        instanceId: row.instance_id as string,
        generation: Number(row.generation),
        status: row.status as string,
        registeredAt: row.registered_at as string,
        lastSeenAt: (row.last_seen_at as string | null) ?? null,
        freeSlots: Number(row.free_slots),
        maxConcurrency: Number(row.max_concurrency),
        bindings: bindingRows.map((binding) => ({
          ref: binding.ref as string,
          key: binding.capability_key as string,
          version: Number(binding.capability_version),
          digestFormat: binding.digest_format as string,
          contractDigest: binding.contract_digest as string,
          readiness: binding.readiness as EligibilityBinding['readiness'],
          reason: (binding.reason as string | null) ?? null,
          localConcurrency: (binding.local_concurrency as number | null) ?? null,
        })),
      });
    }
    const leaseRows = this.db
      .prepare(
        `SELECT worker_id, capability_key, capability_version FROM tasks
         WHERE tenant_id = ? AND app_id = ? AND state = 'LEASED'
           AND (deadline_at IS NULL OR deadline_at > ?)`,
      )
      .all(tenantId, appId, nowIso) as Array<{
      worker_id: string | null;
      capability_key: string | null;
      capability_version: number | null;
    }>;
    const leases: EligibilityLease[] = [];
    for (const lease of leaseRows) {
      if (!lease.worker_id || !lease.capability_key || lease.capability_version === null) continue;
      leases.push({
        instanceId: lease.worker_id,
        ref: `${lease.capability_key}@${lease.capability_version}`,
      });
    }
    const expectedDigests: Record<string, string> = {};
    if (this.capabilities.has(ref)) {
      const contract = this.capabilities.getByRef(ref);
      for (const format of ['execution-v2', 'full-v1']) {
        const digest = contractDigestFor(contract, format);
        if (digest) expectedDigests[format] = digest;
      }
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

  private taskCapabilityEffect(
    process: ProcessRow,
    task: TaskRow,
  ): { ref: string; effects: unknown } | null {
    const pin = capabilityPinFor(process, task.step_id);
    if (pin) return { ref: pin.ref, effects: pin.contract.effects };
    if (task.capability_key && task.capability_version !== null) {
      const ref = `${task.capability_key}@${task.capability_version}`;
      if (this.capabilities.has(ref)) {
        return { ref, effects: this.capabilities.getByRef(ref).effects };
      }
    }
    return null;
  }

  private createReconciliationItems(
    task: TaskRow,
    process: ProcessRow,
    context: { reason: string; capabilityRef: string; effects: unknown },
    at: string,
  ): string[] {
    const itemIds: string[] = [];
    const existingRows = this.db
      .prepare(
        `SELECT item_id, kind FROM reconciliation_items
         WHERE task_id = ? AND attempt = ?`,
      )
      .all(task.id, task.attempt) as Array<{ item_id: string; kind: string }>;
    const existingByKind = new Map(existingRows.map((row) => [row.kind, row.item_id]));
    const insert = (kind: string, reason: string, evidence: unknown) => {
      const existingId = existingByKind.get(kind);
      if (existingId) {
        itemIds.push(existingId);
        return;
      }
      const itemId = `rec_${randomUUID()}`;
      this.db
        .prepare(
          `INSERT INTO reconciliation_items
            (item_id, environment, tenant_id, app_id, process_id, task_id, attempt,
             operation_id, capability_key, capability_version, kind, reason,
             evidence_json, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)`,
        )
        .run(
          itemId,
          this.environment,
          task.tenant_id,
          task.app_id,
          process.id,
          task.id,
          task.attempt,
          task.operation_id,
          task.capability_key,
          task.capability_version,
          kind,
          reason,
          stableJson(evidence),
          at,
          at,
        );
      itemIds.push(itemId);
    };
    insert('OUTCOME_UNKNOWN', context.reason, {
      capabilityRef: context.capabilityRef,
      effects: context.effects,
      reservedTokens: task.reserved_tokens,
      deadlineAt: task.deadline_at,
      timeoutMs: task.timeout_ms,
      attempt: task.attempt,
      operationId: task.operation_id,
      taskId: task.id,
      stepId: task.step_id,
    });
    insert('USAGE_UNKNOWN', 'USAGE_NOT_REPORTED', {
      capabilityRef: context.capabilityRef,
      reservedTokens: task.reserved_tokens,
      usageRecorded: false,
      taskId: task.id,
      stepId: task.step_id,
      attempt: task.attempt,
      operationId: task.operation_id,
    });
    return itemIds;
  }

  getProcess(processId: string, ctx: WorkflowContext): {
    process: ProcessRecord;
    tasks: TaskRecord[];
    events: EventRecord[];
  } {
    assertTenantContext(ctx);
    this.sweepTimeouts({ tenantId: ctx.tenantId, appId: ctx.appId });
    const process = this.assertOwned(this.getProcessRow(processId), ctx, 'process');
    const taskRows = this.db
      .prepare(
        `SELECT t.*, p.trace_id AS trace_id, p.workflow_id AS workflow_id,
                p.workflow_version AS workflow_version
         FROM tasks t JOIN processes p ON p.id = t.process_id
         WHERE t.process_id = ? ORDER BY t.created_at ASC, t.attempt ASC`,
      )
      .all(processId) as unknown as TaskRow[];
    const eventRows = this.db
      .prepare('SELECT * FROM events WHERE process_id = ? ORDER BY id ASC')
      .all(processId) as unknown as EventRow[];
    return {
      process: mapProcess(process),
      tasks: taskRows.map(mapTask),
      events: eventRows.map(mapEvent),
    };
  }

  getProcessRecord(processId: string, ctx: WorkflowContext): ProcessRecord {
    assertTenantContext(ctx);
    this.sweepTimeouts({ tenantId: ctx.tenantId, appId: ctx.appId });
    return mapProcess(this.assertOwned(this.getProcessRow(processId), ctx, 'process'));
  }

  listProcesses(ctx: WorkflowContext): ProcessRecord[] {
    assertTenantContext(ctx);
    this.sweepTimeouts({ tenantId: ctx.tenantId, appId: ctx.appId });
    const rows = this.db
      .prepare(
        `SELECT * FROM processes WHERE tenant_id = ? AND app_id = ?
         ORDER BY created_at DESC LIMIT 100`,
      )
      .all(ctx.tenantId, ctx.appId) as unknown as ProcessRow[];
    return rows.map(mapProcess);
  }

  getResourceUsage(ctx: WorkflowContext): ResourceUsageView[] {
    assertTenantContext(ctx);
    const row = this.db
      .prepare(
        `SELECT used, reserved FROM resource_usage
         WHERE tenant_id = ? AND app_id = ? AND resource = 'modelTokens'`,
      )
      .get(ctx.tenantId, ctx.appId) as { used: number; reserved: number } | undefined;
    return [
      {
        resource: 'modelTokens',
        used: row?.used ?? 0,
        reserved: row?.reserved ?? 0,
        budget: this.resourceBudget(ctx.tenantId, ctx.appId),
      },
    ];
  }

  reconcileItem(
    context: WorkflowContext,
    itemId: string,
    input: ReconcileItemInput,
  ): ReconcileItemResult {
    assertTenantContext(context);
    if (typeof itemId !== 'string' || itemId.trim().length === 0) {
      throw badRequest('INVALID_RECONCILIATION_ITEM', 'itemId is required');
    }
    const resolution = input?.resolution;
    if (
      resolution !== 'CONFIRMED_SUCCEEDED' &&
      resolution !== 'CONFIRMED_FAILED' &&
      resolution !== 'RETRY'
    ) {
      throw badRequest(
        'INVALID_RECONCILIATION_RESOLUTION',
        `Unsupported reconciliation resolution: ${String(resolution)}`,
      );
    }
    if (
      input.output !== undefined &&
      (!input.output || typeof input.output !== 'object' || Array.isArray(input.output))
    ) {
      throw badRequest('INVALID_RECONCILIATION_OUTPUT', 'output must be a JSON object');
    }
    if (
      input.error !== undefined &&
      (!input.error || typeof input.error !== 'object' || Array.isArray(input.error))
    ) {
      throw badRequest('INVALID_RECONCILIATION_ERROR', 'error must be a task error object');
    }
    if (
      input.idempotencyKey !== undefined &&
      (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0)
    ) {
      throw badRequest(
        'INVALID_RECONCILIATION_IDEMPOTENCY_KEY',
        'idempotencyKey must be a non-empty string',
      );
    }

    const at = this.timestamp();
    let contractViolation: { failures: unknown; message: string } | null = null;

    const result = runInTransaction(this.db, () => {
      const row = this.db
        .prepare(
          `SELECT * FROM reconciliation_items
           WHERE item_id = ? AND environment = ? AND tenant_id = ? AND app_id = ?`,
        )
        .get(itemId, this.environment, context.tenantId, context.appId) as
        | ReconciliationItemRow
        | undefined;
      if (!row) throw notFound('reconciliation item');
      const process = this.assertOwned(this.getProcessRow(row.process_id), context, 'process');

      if (row.status === 'RESOLVED') {
        const stored = parseJson<Record<string, unknown> | null>(row.resolution_json, null);
        const storedResolution =
          stored && typeof stored.resolution === 'string' ? stored.resolution : null;
        if (storedResolution !== resolution) {
          throw conflict(
            'RECONCILIATION_CONFLICT',
            'Reconciliation item already resolved with a different outcome',
          );
        }
        if (input.idempotencyKey !== undefined) {
          const storedKey =
            stored && typeof stored.idempotencyKey === 'string'
              ? stored.idempotencyKey
              : null;
          if (storedKey !== input.idempotencyKey) {
            throw conflict(
              'RECONCILIATION_CONFLICT',
              'Reconciliation item already resolved with a different idempotency key',
            );
          }
        }
        return {
          item: mapReconciliationItem(row),
          process: mapProcess(process),
          idempotent: true,
        };
      }
      if (row.status !== 'OPEN') {
        throw conflict(
          'RECONCILIATION_CONFLICT',
          `Reconciliation item is ${row.status} and cannot be resolved`,
        );
      }

      const task = this.assertOwned(this.getTaskRow(row.task_id), context, 'task');
      if (task.process_id !== process.id) {
        throw notFound('task');
      }

      if (row.kind === 'USAGE_UNKNOWN') {
        if (resolution === 'RETRY') {
          throw badRequest(
            'USAGE_RECONCILIATION_RETRY_FORBIDDEN',
            'USAGE_UNKNOWN reconciliation items cannot trigger RETRY; resolve the paired OUTCOME_UNKNOWN item instead',
          );
        }
        const usageResolutionPayload = {
          resolution,
          kind: 'USAGE_UNKNOWN',
          usageOnly: true,
          output: input.output ?? null,
          error: input.error ?? null,
          reason: input.reason ?? null,
          idempotencyKey: input.idempotencyKey ?? null,
        };
        const updatedUsage = this.db
          .prepare(
            `UPDATE reconciliation_items
             SET status = 'RESOLVED', resolution_json = ?, resolved_at = ?,
                 resolved_by = ?, updated_at = ?
             WHERE item_id = ? AND status = 'OPEN'`,
          )
          .run(
            stableJson(usageResolutionPayload),
            at,
            context.userId ?? null,
            at,
            row.item_id,
          );
        if (Number(updatedUsage.changes) !== 1) {
          throw conflict(
            'RECONCILIATION_CONFLICT',
            'Reconciliation item was resolved concurrently',
          );
        }
        this.addEvent(
          process.id,
          context,
          'reconciliation.resolved',
          {
            itemId: row.item_id,
            kind: row.kind,
            resolution,
            usageOnly: true,
            taskId: row.task_id,
            stepId: task.step_id,
            attempt: row.attempt,
            operationId: row.operation_id,
            reason: input.reason ?? null,
            idempotencyKey: input.idempotencyKey ?? null,
          },
          at,
        );
        const finalUsageRow = this.db
          .prepare('SELECT * FROM reconciliation_items WHERE item_id = ?')
          .get(row.item_id) as unknown as ReconciliationItemRow;
        const finalUsageProcess = this.getProcessRow(process.id)!;
        return {
          item: mapReconciliationItem(finalUsageRow),
          process: mapProcess(finalUsageProcess),
          idempotent: false,
        };
      }

      const cancelledAuditOnly =
        process.state === 'CANCELLED' && resolution === 'CONFIRMED_FAILED';
      if (process.state !== 'PENDING_RECONCILIATION' && !cancelledAuditOnly) {
        throw conflict(
          'INVALID_RECONCILIATION_STATE',
          `Process is ${process.state} and cannot resolve reconciliation items`,
          { processState: process.state, resolution },
        );
      }

      // Pre-validate output schema and downstream step input bindings BEFORE mutating any DB state.
      if (resolution === 'CONFIRMED_SUCCEEDED') {
        const definition = JSON.parse(process.definition_json) as WorkflowDefinition;
        const step = this.stepFor(definition, task.step_id);
        const candidateOutput = input.output ?? {};
        const pin = capabilityPinFor(process, task.step_id);
        const failures = task.capability_key
          ? this.capabilities.validateSchema(pin?.contract.outputSchema ?? {}, candidateOutput)
          : this.contracts.validate(
              isCapabilityStep(step) ? '' : step.outputSchema,
              candidateOutput,
            );
        if (failures.length > 0) {
          throw contractError(
            'CONTRACT_VIOLATION',
            `output violates ${pin?.ref ?? (isCapabilityStep(step) ? task.step_id : step.outputSchema)}`,
            { failures },
          );
        }
        if (step.next !== null) {
          const nextStep = this.stepFor(definition, step.next);
          if (isCapabilityStep(nextStep)) {
            const outputs = this.loadSucceededStepOutputs(process.id);
            outputs.set(step.id, candidateOutput);
            this.buildBoundInput(process, definition, nextStep, outputs);
          }
        }
      }

      const resolutionPayload = {
        resolution,
        output: input.output ?? null,
        error: input.error ?? null,
        reason: input.reason ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
      };
      const updated = this.db
        .prepare(
          `UPDATE reconciliation_items
           SET status = 'RESOLVED', resolution_json = ?, resolved_at = ?,
               resolved_by = ?, updated_at = ?
           WHERE item_id = ? AND status = 'OPEN'`,
        )
        .run(
          stableJson(resolutionPayload),
          at,
          context.userId ?? null,
          at,
          row.item_id,
        );
      if (Number(updated.changes) !== 1) {
        throw conflict(
          'RECONCILIATION_CONFLICT',
          'Reconciliation item was resolved concurrently',
        );
      }

      // Atomically settle the paired USAGE_UNKNOWN item for the same task attempt.
      if (row.kind === 'OUTCOME_UNKNOWN') {
        const pairedPayload = {
          resolution,
          linkedItemId: row.item_id,
          autoSettled: true,
          reason: input.reason ?? null,
          idempotencyKey: input.idempotencyKey ?? null,
        };
        this.db
          .prepare(
            `UPDATE reconciliation_items
             SET status = 'RESOLVED', resolution_json = ?, resolved_at = ?,
                 resolved_by = ?, updated_at = ?
             WHERE environment = ? AND tenant_id = ? AND app_id = ?
               AND task_id = ? AND attempt = ? AND kind = 'USAGE_UNKNOWN' AND status = 'OPEN'`,
          )
          .run(
            stableJson(pairedPayload),
            at,
            context.userId ?? null,
            at,
            this.environment,
            context.tenantId,
            context.appId,
            row.task_id,
            row.attempt,
          );
      }

      if (resolution === 'CONFIRMED_SUCCEEDED') {
        const output = input.output ?? {};
        const outputJson = stableJson(output);
        this.db
          .prepare(
            `UPDATE tasks
             SET state = 'SUCCEEDED', output_json = ?, error_json = NULL, updated_at = ?
             WHERE id = ?`,
          )
          .run(outputJson, at, task.id);
        this.addEvent(
          process.id,
          context,
          'task.succeeded',
          {
            taskId: task.id,
            stepId: task.step_id,
            taskType: task.task_type,
            attempt: task.attempt,
            operationId: task.operation_id,
            execution: null,
            usage: null,
            reconciled: true,
          },
          at,
        );
        this.db
          .prepare(
            `UPDATE processes
             SET state = 'RUNNING', current_step = ?, error_json = NULL, updated_at = ?
             WHERE id = ?`,
          )
          .run(task.step_id, at, process.id);
        const refreshed = this.getProcessRow(process.id)!;
        const definition = JSON.parse(refreshed.definition_json) as WorkflowDefinition;
        const step = this.stepFor(definition, task.step_id);
        const violation = this.advanceAfterStepSuccess(
          task,
          refreshed,
          definition,
          step,
          outputJson,
          context,
          at,
        );
        if (violation) contractViolation = violation;
      } else if (resolution === 'CONFIRMED_FAILED') {
        const resolvedError: TaskError = input.error ?? {
          code: 'RECONCILIATION_CONFIRMED_FAILED',
          message: input.reason ?? 'Reconciliation confirmed failure',
          retryable: false,
        };
        this.db
          .prepare(
            `UPDATE tasks SET state = 'FAILED', error_json = ?, updated_at = ? WHERE id = ?`,
          )
          .run(stableJson(resolvedError), at, task.id);
        this.addEvent(
          process.id,
          context,
          'task.failed',
          {
            taskId: task.id,
            stepId: task.step_id,
            taskType: task.task_type,
            attempt: task.attempt,
            operationId: task.operation_id,
            error: resolvedError,
            reconciled: true,
          },
          at,
        );
        if (process.state === 'PENDING_RECONCILIATION') {
          this.failProcess(process, resolvedError, at);
        } else {
          this.releaseProcessReservations(process.id);
        }
      } else {
        this.db
          .prepare(
            `UPDATE processes
             SET state = 'RUNNING', current_step = ?, error_json = NULL, updated_at = ?
             WHERE id = ?`,
          )
          .run(task.step_id, at, process.id);
        const refreshed = this.getProcessRow(process.id)!;
        const definition = JSON.parse(refreshed.definition_json) as WorkflowDefinition;
        const step = this.stepFor(definition, task.step_id);
        this.releaseProcessReservations(process.id);
        const enqueued = this.enqueueTask(
          refreshed,
          step,
          task.attempt + 1,
          task.input_json,
          at,
          at,
          task.storage_scope ?? null,
        );
        if (!enqueued.ok) {
          this.failProcess(refreshed, enqueued.error, at);
        } else {
          this.addEvent(
            process.id,
            context,
            'task.retry_scheduled',
            {
              stepId: task.step_id,
              failedAttempt: task.attempt,
              nextAttempt: task.attempt + 1,
              operationId: task.operation_id,
              availableAt: at,
              reconciled: true,
            },
            at,
          );
        }
      }

      this.addEvent(
        process.id,
        context,
        'reconciliation.resolved',
        {
          itemId: row.item_id,
          kind: row.kind,
          resolution,
          taskId: row.task_id,
          stepId: task.step_id,
          attempt: row.attempt,
          operationId: row.operation_id,
          reason: input.reason ?? null,
          idempotencyKey: input.idempotencyKey ?? null,
        },
        at,
      );

      const finalRow = this.db
        .prepare('SELECT * FROM reconciliation_items WHERE item_id = ?')
        .get(row.item_id) as unknown as ReconciliationItemRow;
      const finalProcess = this.getProcessRow(process.id)!;
      return {
        item: mapReconciliationItem(finalRow),
        process: mapProcess(finalProcess),
        idempotent: false,
      };
    });

    if (contractViolation) {
      const violation = contractViolation as { failures: unknown; message: string };
      throw contractError('CONTRACT_VIOLATION', violation.message, {
        failures: violation.failures,
      });
    }
    return result;
  }

  cancelProcess(
    processId: string,
    ctx: WorkflowContext,
    reason = 'cancelled by user',
    options: { sweep?: boolean } = {},
  ): ProcessRecord {
    assertTenantContext(ctx);
    if (options.sweep !== false) {
      this.sweepTimeouts({ tenantId: ctx.tenantId, appId: ctx.appId });
    }
    const at = this.timestamp();
    return runInTransaction(this.db, () => {
      const process = this.assertOwned(this.getProcessRow(processId), ctx, 'process');
      if (process.state === 'CANCELLED') return mapProcess(process);
      if (process.state !== 'RUNNING' && process.state !== 'PENDING_RECONCILIATION') {
        throw conflict('PROCESS_ALREADY_FINALIZED', `process is ${process.state}`);
      }
      const queuedTasks = this.db
        .prepare(`SELECT * FROM tasks WHERE process_id = ? AND state = 'QUEUED'`)
        .all(processId) as unknown as TaskRow[];
      for (const queued of queuedTasks) {
        this.chargeReservation(queued, { modelTokens: 0 });
        this.db
          .prepare(
            `UPDATE tasks SET state = 'CANCELLED', reserved_tokens = 0, updated_at = ?
             WHERE id = ? AND state = 'QUEUED'`,
          )
          .run(at, queued.id);
      }
      // Legacy leases (no worker session) keep the original immediate cancel
      // behavior. Session-bound leases may still be running on a worker, so
      // they keep their slot and reservation until report or deadline.
      const leasedTasks = this.db
        .prepare(`SELECT * FROM tasks WHERE process_id = ? AND state = 'LEASED'`)
        .all(processId) as unknown as TaskRow[];
      let leasedPending = 0;
      for (const leased of leasedTasks) {
        const effect = this.taskCapabilityEffect(process, leased);
        const externalWrite =
          effect !== null &&
          (effect.effects as { kind?: unknown } | null)?.kind === 'EXTERNAL_WRITE';
        if (externalWrite) {
          this.db
            .prepare(
              `UPDATE tasks SET cancel_requested_at = ?, updated_at = ?
               WHERE id = ? AND state = 'LEASED' AND cancel_requested_at IS NULL`,
            )
            .run(at, at, leased.id);
          this.createReconciliationItems(
            leased,
            process,
            {
              reason: 'CANCELLED_DURING_EXECUTION',
              capabilityRef: effect.ref,
              effects: effect.effects,
            },
            at,
          );
          leasedPending += 1;
        } else if (leased.session_id) {
          this.db
            .prepare(
              `UPDATE tasks SET cancel_requested_at = ?, updated_at = ?
               WHERE id = ? AND state = 'LEASED' AND cancel_requested_at IS NULL`,
            )
            .run(at, at, leased.id);
          leasedPending += 1;
        } else {
          this.chargeReservation(leased, { modelTokens: 0 });
          this.db
            .prepare(
              `UPDATE tasks SET state = 'CANCELLED', reserved_tokens = 0, updated_at = ?
               WHERE id = ? AND state = 'LEASED'`,
            )
            .run(at, leased.id);
        }
      }
      this.db
        .prepare(
          `UPDATE processes SET state = 'CANCELLED', current_step = NULL, error_json = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          stableJson({ code: 'CANCELLED', message: reason, retryable: false }),
          at,
          processId,
        );
      this.addEvent(
        processId,
        ctx,
        'process.cancelled',
        {
          reason,
          cancelledQueuedTasks: queuedTasks.map((task) => task.id),
          leasedTasksPending: leasedPending,
        },
        at,
      );
      if (leasedPending === 0) {
        this.releaseProcessReservations(processId);
      }
      return mapProcess(this.getProcessRow(processId)!);
    });
  }
}
