import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRootApp as buildDemoApp } from '../vendor/ains/apps/server/src/app.js';
import { modules as serverModules } from '../.ains/generated/registry/server.js';
import { executionContractDigest } from '../vendor/ains/foundation/runtime/contracts/index.js';
import { createAuthTokenService } from '../vendor/ains/foundation/runtime/server/auth.js';

const workerIdentity = {
  mode: 'local' as const,
  principals: [
    {
      principalId: 'api-worker',
      token: 'api-worker-token',
      scopes: [{ tenantId: 'api-tenant', appId: 'api-app' }],
      storageScope: 'local',
    },
  ],
};
const auth = createAuthTokenService({ secret: 'api-test-secret' });
const headers = {
  'content-type': 'application/json',
  ...auth.authHeaders({
    sub: 'api-user',
    tenantId: 'api-tenant',
    appId: 'api-app',
    roles: ['user'],
  }),
};
const workerHeaders = {
  'content-type': 'application/json',
  ...auth.authHeaders({
    sub: 'api-worker',
    principalId: 'api-worker',
    tenantId: 'api-tenant',
    appId: 'api-app',
    roles: ['worker'],
  }),
};

const input = {
  orderId: 'ORD-API-1',
  sourceUrl: 'https://example.com/orders/api-1',
};

const fetchOutput = { contentRef: 'object://demo-content/api/op/content.html' };
const analyzeOutput = {
  analysisRef: 'object://demo-analysis/api/op/analysis.json',
  summary: 'api happy path',
  score: 91,
};
const persistOutput = {
  recordId: 'rec-api-1',
  persistedAt: '2026-03-01T00:00:00.000Z',
};

async function registerApiWorker(
  demo: Awaited<ReturnType<typeof buildDemoApp>>,
) {
  const refs = ['crawler.fetch@1', 'agent.analyze@1', 'business.persist@1'];
  const registered = await demo.app.inject({
    method: 'POST',
    url: '/api/v2/worker-sessions',
    headers: workerHeaders,
    payload: {
      instanceId: 'api-replica',
      bootId: 'api-boot',
      releaseId: 'local-build',
      maxConcurrency: 1,
      bindings: refs.map((ref) => ({
        ref,
        digestFormat: 'execution-v2',
        contractDigest: executionContractDigest(demo.capabilities.getByRef(ref)),
      })),
    },
  });
  assert.equal(registered.statusCode, 200, registered.body);
  const session = registered.json().data as { sessionId: string; generation: number };
  const beat = await demo.app.inject({
    method: 'PUT',
    url: `/api/v2/worker-sessions/${session.sessionId}/heartbeat`,
    headers: workerHeaders,
    payload: {
      generation: session.generation,
      seq: 1,
      freeSlots: 1,
      bindings: refs.map((ref) => ({ ref, readiness: 'READY' })),
    },
  });
  assert.equal(beat.statusCode, 200, beat.body);
  return session.sessionId;
}

