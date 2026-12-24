import type { TenantContext } from '../../../foundation/runtime/core/context.js';
import type { DatabaseConnection } from '../../../foundation/runtime/server/database.js';
import {
  isCapabilityStep,
  type CapabilityDefinition,
  type WorkflowDefinition,
} from './types.js';
import type { WorkflowManagementResponseV1 } from '../../../.ains/generated/modules/orchestration/contracts/workflow-management-response/v1.js';
import type { WorkflowManagementItemV1 } from '../../../.ains/generated/modules/orchestration/contracts/workflow-management-item/v1.js';
import type { WorkflowManagementStepViewV1 } from '../../../.ains/generated/modules/orchestration/contracts/workflow-management-step-view/v1.js';
import type { WorkflowServiceViewV1 } from '../../../.ains/generated/modules/orchestration/contracts/workflow-service-view/v1.js';
import type { WorkflowInstanceSummaryV1 } from '../../../.ains/generated/modules/orchestration/contracts/workflow-instance-summary/v1.js';
import type { ServiceStatusV1 } from '../../../.ains/generated/modules/governance/contracts/service-status/v1.js';

export interface ServiceNodeProjectionItem {
  serviceId: string;
  title: string;
  status: ServiceStatusV1;
}

export interface ServiceNodeProjection {
  items: ServiceNodeProjectionItem[];
}

export interface CapabilityLookup {
  getByRef(ref: string): CapabilityDefinition;
}

export interface WorkflowDefinitionSource {
  list(): WorkflowDefinition[];
}

export interface BuildWorkflowManagementOptions {
  db: DatabaseConnection;
  registry: WorkflowDefinitionSource;
  capabilities: CapabilityLookup;
  serviceNodes: ServiceNodeProjection;
  context: TenantContext;
}

const LEGACY_TASK_SERVICE: Record<string, string> = {
  scrape: 'crawler-service',
  analyze: 'agent-service',
  persist: 'business-service',
};

export function buildWorkflowManagement(
  options: BuildWorkflowManagementOptions,
): WorkflowManagementResponseV1 {
  const { db, registry, capabilities, serviceNodes, context } = options;
  const statusById = new Map(serviceNodes.items.map((node) => [node.serviceId, node.status]));
  const titleById = new Map(serviceNodes.items.map((node) => [node.serviceId, node.title]));
  const serviceStatus = (serviceId: string): ServiceStatusV1 =>
    statusById.get(serviceId) ?? 'OFFLINE';
  const serviceTitle = (serviceId: string): string =>
    titleById.get(serviceId) ?? serviceId;

  const definitions = registry.list();
  const latestById = new Map<string, number>();
  for (const definition of definitions) {
    latestById.set(
      definition.id,
      Math.max(latestById.get(definition.id) ?? 0, definition.version),
    );
  }

  const instanceRows = db
    .prepare(
      `SELECT workflow_id, workflow_version, state, COUNT(*) AS count FROM processes
       WHERE tenant_id = ? AND app_id = ?
       GROUP BY workflow_id, workflow_version, state`,
    )
    .all(context.tenantId, context.appId) as Array<{
    workflow_id: string;
    workflow_version: number;
    state: string;
    count: number;
  }>;
  const countsByRef = new Map<string, WorkflowInstanceSummaryV1>();
  for (const row of instanceRows) {
    const ref = `${row.workflow_id}@${row.workflow_version}`;
    const counts = countsByRef.get(ref) ?? {
      total: 0,
      running: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    };
    const count = Number(row.count);
    counts.total += count;
    if (row.state === 'RUNNING') counts.running += count;
    if (row.state === 'COMPLETED') counts.completed += count;
    if (row.state === 'FAILED') counts.failed += count;
    if (row.state === 'CANCELLED') counts.cancelled += count;
    countsByRef.set(ref, counts);
  }

  const items: WorkflowManagementItemV1[] = definitions.map((definition) => {
    const ref = `${definition.id}@${definition.version}`;
    const steps: WorkflowManagementStepViewV1[] = definition.steps.map((step) => {
      if (isCapabilityStep(step)) {
        const contract = capabilities.getByRef(step.use);
        const owner = contract.owner;
        return {
          id: step.id,
          title: contract.title,
          serviceId: owner,
          serviceTitle: serviceTitle(owner),
          serviceStatus: serviceStatus(owner),
          capabilityRef: `${contract.key}@${contract.version}`,
          capabilityTitle: contract.title,
          taskType: contract.key,
          timeoutMs: step.timeoutMs,
          retry: step.retry,
          next: step.next,
        };
      }
      const serviceId = LEGACY_TASK_SERVICE[step.task] ?? 'unknown-service';
      return {
        id: step.id,
        title: step.title ?? step.id,
        serviceId,
        serviceTitle: serviceTitle(serviceId),
        serviceStatus: serviceStatus(serviceId),
        capabilityRef: null,
        capabilityTitle: null,
        taskType: step.task,
        timeoutMs: step.timeoutMs,
        retry: step.retry,
        next: step.next,
      };
    });

    const services: WorkflowServiceViewV1[] = [];
    const seen = new Set<string>();
    for (const step of steps) {
      if (seen.has(step.serviceId)) continue;
      seen.add(step.serviceId);
      services.push({
        serviceId: step.serviceId,
        serviceTitle: step.serviceTitle,
        status: step.serviceStatus,
      });
    }

    const latest = latestById.get(definition.id) ?? definition.version;
    return {
      ref,
      id: definition.id,
      version: definition.version,
      title: definition.title ?? definition.id,
      lifecycle: definition.version === latest ? 'CURRENT' : 'HISTORY',
      inputSchema: definition.inputSchema,
      services,
      steps,
      instances: countsByRef.get(ref) ?? {
        total: 0,
        running: 0,
        completed: 0,
        failed: 0,
        cancelled: 0,
      },
    };
  });

  return {
    items: items.sort((left, right) =>
      left.id === right.id ? right.version - left.version : left.id.localeCompare(right.id),
    ),
    summary: {
      workflowCount: items.length,
      currentVersions: items.filter((item) => item.lifecycle === 'CURRENT').length,
      historyVersions: items.filter((item) => item.lifecycle === 'HISTORY').length,
      instances: items.reduce((total, item) => total + item.instances.total, 0),
      running: items.reduce((total, item) => total + item.instances.running, 0),
      completed: items.reduce((total, item) => total + item.instances.completed, 0),
      failed: items.reduce((total, item) => total + item.instances.failed, 0),
    },
  };
}
