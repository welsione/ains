import type { ConsoleScope } from './commands.js';

export type DeploymentAction = 'restart' | 'scale' | 'rollout';

export const DEPLOYMENT_ACTIONS: readonly DeploymentAction[] = ['restart', 'scale', 'rollout'];

export interface DeploymentTarget {
  deploymentId: string;
  title: string;
  replicas?: number;
  readyReplicas?: number;
  state?: string;
}

export interface DeploymentPlan {
  summary: Record<string, unknown>;
  blockers?: Array<{ code: string; message: string; details?: unknown }>;
}

export interface DeploymentExecuteResult {
  status: 'SUCCEEDED' | 'FAILED' | 'PENDING_RECONCILIATION';
  result?: unknown;
  errorCode?: string;
}

/**
 * Deployment adapters execute a fixed allowlist of deployment actions. They
 * never accept shell strings, scripts or source edits; observation and command
 * channels remain separate.
 */
export interface DeploymentAdapter {
  adapterId: string;
  listTargets(scope: ConsoleScope): DeploymentTarget[];
  plan(
    input: {
      action: DeploymentAction;
      targetId: string;
      params?: Record<string, unknown>;
    },
    scope: ConsoleScope,
  ): DeploymentPlan;
  execute(
    input: {
      commandId: string;
      action: DeploymentAction;
      targetId: string;
      params?: Record<string, unknown>;
      timeoutMs: number;
    },
    scope: ConsoleScope,
  ): Promise<DeploymentExecuteResult> | DeploymentExecuteResult;
}

export interface ObservationSource {
  sourceId: string;
  schemaVersion: string;
  scope?: ConsoleScope;
  timeoutMs?: number;
  maxStaleMs?: number;
  observe(input: {
    scope: ConsoleScope;
    signal: AbortSignal;
  }): Promise<{ observedAt: string; data: unknown }> | { observedAt: string; data: unknown };
}

export interface ObservationView {
  sourceId: string;
  schemaVersion: string;
  status: 'OK' | 'STALE' | 'TIMEOUT' | 'UNAVAILABLE' | 'INVALID';
  observedAt: string | null;
  receivedAt: string;
  durationMs: number;
  data: unknown;
  errorCode: string | null;
}

export interface EngineeringCheckResult {
  name: string;
  status: 'PASS' | 'FAIL' | 'WARN';
  summary: string;
  details?: unknown;
}

export interface DevCommandPreview {
  previewId: string;
  kind: 'create_module';
  moduleId: string;
  files: string[];
  writes: boolean;
  allowed: boolean;
  reason: string | null;
  expiresAt: string;
}

export interface DevCommandResult {
  commandId: string;
  status: 'SUCCEEDED' | 'FAILED';
  created: boolean;
  message: string;
  files: string[];
}