test('API: v2 flow, explicit field bindings, catalog, page contract and tenant isolation', async (t) => {
  const demo = await buildDemoApp({
    dbPath: ':memory:',
    serveStatic: false,
    modules: serverModules,
    authSecret: 'api-test-secret',
    workerIdentity,
  });
  t.after(async () => {
    await demo.app.close();
  });
  const { app } = demo;

  const page = await app.inject({ method: 'GET', url: '/api/pages/processes' });
  assert.equal(page.statusCode, 200);
  const pageData = page.json().data;
  assert.equal(pageData.pageId, 'processes');
  assert.equal(pageData.schemaVersion, 2);
  assert.equal(pageData.schema.type, 'page');
  const pageText = JSON.stringify(pageData.schema);
  assert.ok(pageText.includes('process-state-summary'));
  assert.ok(pageText.includes('"version":2'));

  const profilePage = await app.inject({ method: 'GET', url: '/api/pages/profile' });
  assert.equal(profilePage.statusCode, 200);
  assert.ok(JSON.stringify(profilePage.json().data.schema).includes('profile-event-panel'));

  const catalog = await app.inject({ method: 'GET', url: '/api/catalog?q=contentRef' });
  assert.equal(catalog.statusCode, 200);
  const catalogData = catalog.json().data;
  assert.equal(catalogData.summary.capabilityCount, 3);
  assert.ok(
    catalogData.fieldUsages.some(
      (usage: { source: string; target: string; expression: string }) =>
        usage.source === 'crawler.fetch@1.output.contentRef' &&
        usage.target === 'agent.analyze@1.input.contentRef' &&
        usage.expression === '$fetch.contentRef',
    ),
  );
  const orderQuery = await app.inject({ method: 'GET', url: '/api/catalog?q=orderId' });
  assert.equal(orderQuery.statusCode, 200);
  const orderUsages = orderQuery.json().data.fieldUsages as Array<{
    source: string;
    target: string;
  }>;
  assert.ok(
    orderUsages.some(
      (usage) =>
        usage.source === 'workflow-input@1.input.orderId' &&
        usage.target === 'business.persist@1.input.orderId',
    ),
  );
  assert.ok(
    !orderUsages.some((usage) => usage.target.startsWith('agent.analyze@1.input.orderId')),
  );

  const startPayload = {
    workflowId: 'scrape-analyze-persist',
    version: 2,
    businessKey: 'ORD-API-1/run-1',
    input,
  };
  const start = await app.inject({
    method: 'POST',
    url: '/api/processes',
    headers,
    payload: startPayload,
  });
  assert.equal(start.statusCode, 201);
  const started = start.json().data;
  const processId = started.processId as string;
  assert.equal(started.workflowVersion, 2);
  assert.equal(started.idempotent, false);
  assert.equal(started.resolved.capabilities.length, 3);

  const duplicate = await app.inject({
    method: 'POST',
    url: '/api/processes',
    headers,
    payload: startPayload,
  });
  assert.equal(duplicate.statusCode, 200);
  assert.equal(duplicate.json().data.processId, processId);
  assert.equal(duplicate.json().data.idempotent, true);

  const versionConflict = await app.inject({
    method: 'POST',
    url: '/api/processes',
    headers,
    payload: { ...startPayload, version: 1 },
  });
  assert.equal(versionConflict.statusCode, 409);
  assert.equal(versionConflict.json().code, 'IDEMPOTENCY_VERSION_CONFLICT');

  const sessionId = await registerApiWorker(demo);
  const steps = [
    ['crawler.fetch', fetchOutput],
    ['agent.analyze', analyzeOutput],
    ['business.persist', persistOutput],
  ] as const;

  for (const [taskType, output] of steps) {
    const ref = `${taskType}@1`;
    const poll = await app.inject({
      method: 'POST',
      url: `/api/v2/worker-sessions/${sessionId}/poll`,
      headers: workerHeaders,
      payload: { requestId: `api-poll-${taskType}`, freeSlots: 1, refs: [ref] },
    });
    assert.equal(poll.statusCode, 200, poll.body);
    const task = poll.json().data.task;
    assert.ok(task, `expected a ${taskType} task`);
    assert.equal(task.taskType, taskType);
    assert.equal(task.capabilityKey, taskType);
    assert.equal(task.operationId, `op_${processId}_${task.stepId}`);
    if (taskType === 'crawler.fetch') {
      assert.deepEqual(task.input, { sourceUrl: input.sourceUrl });
    }
    if (taskType === 'agent.analyze') {
      assert.deepEqual(task.input, { contentRef: fetchOutput.contentRef });
    }
    if (taskType === 'business.persist') {
      assert.deepEqual(task.input, {
        orderId: input.orderId,
        analysisRef: analyzeOutput.analysisRef,
        summary: analyzeOutput.summary,
        score: analyzeOutput.score,
      });
    }

    const report = await app.inject({
      method: 'POST',
      url: `/api/v2/tasks/${task.id}/report`,
      headers: workerHeaders,
      payload: {
        sessionId,
        leaseToken: task.leaseToken,
        attempt: task.attempt,
        status: 'SUCCEEDED',
        output,
        execution: demo.capabilities.getByRef(ref).runtime,
        ...(taskType === 'agent.analyze' ? { usage: { modelTokens: 70 } } : {}),
      },
    });
    assert.equal(report.statusCode, 200, report.body);
    if (taskType === 'business.persist') {
      assert.equal(report.json().data.process.state, 'COMPLETED');
    }
  }

  const detail = await app.inject({
    method: 'GET',
    url: `/api/processes/${processId}`,
    headers,
  });
  assert.equal(detail.statusCode, 200);
  const detailData = detail.json().data;
  assert.equal(detailData.process.state, 'COMPLETED');
  assert.deepEqual(detailData.process.output, persistOutput);
  assert.deepEqual(detailData.tasks.map((task: { state: string }) => task.state), [
    'SUCCEEDED',
    'SUCCEEDED',
    'SUCCEEDED',
  ]);
  assert.equal(
    detailData.tasks[1].execution.modelVersion,
    demo.capabilities.getByRef('agent.analyze@1').runtime.modelVersion,
  );
  assert.equal(detailData.tasks[1].usage.modelTokens, 70);
  assert.equal(detailData.events.at(-1).type, 'process.completed');
  assert.ok(detailData.events.every((event: { eventId: string }) => event.eventId.length > 0));

  const resources = await app.inject({ method: 'GET', url: '/api/resources', headers });
  assert.equal(resources.statusCode, 200);
  assert.equal(resources.json().data.items[0].used, 70);
  assert.equal(resources.json().data.items[0].reserved, 0);

  const otherTenant = await app.inject({
    method: 'GET',
    url: `/api/processes/${processId}`,
    headers: auth.authHeaders({
      sub: 'api-user',
      tenantId: 'other-tenant',
      appId: 'api-app',
      roles: ['user'],
    }),
  });
  assert.equal(otherTenant.statusCode, 404);
});

