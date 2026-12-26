import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { ContractRegistry } from '../../foundation/runtime/contracts/schema-registry.ts';
import { openDatabaseConnection } from '../../foundation/runtime/server/database.ts';
import {
  createAuthTokenService,
  installAuthContext,
} from '../../foundation/runtime/server/http.ts';
import {
  CapabilityRegistry,
  createHeartbeatStore,
  ensureGovernanceSchema,
  registerGovernanceRoutes,
  type CatalogWorkflowDefinitionLike,
  type CatalogWorkflowSource,
} from '../../modules/governance/backend/public.ts';
import {
  WorkerSessionService,
  WorkflowRegistry,
  WorkflowRuntime,
  buildLocalReleaseManifest,
  createTaskStatsProvider,
  ensureOrchestrationSchema,
  loadWorkflowDefinitions,
} from '../../modules/orchestration/backend/public.ts';
import { createSessionHandle } from './v2-session-helper.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const ordersDir = path.join(root, 'examples/order-analysis/modules/orders/contracts');
const auth = createAuthTokenService({ secret: 'v12-b1-test-secret' });
const headers = {
  'content-type': 'application/json',
  ...auth.authHeaders({
    sub: 'stats-user',
    tenantId: 'stats-tenant',
    appId: 'stats-app',
    roles: ['user'],
  }),
};
const context = { tenantId: 'stats-tenant', appId: 'stats-app', userId: 'stats-user' };
const T0 = '2026-12-24T00:00:00.000Z';

interface Counts {
  queuedTasks: number;
  backoffTasks: number;
  leasedTasks: number;
  expiredTasks: number;
  activeTasks: number;
}

interface ServicesData {
  observedAt: string;
  items: Array<
    Counts & {
      serviceId: string;
      title: string;
      description: string;
      capabilities: Array<Counts & { ref: string; key: string; version: number }>;
    }
  >;
  summary: Counts & { serviceCount: number };
}

const zero: Counts = {
  queuedTasks: 0,
  backoffTasks: 0,
  leasedTasks: 0,
  expiredTasks: 0,
  activeTasks: 0,
};

function checkShape(target: Counts) {
  for (const key of Object.keys(zero) as Array<keyof Counts>) {
    assert.equal(typeof target[key], 'number', `missing numeric ${key}`);
  }
  assert.equal(
    target.queuedTasks + target.backoffTasks + target.leasedTasks + target.expiredTasks,
    target.activeTasks,
  );
}

function assertCounts(target: Counts, expected: Partial<Counts>) {
  checkShape(target);
  const actual: Record<string, number> = {};
  for (const key of Object.keys(zero) as Array<keyof Counts>) {
    actual[key] = target[key];
  }
  assert.deepEqual(actual, { ...zero, ...expected });
}

