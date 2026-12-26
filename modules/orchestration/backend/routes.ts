import type { FastifyInstance, FastifyRequest } from 'fastify';
import { HttpError, notFound } from '../../../foundation/runtime/core/errors.js';
import { contextFromRequest, ok } from '../../../foundation/runtime/server/http.js';
import type { AuthenticatedContext } from '../../../foundation/runtime/server/auth.js';
import type { DatabaseConnection } from '../../../foundation/runtime/server/database.js';
import type { ContractRegistry } from '../../../foundation/runtime/contracts/schema-registry.js';
import type { TenantContext } from '../../../foundation/runtime/core/context.js';
import {
  isCapabilityDefinition,
  isCapabilityStep,
  type CapabilityDefinition,
  type ProcessRecord,
  type WorkflowDefinition,
} from './types.js';
import type { ReconcileItemInput, WorkflowRuntime } from './workflow-runtime.js';
import type { WorkflowRegistry } from './workflow-registry.js';
import type { WorkerSessionService } from './sessions.js';
import type { PolicyManagementService } from './management.js';
import type { TaskReportV2 } from '../../../.ains/generated/modules/orchestration/contracts/task-report/v2.js';
import {
  buildWorkflowManagement,
  type ServiceNodeProjection,
} from './management.js';
import type { StartProcessV1 } from '../../../.ains/generated/modules/orchestration/contracts/start-process/v1.js';

export interface OrchestrationRouteDependencies {
  runtime: WorkflowRuntime;
  registry: WorkflowRegistry;
  contracts: ContractRegistry;
  capabilities: { getByRef(ref: string): CapabilityDefinition };
  serviceNodes: (context: TenantContext) => ServiceNodeProjection;
  db: DatabaseConnection;
  sessions?: WorkerSessionService;
  management?: PolicyManagementService;
}

function authenticateWorker(
  sessions: WorkerSessionService,
  request: FastifyRequest,
) {
  return sessions.authenticate(contextFromRequest(request));
}

function sourceHost(sourceUrl: unknown): string {
  if (typeof sourceUrl !== 'string') return '';
  try {
    return new URL(sourceUrl).hostname;
  } catch {
    return '';
  }
}

function displayTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

function processSummary(process: ProcessRecord) {
  const input = process.input as { orderId?: unknown; sourceUrl?: unknown };
  return {
    processId: process.id,
    tenantId: process.tenantId,
    appId: process.appId,
    workflowId: process.workflowId,
    workflowVersion: process.workflowVersion,
    businessKey: process.businessKey,
    orderId: typeof input.orderId === 'string' ? input.orderId : process.businessKey,
    sourceHost: sourceHost(input.sourceUrl),
    state: process.state,
    currentStep: process.currentStep,
    createdAt: process.createdAt,
    updatedAt: process.updatedAt,
    updatedLabel: displayTime(process.updatedAt),
    errorCode: process.error?.code ?? null,
    errorMessage: process.error?.message ?? null,
    traceId: process.traceId,
  };
}


function requireOperator(context: AuthenticatedContext): void {
  if (!context.roles?.includes('operator')) {
    throw new HttpError(403, 'OPERATOR_FORBIDDEN', 'Operator role required');
  }
}

function requestBody(request: FastifyRequest): Record<string, unknown> {
  return (request.body ?? {}) as Record<string, unknown>;
}

export type RegisterOrchestrationRoutes = (
  app: FastifyInstance,
  dependencies: OrchestrationRouteDependencies,
) => void;

