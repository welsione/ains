import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const base = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:8787';
const dataDir = process.env.DEMO_DATA_DIR ?? path.resolve('data');
const tenantId = 'demo-tenant';
const appId = 'demo-app';
const configResponse = await fetch(base + '/config.js');
assert.equal(configResponse.status, 200, 'config.js must be served');
const configMatch = /window\.__AINS_CONFIG__\s*=\s*(\{[\s\S]*?\});/.exec(await configResponse.text());
assert.ok(configMatch, 'config.js must expose window.__AINS_CONFIG__');
const webConfig = JSON.parse(configMatch[1]);
assert.ok(webConfig.authToken, 'config.js must include the local auth token');
const headers = {
  'content-type': 'application/json',
  authorization: `Bearer ${webConfig.authToken}`,
};

async function api(pathname, options = {}) {
  const response = await fetch(base + pathname, {
    ...options,
    headers: { ...headers, ...(options.headers ?? {}) },
  });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
}

async function start(businessKey, orderId, sourceUrl = `https://example.com/orders/${orderId}`) {
  return api('/api/processes', {
    method: 'POST',
    body: JSON.stringify({
      workflowId: 'scrape-analyze-persist',
      version: 2,
      businessKey,
      input: { orderId, sourceUrl },
    }),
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
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  throw new Error(`timeout waiting for process ${processId}`);
}

function openWorkerDb() {
  const dbPath = path.join(dataDir, 'worker', 'worker.sqlite');
  assert.ok(fs.existsSync(dbPath), `worker database should exist at ${dbPath}`);
  return new DatabaseSync(dbPath);
}

function recordsByRecordId(db, recordId) {
  return db
    .prepare(
      `SELECT record_id AS recordId, order_id AS orderId, analysis_ref AS analysisRef,
              summary, score, persisted_at AS persistedAt, operation_id AS operationId
       FROM business_records
       WHERE tenant_id = ? AND app_id = ? AND record_id = ?`,
    )
    .all(tenantId, appId, recordId);
}

function recordsByOrderId(db, orderId) {
  return db
    .prepare(
      `SELECT record_id AS recordId, order_id AS orderId, analysis_ref AS analysisRef,
              summary, score, persisted_at AS persistedAt, operation_id AS operationId
       FROM business_records
       WHERE tenant_id = ? AND app_id = ? AND order_id = ?
       ORDER BY persisted_at ASC`,
    )
    .all(tenantId, appId, orderId);
}

const results = {};

// 1. v2 happy path: explicit minimal inputs, pinned capabilities and execution versions.
const normalStart = await start('ORD-E2E-1/run-1', 'ORD-E2E-1', 'https://example.com/orders/e2e-1');
assert.equal(normalStart.status, 201);
const normalId = normalStart.body.data.processId;
assert.equal(normalStart.body.data.resolved.capabilities.length, 3);
const normalDetail = await waitFor(normalId);
assert.equal(normalDetail.process.state, 'COMPLETED');
assert.equal(normalDetail.process.workflowVersion, 2);
assert.deepEqual(normalDetail.tasks.map((task) => task.stepId), ['fetch', 'analyze', 'save']);
assert.ok(normalDetail.tasks.every((task) => task.state === 'SUCCEEDED'));
assert.deepEqual(Object.keys(normalDetail.tasks[0].input), ['sourceUrl']);
assert.deepEqual(Object.keys(normalDetail.tasks[1].input), ['contentRef']);
assert.deepEqual(
  Object.keys(normalDetail.tasks[2].input).sort(),
  ['analysisRef', 'orderId', 'score', 'summary'],
);
assert.equal(normalDetail.tasks[1].execution.modelVersion, 'deterministic-demo-v1');
assert.equal(normalDetail.tasks[1].usage.modelTokens, 80);
assert.ok(normalDetail.process.resolved.definitionDigest);
assert.ok(normalDetail.process.resolved.capabilities.every((pin) => pin.contractDigest));

const workerDb = openWorkerDb();
const normalRecordRows = recordsByRecordId(workerDb, normalDetail.process.output.recordId);
assert.equal(normalRecordRows.length, 1);
const normalRecord = normalRecordRows[0];
assert.equal(normalRecord.orderId, 'ORD-E2E-1');
assert.equal(normalRecord.analysisRef, normalDetail.tasks[2].input.analysisRef);
assert.equal(normalDetail.process.output.persistedAt, normalRecord.persistedAt);
results.happy = {
  processId: normalId,
  state: normalDetail.process.state,
  steps: normalDetail.tasks.map((task) => `${task.stepId}:${task.capabilityKey}`),
  recordId: normalRecord.recordId,
  inputs: normalDetail.tasks.map((task) => Object.keys(task.input)),
  execution: normalDetail.tasks[1].execution,
};

// 2. Idempotent start and explicit version conflict.
const duplicate = await start('ORD-E2E-1/run-1', 'ORD-E2E-1', 'https://example.com/orders/e2e-1');
assert.equal(duplicate.status, 200);
assert.equal(duplicate.body.data.idempotent, true);
assert.equal(duplicate.body.data.processId, normalId);
const versionConflict = await api('/api/processes', {
  method: 'POST',
  body: JSON.stringify({
    workflowId: 'scrape-analyze-persist',
    version: 1,
    businessKey: 'ORD-E2E-1/run-1',
    input: { orderId: 'ORD-E2E-1', sourceUrl: 'https://example.com/orders/e2e-1' },
  }),
});
assert.equal(versionConflict.status, 409);
assert.equal(versionConflict.body.code, 'IDEMPOTENCY_VERSION_CONFLICT');
results.idempotent = { processId: duplicate.body.data.processId, versionConflict: versionConflict.body.code };

// 3. Retryable crawler failure: first attempt fails, second succeeds with the same operationId.
const retryStart = await start('ORD-E2E-2/run-1', 'ORD-E2E-2', 'https://example.com/retry/orders/e2e-2');
assert.equal(retryStart.status, 201);
const retryDetail = await waitFor(retryStart.body.data.processId);
assert.equal(retryDetail.process.state, 'COMPLETED');
const retryFetch = retryDetail.tasks.filter((task) => task.stepId === 'fetch');
assert.deepEqual(retryFetch.map((task) => task.state), ['FAILED', 'SUCCEEDED']);
assert.equal(retryFetch[0].operationId, retryFetch[1].operationId);
assert.ok(retryFetch.every((task) => Object.keys(task.input).join() === 'sourceUrl'));
results.retry = {
  state: retryDetail.process.state,
  fetchTasks: retryFetch.map((task) => `${task.attempt}:${task.state}`),
};

// 4. Non-retryable analysis failure: process stops and never dispatches save.
const failureStart = await start('ORD-E2E-3/run-1', 'ORD-E2E-3', 'https://example.com/agent-fail/orders/e2e-3');
assert.equal(failureStart.status, 201);
const failureDetail = await waitFor(failureStart.body.data.processId);
assert.equal(failureDetail.process.state, 'FAILED');
assert.equal(failureDetail.process.errorCode, 'ANALYSIS_REJECTED');
assert.equal(failureDetail.tasks.find((task) => task.stepId === 'analyze').state, 'FAILED');
assert.equal(failureDetail.tasks.some((task) => task.stepId === 'save'), false);
results.failure = {
  state: failureDetail.process.state,
  errorCode: failureDetail.process.errorCode,
  tasks: failureDetail.tasks.map((task) => `${task.stepId}:${task.state}`),
};

// 5. Persist succeeded but first report was lost: timeout -> retry -> original receipt.
const lostStart = await start('ORD-LOST-E2E/run-1', 'report-lost-E2E-3');
assert.equal(lostStart.status, 201);
const lostDetail = await waitFor(lostStart.body.data.processId, 20000);
assert.equal(lostDetail.process.state, 'COMPLETED');
const lostSave = lostDetail.tasks.filter((task) => task.stepId === 'save');
assert.deepEqual(lostSave.map((task) => task.state), ['TIMED_OUT', 'SUCCEEDED']);
assert.equal(lostSave[0].operationId, lostSave[1].operationId);
assert.deepEqual(lostSave[0].input, lostSave[1].input);
const lostRecords = recordsByOrderId(workerDb, 'report-lost-E2E-3');
assert.equal(lostRecords.length, 1);
assert.equal(lostRecords[0].analysisRef, lostSave[1].input.analysisRef);
assert.equal(lostRecords[0].recordId, lostDetail.process.output.recordId);
assert.equal(lostRecords[0].persistedAt, lostDetail.process.output.persistedAt);
assert.deepEqual(lostSave[1].output, lostDetail.process.output);
results.reportLost = {
  state: lostDetail.process.state,
  saveTasks: lostSave.map((task) => `${task.attempt}:${task.state}`),
  operationId: lostSave[1].operationId,
  recordCount: lostRecords.length,
  recordId: lostRecords[0].recordId,
};

// 6. Active rerun with a new businessKey creates a new record and leaves the old record intact.
const rerunStart = await start('ORD-E2E-1/run-2', 'ORD-E2E-1', 'https://example.com/orders/e2e-1-v2');
assert.equal(rerunStart.status, 201);
const rerunId = rerunStart.body.data.processId;
assert.notEqual(rerunId, normalId);
const rerunDetail = await waitFor(rerunId);
assert.equal(rerunDetail.process.state, 'COMPLETED');
const rerunRecordRows = recordsByRecordId(workerDb, rerunDetail.process.output.recordId);
assert.equal(rerunRecordRows.length, 1);
assert.notEqual(rerunRecordRows[0].recordId, normalRecord.recordId);
assert.equal(rerunRecordRows[0].analysisRef, rerunDetail.tasks[2].input.analysisRef);
const twoRecords = recordsByOrderId(workerDb, 'ORD-E2E-1');
assert.equal(twoRecords.length, 2);
assert.equal(recordsByRecordId(workerDb, normalRecord.recordId)[0].analysisRef, normalRecord.analysisRef);
results.rerun = {
  processId: rerunId,
  recordsForOrder: twoRecords.length,
  oldRecordId: normalRecord.recordId,
  newRecordId: rerunRecordRows[0].recordId,
};

// 7. Sync API + outbox/event subscriber does not create a workflow; order snapshot stays immutable.
const processCountBeforeSync = (await api('/api/processes')).body.data.total;
const profileUpdate = await api('/api/profile/display-name', {
  method: 'POST',
  body: JSON.stringify({
    requestId: 'e2e-profile-1',
    displayName: 'E2E索引-index-fail',
    address: '上海市浦东新区 100 号',
  }),
});
assert.equal(profileUpdate.status, 201);
assert.equal(profileUpdate.body.data.profile.version, 1);
assert.equal(profileUpdate.body.data.projection, null);
assert.equal(profileUpdate.body.data.events[0].status, 'FAILED');
assert.equal(profileUpdate.body.data.events[0].lastError, 'SEARCH_INDEX_UNAVAILABLE');
const profileEventId = profileUpdate.body.data.events[0].eventId;
const profileReplay = await api('/api/profile/display-name', {
  method: 'POST',
  body: JSON.stringify({
    requestId: 'e2e-profile-1',
    displayName: 'E2E索引-index-fail',
    address: '上海市浦东新区 100 号',
  }),
});
assert.equal(profileReplay.status, 200);
assert.equal(profileReplay.body.data.idempotent, true);
assert.equal(profileReplay.body.data.events.length, 1);

const profileRetry = await api(`/api/profile/events/${profileEventId}/retry`, {
  method: 'POST',
  body: '{}',
});
assert.equal(profileRetry.status, 200);
assert.equal(profileRetry.body.data.events[0].status, 'DELIVERED');
assert.equal(profileRetry.body.data.projection.displayName, 'E2E索引-index-fail');
assert.equal(profileRetry.body.data.projection.sourceVersion, 1);

const orderCreate = await api('/api/orders', {
  method: 'POST',
  body: JSON.stringify({ orderId: 'ORD-SYNC-E2E', shippingAddress: '上海市浦东新区 100 号' }),
});
assert.equal(orderCreate.status, 201);
const profileUpdate2 = await api('/api/profile/display-name', {
  method: 'POST',
  body: JSON.stringify({
    requestId: 'e2e-profile-2',
    displayName: 'E2E用户',
    address: '上海市徐汇区 200 号',
  }),
});
assert.equal(profileUpdate2.status, 201);
const orderAfterProfileUpdate = await api('/api/orders/ORD-SYNC-E2E');
assert.equal(orderAfterProfileUpdate.status, 200);
assert.equal(orderAfterProfileUpdate.body.data.order.shippingAddress, '上海市浦东新区 100 号');
const profileAfter = await api('/api/profile');
assert.equal(profileAfter.body.data.profile.address, '上海市徐汇区 200 号');
const processCountAfterSync = (await api('/api/processes')).body.data.total;
assert.equal(processCountAfterSync, processCountBeforeSync);
results.sync = {
  eventId: profileEventId,
  retryStatus: profileRetry.body.data.events[0].status,
  processesBefore: processCountBeforeSync,
  processesAfter: processCountAfterSync,
  orderSnapshot: orderAfterProfileUpdate.body.data.order.shippingAddress,
};

// 8. Catalog and page contract checks.
const catalog = await api('/api/catalog?q=contentRef');
assert.equal(catalog.status, 200);
assert.ok(
  catalog.body.data.fieldUsages.some(
    (usage) =>
      usage.source === 'crawler.fetch@1.output.contentRef' &&
      usage.target === 'agent.analyze@1.input.contentRef',
  ),
);
const page = await api('/api/pages/processes');
assert.equal(page.status, 200);
assert.ok(JSON.stringify(page.body.data.schema).includes('process-state-summary'));
const profilePage = await api('/api/pages/profile');
assert.equal(profilePage.status, 200);
assert.ok(JSON.stringify(profilePage.body.data.schema).includes('profile-event-panel'));
results.catalog = {
  capabilities: catalog.body.data.summary.capabilityCount,
  fieldUsages: catalog.body.data.fieldUsages.length,
};
results.page = { pageId: page.body.data.pageId, schemaVersion: page.body.data.schemaVersion };

workerDb.close();
console.log(JSON.stringify(results, null, 2));
