import type {
  ExecutionMetadata,
  PolledTask,
  TaskError,
  TaskReport,
  UsageMetadata,
} from '../contracts/protocol.js';

export interface WorkerRunConfig {
  baseUrl: string;
  tenantId: string;
  appId: string;
  workerId: string;
  userId?: string;
}

export interface WorkerTaskResult {
  output?: unknown;
  error?: TaskError;
  execution?: ExecutionMetadata;
  usage?: UsageMetadata;
  dropReport?: boolean;
}

export type WorkerTaskExecutor = (
  task: PolledTask,
) => WorkerTaskResult | Promise<WorkerTaskResult>;

export interface WorkerLogger {
  log(...args: unknown[]): void;
  warn(...args: unknown[]): void;
}

export interface WorkerLoopOptions {
  config: WorkerRunConfig;
  taskTypes: string[];
  executeTask: WorkerTaskExecutor;
  shouldDropReport?: (task: PolledTask, result: WorkerTaskResult) => boolean;
  once?: boolean;
  pollIntervalMs?: number;
  retryDelayMs?: number;
  fetchImpl?: typeof fetch;
  logger?: WorkerLogger;
  shouldStop?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
}

function headers(config: WorkerRunConfig): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-tenant-id': config.tenantId,
    'x-app-id': config.appId,
    'x-user-id': config.userId ?? 'worker',
  };
}

function reportBody(task: PolledTask, result: WorkerTaskResult): TaskReport {
  if (result.error) {
    return {
      attempt: task.attempt,
      status: 'FAILED',
      error: result.error,
      ...(result.execution ? { execution: result.execution } : {}),
      ...(result.usage ? { usage: result.usage } : {}),
    };
  }
  return {
    attempt: task.attempt,
    status: 'SUCCEEDED',
    output: result.output,
    ...(result.execution ? { execution: result.execution } : {}),
    ...(result.usage ? { usage: result.usage } : {}),
  };
}

export interface PollOnceDependencies {
  taskTypes: string[];
  executeTask: WorkerTaskExecutor;
  shouldDropReport?: (task: PolledTask, result: WorkerTaskResult) => boolean;
  fetchImpl?: typeof fetch;
  logger?: WorkerLogger;
}

export async function pollAndExecuteOnce(
  config: WorkerRunConfig,
  deps: PollOnceDependencies,
): Promise<boolean> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const logger = deps.logger ?? console;
  const response = await fetchImpl(`${config.baseUrl}/api/tasks/poll`, {
    method: 'POST',
    headers: headers(config),
    body: JSON.stringify({
      workerId: config.workerId,
      taskTypes: deps.taskTypes,
    }),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`poll failed ${response.status}: ${text.slice(0, 200)}`);
  }
  const body = (await response.json()) as { data?: { task?: PolledTask | null } };
  const task = body.data?.task;
  if (!task) return false;

  logger.log(
    `[${config.workerId}] leased ${task.taskType} step=${task.stepId} attempt=${task.attempt} operation=${task.operationId ?? 'legacy'}`,
  );
  const result = await deps.executeTask(task);
  const drop =
    result.dropReport === true ||
    deps.shouldDropReport?.(task, result) === true;
  if (drop) {
    logger.warn(
      `[${config.workerId}] simulated lost report for ${task.taskType} attempt=${task.attempt}; platform timeout should trigger retry`,
    );
    return true;
  }

  const report = reportBody(task, result);
  const reportResponse = await fetchImpl(
    `${config.baseUrl}/api/tasks/${encodeURIComponent(task.id)}/report`,
    {
      method: 'POST',
      headers: headers(config),
      body: JSON.stringify(report),
    },
  );
  const reportResult = (await reportResponse.json().catch(() => ({}))) as {
    status?: number;
    msg?: string;
  };
  if (!reportResponse.ok) {
    if (reportResponse.status === 409) {
      logger.warn(`[${config.workerId}] stale report ignored: ${reportResult.msg}`);
      return true;
    }
    throw new Error(
      `report failed ${reportResponse.status}: ${JSON.stringify(reportResult).slice(0, 200)}`,
    );
  }
  logger.log(
    `[${config.workerId}] reported ${task.taskType} attempt=${task.attempt} ${result.error ? 'FAILED' : 'SUCCEEDED'}`,
  );
  return true;
}

export async function runWorkerLoop(options: WorkerLoopOptions): Promise<void> {
  const logger = options.logger ?? console;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const pollIntervalMs = options.pollIntervalMs ?? 180;
  const retryDelayMs = options.retryDelayMs ?? 300;
  const shouldStop = options.shouldStop ?? (() => false);

  let connected = false;
  while (!shouldStop()) {
    try {
      const hadTask = await pollAndExecuteOnce(options.config, {
        taskTypes: options.taskTypes,
        executeTask: options.executeTask,
        shouldDropReport: options.shouldDropReport,
        fetchImpl: options.fetchImpl,
        logger,
      });
      if (!connected) {
        connected = true;
        logger.log(`[${options.config.workerId}] platform reachable`);
      }
      if (options.once) return;
      if (!hadTask) await sleep(pollIntervalMs);
    } catch (error) {
      if (options.once) throw error;
      if (connected) {
        logger.warn(
          `[${options.config.workerId}] poll loop error:`,
          error instanceof Error ? error.message : error,
        );
      }
      await sleep(retryDelayMs);
    }
  }
}
