export type ProcessState = 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
export type TaskState = 'QUEUED' | 'LEASED' | 'SUCCEEDED' | 'FAILED' | 'TIMED_OUT' | 'CANCELLED';

export interface WorkflowContext {
  tenantId: string;
  appId: string;
  userId?: string;
}

export interface RetryPolicy {
  maxAttempts: number;
  backoffMs: number;
}

export interface WorkflowStep {
  id: string;
  task: string;
  title?: string;
  outputSchema: string;
  next: string | null;
  timeoutMs?: number;
  retry?: RetryPolicy;
}

export interface WorkflowDefinition {
  id: string;
  version: number;
  title?: string;
  inputSchema: string;
  steps: WorkflowStep[];
}

export interface WorkflowInput {
  orderId: string;
  sourceUrl: string;
}

export interface ScrapeCompleted {
  orderId: string;
  sourceUrl: string;
  contentRef: string;
  contentHash: string;
  bytes: number;
}

export interface AnalyzeCompleted {
  orderId: string;
  contentRef: string;
  analysisRef: string;
  summary: string;
  score: number;
}

export interface PersistResult {
  orderId: string;
  analysisRef: string;
  recordId: string;
  persistedAt: string;
}

export interface TaskError {
  code: string;
  message: string;
  retryable: boolean;
}

export interface TaskReport {
  attempt: number;
  status: 'SUCCEEDED' | 'FAILED';
  output?: unknown;
  error?: TaskError;
}

export interface ProcessRecord {
  id: string;
  tenantId: string;
  appId: string;
  workflowId: string;
  workflowVersion: number;
  definition: WorkflowDefinition;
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
  attempt: number;
  state: TaskState;
  input: Record<string, unknown>;
  output: unknown | null;
  error: TaskError | null;
  workerId: string | null;
  availableAt: string;
  deadlineAt: string | null;
  timeoutMs: number;
  createdAt: string;
  updatedAt: string;
  traceId: string;
  workflowId: string;
  workflowVersion: number;
}

export interface EventRecord {
  id: number;
  processId: string;
  tenantId: string;
  appId: string;
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface PolledTask {
  id: string;
  processId: string;
  stepId: string;
  taskType: string;
  attempt: number;
  input: Record<string, unknown>;
  deadlineAt: string;
  traceId: string;
  workflowId: string;
  workflowVersion: number;
}