test('API: invalid capability output returns 422 and never advances to persist', async (t) => {
  const demo = await buildDemoApp({
    dbPath: ':memory:',
    serveStatic: false,
    modules: serverModules,
    authSecret: 'api-test-secret',
    workerIdentity,
  });
  t.after(async () => {
    await demo.app.close();
  });
  const { app } = demo;
  const start = await app.inject({
    method: 'POST',
    url: '/api/processes',
    headers,
    payload: {
      workflowId: 'scrape-analyze-persist',
      version: 2,
      businessKey: 'ORD-BAD/run-1',
      input: { orderId: 'ORD-BAD', sourceUrl: 'https://example.com/bad' },
    },
  });
  assert.equal(start.statusCode, 201);
  const processId = start.json().data.processId as string;
  const sessionId = await registerApiWorker(demo);

  const fetchPoll = await app.inject({
    method: 'POST',
    url: `/api/v2/worker-sessions/${sessionId}/poll`,
    headers: workerHeaders,
    payload: { requestId: 'api-bad-fetch', freeSlots: 1, refs: ['crawler.fetch@1'] },
  });
  assert.equal(fetchPoll.statusCode, 200, fetchPoll.body);
  const fetchTask = fetchPoll.json().data.task;
  const fetchReport = await app.inject({
    method: 'POST',
    url: `/api/v2/tasks/${fetchTask.id}/report`,
    headers: workerHeaders,
    payload: {
      sessionId,
      leaseToken: fetchTask.leaseToken,
      attempt: fetchTask.attempt,
      status: 'SUCCEEDED',
      output: fetchOutput,
      execution: demo.capabilities.getByRef('crawler.fetch@1').runtime,
    },
  });
  assert.equal(fetchReport.statusCode, 200, fetchReport.body);

  const analyzePoll = await app.inject({
    method: 'POST',
    url: `/api/v2/worker-sessions/${sessionId}/poll`,
    headers: workerHeaders,
    payload: { requestId: 'api-bad-analyze', freeSlots: 1, refs: ['agent.analyze@1'] },
  });
  assert.equal(analyzePoll.statusCode, 200, analyzePoll.body);
  const analyzeTask = analyzePoll.json().data.task;
  const badReport = await app.inject({
    method: 'POST',
    url: `/api/v2/tasks/${analyzeTask.id}/report`,
    headers: workerHeaders,
    payload: {
      sessionId,
      leaseToken: analyzeTask.leaseToken,
      attempt: analyzeTask.attempt,
      status: 'SUCCEEDED',
      output: { ...analyzeOutput, score: 120 },
      execution: demo.capabilities.getByRef('agent.analyze@1').runtime,
      usage: { modelTokens: 70 },
    },
  });
  assert.equal(badReport.statusCode, 422, badReport.body);
  assert.equal(badReport.json().code, 'CONTRACT_VIOLATION');

  const detail = await app.inject({
    method: 'GET',
    url: `/api/processes/${processId}`,
    headers,
  });
  assert.equal(detail.json().data.process.state, 'FAILED');
  assert.equal(detail.json().data.process.errorCode, 'CONTRACT_VIOLATION');
  assert.equal(detail.json().data.tasks.length, 2);

  const persistPoll = await app.inject({
    method: 'POST',
    url: `/api/v2/worker-sessions/${sessionId}/poll`,
    headers: workerHeaders,
    payload: { requestId: 'api-bad-persist', freeSlots: 1, refs: ['business.persist@1'] },
  });
  assert.equal(persistPoll.statusCode, 200, persistPoll.body);
  assert.equal(persistPoll.json().data.task, null);
});

