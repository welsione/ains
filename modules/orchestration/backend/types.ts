import type { TenantContext } from '../../../foundation/runtime/core/context.js';
import type {
  CapabilityDefinition,
  ExecutionMetadata,
  JsonSchema,
  PolledTask,
  TaskError,
  TaskReport,
  UsageMetadata,
} from '../../../foundation/runtime/contracts/protocol.js';

export type {
  CapabilityDefinition,
  ExecutionMetadata,
  JsonSchema,
  PolledTask,
  TaskError,
  TaskReport,
  UsageMetadata,
};

export type WorkflowContext = TenantContext;

export type ProcessState =
  | 'RUNNING'
  | 'PENDING_RECONCILIATION'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';
export type TaskState = 'QUEUED' | 'LEASED' | 'SUCCEEDED' | 'FAILED' | 'TIMED_OUT' | 'CANCELLED';

export interface RetryPolicy {
  maxAttempts: number;
  backoffMs: number;
}

export interface WorkflowStepBase {
  id: string;
  title?: string;
  next: string | null;
  timeoutMs?: number;
  retry?: RetryPolicy;
}

/** v1 legacy shape: whole previous output is passed as the next task input. */
export interface LegacyWorkflowStep extends WorkflowStepBase {
  task: string;
  outputSchema: string;
}

/** v2 shape: a typed capability plus explicit, minimal field bindings. */
export interface CapabilityWorkflowStep extends WorkflowStepBase {
  use: string;
  input: Record<string, string>;
}

export type WorkflowStep = LegacyWorkflowStep | CapabilityWorkflowStep;

export interface WorkflowDefinition {
  id: string;
  version: number;
  title?: string;
  inputSchema: string;
  steps: WorkflowStep[];
}

export interface ResolvedCapabilityPin {
  stepId: string;
  ref: string;
  capabilityKey: string;
  capabilityVersion: number;
  contractDigest: string;
  contract: CapabilityDefinition;
}

export interface ResolvedWorkflowManifest {
  definitionDigest: string;
  resolvedAt: string;
  capabilities: ResolvedCapabilityPin[];
}

export interface ProcessRecord {
  id: string;
  tenantId: string;
  appId: string;
  workflowId: string;
  workflowVersion: number;
  definition: WorkflowDefinition;
  resolved: ResolvedWorkflowManifest | null;
  businessKey: string;
  state: ProcessState;
  currentStep: string | null;
  input: Record<string, unknown>;
  output: unknown | null;
  error: TaskError | null;
  traceId: string;
  createdAt: string;
  updatedAt: string;
}

export interface TaskRecord {
  id: string;
  processId: string;
  tenantId: string;
  appId: string;
  stepId: string;
  taskType: string;
  capabilityKey: string | null;
  capabilityVersion: number | null;
  operationId: string | null;
  attempt: number;
  state: TaskState;
  input: Record<string, unknown>;
  output: unknown | null;
  error: TaskError | null;
  workerId: string | null;
  execution: ExecutionMetadata | null;
  usage: UsageMetadata | null;
  reservedTokens: number;
  availableAt: string;
  deadlineAt: string | null;
  queueDeadlineAt: string | null;
  timeoutMs: number;
  createdAt: string;
  updatedAt: string;
  traceId: string;
  workflowId: string;
  workflowVersion: number;
}

export interface EventRecord {
  id: number;
  eventId: string;
  schemaVersion: number;
  processId: string;
  tenantId: string;
  appId: string;
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
  occurredAt: string;
}

export function isCapabilityStep(step: WorkflowStep): step is CapabilityWorkflowStep {
  return 'use' in step;
}

export function isCapabilityDefinition(definition: WorkflowDefinition): boolean {
  return definition.steps.some((step) => isCapabilityStep(step));
}
