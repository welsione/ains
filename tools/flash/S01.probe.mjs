// 由任务出题人维护。R3 起改为通过新治理/编排公开入口复现 S01 独立断言。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabaseConnection } from '../../foundation/runtime/server/database.ts';
import { ContractRegistry } from '../../foundation/runtime/contracts/schema-registry.ts';
import { executionContractDigest } from '../../foundation/runtime/contracts/digest.ts';
import {
  CapabilityRegistry,
  buildServiceNodes,
  createHeartbeatStore,
  ensureGovernanceSchema,
} from '../../modules/governance/backend/public.ts';
import {
  WorkerSessionService,
  WorkflowRuntime,
  WorkflowRegistry,
  buildLocalReleaseManifest,
  createTaskStatsProvider,
  ensureOrchestrationSchema,
  loadWorkflowDefinitions,
} from '../../modules/orchestration/backend/public.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const schemaDirs = [
  path.join(root, 'foundation/runtime/contracts/schemas'),
  path.join(root, 'modules/orchestration/contracts/schemas'),
  path.join(root, 'modules/governance/contracts/schemas'),
  path.join(root, 'examples/order-analysis/modules/orders/contracts/schemas'),
].filter((dir) => fs.existsSync(dir));
const contracts = new ContractRegistry(schemaDirs);
const realCapabilitiesDir = path.join(
  root,
  'examples/order-analysis/modules/orders/contracts/capabilities',
);
const capabilities = new CapabilityRegistry(contracts, realCapabilitiesDir);
const workflows = new WorkflowRegistry(
  contracts,
  loadWorkflowDefinitions(
    contracts,
    capabilities,
    path.join(root, 'examples/order-analysis/modules/orders/contracts/workflows'),
  ),
  capabilities,
);
const db = openDatabaseConnection(':memory:');
ensureOrchestrationSchema(db);
ensureGovernanceSchema(db);
const heartbeatStore = createHeartbeatStore(db);
const taskStats = createTaskStatsProvider(db);
const runtime = new WorkflowRuntime({
  db,
  registry: workflows,
  contracts,
  capabilities,
  heartbeatStore,
});
const context = { tenantId: 'tenant-a', appId: 'app-a' };
const owner = 'crawler-service';
const principal = {
  principalId: 'demo-worker',
  token: 'demo-worker-token',
  scopes: [context],
  storageScope: 'local',
};
const sessions = new WorkerSessionService({
  db,
  contracts,
  capabilities,
  environment: 'local',
  identity: { mode: 'local', principals: [principal] },
  releases: [
    buildLocalReleaseManifest(capabilities.list(), {
      releaseId: 's01-probe',
      build: 'probe',
    }),
  ],
});
const worker = {
  principal,
  context: { tenantId: context.tenantId, appId: context.appId, userId: principal.principalId },
};
const registered = sessions.register(worker, {
  instanceId: 'demo-worker',
  bootId: 's01-probe-boot',
  releaseId: 's01-probe',
  maxConcurrency: 1,
  bindings: [
    {
      ref: 'crawler.fetch@1',
      digestFormat: 'execution-v2',
      contractDigest: executionContractDigest(capabilities.getByRef('crawler.fetch@1')),
    },
  ],
});
sessions.heartbeat(worker, registered.sessionId, {
  generation: registered.generation,
  seq: 1,
  freeSlots: 1,
  bindings: [{ ref: 'crawler.fetch@1', readiness: 'READY' }],
});
const original = capabilities.getByRef('crawler.fetch@1');
assert.equal(original.owner, owner);

function view(extraOwner = owner) {
  const capabilityView = {
    list: () => [...capabilities.list(), { ...original, version: 2, owner: extraOwner }],
  };
  return buildServiceNodes({
    capabilities: capabilityView,
    taskStats,
    heartbeatStore,
    context,
  });
}

function start(key, scope = context) {
  return runtime.startProcess({
    workflowId: 'scrape-analyze-persist',
    version: 2,
    context: scope,
    businessKey: key,
    input: { orderId: key, sourceUrl: 'https://example.com/order' },
  }).process.id;
}

function check(count) {
  const nodes = view();
  assert.equal(nodes.items.find((n) => n.serviceId === owner).capabilityCount, 2);
  assert.equal(nodes.summary.activeTasks, count, 'S01_MULTIVERSION_TOTAL');
  assert.equal(nodes.items.find((n) => n.serviceId === owner).activeTasks, count);
  // 同名不同版本分属不同服务时，按 key 去重仍会串计。
  const split = view('next-crawler');
  assert.equal(split.items.find((n) => n.serviceId === 'next-crawler').activeTasks, 0);
  assert.equal(split.items.find((n) => n.serviceId === owner).activeTasks, count);
  assert.equal(split.summary.activeTasks, count);
}

try {
  start('OTHER-APP', { ...context, appId: 'app-b' });
  start('OTHER-TENANT', { ...context, tenantId: 'tenant-b' });
  check(0);
  const first = start('ORDER-1');
  check(1);
  const leased = sessions.poll(worker, registered.sessionId, {
    requestId: 's01-probe-poll',
    freeSlots: 1,
    refs: ['crawler.fetch@1'],
  }).task;
  assert.equal(leased?.processId, first);
  assert.ok(leased);
  check(1);
  const second = start('ORDER-2');
  check(2);
  runtime.cancelProcess(first, context, 'test');
  runtime.reportTaskV2(
    leased.id,
    {
      sessionId: registered.sessionId,
      leaseToken: leased.leaseToken,
      attempt: leased.attempt,
      status: 'SUCCEEDED',
      output: { contentRef: 'object://demo-content/s01-probe/content.html' },
      execution: capabilities.getByRef('crawler.fetch@1').runtime,
    },
    worker.context,
  );
  check(1);
  runtime.cancelProcess(second, context, 'test');
  check(0);
  console.log('S01_PROBE_PASS');
} finally {
  db.close();
}
