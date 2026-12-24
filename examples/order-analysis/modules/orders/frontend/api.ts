import { apiGet } from '../../../../../foundation/runtime/web/api.js';
import type { ProcessSummaryV1 } from '../../../../../.ains/generated/modules/orchestration/contracts/process-summary/v1.js';
import type { ProcessDetailV1 } from '../../../../../.ains/generated/modules/orchestration/contracts/process-detail/v1.js';
import type { TaskViewV1 } from '../../../../../.ains/generated/modules/orchestration/contracts/task-view/v1.js';
import type { WorkflowStepDefinitionV1 } from '../../../../../.ains/generated/modules/orchestration/contracts/workflow-step-definition/v1.js';

export type ProcessSummary = ProcessSummaryV1;
export type ProcessDetail = ProcessDetailV1;
export type TaskView = TaskViewV1;
export type WorkflowStepView = WorkflowStepDefinitionV1;

export function apiListProcesses(): Promise<{ items: ProcessSummaryV1[]; total: number }> {
  return apiGet<{ items: ProcessSummaryV1[]; total: number }>('/api/processes');
}
