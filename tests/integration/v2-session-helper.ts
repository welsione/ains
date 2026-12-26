import { randomUUID } from 'node:crypto';
import { executionContractDigest } from '../../foundation/runtime/contracts/digest.js';
import type { TenantContext } from '../../foundation/runtime/core/context.js';
import type {
  AuthenticatedWorker,
  LocalWorkerPrincipal,
  WorkerSessionService,
} from '../../modules/orchestration/backend/public.js';
import type { WorkflowRuntime } from '../../modules/orchestration/backend/public.js';

interface CapabilityLookup {
  getByRef(ref: string): { runtime: unknown; resources?: { modelTokens?: number } };
}

export interface SessionHandleOptions {
  sessions: WorkerSessionService;
  runtime: WorkflowRuntime;
  capabilities: CapabilityLookup;
  context: { tenantId: string; appId: string };
  principal: LocalWorkerPrincipal;
  releaseId: string;
  refs: string[];
  maxConcurrency?: number;
  instanceId?: string;
  bootId?: string;
}

export interface LeasedTaskView {
  id: string;
  processId: string;
  stepId: string;
  taskType: string;
  capabilityKey: string;
  capabilityVersion: number;
  operationId: string | null;
  attempt: number;
  input: Record<string, unknown>;
  deadlineAt: string;
  sessionId: string;
  leaseToken: string;
}

export interface SessionHandle {
  worker: AuthenticatedWorker;
  sessionId: string;
  generation: number;
  maxConcurrency: number;
  poll(refs?: string[], freeSlots?: number): LeasedTaskView | null;
  report(
    task: LeasedTaskView,
    payload: Record<string, unknown>,
  ): ReturnType<WorkflowRuntime['reportTaskV2']>;
  heartbeat(seq: number, freeSlots: number): void;
}

export function createSessionHandle(options: SessionHandleOptions): SessionHandle {
  const {
    sessions,
    runtime,
    capabilities,
    context,
    principal,
    releaseId,
    refs,
    maxConcurrency = 1,
    instanceId = 'replica-a',
    bootId = 'boot-a',
  } = options;
  const worker: AuthenticatedWorker = {
    principal,
    context: {
      tenantId: context.tenantId,
      appId: context.appId,
      userId: principal.principalId,
      roles: ['worker'],
    },
  };
  const bindings = refs.map((ref) => ({
    ref,
    digestFormat: 'execution-v2',
    contractDigest: executionContractDigest(capabilities.getByRef(ref)),
  }));
  const registered = sessions.register(worker, {
    instanceId,
    bootId,
    releaseId,
    maxConcurrency,
    bindings,
  });
  const heartbeat = (seq: number, freeSlots: number) => {
    sessions.heartbeat(worker, registered.sessionId, {
      generation: registered.generation,
      seq,
      freeSlots,
      bindings: refs.map((ref) => ({ ref, readiness: 'READY' as const })),
    });
  };
  heartbeat(1, maxConcurrency);
  return {
    worker,
    sessionId: registered.sessionId,
    generation: registered.generation,
    maxConcurrency,
    heartbeat,
    poll(refsFilter = refs, freeSlots = 1) {
      const response = sessions.poll(worker, registered.sessionId, {
        requestId: `helper-poll-${randomUUID()}`,
        freeSlots,
        ...(refsFilter.length > 0 ? { refs: refsFilter } : {}),
      });
      return (response.task as LeasedTaskView | null) ?? null;
    },
    report(task, payload) {
      const contract = capabilities.getByRef(
        `${task.capabilityKey}@${task.capabilityVersion}`,
      );
      const report = {
        sessionId: registered.sessionId,
        leaseToken: task.leaseToken,
        attempt: task.attempt,
        execution: contract.runtime,
        ...payload,
      };
      return runtime.reportTaskV2(task.id, report as never, worker.context as TenantContext);
    },
  };
}
