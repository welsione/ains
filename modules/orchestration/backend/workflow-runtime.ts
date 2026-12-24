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
import type { DatabaseConnection } from '../../../foundation/runtime/server/database.js';
import { runInTransaction } from '../../../foundation/runtime/server/database.js';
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

export interface HeartbeatStoreLike {
  touch(context: TenantContext, workerId: string, taskTypes: string[], at: string): void;
}

export interface CapabilityRegistryLike {
  getByRef(ref: string): CapabilityDefinition;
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
  available_at: string;
  deadline_at: string | null;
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
  ): EnqueueResult {
    let capabilityKey: string | null = null;
    let capabilityVersion: number | null = null;
    let operationId: string | null = null;
    let reservedTokens = 0;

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
           available_at, deadline_at, timeout_ms, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'QUEUED', ?, NULL, NULL, NULL, NULL, ?, NULL, ?, NULL, ?, ?, ?)`,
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
         WHERE id = ? AND state = 'RUNNING'`,
      )
      .run(stableJson(error), at, process.id);
    if (Number(updated.changes) === 1) {
      this.addEvent(
        process.id,
        { tenantId: process.tenant_id, appId: process.app_id },
        'process.failed',
        { error },
        at,
      );
    }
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
    this.sweepTimeouts();

    const { tenantId, appId } = params.context;
    const types = params.taskTypes ?? [];
    const nowIso = this.timestamp();

    return runInTransaction(this.db, () => {
      this.heartbeatStore?.touch(
        { tenantId, appId },
        params.workerId,
        Array.from(new Set(types)).sort(),
        nowIso,
      );

      const typeClause = types.length
        ? `AND t.task_type IN (${types.map(() => '?').join(', ')})`
        : '';
      const row = this.db
        .prepare(
          `SELECT t.*, p.trace_id AS trace_id, p.workflow_id AS workflow_id,
                  p.workflow_version AS workflow_version
           FROM tasks t JOIN processes p ON p.id = t.process_id
           WHERE t.tenant_id = ? AND t.app_id = ? AND t.state = 'QUEUED'
             AND t.available_at <= ? ${typeClause}
           ORDER BY t.available_at ASC, t.created_at ASC
           LIMIT 1`,
        )
        .get(tenantId, appId, nowIso, ...types) as
        | (TaskRow & { trace_id: string; workflow_id: string; workflow_version: number })
        | undefined;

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
    this.sweepTimeouts();

    let contractViolation: { failures: unknown; message: string } | null = null;

    const result = runInTransaction(this.db, () => {
      const task = this.assertOwned(this.getTaskRow(taskId), ctx, 'task');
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

      const at = this.timestamp();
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

      if (step.next === null) {
        this.db
          .prepare(
            `UPDATE processes
             SET state = 'COMPLETED', current_step = NULL, output_json = ?, error_json = NULL, updated_at = ?
             WHERE id = ?`,
          )
          .run(outputJson, at, process.id);
        this.addEvent(process.id, ctx, 'process.completed', {}, at);
      } else {
        const nextStep = this.stepFor(definition, step.next);
        this.db
          .prepare(
            `UPDATE processes SET current_step = ?, updated_at = ? WHERE id = ?`,
          )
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
            contractViolation = {
              failures: (error as { details?: unknown }).details ?? [],
              message: taskError.message,
            };
            return {
              task: mapTask(this.getTaskRow(task.id)!),
              process: mapProcess(this.getProcessRow(process.id)!),
              duplicate: false,
            };
          }
        }

        const enqueued = this.enqueueTask(process, nextStep, 1, nextInputJson, at, at);
        if (!enqueued.ok) this.failProcess(process, enqueued.error, at);
      }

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

  sweepTimeouts(): void {
    const nowIso = this.timestamp();
    const expired = this.db
      .prepare(
        `SELECT id FROM tasks WHERE state = 'LEASED' AND deadline_at IS NOT NULL AND deadline_at <= ?`,
      )
      .all(nowIso) as Array<{ id: string }>;

    for (const item of expired) {
      runInTransaction(this.db, () => {
        const task = this.getTaskRow(item.id);
        if (!task || task.state !== 'LEASED') return;
        const process = this.getProcessRow(task.process_id);
        if (!process || process.state !== 'RUNNING') return;
        const definition = JSON.parse(process.definition_json) as WorkflowDefinition;
        const step = this.stepFor(definition, task.step_id);
        const error: TaskError = {
          code: 'TASK_TIMEOUT',
          message: `task exceeded ${task.timeout_ms}ms timeout`,
          retryable: true,
        };
        this.chargeReservation(task, null);
        this.failTask(task, process, step, error, { timedOut: true }, nowIso);
      });
    }
  }

  getProcess(processId: string, ctx: WorkflowContext): {
    process: ProcessRecord;
    tasks: TaskRecord[];
    events: EventRecord[];
  } {
    assertTenantContext(ctx);
    this.sweepTimeouts();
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
    this.sweepTimeouts();
    return mapProcess(this.assertOwned(this.getProcessRow(processId), ctx, 'process'));
  }

  listProcesses(ctx: WorkflowContext): ProcessRecord[] {
    assertTenantContext(ctx);
    this.sweepTimeouts();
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

  cancelProcess(processId: string, ctx: WorkflowContext, reason = 'cancelled by user'): ProcessRecord {
    assertTenantContext(ctx);
    this.sweepTimeouts();
    const at = this.timestamp();
    return runInTransaction(this.db, () => {
      const process = this.assertOwned(this.getProcessRow(processId), ctx, 'process');
      if (process.state === 'CANCELLED') return mapProcess(process);
      if (process.state !== 'RUNNING') {
        throw conflict('PROCESS_ALREADY_FINALIZED', `process is ${process.state}`);
      }
      this.releaseProcessReservations(processId);
      this.db
        .prepare(
          `UPDATE tasks SET state = 'CANCELLED', updated_at = ?
           WHERE process_id = ? AND state IN ('QUEUED', 'LEASED')`,
        )
        .run(at, processId);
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
      this.addEvent(processId, ctx, 'process.cancelled', { reason }, at);
      return mapProcess(this.getProcessRow(processId)!);
    });
  }
}
