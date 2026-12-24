export * from './loop.js';
export * from './session-loop.js';

import type { CapabilityRegistry } from '../contracts/capabilities.js';
import type { WorkerLoopOptions, WorkerTaskExecutor } from './loop.js';

export interface WorkerContribution {
  taskTypes: readonly string[];
  executeTask: WorkerTaskExecutor;
  shouldDropReport?: WorkerLoopOptions['shouldDropReport'];
  close?: () => void;
}

export type CreateWorker = (config: {
  capabilities: CapabilityRegistry;
  dataDir: string;
  workerDbPath: string;
}) => WorkerContribution;
