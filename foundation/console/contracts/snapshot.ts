interface Window<T> { items: T[]; truncated: boolean }
interface Run {
  id: string; workflowId: string; workflowVersion: number;
  state: string; currentStep: string | null; updatedAt: string;
}
interface Task {
  id: string; processId: string; stepId: string; taskType: string;
  capabilityKey: string | null; capabilityVersion: number | null;
  capabilityRef: string | null;
  attempt: number;
  state: string; workerId: string | null; deadlineAt: string | null;
  createdAt: string; updatedAt: string;
}
export interface TaskQuery {
  state?: string; capability?: string; workerId?: string;
  limit?: string; cursor?: string;
}
export interface TaskPage {
  items: Task[];
  nextCursor: string | null;
  limit: number;
}
export type TaskQueryResult =
  | { ok: true; page: TaskPage }
  | { ok: false; code: 'INVALID_QUERY' | 'INVALID_CURSOR' };
export interface HistoricalStep {
  id: string; title: string; next: string | null;
  capabilityRef: string | null; taskType: string | null; serviceId: string | null;
  executed: boolean; current: boolean; attempted: boolean;
}
export interface ProcessHistory {
  available: boolean;
  reason: 'DEFINITION_MISSING' | 'DEFINITION_INVALID' | null;
  steps: HistoricalStep[];
  edges: Array<{ from: string; to: string }>;
}
export interface ProcessDetail {
  process: Run;
  history: ProcessHistory;
  tasks: Window<Task>;
  events: Window<{ id: number; type: string; occurredAt: string }>;
}

export interface SamplingInfo {
  sampledAt: string;
  ageMs: number;
  stale: boolean;
  durationMs: number;
  bytes: number;
  ok: boolean;
  error: string | null;
  consecutiveFailures: number;
  sampleIntervalMs: number;
  staleAfterMs: number;
  slow: boolean;
}
export interface Snapshot {
  version: 1;
  sampledAt: string;
  sampling?: SamplingInfo;
  scope: { tenantId: string; appId: string };
  modules: Array<{
    id: string; requires: string[]; entries: string[];
    resources: Array<{ kind: string; key: string; fields?: string[] }>;
    services: string[]; capabilities: string[]; workflows: string[];
  }>;
  services: Array<{
    serviceId: string; title: string; status: string; onlineCapabilityCount: number;
    capabilityCount: number; activeTasks: number; workerCount: number; lastSeenAt: string | null;
    modules: string[]; capabilities: string[]; workflows: string[];
  }>;
  workers: Array<{ workerId: string; taskTypes: string[]; lastSeenAt: string; online: boolean }>;
  capabilities: Array<{
    ref: string; title: string; owner: string; status: string; online: boolean;
    inputs: string[]; outputs: string[]; consumers: string[];
    modules: string[]; workflows: string[];
  }>;
  workflows: Array<{
    ref: string; title: string; lifecycle: string;
    instances: { total: number; running: number; completed: number; failed: number; cancelled: number };
    steps: Array<{ id: string; title: string; next: string | null; serviceId: string;
      serviceStatus: string; capabilityRef: string | null; taskType: string }>;
    modules: string[]; services: string[]; capabilities: string[];
  }>;
  taskCounts: Record<string, number>;
  processCounts: Record<string, number>;
  processes: Window<Run>;
  tasks: Window<Task>;
}
export interface UnknownMetric {
  value: null;
  unknownReason: string;
}
export interface QueueMetrics {
  waiting: number; backoff: number; leased: number; expired: number;
  queueDeadline: UnknownMetric;
}
export interface AttemptMetrics {
  succeeded: number; failed: number; timedOut: number; cancelled: number;
  numerator: number; denominator: number; rate: number | null;
  unknownReason: string | null;
  businessRejected: UnknownMetric;
}
export interface WorkflowMetrics {
  completed: number; failed: number; cancelled: number;
  numerator: number; denominator: number; rate: number | null;
  unknownReason: string | null;
}
export interface Metrics {
  version: 1;
  sampledAt: string;
  sampling?: SamplingInfo;
  updatedAt: string;
  scope: { tenantId: string; appId: string };
  window: { key: string; durationMs: number; from: string; to: string };
  queue: QueueMetrics;
  attempts: AttemptMetrics;
  workflow: WorkflowMetrics;
  byWorkflow: Array<WorkflowMetrics & { ref: string }>;
  services: Array<{ serviceId: string; status: string; queue: QueueMetrics; attempts: AttemptMetrics }>;
  capabilities: Array<{ ref: string; serviceId: string; queue: QueueMetrics; attempts: AttemptMetrics }>;
  unbound: {
    queue: QueueMetrics;
    attempts: AttemptMetrics;
    byTaskType: Array<{ taskType: string; queue: QueueMetrics; attempts: AttemptMetrics }>;
  };
  workers: {
    total: number; online: number; offline: number;
    heartbeatTtlMs: number; latestHeartbeatAt: string | null;
  };
  latency: UnknownMetric & { p95Ms: null };
  throughput: { finished: number; perMinute: number; windowMs: number };
  unknown: Array<{ metric: string; unknownReason: string }>;
}
export interface MetricsQuery { window?: string }
export type MetricsResult =
  | { ok: true; metrics: Metrics }
  | { ok: false; code: 'INVALID_QUERY' };

export interface ConsoleQueries {
  snapshot(): Snapshot;
  process(id: string): ProcessDetail | undefined;
  tasks(query: TaskQuery): TaskQueryResult;
  metrics(query: MetricsQuery): MetricsResult;
  close?(): void;
}
