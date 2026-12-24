import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ContractRegistry } from '../../../../../foundation/runtime/contracts/schema-registry.js';
import type { PolledTask } from '../../../../../foundation/runtime/contracts/protocol.js';
import { CapabilityRegistry } from '../../../../../modules/governance/backend/public.js';
import {
  PersistStore,
  PersistStoreError,
  executeTask,
  type WorkerDependencies,
} from '../workers/public.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../../../..');
const capabilitiesDir = path.join(
  repoRoot,
  'examples/order-analysis/modules/orders/contracts/capabilities',
);

function task(
  overrides: Partial<PolledTask> & Pick<PolledTask, 'capabilityKey' | 'operationId' | 'input'>,
): PolledTask {
  return {
    id: 'task-1',
    processId: 'process-1',
    tenantId: 'tenant-a',
    appId: 'app-a',
    stepId: 'step',
    taskType: overrides.capabilityKey ?? 'unknown',
    capabilityVersion: 1,
    attempt: 1,
    deadlineAt: '2099-01-01T00:00:00.000Z',
    traceId: 'trace-1',
    workflowId: 'scrape-analyze-persist',
    workflowVersion: 2,
    ...overrides,
    capabilityKey: overrides.capabilityKey ?? null,
    operationId: overrides.operationId ?? null,
  } as PolledTask;
}

function deps(options: { dataDir?: string; store?: PersistStore } = {}): WorkerDependencies {
  const contracts = new ContractRegistry();
  return {
    dataDir: options.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'ains-worker-test-')),
    store: options.store ?? new PersistStore(':memory:', () => new Date('2026-03-01T00:00:00.000Z')),
    capabilities: new CapabilityRegistry(contracts, capabilitiesDir),
    now: () => new Date('2026-03-01T00:00:00.000Z'),
  };
}

test('PersistStore: same operation retry returns original receipt; active rerun creates a new record', () => {
  const store = new PersistStore(':memory:', () => new Date('2026-03-01T00:00:00.000Z'));
  const firstTask = task({
    capabilityKey: 'business.persist',
    operationId: 'op_p1_save',
    processId: 'p1',
    stepId: 'save',
    input: {
      orderId: 'ORD-1',
      analysisRef: 'analysis-A1',
      summary: 'summary A1',
      score: 80,
    },
  });
  const input1 = {
    orderId: 'ORD-1',
    analysisRef: 'analysis-A1',
    summary: 'summary A1',
    score: 80,
  };
  const r1 = store.persist(firstTask, input1);
  const retry = store.persist({ ...firstTask, attempt: 2, id: 'task-2' }, input1);
  assert.deepEqual(retry, r1);
  assert.equal(store.list('tenant-a', 'app-a').length, 1);

  const rerun = store.persist(
    task({
      capabilityKey: 'business.persist',
      operationId: 'op_p2_save',
      processId: 'p2',
      stepId: 'save',
      input: { ...input1, analysisRef: 'analysis-A2' },
    }),
    { ...input1, analysisRef: 'analysis-A2' },
  );
  assert.notEqual(rerun.recordId, r1.recordId);
  const records = store.list('tenant-a', 'app-a');
  assert.equal(records.length, 2);
  assert.equal(store.getByRecordId('tenant-a', 'app-a', r1.recordId)?.analysisRef, 'analysis-A1');
  assert.equal(store.getByRecordId('tenant-a', 'app-a', rerun.recordId)?.analysisRef, 'analysis-A2');

  assert.throws(
    () =>
      store.persist(firstTask, {
        ...input1,
        analysisRef: 'analysis-DIFFERENT',
      }),
    (error: unknown) =>
      error instanceof PersistStoreError && error.code === 'OPERATION_ID_CONFLICT',
  );
  assert.equal(store.list('tenant-a', 'app-a').length, 2);
  store.close();
});

test('capability workers: minimal payloads, declared failures, execution versions and idempotent persist', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-worker-test-'));
  const store = new PersistStore(':memory:', () => new Date('2026-03-01T00:00:00.000Z'));
  const dependencies = deps({ dataDir, store });
  t.after(() => {
    store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const fetch = task({
    capabilityKey: 'crawler.fetch',
    operationId: 'op_p1_fetch',
    processId: 'p1',
    stepId: 'fetch',
    input: { sourceUrl: 'https://example.com/orders/1' },
  });
  const fetched = executeTask(fetch, dependencies);
  assert.ok(fetched.output);
  assert.equal(fetched.execution?.implementationVersion, 'crawler-1.0.0');
  assert.deepEqual(Object.keys(fetched.output as object), ['contentRef']);
  const contentRef = (fetched.output as { contentRef: string }).contentRef;

  const analyze = task({
    capabilityKey: 'agent.analyze',
    operationId: 'op_p1_analyze',
    processId: 'p1',
    stepId: 'analyze',
    input: { contentRef },
  });
  const analyzed = executeTask(analyze, dependencies);
  assert.ok(analyzed.output);
  assert.equal(analyzed.execution?.modelVersion, 'deterministic-demo-v1');
  assert.equal(analyzed.usage?.modelTokens, 80);
  const analysis = analyzed.output as {
    analysisRef: string;
    summary: string;
    score: number;
  };
  assert.deepEqual(Object.keys(analysis).sort(), ['analysisRef', 'score', 'summary']);
  assert.ok(analysis.score >= 0 && analysis.score <= 100);

  const persistInput = {
    orderId: 'ORD-1',
    analysisRef: analysis.analysisRef,
    summary: analysis.summary,
    score: analysis.score,
  };
  const persist = task({
    capabilityKey: 'business.persist',
    operationId: 'op_p1_save',
    processId: 'p1',
    stepId: 'save',
    input: persistInput,
  });
  const persisted = executeTask(persist, dependencies);
  assert.ok(persisted.output);
  assert.deepEqual(Object.keys(persisted.output as object).sort(), ['persistedAt', 'recordId']);
  assert.deepEqual(executeTask({ ...persist, attempt: 2, id: 'task-retry' }, dependencies).output, persisted.output);

  const fetchFault = task({
    capabilityKey: 'crawler.fetch',
    operationId: 'op_p2_fetch',
    processId: 'p2',
    stepId: 'fetch',
    input: { sourceUrl: 'https://example.com/retry/orders/2' },
  });
  const failedFetch = executeTask(fetchFault, dependencies);
  assert.equal(failedFetch.error?.code, 'SOURCE_UNAVAILABLE');
  assert.equal(failedFetch.error?.retryable, true);
  const retryFetch = executeTask({ ...fetchFault, attempt: 2 }, dependencies);
  assert.ok(retryFetch.output);

  const agentFailFetch = executeTask(
    task({
      capabilityKey: 'crawler.fetch',
      operationId: 'op_p3_fetch',
      processId: 'p3',
      stepId: 'fetch',
      input: { sourceUrl: 'https://example.com/agent-fail/orders/3' },
    }),
    dependencies,
  );
  const agentFailAnalyze = task({
    capabilityKey: 'agent.analyze',
    operationId: 'op_p3_analyze',
    processId: 'p3',
    stepId: 'analyze',
    input: { contentRef: (agentFailFetch.output as { contentRef: string }).contentRef },
  });
  const rejected = executeTask(agentFailAnalyze, dependencies);
  assert.equal(rejected.error?.code, 'ANALYSIS_REJECTED');
  assert.equal(rejected.error?.retryable, false);
  assert.ok(executeTask({ ...agentFailAnalyze, attempt: 2 }, dependencies).output);
});
