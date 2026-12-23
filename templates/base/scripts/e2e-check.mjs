import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const base = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:8787';
const dataDir = process.env.DEMO_DATA_DIR ?? path.resolve('data');
const headers = {
  'content-type': 'application/json',
  'x-tenant-id': 'demo-tenant',
  'x-app-id': 'demo-app',
  'x-user-id': 'e2e',
};

async function api(path, options = {}) {
  const response = await fetch(base + path, {
    ...options,
    headers: { ...headers, ...(options.headers ?? {}) },
  });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
}

async function start(orderId, sourceUrl = `https://example.com/orders/${orderId}`) {
  return api('/api/processes', {
    method: 'POST',
    body: JSON.stringify({ input: { orderId, sourceUrl } }),
  });
}

async function waitFor(processId, timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const response = await api(`/api/processes/${processId}`);
    if (response.status === 200) {
      const process = response.body.data.process;
      if (['COMPLETED', 'FAILED', 'CANCELLED'].includes(process.state)) {
        return response.body.data;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`timeout waiting for process ${processId}`);
}

const results = {};

// 1. Happy path: A -> B -> C, platform owns state machine.
const normal = await start('ORD-E2E-1');
assert.equal(normal.status, 201);
const normalDetail = await waitFor(normal.body.data.processId);
assert.equal(normalDetail.process.state, 'COMPLETED');
assert.equal(normalDetail.tasks.length, 3);
assert.ok(normalDetail.tasks.every((task) => task.state === 'SUCCEEDED'));
assert.ok(fs.existsSync(path.join(dataDir, 'business-records', 'ORD-E2E-1.json')));
results.happy = {
  processId: normalDetail.process.processId,
  state: normalDetail.process.state,
  tasks: normalDetail.tasks.map((task) => `${task.stepId}#${task.attempt}:${task.state}`),
};

// 2. Idempotent start: same businessKey returns same process.
const duplicate = await start('ORD-E2E-1');
assert.equal(duplicate.status, 200);
assert.equal(duplicate.body.data.idempotent, true);
assert.equal(duplicate.body.data.processId, normal.body.data.processId);
results.idempotent = {
  processId: duplicate.body.data.processId,
  idempotent: duplicate.body.data.idempotent,
};

// 3. Retryable scrape failure: first attempt fails, second succeeds.
const retry = await start('retry-E2E-2');
assert.equal(retry.status, 201);
const retryDetail = await waitFor(retry.body.data.processId);
assert.equal(retryDetail.process.state, 'COMPLETED');
assert.deepEqual(
  retryDetail.tasks.filter((task) => task.stepId === 'scrape').map((task) => task.state),
  ['FAILED', 'SUCCEEDED'],
);
assert.ok(retryDetail.events.some((event) => event.type === 'task.retry_scheduled'));
results.retry = {
  state: retryDetail.process.state,
  scrapeTasks: retryDetail.tasks
    .filter((task) => task.stepId === 'scrape')
    .map((task) => `${task.attempt}:${task.state}`),
};

// 4. Non-retryable agent failure: process fails and no further task runs.
const failure = await start('agent-fail-E2E-3');
assert.equal(failure.status, 201);
const failureDetail = await waitFor(failure.body.data.processId);
assert.equal(failureDetail.process.state, 'FAILED');
assert.equal(failureDetail.process.errorCode, 'AGENT_REJECTED');
assert.equal(
  failureDetail.tasks.find((task) => task.stepId === 'analyze').state,
  'FAILED',
);
results.failure = {
  state: failureDetail.process.state,
  errorCode: failureDetail.process.errorCode,
  tasks: failureDetail.tasks.map((task) => `${task.stepId}:${task.state}`),
};

// 5. Page schema and tenant-scoped list.
const page = await api('/api/pages/processes');
assert.equal(page.status, 200);
assert.equal(page.body.data.schema.type, 'page');

const list = await api('/api/processes');
assert.equal(list.status, 200);
assert.equal(list.body.data.total, 3);
results.page = { pageId: page.body.data.pageId, schemaVersion: page.body.data.schemaVersion };
results.listTotal = list.body.data.total;

console.log(JSON.stringify(results, null, 2));