test('API: sync profile and outbox events never create a flow; orders keep address snapshots', async (t) => {
  const demo = await buildDemoApp({
    dbPath: ':memory:',
    serveStatic: false,
    modules: serverModules,
    authSecret: 'api-test-secret',
  });
  t.after(async () => {
    await demo.app.close();
  });
  const { app } = demo;

  const initial = await app.inject({ method: 'GET', url: '/api/profile', headers });
  assert.equal(initial.statusCode, 200);
  assert.equal(initial.json().data.profile, null);

  const request1 = {
    requestId: 'profile-req-1',
    displayName: 'Alice-index-fail',
    address: '上海市浦东新区 100 号',
  };
  const update = await app.inject({
    method: 'POST',
    url: '/api/profile/display-name',
    headers,
    payload: request1,
  });
  assert.equal(update.statusCode, 201);
  const updated = update.json().data;
  assert.equal(updated.idempotent, false);
  assert.equal(updated.profile.displayName, 'Alice-index-fail');
  assert.equal(updated.profile.version, 1);
  assert.equal(updated.projection, null);
  assert.equal(updated.events[0].status, 'FAILED');
  assert.equal(updated.events[0].attempts, 1);
  assert.equal(updated.events[0].lastError, 'SEARCH_INDEX_UNAVAILABLE');
  const eventId = updated.events[0].eventId as string;
  assert.ok(eventId.startsWith('evt_'));

  const replay = await app.inject({
    method: 'POST',
    url: '/api/profile/display-name',
    headers,
    payload: request1,
  });
  assert.equal(replay.statusCode, 200);
  assert.equal(replay.json().data.idempotent, true);
  assert.equal(replay.json().data.events.length, 1);

  const conflict = await app.inject({
    method: 'POST',
    url: '/api/profile/display-name',
    headers,
    payload: { ...request1, displayName: 'other' },
  });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().code, 'IDEMPOTENCY_KEY_REUSED');

  const retry = await app.inject({
    method: 'POST',
    url: `/api/profile/events/${eventId}/retry`,
    headers,
    payload: {},
  });
  assert.equal(retry.statusCode, 200);
  const retried = retry.json().data;
  assert.equal(retried.projection.displayName, 'Alice-index-fail');
  assert.equal(retried.projection.sourceVersion, 1);
  assert.equal(retried.events[0].status, 'DELIVERED');
  assert.equal(retried.events[0].attempts, 2);

  const orderCreate = await app.inject({
    method: 'POST',
    url: '/api/orders',
    headers,
    payload: { orderId: 'ORD-SYNC-1', shippingAddress: '上海市浦东新区 100 号' },
  });
  assert.equal(orderCreate.statusCode, 201);
  const orderReplay = await app.inject({
    method: 'POST',
    url: '/api/orders',
    headers,
    payload: { orderId: 'ORD-SYNC-1', shippingAddress: '上海市浦东新区 100 号' },
  });
  assert.equal(orderReplay.statusCode, 200);
  assert.equal(orderReplay.json().data.idempotent, true);

  const profileUpdate2 = await app.inject({
    method: 'POST',
    url: '/api/profile/display-name',
    headers,
    payload: {
      requestId: 'profile-req-2',
      displayName: 'Alice',
      address: '上海市徐汇区 200 号',
    },
  });
  assert.equal(profileUpdate2.statusCode, 201);
  assert.equal(profileUpdate2.json().data.profile.version, 2);
  assert.equal(profileUpdate2.json().data.projection.displayName, 'Alice');
  assert.equal(profileUpdate2.json().data.projection.sourceVersion, 2);

  const order = await app.inject({ method: 'GET', url: '/api/orders/ORD-SYNC-1', headers });
  assert.equal(order.statusCode, 200);
  assert.equal(order.json().data.order.shippingAddress, '上海市浦东新区 100 号');

  const profile = await app.inject({ method: 'GET', url: '/api/profile', headers });
  assert.equal(profile.json().data.profile.address, '上海市徐汇区 200 号');
  const processes = await app.inject({ method: 'GET', url: '/api/processes', headers });
  assert.equal(processes.json().data.total, 0);
});
