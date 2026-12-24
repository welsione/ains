import type { FastifyInstance, FastifyRequest } from 'fastify';
import { badRequest } from '../../../foundation/runtime/core/errors.js';
import { contextFromRequest, ok } from '../../../foundation/runtime/server/http.js';
import type { DatabaseConnection } from '../../../foundation/runtime/server/database.js';
import type { ContractRegistry } from '../../../foundation/runtime/contracts/schema-registry.js';
import type { TenantContext } from '../../../foundation/runtime/core/context.js';
import {
  isCapabilityDefinition,
  isCapabilityStep,
  type CapabilityDefinition,
  type ProcessRecord,
  type TaskReport,
  type WorkflowDefinition,
} from './types.js';
import type { WorkflowRuntime } from './workflow-runtime.js';
import type { WorkflowRegistry } from './workflow-registry.js';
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
  const { runtime, registry, contracts, capabilities, serviceNodes, db } = dependencies;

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

  app.post('/api/tasks/poll', async (request) => {
    const context = contextFromRequest(request);
    const body = requestBody(request);
    const workerId = body.workerId;
    if (typeof workerId !== 'string' || !workerId.trim()) {
      throw badRequest('WORKER_ID_REQUIRED', 'workerId is required');
    }
    const taskTypes = Array.isArray(body.taskTypes)
      ? body.taskTypes.filter((item): item is string => typeof item === 'string')
      : [];
    const task = runtime.pollTask({ workerId, taskTypes, context });
    return ok({ task });
  });

  app.post('/api/tasks/:taskId/report', async (request) => {
    const context = contextFromRequest(request);
    const { taskId } = request.params as { taskId: string };
    const report = requestBody(request) as unknown as TaskReport;
    const result = runtime.reportTask(taskId, report, context);
    return ok({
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

  app.get('/api/debug/queue', async (request) => {
    const context = contextFromRequest(request);
    const rows = db
      .prepare(
        `SELECT t.id AS taskId, t.step_id AS stepId, t.task_type AS taskType,
                t.capability_key AS capabilityKey, t.capability_version AS capabilityVersion,
                t.operation_id AS operationId, t.attempt, t.state,
                t.worker_id AS workerId, t.deadline_at AS deadlineAt, t.reserved_tokens AS reservedTokens
         FROM tasks t WHERE t.tenant_id = ? AND t.app_id = ?
         ORDER BY t.created_at DESC LIMIT 100`,
      )
      .all(context.tenantId, context.appId);
    return ok({ tasks: rows });
  });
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
