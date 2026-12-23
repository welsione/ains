export interface ApiEnvelope<T> {
  status: number;
  msg: string;
  data: T;
  code?: string;
  details?: unknown;
}

export interface ProcessSummary {
  processId: string;
  tenantId: string;
  appId: string;
  workflowId: string;
  workflowVersion: number;
  businessKey: string;
  state: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
  currentStep: string | null;
  createdAt: string;
  updatedAt: string;
  errorCode: string | null;
  errorMessage: string | null;
  traceId: string;
}

export interface TaskView {
  taskId: string;
  stepId: string;
  taskType: string;
  attempt: number;
  state: string;
  workerId: string | null;
  availableAt: string;
  deadlineAt: string | null;
  createdAt: string;
  updatedAt: string;
  input: Record<string, unknown>;
  output: unknown;
  error: { code: string; message: string; retryable: boolean } | null;
}

export interface EventView {
  id: number;
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface ProcessDetail {
  process: ProcessSummary;
  workflow: {
    id: string;
    version: number;
    definition: {
      id: string;
      version: number;
      title?: string;
      steps: Array<{ id: string; task: string; title?: string; next: string | null }>;
    };
  };
  tasks: TaskView[];
  events: EventView[];
}

export interface DemoContext {
  tenantId: string;
  appId: string;
  userId?: string;
}

export interface ContextResponse {
  context: DemoContext;
  workflows: Array<{
    id: string;
    version: number;
    title?: string;
    steps: Array<{ id: string; title?: string; task: string; next: string | null }>;
  }>;
}

const headers = {
  'content-type': 'application/json',
};

function runtimeBasePath(): string {
  if (typeof window === 'undefined') return '';
  const pathname = window.location.pathname;
  if (!pathname || pathname === '/') return '';
  if (pathname.endsWith('/')) return pathname.replace(/\/$/, '');
  const last = pathname.split('/').pop() ?? '';
  if (last.includes('.')) return pathname.slice(0, pathname.lastIndexOf('/'));
  return pathname;
}

/**
 * Prefix platform-relative paths with the current public subpath (e.g. /ai-platform-demo).
 * tunnel-router strips this prefix before forwarding to the local server; local root stays ''.
 */
export function appUrl(path: string): string {
  if (/^(?:[a-z]+:)?\/\//i.test(path)) return path;
  if (!path.startsWith('/')) return path;
  return `${runtimeBasePath()}${path}`;
}


async function parse<T>(response: Response): Promise<T> {
  const text = await response.text();
  let body: ApiEnvelope<T>;
  try {
    body = JSON.parse(text) as ApiEnvelope<T>;
  } catch {
    throw new Error(`HTTP ${response.status}: ${text.slice(0, 160)}`);
  }
  if (!response.ok || body.status !== 0) {
    const error = new Error(body.msg || `HTTP ${response.status}`) as Error & {
      code?: string;
      details?: unknown;
    };
    error.code = body.code;
    error.details = body.details;
    throw error;
  }
  return body.data;
}

export async function apiGet<T>(path: string): Promise<T> {
  const response = await fetch(appUrl(path), { headers });
  return parse<T>(response);
}

export async function apiPost<T>(path: string, payload: unknown): Promise<T> {
  const response = await fetch(appUrl(path), {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  return parse<T>(response);
}

export function apiContext(): Promise<ContextResponse> {
  return apiGet<ContextResponse>('/api/context');
}

export function apiListProcesses(): Promise<{ items: ProcessSummary[]; total: number }> {
  return apiGet('/api/processes');
}

export function apiProcessDetail(processId: string): Promise<ProcessDetail> {
  return apiGet(`/api/processes/${encodeURIComponent(processId)}`);
}

export function apiPageSchema(pageId: string): Promise<{
  pageId: string;
  schemaVersion: number;
  schema: Record<string, unknown>;
}> {
  return apiGet(`/api/pages/${encodeURIComponent(pageId)}`);
}
