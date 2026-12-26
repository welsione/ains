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
} from '../../modules/governance/backend/public.ts';
import {
  WorkflowRegistry,
  WorkflowRuntime,
  createTaskStatsProvider,
  ensureOrchestrationSchema,
  loadWorkflowDefinitions,
} from '../../modules/orchestration/backend/public.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const ordersDir = path.join(root, 'examples/order-analysis/modules/orders/contracts');
const realCapabilitiesDir = path.join(ordersDir, 'capabilities');
const headers = {
  'content-type': 'application/json',
  ...createAuthTokenService({ secret: 'governance-counts-test-secret' }).authHeaders({
    sub: 'count-user',
    tenantId: 'count-tenant',
    appId: 'count-app',
    roles: ['user'],
  }),
};
const auth = createAuthTokenService({ secret: 'governance-counts-test-secret' });

function fixture(t: test.TestContext, mutateSecondVersion?: (contract: Record<string, unknown>) => Record<string, unknown>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-governance-counts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const file of fs.readdirSync(realCapabilitiesDir).filter((name) => name.endsWith('.json'))) {
    fs.copyFileSync(path.join(realCapabilitiesDir, file), path.join(dir, file));
  }
  const crawler = JSON.parse(
    fs.readFileSync(path.join(dir, 'crawler.fetch.v1.json'), 'utf8'),
  ) as Record<string, unknown>;
  const second = mutateSecondVersion ? mutateSecondVersion({ ...crawler, version: 2 }) : { ...crawler, version: 2 };
  fs.writeFileSync(path.join(dir, 'crawler.fetch.v2.json'), JSON.stringify(second, null, 2));
  const schemaDirs = [
    path.join(root, 'foundation/runtime/contracts/schemas'),
    path.join(root, 'modules/orchestration/contracts/schemas'),
    path.join(root, 'modules/governance/contracts/schemas'),
    path.join(ordersDir, 'schemas'),
  ];
  const contracts = new ContractRegistry(schemaDirs);
  const capabilities = new CapabilityRegistry(contracts, dir);
  const registry = new WorkflowRegistry(
    contracts,
    loadWorkflowDefinitions(contracts, capabilities, path.join(ordersDir, 'workflows')),
    capabilities,
  );
  const db = openDatabaseConnection(':memory:');
  ensureOrchestrationSchema(db);
  ensureGovernanceSchema(db);
  const heartbeatStore = createHeartbeatStore(db);
  const taskStats = createTaskStatsProvider(db);
  const runtime = new WorkflowRuntime({ db, registry, contracts, capabilities, heartbeatStore });
  const app = Fastify({ logger: false });
  installAuthContext(app, auth);
  registerGovernanceRoutes(app, {
    capabilities,
    taskStats,
    heartbeatStore,
    workflows: {
      list: () => registry.list() as unknown as CatalogWorkflowDefinitionLike[],
    },
  });
  t.after(async () => {
    await app.close();
    db.close();
  });
  return { app, runtime, db };
}

async function nodesFor(
  app: Awaited<ReturnType<typeof fixture>>['app'],
  scopeHeaders: Record<string, string> = headers,
) {
  const response = await app.inject({ method: 'GET', url: '/api/service-nodes', headers: scopeHeaders });
  assert.equal(response.statusCode, 200);
  return response.json().data as {
    items: Array<{ serviceId: string; capabilityCount: number; activeTasks: number }>;
    summary: { activeTasks: number };
  };
}

function startOrder(
  runtime: Awaited<ReturnType<typeof fixture>>['runtime'],
  businessKey: string,
  scope: { tenantId: string; appId: string; userId: string },
) {
  return runtime.startProcess({
    workflowId: 'scrape-analyze-persist',
    version: 2,
    businessKey,
    context: scope,
    input: { orderId: businessKey, sourceUrl: `https://example.com/orders/${businessKey}` },
  }).process.id;
}

test('service counts: one task counts once when two versions share a capability key', async (t) => {
  const { app, runtime, db } = fixture(t);
  const context = { tenantId: 'count-tenant', appId: 'count-app', userId: 'count-user' };

  async function snapshot() {
    const data = await nodesFor(app);
    const crawler = data.items.find((node) => node.serviceId === 'crawler-service');
    assert.ok(crawler);
    assert.equal(crawler.capabilityCount, 2);
    assert.equal(crawler.activeTasks, data.summary.activeTasks);
    return { crawler: crawler.activeTasks, total: data.summary.activeTasks };
  }

  assert.deepEqual(await snapshot(), { crawler: 0, total: 0 });

  startOrder(runtime, 'ORDER-OTHER-APP', { ...context, appId: 'other-app' });
  startOrder(runtime, 'ORDER-OTHER-TENANT', { ...context, tenantId: 'other-tenant' });
  assert.equal(
    (await nodesFor(app, auth.authHeaders({
      sub: 'count-user',
      tenantId: 'count-tenant',
      appId: 'other-app',
      roles: ['user'],
    }))).summary.activeTasks,
    1,
  );
  assert.equal(
    (await nodesFor(app, auth.authHeaders({
      sub: 'count-user',
      tenantId: 'other-tenant',
      appId: 'count-app',
      roles: ['user'],
    }))).summary.activeTasks,
    1,
  );
  assert.deepEqual(await snapshot(), { crawler: 0, total: 0 });

  const first = startOrder(runtime, 'ORDER-1', context);
  assert.deepEqual(await snapshot(), { crawler: 1, total: 1 });

  const firstTask = db
    .prepare('SELECT id FROM tasks WHERE process_id = ?')
    .get(first) as { id: string };
  db.prepare("UPDATE tasks SET state = 'LEASED', worker_id = 'count-worker' WHERE id = ?").run(
    firstTask.id,
  );
  assert.deepEqual(await snapshot(), { crawler: 1, total: 1 });

  const second = startOrder(runtime, 'ORDER-2', context);
  assert.deepEqual(await snapshot(), { crawler: 2, total: 2 });

  for (const [expected, processId] of [
    [1, first],
    [0, second],
  ] as const) {
    runtime.cancelProcess(processId, context, 'count test');
    assert.deepEqual(await snapshot(), { crawler: expected, total: expected });
  }
});

test('service counts: same capability key version is attributed to its own service', async (t) => {
  const { app, runtime } = fixture(t, (contract) => ({
    ...contract,
    owner: 'next-crawler-service',
  }));
  const context = { tenantId: 'count-tenant', appId: 'count-app', userId: 'count-user' };
  startOrder(runtime, 'ORDER-SPLIT-1', context);
  const data = await nodesFor(app);
  const owner = data.items.find((node) => node.serviceId === 'crawler-service');
  const other = data.items.find((node) => node.serviceId === 'next-crawler-service');
  assert.ok(owner);
  assert.ok(other);
  assert.equal(owner.capabilityCount, 1);
  assert.equal(owner.activeTasks, 1);
  assert.equal(other.capabilityCount, 1);
  assert.equal(other.activeTasks, 0);
  assert.equal(data.summary.activeTasks, 1);
});
