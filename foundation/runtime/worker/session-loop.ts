import { randomUUID } from 'node:crypto';
import type {
  PolledTask,
  TaskError,
  TaskReport,
} from '../contracts/protocol.js';
import type { WorkerTaskResult } from './loop.js';

export interface WorkerSessionConfig {
  baseUrl: string;
  tenantId: string;
  appId: string;
  instanceId: string;
  bootId?: string;
  releaseId?: string;
  maxConcurrency?: number;
  principalId?: string;
  token?: string;
  heartbeatIntervalMs?: number;
  pollIntervalMs?: number;
  retryDelayMs?: number;
}

export interface WorkerSessionBinding {
  ref: string;
  digestFormat: 'execution-v2' | 'full-v1';
  contractDigest: string;
}

export interface WorkerHeartbeatBindingState {
  ref: string;
  readiness: 'UNKNOWN' | 'READY' | 'NOT_READY';
  reason?: string | null;
}

export interface LeasedWorkerTask extends PolledTask {
  sessionId: string;
  leaseToken: string;
}

export interface WorkerSessionLoopOptions {
  config: WorkerSessionConfig;
  bindings: WorkerSessionBinding[];
  executeTask: (task: LeasedWorkerTask) => WorkerTaskResult | Promise<WorkerTaskResult>;
  shouldDropReport?: (task: LeasedWorkerTask, result: WorkerTaskResult) => boolean;
  fetchImpl?: typeof fetch;
  logger?: { log(...args: unknown[]): void; warn(...args: unknown[]): void };
  shouldStop?: () => boolean;
  once?: boolean;
  sleep?: (ms: number) => Promise<void>;
  readiness?: () => WorkerHeartbeatBindingState[];
}

interface SessionState {
  sessionId: string;
  generation: number;
  seq: number;
  maxConcurrency: number;
}

function headers(config: WorkerSessionConfig): Record<string, string> {
  const token = config.token?.trim();
  if (!token) {
    throw new Error('Worker authentication token is required');
  }
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
  };
}

function reportBody(
  task: LeasedWorkerTask,
  result: WorkerTaskResult,
): TaskReport & { sessionId: string; leaseToken: string } {
  if (result.error) {
    return {
      sessionId: task.sessionId,
      leaseToken: task.leaseToken,
      attempt: task.attempt,
      status: 'FAILED',
      error: result.error as TaskError,
      ...(result.execution ? { execution: result.execution } : {}),
      ...(result.usage ? { usage: result.usage } : {}),
    };
  }
  return {
    sessionId: task.sessionId,
    leaseToken: task.leaseToken,
    attempt: task.attempt,
    status: 'SUCCEEDED',
    output: result.output,
    ...(result.execution ? { execution: result.execution } : {}),
    ...(result.usage ? { usage: result.usage } : {}),
  };
}

async function readError(response: Response): Promise<{ code?: string; msg?: string }> {
  try {
    return (await response.json()) as { code?: string; msg?: string };
  } catch {
    return {};
  }
}

