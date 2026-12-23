import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDemoApp } from '../server/src/server.js';

const tenantHeaders = {
  'x-tenant-id': 'api-tenant',
  'x-app-id': 'api-app',
  'x-user-id': 'api-tester',
};

const input = {
  orderId: 'ORD-API-1',
  sourceUrl: 'https://example.com/orders/api-1',
};

const scrapeOutput = {
  orderId: input.orderId,
  sourceUrl: input.sourceUrl,
  contentRef: 'object://demo-content/api/content.html',
  contentHash: 'b'.repeat(64),
  bytes: 99,
};

const analyzeOutput = {
  orderId: input.orderId,
  contentRef: scrapeOutput.contentRef,
  analysisRef: 'object://demo-analysis/api/analysis.json',
  summary: 'api happy path',
  score: 91,
};

const persistOutput = {
  orderId: input.orderId,
  analysisRef: analyzeOutput.analysisRef,
  recordId: 'rec-api-1',
  persistedAt: '2026-01-01T00:00:00.000Z',
};

test('API: page contract, idempotent start, tenant isolation, full workflow', async (t) => {
  const demo = await buildDemoApp({ dbPath: ':memory:', serveStatic: false });
  t.after(async () => {
    await demo.app.close();
  });
  const { app } = demo;

  const page = await app.inject({ method: 'GET', url: '/api/pages/processes' });
  assert.equal(page.statusCode, 200);
  const pageBody = page.json();
  assert.equal(pageBody.status, 0);
  assert.equal(pageBody.data.pageId, 'processes');
  assert.equal(pageBody.data.schema.type, 'page');

  const start = await app.inject({
    method: 'POST',
    url: '/api/processes',
    headers: tenantHeaders,
    payload: { input },
  });
  assert.equal(start.statusCode, 201);
  const startBody = start.json();
  assert.equal(startBody.status, 0);
  const processId = startBody.data.processId as string;
  assert.equal(startBody.data.state, 'RUNNING');
  assert.equal(startBody.data.idempotent, false);

  const duplicate = await app.inject({
    method: 'POST',
    url: '/api/processes',
    headers: tenantHeaders,
    payload: { input },
  });
  assert.equal(duplicate.statusCode, 200);
  assert.equal(duplicate.json().data.processId, processId);
  assert.equal(duplicate.json().data.idempotent, true);

  const list = await app.inject({
    method: 'GET',
    url: '/api/processes',
    headers: tenantHeaders,
  });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().data.total, 1);
  assert.equal(list.json().data.items[0].processId, processId);

  const otherTenant = await app.inject({
    method: 'GET',
    url: `/api/processes/${processId}`,
    headers: { ...tenantHeaders, 'x-tenant-id': 'other-tenant' },
  });
  assert.equal(otherTenant.statusCode, 404);
  assert.equal(otherTenant.json().code, 'NOT_FOUND');

  const steps = [
    ['scrape', scrapeOutput],
    ['analyze', analyzeOutput],
    ['persist', persistOutput],
  ] as const;

  for (const [taskType, output] of steps) {
    const poll = await app.inject({
      method: 'POST',
      url: '/api/tasks/poll',
      headers: tenantHeaders,
      payload: { workerId: 'api-worker', taskTypes: [taskType] },
    });
    assert.equal(poll.statusCode, 200);
    const task = poll.json().data.task;
    assert.ok(task, `expected a ${taskType} task`);
    assert.equal(task.taskType, taskType);

    const report = await app.inject({
      method: 'POST',
      url: `/api/tasks/${task.id}/report`,
      headers: tenantHeaders,
      payload: { attempt: task.attempt, status: 'SUCCEEDED', output },
    });
    assert.equal(report.statusCode, 200);
    if (taskType === 'persist') {
      assert.equal(report.json().data.process.state, 'COMPLETED');
    }
  }

  const detail = await app.inject({
    method: 'GET',
    url: `/api/processes/${processId}`,
    headers: tenantHeaders,
  });
  assert.equal(detail.statusCode, 200);
  const detailBody = detail.json().data;
  assert.equal(detailBody.process.state, 'COMPLETED');
  assert.deepEqual(detailBody.tasks.map((task: any) => task.state), [
    'SUCCEEDED',
    'SUCCEEDED',
    'SUCCEEDED',
  ]);
  assert.equal(detailBody.events.at(-1).type, 'process.completed');
});

test('API: contract violation returns 422 and process fails cleanly', async (t) => {
  const demo = await buildDemoApp({ dbPath: ':memory:', serveStatic: false });
  t.after(async () => {
    await demo.app.close();
  });
  const { app } = demo;

  const start = await app.inject({
    method: 'POST',
    url: '/api/processes',
    headers: tenantHeaders,
    payload: { input: { orderId: 'ORD-BAD', sourceUrl: 'https://example.com/bad' } },
  });
  assert.equal(start.statusCode, 201);
  const processId = start.json().data.processId;

  const poll = await app.inject({
    method: 'POST',
    url: '/api/tasks/poll',
    headers: tenantHeaders,
    payload: { workerId: 'api-worker', taskTypes: ['scrape'] },
  });
  const task = poll.json().data.task;

  const report = await app.inject({
    method: 'POST',
    url: `/api/tasks/${task.id}/report`,
    headers: tenantHeaders,
    payload: { attempt: task.attempt, status: 'SUCCEEDED', output: { orderId: 'ORD-BAD' } },
  });
  assert.equal(report.statusCode, 422);
  assert.equal(report.json().code, 'CONTRACT_VIOLATION');

  const detail = await app.inject({
    method: 'GET',
    url: `/api/processes/${processId}`,
    headers: tenantHeaders,
  });
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.json().data.process.state, 'FAILED');
  assert.equal(detail.json().data.process.errorCode, 'CONTRACT_VIOLATION');
});