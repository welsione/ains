import fs from 'node:fs';
import path from 'node:path';
import {
  ContractRegistry,
  loadGeneratedModuleAssets,
} from '../../../vendor/ains/foundation/runtime/contracts/index.js';
import { runWorkerLoop, type WorkerContribution, type CreateWorker } from '../../../vendor/ains/foundation/runtime/worker/index.js';
import type { PolledTask, TaskReport } from '../../../vendor/ains/foundation/runtime/contracts/protocol.js';
import { CapabilityRegistry } from '../../../vendor/ains/foundation/runtime/contracts/capabilities.js';
import { modules as workerModules } from '../../../.ains/generated/registry/worker.js';

function workerEnv() {
  const rootDir = path.resolve(process.env.AINS_APP_ROOT ?? process.cwd());
  const legacy = path.join(rootDir, 'templates/base/data');
  if (!process.env.DEMO_DATA_DIR && (fs.existsSync(path.join(legacy, 'worker/worker.sqlite')) ||
      fs.existsSync(path.join(legacy, 'object-store')))) {
    throw new Error('检测到旧 Worker 数据，请同时配置 DEMO_DB、DEMO_DATA_DIR 和可选的 DEMO_WORKER_DB');
  }
  const dataDir = process.env.DEMO_DATA_DIR
    ? path.resolve(rootDir, process.env.DEMO_DATA_DIR)
    : path.resolve(rootDir, 'data');
  return {
    rootDir,
    dataDir,
    baseUrl: (process.env.PLATFORM_URL ?? 'http://127.0.0.1:8787').replace(/\/$/, ''),
    tenantId: process.env.DEMO_TENANT_ID ?? 'demo-tenant',
    appId: process.env.DEMO_APP_ID ?? 'demo-app',
    workerId: process.env.WORKER_ID ?? `worker-${process.pid}`,
    workerDbPath: process.env.DEMO_WORKER_DB
      ? path.resolve(rootDir, process.env.DEMO_WORKER_DB)
      : path.join(dataDir, 'worker', 'worker.sqlite'),
  };
}

export async function runWorker(): Promise<void> {
  const config = workerEnv();
  const assets = loadGeneratedModuleAssets(config.rootDir, {
    manifestFile: process.env.AINS_MODULE_MANIFEST,
  });
  const contracts = new ContractRegistry(assets.schemaDirs);
  const capabilities = new CapabilityRegistry(contracts, assets.capabilityDirs);
  const handlers = new Map<string, WorkerContribution>();
  const workers: WorkerContribution[] = [];
  function handler(task: PolledTask) {
    const value = handlers.get(task.taskType);
    if (!value) throw new Error('Unknown task type: ' + task.taskType);
    return value;
  }
  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  console.log(
    `[${config.workerId}] polling ${config.baseUrl} as tenant=${config.tenantId} app=${config.appId}`,
  );
  try {
    for (const { entry, id } of workerModules) {
      const create = (entry as { createWorker?: CreateWorker }).createWorker;
      if (!create) throw new Error('Missing createWorker: ' + id);
      const worker = create({ capabilities, dataDir: config.dataDir, workerDbPath: config.workerDbPath });
      workers.push(worker);
      for (const type of worker.taskTypes) {
        if (handlers.has(type)) throw new Error('Duplicate worker task type: ' + type);
        handlers.set(type, worker);
      }
    }
    if (!handlers.size) return;
    await runWorkerLoop({
      config: {
        baseUrl: config.baseUrl,
        tenantId: config.tenantId,
        appId: config.appId,
        workerId: config.workerId,
      },
      taskTypes: [...handlers.keys()],
      executeTask: (task) => handler(task).executeTask(task),
      shouldDropReport: (task, result) => handler(task).shouldDropReport?.(task, result) ?? false,
      shouldStop: () => stopping,
      logger: console,
    });
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    for (const worker of workers.reverse()) worker.close?.();
  }
}

runWorker().catch((error) => {
  console.error(error);
  process.exit(1);
});

export type { TaskReport };