function fixture(t: test.TestContext, options: { secondOwner?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-v12-b1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const capabilitiesDir = path.join(dir, 'capabilities');
  const workflowsDir = path.join(dir, 'workflows');
  const schemasDir = path.join(dir, 'schemas');
  fs.mkdirSync(capabilitiesDir, { recursive: true });
  fs.mkdirSync(workflowsDir, { recursive: true });
  fs.mkdirSync(schemasDir, { recursive: true });
  for (const file of fs.readdirSync(path.join(ordersDir, 'capabilities'))) {
    if (!file.endsWith('.json')) continue;
    fs.copyFileSync(
      path.join(ordersDir, 'capabilities', file),
      path.join(capabilitiesDir, file),
    );
  }
  for (const file of fs.readdirSync(path.join(ordersDir, 'schemas'))) {
    if (!file.endsWith('.schema.json')) continue;
    fs.copyFileSync(path.join(ordersDir, 'schemas', file), path.join(schemasDir, file));
  }
  for (const file of fs.readdirSync(path.join(ordersDir, 'workflows'))) {
    if (!file.endsWith('.json')) continue;
    fs.copyFileSync(path.join(ordersDir, 'workflows', file), path.join(workflowsDir, file));
  }
  const crawlerV1 = JSON.parse(
    fs.readFileSync(path.join(capabilitiesDir, 'crawler.fetch.v1.json'), 'utf8'),
  ) as Record<string, unknown>;
  fs.writeFileSync(
    path.join(capabilitiesDir, 'crawler.fetch.v2.json'),
    JSON.stringify(
      {
        ...crawlerV1,
        version: 2,
        title: '抓取网页内容（第二版）',
        ...(options.secondOwner ? { owner: options.secondOwner } : {}),
        runtime: { implementationVersion: 'crawler-2.0.0', configVersion: 'fetch-demo-v2' },
      },
      null,
      2,
    ),
  );
  const workflowV2 = JSON.parse(
    fs.readFileSync(path.join(ordersDir, 'workflows/scrape-analyze-persist.v2.json'), 'utf8'),
  ) as {
    version: number;
    steps: Array<{ id: string; use?: string }>;
  };
  fs.writeFileSync(
    path.join(workflowsDir, 'scrape-analyze-persist.v3.json'),
    JSON.stringify(
      {
        ...workflowV2,
        version: 3,
        title: '抓取第二版 → 分析 → 落库',
        steps: workflowV2.steps.map((step) =>
          step.id === 'fetch' ? { ...step, use: 'crawler.fetch@2' } : step,
        ),
      },
      null,
      2,
    ),
  );

  const contractSchemas = [
    path.join(root, 'foundation/runtime/contracts/schemas'),
    path.join(root, 'modules/orchestration/contracts/schemas'),
    path.join(root, 'modules/governance/contracts/schemas'),
    schemasDir,
  ];
  const contracts = new ContractRegistry(contractSchemas);
  const capabilities = new CapabilityRegistry(contracts, capabilitiesDir);
  const registry = new WorkflowRegistry(
    contracts,
    loadWorkflowDefinitions(contracts, capabilities, workflowsDir),
    capabilities,
  );
  const db = openDatabaseConnection(':memory:');
  ensureOrchestrationSchema(db);
  ensureGovernanceSchema(db);
  const heartbeatStore = createHeartbeatStore(db);
  const taskStats = createTaskStatsProvider(db);
  let clock = new Date(T0);
  const runtime = new WorkflowRuntime({
    db,
    registry,
    contracts,
    capabilities,
    heartbeatStore,
    now: () => clock,
    defaultModelTokenBudget: 100_000,
  });
  const principal = {
    principalId: 'b1-worker',
    token: 'b1-token',
    scopes: [{ tenantId: context.tenantId, appId: context.appId }],
    storageScope: 'shared-store',
  };
  const releases = [
    buildLocalReleaseManifest(capabilities.list(), {
      releaseId: 'b1-release',
      build: 'b1-test',
    }),
  ];
  const sessions = new WorkerSessionService({
    db,
    contracts,
    capabilities,
    now: () => clock,
    identity: { mode: 'local', principals: [principal] },
    releases,
  });
  const handle = (refs: string[]) =>
    createSessionHandle({
      sessions,
      runtime,
      capabilities,
      context,
      principal,
      releaseId: 'b1-release',
      refs,
      instanceId: 'b1-worker',
      bootId: 'b1-boot',
    });
  const app = Fastify({ logger: false });
  installAuthContext(app, auth);
  registerGovernanceRoutes(app, {
    capabilities,
    taskStats,
    heartbeatStore,
    workflows: {
      list: () => registry.list() as unknown as CatalogWorkflowDefinitionLike[],
    } satisfies CatalogWorkflowSource,
    now: () => clock,
  });
  t.after(async () => {
    await app.close();
    db.close();
  });
  return {
    app,
    runtime,
    db,
    handle,
    heartbeatStore,
    setClock(iso: string) {
      clock = new Date(iso);
    },
    advance(ms: number) {
      clock = new Date(clock.getTime() + ms);
    },
    nowIso: () => clock.toISOString(),
  };
}

async function services(
  app: Awaited<ReturnType<typeof fixture>>['app'],
  scopeHeaders: Record<string, string> = headers,
): Promise<ServicesData> {
  const response = await app.inject({
    method: 'GET',
    url: '/api/v2/services',
    headers: scopeHeaders,
  });
  assert.equal(response.statusCode, 200);
  const data = response.json().data as ServicesData;
  assert.equal(typeof data.observedAt, 'string');
  assert.ok(Array.isArray(data.items));
  assert.ok(data.summary);
  checkShape(data.summary);
  for (const item of data.items) {
    checkShape(item);
    assert.ok(Array.isArray(item.capabilities));
    for (const capability of item.capabilities) {
      checkShape(capability);
    }
  }
  return data;
}

function service(data: ServicesData, serviceId: string) {
  const found = data.items.find((item) => item.serviceId === serviceId);
  assert.ok(found, `missing service ${serviceId}`);
  return found;
}

function version(item: ServicesData['items'][number], ref: string) {
  const found = item.capabilities.find((capability) => capability.ref === ref);
  assert.ok(found, `missing capability ${ref}`);
  return found;
}

function start(
  runtime: Awaited<ReturnType<typeof fixture>>['runtime'],
  businessKey: string,
  versionNumber: 2 | 3,
  scope = context,
) {
  return runtime.startProcess({
    workflowId: 'scrape-analyze-persist',
    version: versionNumber,
    businessKey,
    context: scope,
    input: { orderId: businessKey, sourceUrl: `https://example.com/orders/${businessKey}` },
  }).process;
}

test('A02 空队列、跨作用域与同键两版本按精确版本互斥计数', async (t) => {
  const h = fixture(t);

  const empty = await services(h.app);
  assert.equal(empty.observedAt, T0);
  assert.equal(empty.items.length, 3);
  assert.equal(empty.summary.serviceCount, 3);
  assertCounts(empty.summary, {});
  assertCounts(service(empty, 'crawler-service'), {});
  assertCounts(version(service(empty, 'crawler-service'), 'crawler.fetch@1'), {});
  assertCounts(version(service(empty, 'crawler-service'), 'crawler.fetch@2'), {});

  start(h.runtime, 'ORDER-OTHER-APP', 2, { ...context, appId: 'other-app' });
  start(h.runtime, 'ORDER-OTHER-TENANT', 2, { ...context, tenantId: 'other-tenant' });
  start(h.runtime, 'ORDER-V2', 2);
  let data = await services(h.app);
  const crawler = service(data, 'crawler-service');
  assertCounts(crawler, { queuedTasks: 1, activeTasks: 1 });
  assertCounts(version(crawler, 'crawler.fetch@1'), { queuedTasks: 1, activeTasks: 1 });
  assertCounts(version(crawler, 'crawler.fetch@2'), {});
  assertCounts(data.summary, { queuedTasks: 1, activeTasks: 1 });
  assert.equal(
    (await services(h.app, auth.authHeaders({
      sub: 'stats-user',
      tenantId: 'stats-tenant',
      appId: 'other-app',
      roles: ['user'],
    }))).summary.activeTasks,
    1,
  );
  assert.equal(
    (await services(h.app, auth.authHeaders({
      sub: 'stats-user',
      tenantId: 'other-tenant',
      appId: 'stats-app',
      roles: ['user'],
    }))).summary.activeTasks,
    1,
  );

  start(h.runtime, 'ORDER-V3', 3);
  data = await services(h.app);
  const both = service(data, 'crawler-service');
  assertCounts(both, { queuedTasks: 2, activeTasks: 2 });
  assertCounts(version(both, 'crawler.fetch@1'), { queuedTasks: 1, activeTasks: 1 });
  assertCounts(version(both, 'crawler.fetch@2'), { queuedTasks: 1, activeTasks: 1 });
  assertCounts(service(data, 'agent-service'), {});
  assertCounts(service(data, 'business-service'), {});
  assertCounts(data.summary, { queuedTasks: 2, activeTasks: 2 });

  // Two instances reporting the same version do not multiply task counts.
  const scope = context;
  h.heartbeatStore.touch(scope, 'instance-a', ['crawler.fetch@1'], h.nowIso());
  h.heartbeatStore.touch(scope, 'instance-b', ['crawler.fetch@1'], h.nowIso());
  data = await services(h.app);
  assertCounts(service(data, 'crawler-service'), { queuedTasks: 2, activeTasks: 2 });
  assertCounts(data.summary, { queuedTasks: 2, activeTasks: 2 });

  const leaseRow = h.db
    .prepare("SELECT id, capability_version FROM tasks WHERE process_id = (SELECT id FROM processes WHERE business_key = 'ORDER-V2')")
    .get() as { id: string; capability_version: number };
  assert.equal(leaseRow.capability_version, 1);
  h.db
    .prepare("UPDATE tasks SET state = 'LEASED', worker_id = 'instance-a', deadline_at = ? WHERE id = ?")
    .run(new Date(Date.parse(T0) + 90_000).toISOString(), leaseRow.id);
  data = await services(h.app);
  const afterLease = service(data, 'crawler-service');
  assertCounts(afterLease, { queuedTasks: 1, leasedTasks: 1, activeTasks: 2 });
  assertCounts(version(afterLease, 'crawler.fetch@1'), {
    leasedTasks: 1,
    activeTasks: 1,
  });
  assertCounts(version(afterLease, 'crawler.fetch@2'), {
    queuedTasks: 1,
    activeTasks: 1,
  });
  assertCounts(data.summary, { queuedTasks: 1, leasedTasks: 1, activeTasks: 2 });

  const queuedProcess = h.runtime.listProcesses(context).find(
    (process) => process.businessKey === 'ORDER-V3',
  );
  assert.ok(queuedProcess);
  h.runtime.cancelProcess(queuedProcess.id, context, 'cancel queued task');
  data = await services(h.app);
  assertCounts(service(data, 'crawler-service'), {
    leasedTasks: 1,
    activeTasks: 1,
  });
  assertCounts(version(service(data, 'crawler-service'), 'crawler.fetch@2'), {});
  assertCounts(data.summary, { leasedTasks: 1, activeTasks: 1 });

  const leasedProcess = h.runtime.listProcesses(context).find(
    (process) => process.businessKey === 'ORDER-V2',
  );
  assert.ok(leasedProcess);
  h.runtime.cancelProcess(leasedProcess.id, context, 'cancel leased task');
  data = await services(h.app);
  assertCounts(service(data, 'crawler-service'), {});
  assertCounts(data.summary, {});
});

test('A02 退避、可领取与未扫描执行截止分开计数且查询不改变状态', async (t) => {
  const h = fixture(t);
  start(h.runtime, 'ORDER-RETRY', 2);
  const worker = h.handle(['crawler.fetch@1']);
  const first = worker.poll(['crawler.fetch@1']);
  assert.ok(first);
  assert.equal(first.capabilityVersion, 1);
  const failed = worker.report(first, {
    attempt: 1,
    status: 'FAILED',
    error: {
      code: 'SOURCE_UNAVAILABLE',
      message: 'simulated transient failure',
      retryable: true,
    },
  });
  assert.equal(failed.process.state, 'RUNNING');
  assert.equal(failed.task.state, 'FAILED');

  let data = await services(h.app);
  assert.equal(data.observedAt, T0);
  assertCounts(version(service(data, 'crawler-service'), 'crawler.fetch@1'), {
    backoffTasks: 1,
    activeTasks: 1,
  });
  assertCounts(data.summary, { backoffTasks: 1, activeTasks: 1 });

  h.advance(99);
  data = await services(h.app);
  assertCounts(version(service(data, 'crawler-service'), 'crawler.fetch@1'), {
    backoffTasks: 1,
    activeTasks: 1,
  });

  h.advance(1);
  data = await services(h.app);
  assertCounts(version(service(data, 'crawler-service'), 'crawler.fetch@1'), {
    queuedTasks: 1,
    activeTasks: 1,
  });

  const second = worker.poll(['crawler.fetch@1']);
  assert.ok(second);
  assert.equal(second.attempt, 2);
  data = await services(h.app);
  assertCounts(version(service(data, 'crawler-service'), 'crawler.fetch@1'), {
    leasedTasks: 1,
    activeTasks: 1,
  });

  const leaseDeadline = Date.parse(second.deadlineAt);
  const eventsBefore = (
    h.db.prepare('SELECT COUNT(*) AS count FROM events').get() as { count: number }
  ).count;

  h.setClock(new Date(leaseDeadline - 1).toISOString());
  data = await services(h.app);
  assertCounts(version(service(data, 'crawler-service'), 'crawler.fetch@1'), {
    leasedTasks: 1,
    activeTasks: 1,
  });

  h.setClock(new Date(leaseDeadline).toISOString());
  data = await services(h.app);
  assertCounts(version(service(data, 'crawler-service'), 'crawler.fetch@1'), {
    expiredTasks: 1,
    activeTasks: 1,
  });
  assertCounts(data.summary, { expiredTasks: 1, activeTasks: 1 });

  // Read-only statistics must not run timeout scans, write rows or add events.
  const raw = h.db.prepare('SELECT state FROM tasks WHERE id = ?').get(second.id) as {
    state: string;
  };
  assert.equal(raw.state, 'LEASED');
  const eventsAfter = (
    h.db.prepare('SELECT COUNT(*) AS count FROM events').get() as { count: number }
  ).count;
  assert.equal(eventsAfter, eventsBefore);
});

test('A02 同名能力版本按所属服务分别归属并只汇总一次', async (t) => {
  const h = fixture(t, { secondOwner: 'next-crawler-service' });
  start(h.runtime, 'ORDER-OWNER-1', 2);
  start(h.runtime, 'ORDER-OWNER-2', 3);
  const data = await services(h.app);
  assert.equal(data.summary.serviceCount, 4);
  const original = service(data, 'crawler-service');
  const next = service(data, 'next-crawler-service');
  assert.deepEqual(
    original.capabilities.map((capability) => capability.ref),
    ['crawler.fetch@1'],
  );
  assert.deepEqual(
    next.capabilities.map((capability) => capability.ref),
    ['crawler.fetch@2'],
  );
  assertCounts(version(original, 'crawler.fetch@1'), { queuedTasks: 1, activeTasks: 1 });
  assertCounts(version(next, 'crawler.fetch@2'), { queuedTasks: 1, activeTasks: 1 });
  assertCounts(original, { queuedTasks: 1, activeTasks: 1 });
  assertCounts(next, { queuedTasks: 1, activeTasks: 1 });
  assertCounts(data.summary, { queuedTasks: 2, activeTasks: 2 });
});
