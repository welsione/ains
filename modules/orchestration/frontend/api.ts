import { apiGet } from '../../../foundation/runtime/web/api.js';
import type { WorkflowManagementResponseV1 } from '../../../.ains/generated/modules/orchestration/contracts/workflow-management-response/v1.js';
import type { ServiceStatusV1 } from '../../../.ains/generated/modules/governance/contracts/service-status/v1.js';

export type WorkflowManagementResponse = WorkflowManagementResponseV1;
export type WorkflowManagementItem = WorkflowManagementResponseV1['items'][number];
export type ServiceStatus = ServiceStatusV1;

export function apiWorkflows(): Promise<WorkflowManagementResponseV1> {
  return apiGet<WorkflowManagementResponseV1>('/api/workflows');
}
