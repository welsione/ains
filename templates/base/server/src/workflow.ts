import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ContractRegistry } from './contracts.js';
import type { WorkflowRegistry } from './contracts.js';
import { HttpError, badRequest, conflict, contractError, notFound } from './errors.js';
import type {
  EventRecord,
  PolledTask,
  ProcessRecord,
  ProcessState,
  TaskError,
  TaskRecord,
  TaskReport,
  TaskState,
  WorkflowContext,
  WorkflowDefinition,
  WorkflowStep,
} from './types.js';

interface ProcessRow {
  id: string;
  tenant_id: string;
  app_id: string;
  workflow_id: string;
  workflow_version: number;
  definition_json: string;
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
  attempt: number;
  state: TaskState;
  input_json: string;
  output_json: string | null;
  error_json: string | null;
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
  process_id: string;
  tenant_id: string;
  app_id: string;
  type: string;
  payload_json: string;
  created_at: string;
}

export interface StartResult {
  process: ProcessRecord;
  idempotent: boolean;
}

export interface RuntimeOptions {
  db: DatabaseSync;
  registry: WorkflowRegistry;
  contracts: ContractRegistry;
  now?: () => Date;
}

export interface ReportResult {
  task: TaskRecord;
  process: ProcessRecord;
  duplicate: boolean;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`)
    .join(',')}}`;
}

function parseJson<T>(raw: string | null, fallback: T): T {
  return raw === null ? fallback : (JSON.parse(raw) as T);
}

function mapProcess(row: ProcessRow): ProcessRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    appId: row.app_id,
    workflowId: row.workflow_id,
    workflowVersion: row.workflow_version,
    definition: JSON.parse(row.definition_json) as WorkflowDefinition,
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
    attempt: row.attempt,
    state: row.state,
    input: parseJson<Record<string, unknown>>(row.input_json, {}),
    output: parseJson<unknown | null>(row.output_json, null),
    error: parseJson<TaskError | null>(row.error_json, null),
    workerId: row.worker_id,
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
    processId: row.process_id,
    tenantId: row.tenant_id,
    appId: row.app_id,
    type: row.type,
    payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
    createdAt: row.created_at,
  };
}

function contextWhere(ctx: WorkflowContext): [string, string] {
  return [ctx.tenantId, ctx.appId];
}

function assertContext(ctx: WorkflowContext): void {
  if (!ctx.tenantId?.trim() || !ctx.appId?.trim()) {
    throw badRequest('TENANT_CONTEXT_REQUIRED', 'tenantId and appId are required');
  }
}

export class WorkflowRuntime {
  private readonly db: DatabaseSync;
  private readonly registry: WorkflowRegistry;
  private readonly contracts: ContractRegistry;
  private readonly now: () => Date;

  constructor(options: RuntimeOptions) {
    this.db = options.db;
    this.registry = options.registry;
    this.contracts = options.contracts;
    this.now = options.now ?? (() => new Date());
  }

