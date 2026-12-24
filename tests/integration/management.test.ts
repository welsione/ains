import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRootApp as buildDemoApp } from '../../apps/server/src/app.js';
import { modules as serverModules } from '../../.ains/generated/registry/server.js';

const headers = {
  'content-type': 'application/json',
  'x-tenant-id': 'ops-tenant',
  'x-app-id': 'ops-app',
  'x-user-id': 'ops-user',
};

test('service nodes: grouped capabilities, worker heartbeat status and tenant isolation', async (t) => {
  const demo = await buildDemoApp({ dbPath: ':memory:', serveStatic: false, modules: serverModules });
  t.after(async () => {
    await demo.app.close();
  });
  const { app } = demo;

  const before = await app.inject({
    method: 'GET',
    url: '/api/service-nodes',
    headers,
  });
  assert.equal(before.statusCode, 200);
  const beforeData = before.json().data;
  assert.equal(beforeData.items.length, 3);
  assert.deepEqual(
    beforeData.items.map((node: { title: string; status: string }) => `${node.title}:${node.status}`),
    ['内容抓取服务:OFFLINE', '智能分析服务:OFFLINE', '业务归档服务:OFFLINE'],
  );
  assert.ok(
    beforeData.items.every(
      (node: { capabilities: Array<{ title: string }> }) => node.capabilities.length >= 1,
    ),
  );
  assert.deepEqual(beforeData.summary, {
    total: 3,
    online: 0,
    partial: 0,
    offline: 3,
    activeTasks: 0,
  });

  // Partial heartbeat: only the crawler capability is polled.
  const partialPoll = await app.inject({
    method: 'POST',
    url: '/api/tasks/poll',
    headers,
    payload: { workerId: 'ops-worker', taskTypes: ['crawler.fetch'] },
  });
  assert.equal(partialPoll.statusCode, 200);
  const partial = await app.inject({ method: 'GET', url: '/api/service-nodes', headers });
  assert.deepEqual(
    partial.json().data.items.map((node: { status: string }) => node.status),
    ['ONLINE', 'OFFLINE', 'OFFLINE'],
  );

  // Full heartbeat: worker polls all capability types.
  await app.inject({
    method: 'POST',
    url: '/api/tasks/poll',
    headers,
    payload: {
      workerId: 'ops-worker',
      taskTypes: ['crawler.fetch', 'agent.analyze', 'business.persist'],
    },
  });
  const online = await app.inject({ method: 'GET', url: '/api/service-nodes', headers });
  assert.equal(online.statusCode, 200);
  const onlineData = online.json().data;
  assert.deepEqual(
    onlineData.items.map((node: { status: string; workerCount: number }) => [node.status, node.workerCount]),
    [
      ['ONLINE', 1],
      ['ONLINE', 1],
      ['ONLINE', 1],
    ],
  );
  const agentNode = onlineData.items.find(
    (node: { serviceId: string }) => node.serviceId === 'agent-service',
  );
  assert.equal(agentNode.capabilities[0].title, '分析内容并评分');
  assert.equal(agentNode.capabilities[0].online, true);
  assert.equal(agentNode.capabilities[0].inputFieldCount, 1);
  assert.equal(agentNode.capabilities[0].outputFieldCount, 3);
  assert.match(agentNode.lastSeenAt, /^\d{4}-\d{2}-\d{2}T/);

  // Another tenant sees no heartbeat.
  const otherTenant = await app.inject({
    method: 'GET',
    url: '/api/service-nodes',
    headers: { ...headers, 'x-tenant-id': 'other-tenant' },
  });
  assert.equal(otherTenant.json().data.summary.online, 0);
});

test('workflow management: versions, involved services and instance status', async (t) => {
  const demo = await buildDemoApp({ dbPath: ':memory:', serveStatic: false, modules: serverModules });
  t.after(async () => {
    await demo.app.close();
  });
  const { app } = demo;

  await app.inject({
    method: 'POST',
    url: '/api/tasks/poll',
    headers,
    payload: {
      workerId: 'ops-worker',
      taskTypes: ['crawler.fetch', 'agent.analyze', 'business.persist'],
    },
  });

  const start = await app.inject({
    method: 'POST',
    url: '/api/processes',
    headers,
    payload: {
      workflowId: 'scrape-analyze-persist',
      version: 2,
      businessKey: 'ops-order/run-1',
      input: { orderId: 'ORD-OPS-1', sourceUrl: 'https://example.com/orders/ops-1' },
    },
  });
  assert.equal(start.statusCode, 201);

  const response = await app.inject({ method: 'GET', url: '/api/workflows', headers });
  assert.equal(response.statusCode, 200);
  const data = response.json().data;
  assert.equal(data.items.length, 2);
  assert.equal(data.summary.workflowCount, 2);
  assert.equal(data.summary.currentVersions, 1);
  assert.equal(data.summary.running, 1);

  const current = data.items.find(
    (item: { lifecycle: string }) => item.lifecycle === 'CURRENT',
  );
  assert.equal(current.version, 2);
  assert.equal(current.title, '抓取 → Agent 分析 → 业务落库（能力绑定版）');
  assert.deepEqual(
    current.services.map(
      (service: { serviceTitle: string; status: string }) =>
        `${service.serviceTitle}:${service.status}`,
    ),
    [
      '内容抓取服务:ONLINE',
      '智能分析服务:ONLINE',
      '业务归档服务:ONLINE',
    ],
  );
  assert.deepEqual(
    current.steps.map(
      (step: { serviceTitle: string; capabilityTitle: string }) =>
        `${step.serviceTitle}->${step.capabilityTitle}`,
    ),
    [
      '内容抓取服务->抓取网页内容',
      '智能分析服务->分析内容并评分',
      '业务归档服务->保存业务分析记录',
    ],
  );
  assert.deepEqual(current.instances, {
    total: 1,
    running: 1,
    completed: 0,
    failed: 0,
    cancelled: 0,
  });

  const history = data.items.find(
    (item: { lifecycle: string }) => item.lifecycle === 'HISTORY',
  );
  assert.equal(history.version, 1);
  assert.deepEqual(
    history.services.map((service: { serviceTitle: string }) => service.serviceTitle),
    ['内容抓取服务', '智能分析服务', '业务归档服务'],
  );
  assert.equal(history.instances.total, 0);
});