export function registerOrchestrationRoutes(
  app: FastifyInstance,
  dependencies: OrchestrationRouteDependencies,
): void {
  const { runtime, registry, contracts, capabilities, serviceNodes, db, sessions, management } = dependencies;

  app.get('/api/resources', async (request) => {
    const context = contextFromRequest(request);
    return ok({
      tenantId: context.tenantId,
      appId: context.appId,
      items: runtime.getResourceUsage(context),
    });
  });

  app.get('/api/workflows', async (request) => {
    const context = contextFromRequest(request);
    return ok(
      buildWorkflowManagement({
        db,
        registry,
        capabilities,
        serviceNodes: serviceNodes(context),
        context,
      }),
    );
  });

  app.get('/api/processes', async (request) => {
    const context = contextFromRequest(request);
    const items = runtime.listProcesses(context).map(processSummary);
    return ok({ items, total: items.length });
  });

  app.post('/api/processes', async (request, reply) => {
    const context = contextFromRequest(request);
    const body = requestBody(request);
    contracts.assertValid('start-process.v1', body, 'run workflow request');
    const requestBodyValue = body as unknown as StartProcessV1;
    const result = runtime.startProcess({
      workflowId: requestBodyValue.workflowId,
      version: requestBodyValue.version,
      businessKey: requestBodyValue.businessKey,
      input: requestBodyValue.input,
      context,
    });
    reply.code(result.idempotent ? 200 : 201);
    return ok({
      ...processSummary(result.process),
      idempotent: result.idempotent,
      resolved: result.process.resolved
        ? {
            definitionDigest: result.process.resolved.definitionDigest,
            resolvedAt: result.process.resolved.resolvedAt,
            capabilities: result.process.resolved.capabilities.map((pin) => ({
              stepId: pin.stepId,
              ref: pin.ref,
              contractDigest: pin.contractDigest,
            })),
          }
        : null,
    });
  });

  app.get('/api/processes/:id', async (request) => {
    const context = contextFromRequest(request);
    const { id } = request.params as { id: string };
    const detail = runtime.getProcess(id, context);
    return ok({
      process: {
        ...processSummary(detail.process),
        input: detail.process.input,
        output: detail.process.output,
        resolved: detail.process.resolved,
      },
      workflow: {
        id: detail.process.workflowId,
        version: detail.process.workflowVersion,
        definition: detail.process.definition,
      },
      tasks: detail.tasks.map((task) => ({
        taskId: task.id,
        stepId: task.stepId,
        taskType: task.taskType,
        capabilityKey: task.capabilityKey,
        capabilityVersion: task.capabilityVersion,
        operationId: task.operationId,
        attempt: task.attempt,
        state: task.state,
        workerId: task.workerId,
        availableAt: task.availableAt,
        deadlineAt: task.deadlineAt,
        queueDeadlineAt: task.queueDeadlineAt,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        input: task.input,
        output: task.output,
        error: task.error,
        execution: task.execution,
        usage: task.usage,
        reservedTokens: task.reservedTokens,
      })),
      events: detail.events.map((event) => ({
        id: event.id,
        eventId: event.eventId,
        schemaVersion: event.schemaVersion,
        type: event.type,
        payload: event.payload,
        occurredAt: event.occurredAt,
        createdAt: event.createdAt,
      })),
    });
  });

  app.post('/api/processes/:id/cancel', async (request) => {
    const context = contextFromRequest(request);
    const { id } = request.params as { id: string };
    const reason = (requestBody(request).reason as string | undefined) ?? 'cancelled by user';
    const process = runtime.cancelProcess(id, context, reason);
    return ok(processSummary(process));
  });

  if (sessions) {
    app.post('/api/v2/worker-sessions', async (request) => {
      const worker = authenticateWorker(sessions, request);
      return ok(sessions.register(worker, requestBody(request)));
    });

    app.put('/api/v2/worker-sessions/:id/heartbeat', async (request) => {
      const worker = authenticateWorker(sessions, request);
      const { id } = request.params as { id: string };
      return ok(sessions.heartbeat(worker, id, requestBody(request)));
    });

    app.post('/api/v2/worker-sessions/:id/close', async (request) => {
      const worker = authenticateWorker(sessions, request);
      const { id } = request.params as { id: string };
      return ok(sessions.close(worker, id, requestBody(request)));
    });

    app.post('/api/v2/worker-sessions/:id/poll', async (request) => {
      const worker = authenticateWorker(sessions, request);
      const { id } = request.params as { id: string };
      const controller = new AbortController();
      const onClose = () => {
        if (!request.raw.complete) controller.abort();
      };
      request.raw.on('close', onClose);
      try {
        return ok(
          await sessions.pollWait(worker, id, requestBody(request), controller.signal),
        );
      } finally {
        request.raw.off('close', onClose);
      }
    });

    app.post('/api/v2/tasks/:taskId/report', async (request) => {
      const worker = authenticateWorker(sessions, request);
      const { taskId } = request.params as { taskId: string };
      const body = requestBody(request);
      sessions.assertReportAccess(worker, taskId, body.sessionId);
      const result = runtime.reportTaskV2(taskId, body as unknown as TaskReportV2, worker.context);
      return ok({
        accepted: true,
        duplicate: result.duplicate,
        task: {
          taskId: result.task.id,
          attempt: result.task.attempt,
          state: result.task.state,
          capabilityKey: result.task.capabilityKey,
          operationId: result.task.operationId,
          output: result.task.output,
          error: result.task.error,
          execution: result.task.execution,
          usage: result.task.usage,
        },
        process: processSummary(result.process),
      });
    });

    app.get('/api/v2/instances', async (request) => {
      const context = contextFromRequest(request);
      const query = request.query as { serviceId?: string };
      return ok(sessions.listInstances(context, query.serviceId));
    });

    app.get('/api/v2/tasks/:id/eligibility', async (request) => {
      const context = contextFromRequest(request);
      const { id } = request.params as { id: string };
      const row = db
        .prepare(
          `SELECT id, state, attempt, capability_key, capability_version, queue_deadline_at,
                  last_diagnosis_json, error_json, process_id
           FROM tasks WHERE id = ? AND tenant_id = ? AND app_id = ?`,
        )
        .get(id, context.tenantId, context.appId) as
        | {
            id: string;
            state: string;
            attempt: number;
            capability_key: string | null;
            capability_version: number | null;
            queue_deadline_at: string | null;
            last_diagnosis_json: string | null;
            error_json: string | null;
            process_id: string;
          }
        | undefined;
      if (!row) throw notFound('task');
      const observedAt = sessions.observedAt();
      const ref =
        row.capability_key && row.capability_version !== null
          ? `${row.capability_key}@${row.capability_version}`
          : null;
      const diagnosis = ref ? sessions.diagnoseCapability(ref, context) : null;
      const queueExpired =
        row.queue_deadline_at !== null && row.queue_deadline_at <= observedAt;
      const error = row.error_json
        ? (JSON.parse(row.error_json) as { code?: string })
        : null;
      const lastDiagnosis = row.last_diagnosis_json
        ? (JSON.parse(row.last_diagnosis_json) as unknown)
        : null;
      let reason: string | null = null;
      if (row.state !== 'QUEUED') {
        reason = error?.code ?? 'TASK_NOT_QUEUED';
      } else if (queueExpired) {
        reason = 'QUEUE_WAIT_EXCEEDED';
      } else if (diagnosis) {
        reason = diagnosis.reason;
      } else {
        reason = 'UNSUPPORTED_TASK';
      }
      const dispatchable =
        row.state === 'QUEUED' && !queueExpired && Boolean(diagnosis?.dispatchable);
      return ok({
        taskId: row.id,
        ref,
        taskState: row.state,
        attempt: row.attempt,
        observedAt,
        queueDeadlineAt: row.queue_deadline_at,
        dispatchable,
        reason: dispatchable ? null : reason,
        candidates: diagnosis?.candidates ?? 0,
        ready: diagnosis?.ready ?? 0,
        availableSlots: diagnosis?.availableSlots ?? 0,
        excluded: diagnosis?.excluded ?? [],
        errorCode:
          row.state === 'QUEUED' && !queueExpired ? null : (error?.code ?? null),
        lastDiagnosis,
      });
    });

    app.post('/api/v2/reconciliation/:itemId/resolve', async (request) => {
      const context = contextFromRequest(request);
      requireOperator(context);
      const { itemId } = request.params as { itemId: string };
      return ok(
        runtime.reconcileItem(
          context,
          itemId,
          requestBody(request) as unknown as ReconcileItemInput,
        ),
      );
    });

    app.get('/api/v2/reconciliation', async (request) => {
      const context = contextFromRequest(request);
      const rows = db
        .prepare(
          `SELECT item_id, process_id, task_id, attempt, operation_id, capability_key,
                  capability_version, kind, reason, evidence_json, status,
                  resolution_json, resolved_at, resolved_by, created_at, updated_at
           FROM reconciliation_items
           WHERE environment = ? AND tenant_id = ? AND app_id = ?
           ORDER BY id DESC LIMIT 200`,
        )
        .all(
          sessions.environmentName(),
          context.tenantId,
          context.appId,
        ) as Array<{
        item_id: string;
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
      }>;
      return ok({
        items: rows.map((row) => {
          const resolution = row.resolution_json
            ? (JSON.parse(row.resolution_json) as Record<string, unknown>)
            : null;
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
            evidence: row.evidence_json ? JSON.parse(row.evidence_json) : null,
            status: row.status,
            resolution:
              resolution && typeof resolution.resolution === 'string'
                ? resolution.resolution
                : null,
            resolutionDetails: resolution,
            resolvedAt: row.resolved_at,
            resolvedBy: row.resolved_by,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
          };
        }),
      });
    });
  }

  if (management) {
    app.get('/api/v2/capabilities', async (request) => {
      const context = contextFromRequest(request);
      const query = request.query as { q?: string };
      return ok({ items: management.listCapabilities(context, query.q) });
    });

    app.get('/api/v2/capabilities/:ref/impact', async (request) => {
      const context = contextFromRequest(request);
      const { ref } = request.params as { ref: string };
      const decoded = decodeURIComponent(ref);
      return ok(management.capabilityImpact(decoded, context));
    });

    app.get('/api/v2/capabilities/:ref', async (request) => {
      const context = contextFromRequest(request);
      const { ref } = request.params as { ref: string };
      const decoded = decodeURIComponent(ref);
      return ok(management.getCapability(decoded, context));
    });

    app.post('/api/v2/changes/preview', async (request) => {
      const context = contextFromRequest(request);
      requireOperator(context);
      return ok(management.previewChange(context.userId ?? 'operator', context, requestBody(request)));
    });

    app.post('/api/v2/changes', async (request) => {
      const context = contextFromRequest(request);
      requireOperator(context);
      return ok(management.applyChange(context.userId ?? 'operator', context, requestBody(request)));
    });

    app.get('/api/v2/audit-events', async (request) => {
      const context = contextFromRequest(request);
      const query = request.query as {
        targetType?: string;
        targetId?: string;
        type?: string;
        actor?: string;
        limit?: string;
      };
      const limit = query.limit === undefined ? undefined : Number(query.limit);
      return ok({
        items: management.listAuditEvents(context, {
          targetType: query.targetType,
          targetId: query.targetId,
          type: query.type,
          actor: query.actor,
          limit: Number.isFinite(limit) ? limit : undefined,
        }),
      });
    });
  }
}

export function workflowContextForResponse(definition: WorkflowDefinition) {
  return {
    id: definition.id,
    version: definition.version,
    title: definition.title,
    mode: isCapabilityDefinition(definition) ? 'capabilities' : 'legacy',
    steps: definition.steps.map((step) =>
      isCapabilityStep(step)
        ? {
            id: step.id,
            title: step.title,
            use: step.use,
            input: step.input,
            next: step.next,
          }
        : {
            id: step.id,
            title: step.title,
            task: step.task,
            next: step.next,
          },
    ),
  };
}