  private timestamp(): string {
    return this.now().toISOString();
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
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
        `INSERT INTO events (process_id, tenant_id, app_id, type, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(processId, ctx.tenantId, ctx.appId, type, stableJson(payload), at);
  }

  private getProcessRow(processId: string): ProcessRow | undefined {
    return this.db
      .prepare('SELECT * FROM processes WHERE id = ?')
      .get(processId) as ProcessRow | undefined;
  }

  private getTaskRow(taskId: string): (TaskRow & { trace_id: string; workflow_id: string; workflow_version: number }) | undefined {
    return this.db
      .prepare(
        `SELECT t.*, p.trace_id AS trace_id, p.workflow_id AS workflow_id, p.workflow_version AS workflow_version
         FROM tasks t JOIN processes p ON p.id = t.process_id
         WHERE t.id = ?`,
      )
      .get(taskId) as (TaskRow & { trace_id: string; workflow_id: string; workflow_version: number }) | undefined;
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

  private enqueueTask(
    process: ProcessRow,
    step: WorkflowStep,
    attempt: number,
    inputJson: string,
    availableAt: string,
    at: string,
  ): string {
    const taskId = randomUUID();
    this.db
      .prepare(
        `INSERT INTO tasks
          (id, process_id, tenant_id, app_id, step_id, task_type, attempt, state,
           input_json, output_json, error_json, worker_id, available_at, deadline_at,
           timeout_ms, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'QUEUED', ?, NULL, NULL, NULL, ?, NULL, ?, ?, ?)`,
      )
      .run(
        taskId,
        process.id,
        process.tenant_id,
        process.app_id,
        step.id,
        step.task,
        attempt,
        inputJson,
        availableAt,
        step.timeoutMs ?? 30_000,
        at,
        at,
      );
    this.addEvent(
      process.id,
      { tenantId: process.tenant_id, appId: process.app_id },
      'task.queued',
      { taskId, stepId: step.id, attempt, availableAt },
      at,
    );
    return taskId;
  }

  startProcess(params: {
    workflowId: string;
    version?: number;
    businessKey: string;
    input: unknown;
    context: WorkflowContext;
  }): StartResult {
    assertContext(params.context);
    if (!params.businessKey?.trim()) {
      throw badRequest('BUSINESS_KEY_REQUIRED', 'businessKey is required');
    }
    const definition = this.registry.get(params.workflowId, params.version);
    this.contracts.assertValid(definition.inputSchema, params.input, 'workflow input');

    const inputJson = stableJson(params.input);
    const at = this.timestamp();
    const { tenantId, appId } = params.context;

    return this.transaction(() => {
      const existing = this.db
        .prepare(
          `SELECT * FROM processes
           WHERE tenant_id = ? AND app_id = ? AND workflow_id = ? AND business_key = ?`,
        )
        .get(tenantId, appId, params.workflowId, params.businessKey) as ProcessRow | undefined;

      if (existing) {
        if (existing.input_json !== inputJson) {
          throw conflict(
            'IDEMPOTENCY_KEY_REUSED',
            'businessKey was already used with a different input',
            { processId: existing.id },
          );
        }
        return { process: mapProcess(existing), idempotent: true };
      }

      const processId = randomUUID();
      const traceId = randomUUID();
      const firstStep = definition.steps[0];
      this.db
        .prepare(
          `INSERT INTO processes
            (id, tenant_id, app_id, workflow_id, workflow_version, definition_json,
             business_key, state, current_step, input_json, output_json, error_json,
             trace_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'RUNNING', ?, ?, NULL, NULL, ?, ?, ?)`,
        )
        .run(
          processId,
          tenantId,
          appId,
          definition.id,
          definition.version,
          stableJson(definition),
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
        { workflowId: definition.id, workflowVersion: definition.version },
        at,
      );

      const process = this.getProcessRow(processId)!;
      this.enqueueTask(process, firstStep, 1, inputJson, at, at);
      return { process: mapProcess(this.getProcessRow(processId)!), idempotent: false };
    });
  }

  pollTask(params: {
    workerId: string;
    taskTypes: string[];
    context: WorkflowContext;
  }): PolledTask | null {
    assertContext(params.context);
    if (!params.workerId?.trim()) {
      throw badRequest('WORKER_ID_REQUIRED', 'workerId is required');
    }
    this.sweepTimeouts();

    const [tenantId, appId] = contextWhere(params.context);
    const types = params.taskTypes ?? [];
    const nowIso = this.timestamp();

    return this.transaction(() => {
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

      const deadlineAt = new Date(
        this.now().getTime() + row.timeout_ms,
      ).toISOString();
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
        { taskId: row.id, stepId: row.step_id, attempt: row.attempt, workerId: params.workerId },
        nowIso,
      );

      return {
        id: row.id,
        processId: row.process_id,
        stepId: row.step_id,
        taskType: row.task_type,
        attempt: row.attempt,
        input: parseJson<Record<string, unknown>>(row.input_json, {}),
        deadlineAt,
        traceId: row.trace_id,
        workflowId: row.workflow_id,
        workflowVersion: row.workflow_version,
      };
    });
  }

  reportTask(
    taskId: string,
    report: TaskReport,
    ctx: WorkflowContext,
  ): ReportResult {
    assertContext(ctx);
    this.contracts.assertValid('task-report', report, 'task report');
    this.sweepTimeouts();

    let contractViolation: { failures: unknown; message: string } | null = null;

    const result = this.transaction(() => {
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
        const error = report.error!;
        this.failTask(task, process, step, error, { timedOut: false }, at);
        return {
          task: mapTask(this.getTaskRow(task.id)!),
          process: mapProcess(this.getProcessRow(process.id)!),
          duplicate: false,
        };
      }

      const failures = this.contracts.validate(step.outputSchema, report.output);
      if (failures.length > 0) {
        const error: TaskError = {
          code: 'CONTRACT_VIOLATION',
          message: `output violates ${step.outputSchema}`,
          retryable: false,
        };
        this.failTask(task, process, step, error, { timedOut: false }, at);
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
          `UPDATE tasks SET state = 'SUCCEEDED', output_json = ?, error_json = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(outputJson, at, task.id);
      this.addEvent(
        process.id,
        ctx,
        'task.succeeded',
        { taskId: task.id, stepId: task.step_id, attempt: task.attempt },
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
        this.enqueueTask(process, nextStep, 1, outputJson, at, at);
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
        (contractViolation as { failures: unknown }).failures,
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
  ): void {
    const taskState: TaskState = options.timedOut ? 'TIMED_OUT' : 'FAILED';
    this.db
      .prepare(
        `UPDATE tasks SET state = ?, error_json = ?, updated_at = ? WHERE id = ?`,
      )
      .run(taskState, stableJson(error), at, task.id);
    this.addEvent(
      process.id,
      { tenantId: process.tenant_id, appId: process.app_id },
      options.timedOut ? 'task.timed_out' : 'task.failed',
      { taskId: task.id, stepId: task.step_id, attempt: task.attempt, error },
      at,
    );

    const maxAttempts = step.retry?.maxAttempts ?? 1;
    const canRetry = error.retryable && task.attempt < maxAttempts;
    if (canRetry) {
      const backoffMs = (step.retry?.backoffMs ?? 0) * 2 ** (task.attempt - 1);
      const availableAt = new Date(this.now().getTime() + backoffMs).toISOString();
      this.enqueueTask(process, step, task.attempt + 1, task.input_json, availableAt, at);
      this.addEvent(
        process.id,
        { tenantId: process.tenant_id, appId: process.app_id },
        'task.retry_scheduled',
        { stepId: task.step_id, failedAttempt: task.attempt, nextAttempt: task.attempt + 1, availableAt },
        at,
      );
      this.db
        .prepare('UPDATE processes SET updated_at = ? WHERE id = ?')
        .run(at, process.id);
      return;
    }

    this.db
      .prepare(
        `UPDATE processes
         SET state = 'FAILED', error_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(stableJson(error), at, process.id);
    this.addEvent(process.id, { tenantId: process.tenant_id, appId: process.app_id }, 'process.failed', { error }, at);
  }

  sweepTimeouts(): void {
    const nowIso = this.timestamp();
    const expired = this.db
      .prepare(
        `SELECT id FROM tasks WHERE state = 'LEASED' AND deadline_at IS NOT NULL AND deadline_at <= ?`,
      )
      .all(nowIso) as Array<{ id: string }>;

    for (const item of expired) {
      this.transaction(() => {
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
        this.failTask(task, process, step, error, { timedOut: true }, nowIso);
      });
    }
  }

  getProcess(processId: string, ctx: WorkflowContext): {
    process: ProcessRecord;
    tasks: TaskRecord[];
    events: EventRecord[];
  } {
    assertContext(ctx);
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
    assertContext(ctx);
    this.sweepTimeouts();
    return mapProcess(this.assertOwned(this.getProcessRow(processId), ctx, 'process'));
  }

  listProcesses(ctx: WorkflowContext): ProcessRecord[] {
    assertContext(ctx);
    this.sweepTimeouts();
    const rows = this.db
      .prepare(
        `SELECT * FROM processes WHERE tenant_id = ? AND app_id = ?
         ORDER BY created_at DESC LIMIT 100`,
      )
      .all(ctx.tenantId, ctx.appId) as unknown as ProcessRow[];
    return rows.map(mapProcess);
  }

  cancelProcess(processId: string, ctx: WorkflowContext, reason = 'cancelled by user'): ProcessRecord {
    assertContext(ctx);
    this.sweepTimeouts();
    const at = this.timestamp();
    return this.transaction(() => {
      const process = this.assertOwned(this.getProcessRow(processId), ctx, 'process');
      if (process.state === 'CANCELLED') return mapProcess(process);
      if (process.state !== 'RUNNING') {
        throw conflict('PROCESS_ALREADY_FINALIZED', `process is ${process.state}`);
      }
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
