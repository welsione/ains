export {
  WORKER_TASK_TYPES,
  executeTask,
  shouldDropReport,
} from './handlers.js';
export type {
  TaskError,
  UsageMetadata,
  WorkerCapabilityValidator,
  WorkerDependencies,
  WorkerTaskResult,
} from './handlers.js';
export { PersistStore, PersistStoreError } from './persist-store.js';

import type { CreateWorker } from '../../../../../foundation/runtime/worker/index.js';
import { WORKER_TASK_TYPES, executeTask, shouldDropReport } from './handlers.js';
import { PersistStore } from './persist-store.js';

export const createWorker: CreateWorker = ({ capabilities, workerDbPath, dataDir }) => {
  const store = new PersistStore(workerDbPath);
  return {
    taskTypes: WORKER_TASK_TYPES,
    executeTask: task => executeTask(task, { capabilities, dataDir, store }),
    shouldDropReport,
    close: () => store.close(),
  };
};
