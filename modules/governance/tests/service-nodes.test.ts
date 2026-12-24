import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ContractRegistry } from '../../../foundation/runtime/contracts/schema-registry.ts';
import { openDatabaseConnection } from '../../../foundation/runtime/server/database.ts';
import {
  CapabilityRegistry,
  buildServiceNodes,
  createHeartbeatStore,
  ensureGovernanceSchema,
  type TaskStatsProvider,
} from '../backend/public.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const capabilitiesDir = path.join(
  root,
  'examples/order-analysis/modules/orders/contracts/capabilities',
);
const context = { tenantId: 'ops-tenant', appId: 'ops-app', userId: 'ops-user' };
const now = new Date('2026-01-01T00:00:05.000Z');
const at = '2026-01-01T00:00:00.000Z';

function emptyStats(): TaskStatsProvider {
  return { activeTasksByCapability: () => new Map() };
}

test('service nodes: independent read-only projection, heartbeat status and tenant isolation', () => {
  const contracts = new ContractRegistry();
  const capabilities = new CapabilityRegistry(contracts, capabilitiesDir);
  const db = openDatabaseConnection(':memory:');
  ensureGovernanceSchema(db);
  const heartbeatStore = createHeartbeatStore(db);

  const before = buildServiceNodes({
    capabilities,
    taskStats: emptyStats(),
    heartbeatStore,
    context,
    now,
  });
  assert.equal(before.items.length, 3);
  assert.deepEqual(
    before.items.map((node) => `${node.title}:${node.status}`),
    ['内容抓取服务:OFFLINE', '智能分析服务:OFFLINE', '业务归档服务:OFFLINE'],
  );
  assert.ok(before.items.every((node) => node.capabilities.length >= 1));
  assert.deepEqual(before.summary, {
    total: 3,
    online: 0,
    partial: 0,
    offline: 3,
    activeTasks: 0,
  });

  heartbeatStore.touch(context, 'ops-worker', ['crawler.fetch'], at);
  const partial = buildServiceNodes({
    capabilities,
    taskStats: emptyStats(),
    heartbeatStore,
    context,
    now,
  });
  assert.deepEqual(
    partial.items.map((node) => node.status),
    ['ONLINE', 'OFFLINE', 'OFFLINE'],
  );

  heartbeatStore.touch(
    context,
    'ops-worker',
    ['crawler.fetch', 'agent.analyze', 'business.persist'],
    at,
  );
  const online = buildServiceNodes({
    capabilities,
    taskStats: emptyStats(),
    heartbeatStore,
    context,
    now,
  });
  assert.deepEqual(
    online.items.map((node) => [node.status, node.workerCount]),
    [
      ['ONLINE', 1],
      ['ONLINE', 1],
      ['ONLINE', 1],
    ],
  );
  const agentNode = online.items.find((node) => node.serviceId === 'agent-service')!;
  assert.equal(agentNode.capabilities[0].title, '分析内容并评分');
  assert.equal(agentNode.capabilities[0].online, true);
  assert.equal(agentNode.capabilities[0].inputFieldCount, 1);
  assert.equal(agentNode.capabilities[0].outputFieldCount, 3);
  assert.equal(agentNode.lastSeenAt, at);

  const otherTenant = buildServiceNodes({
    capabilities,
    taskStats: emptyStats(),
    heartbeatStore,
    context: { ...context, tenantId: 'other-tenant' },
    now,
  });
  assert.equal(otherTenant.summary.online, 0);
  db.close();
});

test('service nodes: active task counts come from injected read-only provider by exact version and scope', () => {
  const contracts = new ContractRegistry();
  const capabilities = new CapabilityRegistry(contracts, capabilitiesDir);
  const provider: TaskStatsProvider = {
    activeTasksByCapability(scope) {
      if (scope.tenantId !== context.tenantId || scope.appId !== context.appId) return new Map();
      return new Map([
        ['crawler.fetch@1', 2],
        ['agent.analyze@1', 1],
      ]);
    },
  };
  const view = buildServiceNodes({
    capabilities,
    taskStats: provider,
    heartbeats: [],
    context,
    now,
  });
  const crawler = view.items.find((node) => node.serviceId === 'crawler-service')!;
  const agent = view.items.find((node) => node.serviceId === 'agent-service')!;
  const business = view.items.find((node) => node.serviceId === 'business-service')!;
  assert.equal(crawler.activeTasks, 2);
  assert.equal(agent.activeTasks, 1);
  assert.equal(business.activeTasks, 0);
  assert.equal(view.summary.activeTasks, 3);

  const otherScope = buildServiceNodes({
    capabilities,
    taskStats: provider,
    heartbeats: [],
    context: { tenantId: 'other-tenant', appId: context.appId },
    now,
  });
  assert.equal(otherScope.summary.activeTasks, 0);
});
