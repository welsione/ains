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
  pollWaitMs?: number;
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
  const rawPollWaitMs = config.pollWaitMs ?? 15_000;
  const pollWaitMs =
    typeof rawPollWaitMs === 'number' && Number.isFinite(rawPollWaitMs)
      ? Math.max(0, Math.min(30_000, Math.floor(rawPollWaitMs)))
      : 15_000;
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
  let activePollController: AbortController | null = null;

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

  type PollOutcome = 'immediate' | 'idle' | 'retry' | 'stop';

  async function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) throw new Error('poll aborted');
    return await new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        cleanup();
        reject(new Error('poll aborted'));
      };
      const cleanup = () => signal.removeEventListener('abort', onAbort);
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => {
          cleanup();
          resolve(value);
        },
        (error) => {
          cleanup();
          reject(error);
        },
      );
    });
  }

  async function pollOnce(): Promise<PollOutcome> {
    if (!session || fatal || busy || shouldStop()) return 'stop';
    const state = session;
    const controller = new AbortController();
    activePollController = controller;
    const stopWatcher = setInterval(() => {
      if (shouldStop() && !controller.signal.aborted) controller.abort();
    }, 10);
    stopWatcher.unref?.();
    try {
      const requestPromise = fetchImpl(
        `${config.baseUrl}/api/v2/worker-sessions/${encodeURIComponent(state.sessionId)}/poll`,
        {
          method: 'POST',
          headers: headers(config),
          body: JSON.stringify({
            requestId: randomUUID(),
            freeSlots: maxConcurrency,
            waitMs: pollWaitMs,
          }),
          signal: controller.signal,
        },
      );
      const response = await withAbort(requestPromise, controller.signal);
      if (!response.ok) {
        const error = await readError(response);
        if (response.status === 409 && error.code === 'SESSION_EXPIRED' && !shouldStop()) {
          logger.warn('[worker] poll found expired session; registering a new generation');
          session = await register();
          await sendHeartbeat();
          return 'immediate';
        }
        if (
          response.status === 409 &&
          (error.code === 'SESSION_REPLACED' || error.code === 'SESSION_CLOSED')
        ) {
          fatal = true;
          return 'stop';
        }
        logger.warn(`[worker] poll rejected ${response.status}: ${error.code ?? ''}`);
        return 'retry';
      }
      const body = (await response.json()) as { data?: { task?: LeasedWorkerTask | null } };
      const task = body.data?.task ?? null;
      if (!task) return 'idle';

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
          return 'immediate';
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
            return 'immediate';
          }
          throw new Error(
            `report failed ${reportResponse.status}: ${JSON.stringify(error).slice(0, 200)}`,
          );
        }
        logger.log(
          `[${config.instanceId}] reported ${task.capabilityKey}@${task.capabilityVersion} attempt=${task.attempt} ${result.error ? 'FAILED' : 'SUCCEEDED'}`,
        );
        return 'immediate';
      } finally {
        busy = false;
      }
    } catch (error) {
      if (controller.signal.aborted && shouldStop()) {
        return 'stop';
      }
      throw error;
    } finally {
      clearInterval(stopWatcher);
      if (activePollController === controller) activePollController = null;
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
      let outcome: PollOutcome;
      try {
        outcome = await pollOnce();
      } catch (error) {
        if (options.once) throw error;
        logger.warn(
          `[${config.instanceId}] session poll loop error:`,
          error instanceof Error ? error.message : error,
        );
        await sleep(retryDelayMs);
        continue;
      }
      if (options.once) return;
      if (outcome === 'stop') break;
      if (outcome === 'retry') {
        await sleep(retryDelayMs);
        continue;
      }
      if (outcome === 'immediate') continue;
      if (pollWaitMs === 0) await sleep(pollIntervalMs);
    }
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    const controller = activePollController as AbortController | null;
    if (controller) {
      controller.abort();
      activePollController = null;
    }
    if (shouldStop() && !fatal && !options.once && session) {
      try {
        await fetchImpl(
          `${config.baseUrl}/api/v2/worker-sessions/${encodeURIComponent(session.sessionId)}/close`,
          {
            method: 'POST',
            headers: headers(config),
            body: JSON.stringify({
              generation: session.generation,
              reason: 'worker_shutdown',
            }),
          },
        );
      } catch {
        // Best-effort shutdown close; the session expires on its own if unreachable.
      }
    }
  }
}
