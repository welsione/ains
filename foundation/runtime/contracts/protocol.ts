export interface TaskError {
  code: string;
  message: string;
  retryable: boolean;
}

export interface ExecutionMetadata {
  implementationVersion: string;
  configVersion: string;
  modelVersion?: string;
  promptVersion?: string;
}

export interface UsageMetadata {
  modelTokens?: number;
}

export type TaskReportStatus = 'SUCCEEDED' | 'FAILED';

export interface TaskReport {
  attempt: number;
  status: TaskReportStatus;
  output?: unknown;
  error?: TaskError;
  execution?: ExecutionMetadata;
  usage?: UsageMetadata;
}

export interface PolledTask {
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
  input: Record<string, unknown>;
  deadlineAt: string;
  traceId: string;
  workflowId: string;
  workflowVersion: number;
}

export interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  [key: string]: unknown;
}

export interface CapabilityErrorDefinition {
  code: string;
  message: string;
  retryable: boolean;
  description: string;
}

export interface CapabilityDefinition {
  key: string;
  version: number;
  title: string;
  description: string;
  owner: string;
  status: 'ACTIVE' | 'DEPRECATED';
  permissions: string[];
  effects: { kind: 'READ_ONLY' | 'LOCAL_WRITE' | 'EXTERNAL_WRITE'; idempotency: string };
  resources?: { modelTokens?: number };
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  errors: CapabilityErrorDefinition[];
  examples: { input: unknown; output: unknown; failure?: unknown };
  runtime: ExecutionMetadata;
}