export async function runSessionWorker(options: WorkerSessionLoopOptions): Promise<void> {
  const config = options.config;
  if (!config.token || !config.token.trim()) {
    throw new Error('Worker authentication token is required');
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const logger = options.logger ?? console;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const shouldStop = options.shouldStop ?? (() => false);
  const heartbeatIntervalMs = config.heartbeatIntervalMs ?? 5_000;
  const pollIntervalMs = config.pollIntervalMs ?? 180;
  const retryDelayMs = config.retryDelayMs ?? 300;
  const maxConcurrency = config.maxConcurrency ?? 1;
  const bootId = config.bootId ?? randomUUID();
  const releaseId = config.releaseId ?? 'local-build';
  const bindings = [...options.bindings].sort((left, right) => left.ref.localeCompare(right.ref));

  let session: SessionState | null = null;
  let fatal = false;
  let busy = false;
  let heartbeatInFlight = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  async function register(): Promise<SessionState> {
    const response = await fetchImpl(`${config.baseUrl}/api/v2/worker-sessions`, {
      method: 'POST',
      headers: headers(config),
      body: JSON.stringify({
        instanceId: config.instanceId,
        bootId,
        releaseId,
        maxConcurrency,
        bindings,
      }),
    });
    if (!response.ok) {
      const error = await readError(response);
      throw new Error(
        `register failed ${response.status} ${error.code ?? ''}: ${error.msg ?? ''}`.trim(),
      );
    }
    const body = (await response.json()) as {
      data?: { sessionId?: string; generation?: number; maxConcurrency?: number };
    };
    if (!body.data?.sessionId || !body.data.generation) {
      throw new Error('register response did not include a worker session');
    }
    return {
      sessionId: body.data.sessionId,
      generation: body.data.generation,
      seq: 0,
      maxConcurrency: body.data.maxConcurrency ?? maxConcurrency,
    };
  }

  async function sendHeartbeat(): Promise<void> {
    if (heartbeatInFlight || !session || fatal) return;
    heartbeatInFlight = true;
    const state = session;
    try {
      state.seq += 1;
      const bindingStates =
        options.readiness?.() ??
        bindings.map((binding) => ({ ref: binding.ref, readiness: 'READY' as const }));
      const response = await fetchImpl(
        `${config.baseUrl}/api/v2/worker-sessions/${encodeURIComponent(state.sessionId)}/heartbeat`,
        {
          method: 'PUT',
          headers: headers(config),
          body: JSON.stringify({
            generation: state.generation,
            seq: state.seq,
            freeSlots: busy ? 0 : maxConcurrency,
            bindings: bindingStates,
          }),
        },
      );
      if (response.ok) return;
      const error = await readError(response);
      if (response.status === 409 && error.code === 'SESSION_EXPIRED' && !shouldStop()) {
        logger.warn('[worker] session expired; registering a new generation');
        const next = await register();
        session = next;
        await sendHeartbeat();
        return;
      }
      if (
        response.status === 409 &&
        (error.code === 'SESSION_REPLACED' || error.code === 'SESSION_CLOSED')
      ) {
        logger.warn(`[worker] session ${error.code}; stopping worker`);
        fatal = true;
        return;
      }
      logger.warn(`[worker] heartbeat rejected ${response.status}: ${error.code ?? ''}`);
    } catch (error) {
      logger.warn(
        `[worker] heartbeat failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      heartbeatInFlight = false;
    }
  }

  async function pollOnce(): Promise<boolean> {
    if (!session || fatal || busy || shouldStop()) return false;
    const state = session;
    const response = await fetchImpl(
      `${config.baseUrl}/api/v2/worker-sessions/${encodeURIComponent(state.sessionId)}/poll`,
      {
        method: 'POST',
        headers: headers(config),
        body: JSON.stringify({ requestId: randomUUID(), freeSlots: maxConcurrency }),
      },
    );
    if (!response.ok) {
      const error = await readError(response);
      if (response.status === 409 && error.code === 'SESSION_EXPIRED' && !shouldStop()) {
        logger.warn('[worker] poll found expired session; registering a new generation');
        session = await register();
        await sendHeartbeat();
        return true;
      }
      if (
        response.status === 409 &&
        (error.code === 'SESSION_REPLACED' || error.code === 'SESSION_CLOSED')
      ) {
        fatal = true;
        return false;
      }
      logger.warn(`[worker] poll rejected ${response.status}: ${error.code ?? ''}`);
      return false;
    }
    const body = (await response.json()) as { data?: { task?: LeasedWorkerTask | null } };
    const task = body.data?.task ?? null;
    if (!task) return false;

    busy = true;
    try {
      logger.log(
        `[${config.instanceId}] leased ${task.capabilityKey}@${task.capabilityVersion} step=${task.stepId} attempt=${task.attempt}`,
      );
      let result: WorkerTaskResult;
      try {
        result = await options.executeTask(task);
      } catch (error) {
        result = {
          error: {
            code: 'WORKER_EXCEPTION',
            message: error instanceof Error ? error.message : String(error),
            retryable: false,
          },
        };
      }
      const drop =
        result.dropReport === true ||
        options.shouldDropReport?.(task, result) === true;
      if (drop) {
        logger.warn(
          `[${config.instanceId}] simulated lost report for ${task.capabilityKey}@${task.capabilityVersion} attempt=${task.attempt}`,
        );
        return true;
      }
      const reportResponse = await fetchImpl(
        `${config.baseUrl}/api/v2/tasks/${encodeURIComponent(task.id)}/report`,
        {
          method: 'POST',
          headers: headers(config),
          body: JSON.stringify(reportBody(task, result)),
        },
      );
      if (!reportResponse.ok) {
        const error = await readError(reportResponse);
        if (reportResponse.status === 409 || reportResponse.status === 422) {
          logger.warn(`[${config.instanceId}] stale report ignored: ${error.code ?? ''}`);
          return true;
        }
        throw new Error(
          `report failed ${reportResponse.status}: ${JSON.stringify(error).slice(0, 200)}`,
        );
      }
      logger.log(
        `[${config.instanceId}] reported ${task.capabilityKey}@${task.capabilityVersion} attempt=${task.attempt} ${result.error ? 'FAILED' : 'SUCCEEDED'}`,
      );
      return true;
    } finally {
      busy = false;
    }
  }

  session = await register();
  await sendHeartbeat();
  logger.log(
    `[${config.instanceId}] worker session ${session.sessionId} generation=${session.generation} release=${releaseId}`,
  );
  heartbeatTimer = setInterval(() => {
    void sendHeartbeat();
  }, heartbeatIntervalMs);
  if (heartbeatTimer.unref) heartbeatTimer.unref();

  try {
    while (!shouldStop() && !fatal) {
      try {
        const hadTask = await pollOnce();
        if (options.once) return;
        if (!hadTask) await sleep(pollIntervalMs);
      } catch (error) {
        if (options.once) throw error;
        logger.warn(
          `[${config.instanceId}] session poll loop error:`,
          error instanceof Error ? error.message : error,
        );
        await sleep(retryDelayMs);
      }
    }
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
  }
}
