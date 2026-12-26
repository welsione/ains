import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { ContractRegistry } from '../../foundation/runtime/contracts/schema-registry.ts';
import { executionContractDigest } from '../../foundation/runtime/contracts/digest.ts';
import { openDatabaseConnection } from '../../foundation/runtime/server/database.ts';
import {
  createAuthTokenService,
  installAuthContext,
  installHttpErrorHandler,
} from '../../foundation/runtime/server/http.ts';
import {
  CapabilityRegistry,
  buildServiceNodes,
  createHeartbeatStore,
  ensureGovernanceSchema,
  registerGovernanceRoutes,
} from '../../modules/governance/backend/public.ts';
import {
  WorkerSessionService,
  WorkflowRegistry,
  WorkflowRuntime,
  buildLocalReleaseManifest,
  createTaskStatsProvider,
  ensureOrchestrationSchema,
  loadWorkflowDefinitions,
  registerOrchestrationRoutes,
  type LocalWorkerIdentityConfig,
  type ReleaseManifest,
} from '../../modules/orchestration/backend/public.ts';
import {
  PersistStore,
  executeTask,
  type WorkerDependencies,
} from '../../examples/order-analysis/modules/orders/workers/public.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const ordersDir = path.join(root, 'examples/order-analysis/modules/orders/contracts');
const T0 = '2026-12-24T00:00:00.000Z';
const scope = { tenantId: 't1', appId: 'a1', userId: 'worker-a' };
const fetchOutput = { contentRef: 'object://demo-content/b5/fetch.html' };
const analyzeOutput = {
  analysisRef: 'object://demo-analysis/b5/analysis.json',
  summary: 'ok',
  score: 88,
};

function identity(): LocalWorkerIdentityConfig {
  return {
    mode: 'local',
    principals: [
      {
        principalId: 'worker-a',
        token: 'token-a',
        scopes: [
          { tenantId: 't1', appId: 'a1' },
          { tenantId: 't1', appId: 'a2' },
        ],
        storageScope: 'shared-store',
      },
      {
        principalId: 'worker-b',
        token: 'token-b',
        scopes: [{ tenantId: 't1', appId: 'a1' }],
        storageScope: 'isolated-store',
      },
      {
        principalId: 'worker-c',
        token: 'token-c',
        scopes: [{ tenantId: 't2', appId: 'a1' }],
        storageScope: 'shared-store',
      },
    ],
  };
}

const auth = createAuthTokenService({ secret: 'v12-b5-test-secret' });
const knownTokens: Record<string, { principal: string; storageScope: string }> = {
  'token-a': { principal: 'worker-a', storageScope: 'shared-store' },
  'token-b': { principal: 'worker-b', storageScope: 'isolated-store' },
  'token-c': { principal: 'worker-c', storageScope: 'shared-store' },
};
function workerHeaders(
  principal = 'worker-a',
  token = 'token-a',
  tenantId = 't1',
  appId = 'a1',
): Record<string, string> {
  const known = knownTokens[token];
  if (!known || known.principal !== principal) {
    return { 'content-type': 'application/json', authorization: `Bearer ${token}` };
  }
  return {
    'content-type': 'application/json',
    ...auth.authHeaders({
      sub: principal,
      principalId: principal,
      tenantId,
      appId,
      roles: ['worker'],
      storageScope: known.storageScope,
    }),
  };
}

function fixture(
  t: test.TestContext,
  options: {
    workflowTimeoutMs?: number;
    queueWaitMs?: number;
    file?: boolean;
  } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-v12-b5-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const capabilitiesDir = path.join(dir, 'capabilities');
  const workflowsDir = path.join(dir, 'workflows');
  const schemasDir = path.join(dir, 'schemas');
  const dataDir = path.join(dir, 'data');
  for (const directory of [capabilitiesDir, workflowsDir, schemasDir, dataDir]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  for (const file of fs.readdirSync(path.join(ordersDir, 'capabilities'))) {
    if (file.endsWith('.json')) {
      fs.copyFileSync(
        path.join(ordersDir, 'capabilities', file),
        path.join(capabilitiesDir, file),
      );
    }
  }
  for (const file of fs.readdirSync(path.join(ordersDir, 'schemas'))) {
    if (file.endsWith('.schema.json')) {
      fs.copyFileSync(path.join(ordersDir, 'schemas', file), path.join(schemasDir, file));
    }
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
        runtime: { implementationVersion: 'crawler-2.0.0', configVersion: 'fetch-demo-v2' },
      },
      null,
      2,
    ),
  );
  const workflowV2 = JSON.parse(
    fs.readFileSync(path.join(ordersDir, 'workflows/scrape-analyze-persist.v2.json'), 'utf8'),
  ) as { steps: Array<{ id: string; use?: string; timeoutMs?: number }> };
  for (const step of workflowV2.steps) {
    step.timeoutMs = options.workflowTimeoutMs ?? 30_000;
  }
  fs.writeFileSync(
    path.join(workflowsDir, 'scrape-analyze-persist.v2.json'),
    JSON.stringify(workflowV2, null, 2),
  );
  const workflowV3 = JSON.parse(JSON.stringify(workflowV2)) as {
    version: number;
    title: string;
    steps: Array<{ id: string; use?: string }>;
  };
  workflowV3.version = 3;
  workflowV3.title = '抓取第 2 版 → 分析 → 落库';
  for (const step of workflowV3.steps) {
    if (step.id === 'fetch') step.use = 'crawler.fetch@2';
  }
  fs.writeFileSync(
    path.join(workflowsDir, 'scrape-analyze-persist.v3.json'),
    JSON.stringify(workflowV3, null, 2),
  );

  const dbPath = options.file ? path.join(dir, 'b5.sqlite') : ':memory:';
  const contracts = new ContractRegistry([
    path.join(root, 'foundation/runtime/contracts/schemas'),
    path.join(root, 'modules/orchestration/contracts/schemas'),
    path.join(root, 'modules/governance/contracts/schemas'),
    schemasDir,
  ]);
  const capabilities = new CapabilityRegistry(contracts, capabilitiesDir);
  const registry = new WorkflowRegistry(
    contracts,
    loadWorkflowDefinitions(contracts, capabilities, workflowsDir),
    capabilities,
  );
  const db = openDatabaseConnection(dbPath);
  ensureOrchestrationSchema(db);
  ensureGovernanceSchema(db);
  const heartbeatStore = createHeartbeatStore(db);
  const taskStats = createTaskStatsProvider(db);
  let clock = new Date(T0);
  const releases: ReleaseManifest[] = [
    buildLocalReleaseManifest(capabilities.list(), {
      releaseId: 'test-release',
      build: 'test-build',
    }),
  ];
  const runtime = new WorkflowRuntime({
    db,
    registry,
    contracts,
    capabilities,
    heartbeatStore,
    now: () => clock,
    queueWaitMs: options.queueWaitMs ?? 300_000,
    environment: 'test',
    defaultModelTokenBudget: 100_000,
  });
  const sessions = new WorkerSessionService({
    db,
    contracts,
    capabilities,
    environment: 'test',
    now: () => clock,
    identity: identity(),
    releases,
  });
  const app = Fastify({ logger: false });
  installAuthContext(app, auth);
  installHttpErrorHandler(app);
  registerGovernanceRoutes(app, {
    capabilities,
    taskStats,
    heartbeatStore,
    workflows: registry,
    now: () => clock,
  });
  registerOrchestrationRoutes(app, {
    runtime,
    registry,
    contracts,
    capabilities,
    db,
    sessions,
    serviceNodes: (context) => {
      const view = buildServiceNodes({
        capabilities,
        taskStats,
        heartbeatStore,
        context,
        now: clock,
      });
      return {
        items: view.items.map((node) => ({
          serviceId: node.serviceId,
          title: node.title,
          status: node.status,
          capabilities: node.capabilities.map((capability) => ({
            ref: capability.ref,
            online: capability.online,
          })),
        })),
      };
    },
  });
  t.after(async () => {
    await app.close();
    db.close();
  });

  function binding(ref: string) {
    return {
      ref,
      digestFormat: 'execution-v2',
      contractDigest: executionContractDigest(capabilities.getByRef(ref)),
    };
  }
  function registration(overrides: Record<string, unknown> = {}) {
    return {
      instanceId: 'replica-a',
      bootId: 'boot-1',
      releaseId: 'test-release',
      maxConcurrency: 1,
      bindings: [
        binding('crawler.fetch@1'),
        binding('crawler.fetch@2'),
        binding('agent.analyze@1'),
        binding('business.persist@1'),
      ],
      ...overrides,
    };
  }
  function readyBindings(
    overrides: Record<string, { readiness?: 'UNKNOWN' | 'READY' | 'NOT_READY'; reason?: string }> = {},
  ) {
    return [
      'crawler.fetch@1',
      'crawler.fetch@2',
      'agent.analyze@1',
      'business.persist@1',
    ].map((ref) => ({
      ref,
      readiness: overrides[ref]?.readiness ?? 'READY',
      ...(overrides[ref]?.reason ? { reason: overrides[ref].reason } : {}),
    }));
  }
  async function register(payload: Record<string, unknown>, headers = workerHeaders()) {
    return app.inject({
      method: 'POST',
      url: '/api/v2/worker-sessions',
      headers,
      payload,
    });
  }
  async function heartbeat(
    sessionId: string,
    payload: Record<string, unknown>,
    headers = workerHeaders(),
  ) {
    return app.inject({
      method: 'PUT',
      url: `/api/v2/worker-sessions/${sessionId}/heartbeat`,
      headers,
      payload,
    });
  }
  async function poll(
    sessionId: string,
    payload: Record<string, unknown>,
    headers = workerHeaders(),
  ) {
    return app.inject({
      method: 'POST',
      url: `/api/v2/worker-sessions/${sessionId}/poll`,
      headers,
      payload,
    });
  }
  async function report(
    taskId: string,
    payload: Record<string, unknown>,
    headers = workerHeaders(),
  ) {
    return app.inject({
      method: 'POST',
      url: `/api/v2/tasks/${taskId}/report`,
      headers,
      payload,
    });
  }
  async function registerReady(options2: {
    instanceId?: string;
    bootId?: string;
    headers?: Record<string, string>;
    readiness?: Parameters<typeof readyBindings>[0];
    maxConcurrency?: number;
    bindings?: Array<Record<string, unknown>>;
  } = {}) {
    const headers = options2.headers ?? workerHeaders();
    const body = registration({
      instanceId: options2.instanceId ?? 'replica-a',
      bootId: options2.bootId ?? 'boot-1',
      maxConcurrency: options2.maxConcurrency ?? 1,
      ...(options2.bindings ? { bindings: options2.bindings } : {}),
    });
    const registered = await register(body, headers);
    assert.equal(registered.statusCode, 200, registered.body);
    const data = registered.json().data as { sessionId: string; generation: number };
    const registeredRefs = new Set(body.bindings.map((item) => String(item.ref)));
    const beat = await heartbeat(
      data.sessionId,
      {
        generation: data.generation,
        seq: 1,
        freeSlots: options2.maxConcurrency ?? 1,
        bindings: readyBindings(options2.readiness).filter((item) =>
          registeredRefs.has(item.ref),
        ),
      },
      headers,
    );
    assert.equal(beat.statusCode, 200, beat.body);
    return data.sessionId;
  }
  function startProcess(businessKey: string, version: 2 | 3 = 2) {
    return runtime.startProcess({
      workflowId: 'scrape-analyze-persist',
      version,
      businessKey,
      context: scope,
      input: { orderId: businessKey, sourceUrl: `https://example.com/orders/${businessKey}` },
    }).process;
  }
  function executionFor(ref: string) {
    return capabilities.getByRef(ref).runtime;
  }
  async function services(headers = workerHeaders()) {
    const response = await app.inject({ method: 'GET', url: '/api/v2/services', headers });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().data as {
      items: Array<{
        serviceId: string;
        activeTasks: number;
        queuedTasks: number;
        backoffTasks: number;
        leasedTasks: number;
        expiredTasks: number;
        capabilities: Array<{
          ref: string;
          queuedTasks: number;
          backoffTasks: number;
          leasedTasks: number;
          expiredTasks: number;
          activeTasks: number;
        }>;
      }>;
    };
  }
  async function diagnosis(taskId: string, headers = workerHeaders()) {
    const response = await app.inject({
      method: 'GET',
      url: `/api/v2/tasks/${taskId}/eligibility`,
      headers,
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().data as {
      ref: string | null;
      taskState: string;
      attempt: number;
      observedAt: string;
      queueDeadlineAt: string | null;
      dispatchable: boolean;
      reason: string | null;
      candidates: number;
      ready: number;
      excluded: Array<{ reason: string; count: number }>;
      errorCode: string | null;
      lastDiagnosis: { reason?: string | null; excluded?: Array<{ reason: string; count: number }> } | null;
    };
  }
  async function reconciliation(headers = workerHeaders()) {
    const response = await app.inject({ method: 'GET', url: '/api/v2/reconciliation', headers });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().data as {
      items: Array<{
        itemId: string;
        processId: string;
        taskId: string;
        attempt: number;
        operationId: string | null;
        capabilityKey: string | null;
        capabilityVersion: number | null;
        kind: string;
        reason: string;
        evidence: Record<string, unknown> | null;
        status: string;
      }>;
    };
  }
  return {
    app,
    runtime,
    sessions,
    db,
    dir,
    dataDir,
    capabilities,
    registration,
    readyBindings,
    register,
    heartbeat,
    poll,
    report,
    registerReady,
    startProcess,
    executionFor,
    services,
    diagnosis,
    reconciliation,
    fetchOutput,
    analyzeOutput,
    setClock(iso: string) {
      clock = new Date(iso);
    },
    advance(ms: number) {
      clock = new Date(clock.getTime() + ms);
    },
    nowIso: () => clock.toISOString(),
  };
}

function events(db: ReturnType<typeof openDatabaseConnection>, type?: string) {
  return db
    .prepare(type ? 'SELECT * FROM events WHERE type = ? ORDER BY id' : 'SELECT * FROM events ORDER BY id')
    .all(...(type ? [type] : [])) as Array<Record<string, unknown>>;
}

test('A11 队列等待到期释放预留、不增重试并记录最后诊断', async (t) => {
  const h = fixture(t, { queueWaitMs: 1000, workflowTimeoutMs: 30_000 });
  const process = h.startProcess('ORDER-QUEUE-WAIT', 2);
  const seedSession = await h.registerReady({
    instanceId: 'seed-worker',
    bootId: 'seed-boot-1',
    bindings: [
      {
        ref: 'crawler.fetch@1',
        digestFormat: 'execution-v2',
        contractDigest: executionContractDigest(h.capabilities.getByRef('crawler.fetch@1')),
      },
    ],
  });
  const fetchPoll = await h.poll(seedSession, {
    requestId: 'a11-seed-fetch',
    freeSlots: 1,
    refs: ['crawler.fetch@1'],
  });
  assert.equal(fetchPoll.statusCode, 200, fetchPoll.body);
  const fetch = fetchPoll.json().data.task;
  assert.ok(fetch);
  const fetchReport = await h.report(fetch.id, {
    sessionId: seedSession,
    leaseToken: fetch.leaseToken,
    attempt: fetch.attempt,
    status: 'SUCCEEDED',
    output: h.fetchOutput,
    execution: h.executionFor('crawler.fetch@1'),
  });
  assert.equal(fetchReport.statusCode, 200, fetchReport.body);
  const seedClose = await h.app.inject({
    method: 'POST',
    url: `/api/v2/worker-sessions/${seedSession}/close`,
    headers: workerHeaders(),
    payload: { generation: 1, reason: 'seed complete' },
  });
  assert.equal(seedClose.statusCode, 200, seedClose.body);
  const detail = h.runtime.getProcess(process.id, scope);
  const analyze = detail.tasks.find((task) => task.stepId === 'analyze');
  assert.ok(analyze);
  assert.equal(analyze.state, 'QUEUED');
  assert.equal(analyze.attempt, 1);
  assert.equal(analyze.queueDeadlineAt, new Date(Date.parse(T0) + 1000).toISOString());
  assert.equal(analyze.reservedTokens, 120);
  assert.equal(h.runtime.getResourceUsage(scope)[0].reserved, 120);
  assert.equal(h.runtime.getResourceUsage(scope)[0].used, 0);

  let data = await h.services();
  const agentService = () => data.items.find((item) => item.serviceId === 'agent-service')!;
  assert.equal(agentService().capabilities[0].queuedTasks, 1);
  assert.equal(agentService().capabilities[0].expiredTasks, 0);

  let info = await h.diagnosis(analyze.id);
  assert.equal(info.ref, 'agent.analyze@1');
  assert.equal(info.taskState, 'QUEUED');
  assert.equal(info.attempt, 1);
  assert.equal(info.queueDeadlineAt, analyze.queueDeadlineAt);
  assert.equal(info.dispatchable, false);
  assert.equal(info.reason, 'NO_PROVIDER');
  assert.equal(info.candidates, 0);
  assert.equal(info.ready, 0);

  h.advance(999);
  data = await h.services();
  assert.equal(agentService().capabilities[0].queuedTasks, 1);
  assert.equal(agentService().capabilities[0].expiredTasks, 0);
  assert.equal(
    (h.db.prepare('SELECT state, attempt FROM tasks WHERE id = ?').get(analyze.id) as { state: string; attempt: number }).state,
    'QUEUED',
  );

  h.advance(1);
  // Read-only stats and diagnosis must report expiry without running the scanner.
  data = await h.services();
  assert.equal(agentService().capabilities[0].queuedTasks, 0);
  assert.equal(agentService().capabilities[0].backoffTasks, 0);
  assert.equal(agentService().capabilities[0].expiredTasks, 1);
  assert.equal(agentService().capabilities[0].activeTasks, 1);
  info = await h.diagnosis(analyze.id);
  assert.equal(info.taskState, 'QUEUED');
  assert.equal(info.dispatchable, false);
  assert.equal(info.reason, 'QUEUE_WAIT_EXCEEDED');
  assert.equal(
    (h.db.prepare('SELECT state, attempt FROM tasks WHERE id = ?').get(analyze.id) as { state: string; attempt: number }).state,
    'QUEUED',
  );

  const sessionId = await h.registerReady({
    readiness: {
      'agent.analyze@1': { readiness: 'NOT_READY', reason: 'MODEL_UNAVAILABLE' },
    },
  });
  const refused = await h.poll(sessionId, { requestId: 'wait-poll', freeSlots: 1 });
  assert.equal(refused.statusCode, 200, refused.body);
  assert.equal(refused.json().data.task, null, 'expired queue task must not be leased');
  // A02: a valid v2 poll actively sweeps the current scope before leasing.
  assert.equal(
    (h.db.prepare('SELECT state, attempt FROM tasks WHERE id = ?').get(analyze.id) as { state: string; attempt: number }).state,
    'TIMED_OUT',
  );

  h.runtime.sweepTimeouts();
  const after = h.db
    .prepare(
      'SELECT state, attempt, error_json, reserved_tokens, last_diagnosis_json FROM tasks WHERE id = ?',
    )
    .get(analyze.id) as {
    state: string;
    attempt: number;
    error_json: string;
    reserved_tokens: number;
    last_diagnosis_json: string;
  };
  assert.equal(after.state, 'TIMED_OUT');
  assert.equal(after.attempt, 1);
  assert.equal(JSON.parse(after.error_json).code, 'QUEUE_WAIT_EXCEEDED');
  assert.equal(after.reserved_tokens, 0);
  const lastDiagnosis = JSON.parse(after.last_diagnosis_json) as {
    reason: string;
    excluded: Array<{ reason: string; count: number }>;
  };
  assert.equal(lastDiagnosis.reason, 'NO_READY_PROVIDER');
  assert.ok(lastDiagnosis.excluded.some((item) => item.reason === 'MODEL_UNAVAILABLE'));

  const failedProcess = h.runtime.getProcessRecord(process.id, scope);
  assert.equal(failedProcess.state, 'FAILED');
  assert.equal(failedProcess.error?.code, 'QUEUE_WAIT_EXCEEDED');
  assert.equal(h.runtime.getResourceUsage(scope)[0].reserved, 0);
  assert.equal(h.runtime.getResourceUsage(scope)[0].used, 0);
  assert.equal(
    (h.db.prepare('SELECT COUNT(*) AS count FROM tasks WHERE process_id = ?').get(process.id) as { count: number }).count,
    2,
    'queue wait expiry must not enqueue another attempt',
  );
  const waitEvents = events(h.db, 'task.queue_wait_exceeded');
  assert.equal(waitEvents.length, 1);
  const payload = JSON.parse(String(waitEvents[0].payload_json)) as {
    error: { code: string };
    queueDeadlineAt: string;
    lastDiagnosis: { reason: string };
  };
  assert.equal(payload.error.code, 'QUEUE_WAIT_EXCEEDED');
  assert.equal(payload.queueDeadlineAt, analyze.queueDeadlineAt);
  assert.equal(payload.lastDiagnosis.reason, 'NO_READY_PROVIDER');

  info = await h.diagnosis(analyze.id);
  assert.equal(info.taskState, 'TIMED_OUT');
  assert.equal(info.dispatchable, false);
  assert.equal(info.reason, 'QUEUE_WAIT_EXCEEDED');
  assert.equal(info.errorCode, 'QUEUE_WAIT_EXCEEDED');
  assert.ok(info.lastDiagnosis);
});

test('A02 队列等待过期的任务在服务统计中单列 expiredTasks 且不依赖扫描', async (t) => {
  const h = fixture(t, { queueWaitMs: 1000, workflowTimeoutMs: 30_000 });
  h.startProcess('ORDER-STATS-WAIT', 2);
  let data = await h.services();
  const crawler = () => data.items.find((item) => item.serviceId === 'crawler-service')!;
  assert.equal(crawler().capabilities.find((cap) => cap.ref === 'crawler.fetch@1')?.queuedTasks, 1);
  assert.equal(crawler().capabilities.find((cap) => cap.ref === 'crawler.fetch@1')?.expiredTasks, 0);

  h.advance(1000);
  data = await h.services();
  const version = crawler().capabilities.find((cap) => cap.ref === 'crawler.fetch@1')!;
  assert.equal(version.queuedTasks, 0);
  assert.equal(version.backoffTasks, 0);
  assert.equal(version.leasedTasks, 0);
  assert.equal(version.expiredTasks, 1);
  assert.equal(version.activeTasks, 1);
  assert.equal(
    (h.db.prepare("SELECT state FROM tasks WHERE capability_key = 'crawler.fetch'").get() as { state: string }).state,
    'QUEUED',
    'statistics must not scan or mutate tasks',
  );
});

test('A09 执行超时边界、旧结果不覆盖新尝试、取消保留占位与迟到结果', async (t) => {
  const h = fixture(t, { workflowTimeoutMs: 5000, queueWaitMs: 300_000 });
  const sessionA = await h.registerReady({ instanceId: 'replica-a', bootId: 'boot-a' });

  // Deadline-1 report succeeds.
  const p1 = h.startProcess('ORDER-DEADLINE-OK', 2);
  const poll1 = await h.poll(sessionA, { requestId: 'p1', freeSlots: 1 });
  assert.equal(poll1.statusCode, 200, poll1.body);
  const task1 = poll1.json().data.task;
  assert.equal(task1.processId, p1.id);
  h.advance(4999);
  const okReport = await h.report(task1.id, {
    sessionId: sessionA,
    leaseToken: task1.leaseToken,
    attempt: task1.attempt,
    status: 'SUCCEEDED',
    output: h.fetchOutput,
    execution: h.executionFor('crawler.fetch@1'),
  });
  assert.equal(okReport.statusCode, 200, okReport.body);
  assert.equal(okReport.json().data.process.currentStep, 'analyze');

  // Deadline exact: timeout wins, retry attempt 2 is scheduled, old report rejected.
  const p2 = h.startProcess('ORDER-DEADLINE-EXACT', 2);
  const poll2 = await h.poll(sessionA, {
    requestId: 'p2',
    freeSlots: 1,
    refs: ['crawler.fetch@1'],
  });
  assert.equal(poll2.statusCode, 200, poll2.body);
  const timedTask = poll2.json().data.task;
  assert.equal(timedTask.processId, p2.id);
  h.advance(5000);
  const lateReport = await h.report(timedTask.id, {
    sessionId: sessionA,
    leaseToken: timedTask.leaseToken,
    attempt: timedTask.attempt,
    status: 'SUCCEEDED',
    output: h.fetchOutput,
    execution: h.executionFor('crawler.fetch@1'),
  });
  assert.equal(lateReport.statusCode, 409);
  assert.equal(lateReport.json().code, 'STALE_LEASE');
  const timedRow = h.db
    .prepare('SELECT state, error_json, output_json FROM tasks WHERE id = ?')
    .get(timedTask.id) as { state: string; error_json: string; output_json: string | null };
  assert.equal(timedRow.state, 'TIMED_OUT');
  assert.equal(JSON.parse(timedRow.error_json).code, 'TASK_TIMEOUT');
  assert.equal(timedRow.output_json, null);
  const p2Detail = h.runtime.getProcess(p2.id, scope);
  assert.equal(p2Detail.process.state, 'RUNNING');
  assert.equal(p2Detail.process.currentStep, 'fetch');
  const retryTask = p2Detail.tasks.find((task) => task.attempt === 2);
  assert.ok(retryTask);
  assert.equal(retryTask.state, 'QUEUED');
  assert.equal(retryTask.operationId, timedTask.operationId);
  assert.equal(retryTask.availableAt, new Date(Date.parse(h.nowIso()) + 100).toISOString());

  h.advance(100);
  const pollRetry = await h.poll(sessionA, {
    requestId: 'p2-retry',
    freeSlots: 1,
    refs: ['crawler.fetch@1'],
  });
  const retryLease = pollRetry.json().data.task;
  assert.ok(retryLease);
  assert.equal(retryLease.id, retryTask.id);
  assert.equal(retryLease.attempt, 2);
  const retryReport = await h.report(retryLease.id, {
    sessionId: sessionA,
    leaseToken: retryLease.leaseToken,
    attempt: 2,
    status: 'SUCCEEDED',
    output: h.fetchOutput,
    execution: h.executionFor('crawler.fetch@1'),
  });
  assert.equal(retryReport.statusCode, 200, retryReport.body);

  // The first attempt's late result cannot overwrite the succeeded attempt 2.
  const oldAgain = await h.report(timedTask.id, {
    sessionId: sessionA,
    leaseToken: timedTask.leaseToken,
    attempt: 1,
    status: 'SUCCEEDED',
    output: { contentRef: 'object://demo-content/b5/OLD.html' },
    execution: h.executionFor('crawler.fetch@1'),
  });
  assert.equal(oldAgain.statusCode, 409);
  const finalRetry = h.db
    .prepare("SELECT state, output_json FROM tasks WHERE id = ? AND attempt = 2")
    .get(retryTask.id) as { state: string; output_json: string };
  assert.equal(finalRetry.state, 'SUCCEEDED');
  assert.deepEqual(JSON.parse(finalRetry.output_json), h.fetchOutput);
  assert.equal(h.runtime.getProcessRecord(p2.id, scope).currentStep, 'analyze');

  // Cancel keeps a running lease slot until the report or the lease deadline.
  const sessionB = await h.registerReady({ instanceId: 'replica-b', bootId: 'boot-b' });
  const p3 = h.startProcess('ORDER-CANCEL-PLACEHOLDER', 2);
  const poll3 = await h.poll(sessionB, {
    requestId: 'p3',
    freeSlots: 1,
    refs: ['crawler.fetch@1'],
  });
  assert.equal(poll3.statusCode, 200, poll3.body);
  const cancelledTask = poll3.json().data.task;
  assert.ok(cancelledTask);
  assert.equal(cancelledTask.processId, p3.id);
  const cancelled = h.runtime.cancelProcess(p3.id, scope, 'stop test');
  assert.equal(cancelled.state, 'CANCELLED');
  const placeholder = h.db
    .prepare('SELECT state, cancel_requested_at FROM tasks WHERE id = ?')
    .get(cancelledTask.id) as { state: string; cancel_requested_at: string | null };
  assert.equal(placeholder.state, 'LEASED');
  assert.ok(placeholder.cancel_requested_at);

  const instances = await h.app.inject({
    method: 'GET',
    url: '/api/v2/instances',
    headers: workerHeaders(),
  });
  const replicaB = instances
    .json()
    .data.items.find((item: { instanceId: string }) => item.instanceId === 'replica-b');
  assert.equal(replicaB.activeLeases, 1);
  assert.equal(replicaB.remainingSlots, 0);
  const noSlot = await h.poll(sessionB, {
    requestId: 'p3-while-cancelled',
    freeSlots: 1,
    refs: ['crawler.fetch@1'],
  });
  assert.equal(noSlot.statusCode, 200);
  assert.equal(noSlot.json().data.task, null, 'cancelled running lease still occupies its slot');

  const lateBody = {
    sessionId: sessionB,
    leaseToken: cancelledTask.leaseToken,
    attempt: cancelledTask.attempt,
    status: 'SUCCEEDED',
    output: h.fetchOutput,
    execution: h.executionFor('crawler.fetch@1'),
  };
  const settled = await h.report(cancelledTask.id, lateBody);
  assert.equal(settled.statusCode, 200, settled.body);
  assert.equal(settled.json().data.task.state, 'CANCELLED');
  assert.equal(settled.json().data.process.state, 'CANCELLED');
  assert.equal(settled.json().data.process.currentStep, null);
  const duplicateLate = await h.report(cancelledTask.id, lateBody);
  assert.equal(duplicateLate.statusCode, 200, duplicateLate.body);
  assert.equal(duplicateLate.json().data.duplicate, true);
  const afterCancel = h.runtime.getProcessRecord(p3.id, scope);
  assert.equal(afterCancel.state, 'CANCELLED');
  assert.equal(afterCancel.currentStep, null);
  assert.equal(events(h.db, 'task.late_result_after_cancel').length, 1);
  assert.equal(
    (h.db.prepare('SELECT COUNT(*) AS count FROM tasks WHERE process_id = ?').get(p3.id) as { count: number }).count,
    1,
    'late result must not create or advance another task',
  );
});

test('A09 两个独立连接并发回报同一尝试只结算和推进一次', async (t) => {
  const h = fixture(t, { file: true, workflowTimeoutMs: 30_000 });
  const sessionId = await h.registerReady({
    instanceId: 'replica-a',
    bootId: 'boot-1',
    bindings: [h.registration().bindings[0]],
  });
  const processRecord = h.startProcess('ORDER-REPORT-RACE', 2);
  const leased = await h.poll(sessionId, { requestId: 'race-poll', freeSlots: 1 });
  assert.equal(leased.statusCode, 200, leased.body);
  const task = leased.json().data.task;
  assert.ok(task);
  assert.equal(task.processId, processRecord.id);
  const report = {
    sessionId,
    leaseToken: task.leaseToken,
    attempt: task.attempt,
    status: 'SUCCEEDED',
    output: h.fetchOutput,
    execution: h.executionFor('crawler.fetch@1'),
  };
  const reportFile = path.join(h.dir, 'report.json');
  fs.writeFileSync(reportFile, JSON.stringify(report));
  const readyA = path.join(h.dir, 'report-ready-a');
  const readyB = path.join(h.dir, 'report-ready-b');
  const go = path.join(h.dir, 'report-go');
  const outA = path.join(h.dir, 'report-out-a.json');
  const outB = path.join(h.dir, 'report-out-b.json');
  const script = path.join(root, 'tests/fixtures/v12/report-once.ts');
  const dbFile = path.join(h.dir, 'b5.sqlite');
  const children = [readyA, readyB].map((readyFile, index) => {
    const outputFile = index === 0 ? outA : outB;
    const child = spawn(process.execPath, ['--import', 'tsx', script], {
      cwd: root,
      env: {
        ...process.env,
        DB_PATH: dbFile,
        CAPS_DIR: path.join(h.dir, 'capabilities'),
        SCHEMAS_DIR: path.join(h.dir, 'schemas'),
        TASK_ID: task.id,
        REPORT_FILE: reportFile,
        NOW: T0,
        READY_FILE: readyFile,
        GO_FILE: go,
        OUTPUT_FILE: outputFile,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    return { child, stderr: () => stderr };
  });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(readyA) && fs.existsSync(readyB)) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(fs.existsSync(readyA) && fs.existsSync(readyB));
  fs.writeFileSync(go, 'go');
  const exits = await Promise.all(
    children.map(
      (entry) =>
        new Promise<number>((resolve) => {
          entry.child.once('exit', (code) => resolve(code ?? 1));
        }),
    ),
  );
  assert.deepEqual(exits, [0, 0], `${children[0].stderr()} ${children[1].stderr()}`);
  const results = [outA, outB].map(
    (file) =>
      JSON.parse(fs.readFileSync(file, 'utf8')) as {
        ok: boolean;
        duplicate?: boolean;
        taskState?: string;
        processStep?: string | null;
      },
  );
  assert.ok(results.every((result) => result.ok), JSON.stringify(results));
  assert.deepEqual(
    results.map((result) => result.duplicate).sort(),
    [false, true],
    'exactly one report applies and the other is a duplicate confirmation',
  );
  assert.equal(events(h.db, 'task.succeeded').length, 1);
  const taskRows = h.db
    .prepare('SELECT step_id, state FROM tasks WHERE process_id = ? ORDER BY step_id')
    .all(processRecord.id) as Array<{ step_id: string; state: string }>;
  assert.deepEqual(
    taskRows.map((row) => ({ step_id: row.step_id, state: row.state })),
    [
      { step_id: 'analyze', state: 'QUEUED' },
      { step_id: 'fetch', state: 'SUCCEEDED' },
    ],
  );
  assert.equal(h.runtime.getProcessRecord(processRecord.id, scope).currentStep, 'analyze');
});

test('A10 共享权威回执库复用原记录，独立存储与内容范围不能接手', async (t) => {
  const h = fixture(t, { workflowTimeoutMs: 5000 });
  const sharedDb = path.join(h.dir, 'shared-worker.sqlite');
  const now = () => new Date(T0);
  const persistInput = {
    orderId: 'ORD-A10',
    analysisRef: 'object://demo-analysis/b5/analysis.json',
    summary: 'ok',
    score: 88,
  };
  const process = h.startProcess('ORD-A10', 2);
  const seedSession = await h.registerReady({
    instanceId: 'seed',
    bootId: 'seed-boot-a10',
  });
  const fetchPoll = await h.poll(seedSession, {
    requestId: 'a10-seed-fetch',
    freeSlots: 1,
    refs: ['crawler.fetch@1'],
  });
  assert.equal(fetchPoll.statusCode, 200, fetchPoll.body);
  const fetch = fetchPoll.json().data.task;
  assert.ok(fetch);
  const fetchReport = await h.report(fetch.id, {
    sessionId: seedSession,
    leaseToken: fetch.leaseToken,
    attempt: fetch.attempt,
    status: 'SUCCEEDED',
    output: h.fetchOutput,
    execution: h.executionFor('crawler.fetch@1'),
  });
  assert.equal(fetchReport.statusCode, 200, fetchReport.body);
  const analyzePoll = await h.poll(seedSession, {
    requestId: 'a10-seed-analyze',
    freeSlots: 1,
    refs: ['agent.analyze@1'],
  });
  assert.equal(analyzePoll.statusCode, 200, analyzePoll.body);
  const analyze = analyzePoll.json().data.task;
  assert.ok(analyze);
  const analyzeReport = await h.report(analyze.id, {
    sessionId: seedSession,
    leaseToken: analyze.leaseToken,
    attempt: analyze.attempt,
    status: 'SUCCEEDED',
    output: h.analyzeOutput,
    usage: { modelTokens: 80 },
    execution: h.executionFor('agent.analyze@1'),
  });
  assert.equal(analyzeReport.statusCode, 200, analyzeReport.body);

  const sessionSharedA = await h.registerReady({
    instanceId: 'replica-a',
    bootId: 'boot-a',
  });
  const leased = await h.poll(sessionSharedA, {
    requestId: 'a10-persist-1',
    freeSlots: 1,
    refs: ['business.persist@1'],
  });
  assert.equal(leased.statusCode, 200, leased.body);
  const task1 = leased.json().data.task;
  assert.ok(task1);
  assert.equal(task1.capabilityKey, 'business.persist');

  const storeA = new PersistStore(sharedDb, now);
  const depsA: WorkerDependencies = {
    dataDir: h.dataDir,
    store: storeA,
    capabilities: h.capabilities as unknown as WorkerDependencies['capabilities'],
    now,
  };
  const executedA = executeTask(task1, depsA);
  assert.ok(executedA.output);
  assert.equal(executedA.error, undefined);
  const originalReceipt = executedA.output as { recordId: string; persistedAt: string };
  assert.equal(storeA.list('t1', 'a1').length, 1);

  // Simulate the report being lost: lease timeout schedules attempt 2 with the same operationId.
  h.advance(5001);
  h.runtime.sweepTimeouts();
  h.advance(100);
  const persistTasks = h.db
    .prepare(
      `SELECT id, attempt, state, operation_id, storage_scope FROM tasks
       WHERE process_id = ? AND step_id = 'save' ORDER BY attempt`,
    )
    .all(process.id) as Array<{
    id: string;
    attempt: number;
    state: string;
    operation_id: string;
    storage_scope: string | null;
  }>;
  assert.equal(persistTasks.length, 2);
  assert.equal(persistTasks[0].state, 'TIMED_OUT');
  assert.equal(persistTasks[1].state, 'QUEUED');
  assert.equal(persistTasks[1].attempt, 2);
  assert.equal(persistTasks[1].operation_id, persistTasks[0].operation_id);
  assert.equal(persistTasks[1].storage_scope, 'shared-store');

  // Independent storage scope cannot take over the retry.
  const sessionIsolated = await h.registerReady({
    instanceId: 'replica-isolated',
    bootId: 'boot-iso',
    headers: workerHeaders('worker-b', 'token-b', 't1', 'a1'),
  });
  const isolatedPoll = await h.poll(
    sessionIsolated,
    { requestId: 'a10-iso', freeSlots: 1, refs: ['business.persist@1'] },
    workerHeaders('worker-b', 'token-b', 't1', 'a1'),
  );
  assert.equal(isolatedPoll.statusCode, 200, isolatedPoll.body);
  assert.equal(
    isolatedPoll.json().data.task,
    null,
    'isolated storage scope must not claim a retry pinned to shared-store',
  );

  // Another replica sharing the authoritative receipt store completes the retry.
  const sessionSharedB = await h.registerReady({
    instanceId: 'replica-b',
    bootId: 'boot-b',
  });
  const retryPoll = await h.poll(sessionSharedB, {
    requestId: 'a10-persist-2',
    freeSlots: 1,
    refs: ['business.persist@1'],
  });
  assert.equal(retryPoll.statusCode, 200, retryPoll.body);
  const task2 = retryPoll.json().data.task;
  assert.ok(task2);
  assert.equal(task2.id, persistTasks[1].id);
  assert.equal(task2.attempt, 2);
  assert.equal(task2.operationId, task1.operationId);

  const storeB = new PersistStore(sharedDb, now);
  const depsB: WorkerDependencies = {
    dataDir: h.dataDir,
    store: storeB,
    capabilities: h.capabilities as unknown as WorkerDependencies['capabilities'],
    now,
  };
  const executedB = executeTask(task2, depsB);
  assert.ok(executedB.output);
  assert.deepEqual(executedB.output, originalReceipt);
  assert.equal(storeB.list('t1', 'a1').length, 1, 'shared authoritative store keeps one record');
  const report = await h.report(task2.id, {
    sessionId: sessionSharedB,
    leaseToken: task2.leaseToken,
    attempt: 2,
    status: 'SUCCEEDED',
    output: executedB.output,
    execution: h.executionFor('business.persist@1'),
  });
  assert.equal(report.statusCode, 200, report.body);
  assert.equal(report.json().data.task.state, 'SUCCEEDED');
  assert.equal(report.json().data.process.state, 'COMPLETED');
  assert.deepEqual(
    h.runtime.getProcessRecord(process.id, scope).output,
    originalReceipt,
  );

  // A fresh active rerun keeps a new operationId and creates a new record.
  const rerun = executeTask(
    {
      ...task2,
      id: 'task-rerun',
      processId: 'process-rerun',
      operationId: 'op_process-rerun_save',
      attempt: 1,
    },
    depsB,
  );
  assert.ok(rerun.output);
  assert.notEqual((rerun.output as { recordId: string }).recordId, originalReceipt.recordId);
  assert.equal(storeB.list('t1', 'a1').length, 2);
  storeA.close();
  storeB.close();

  // Content references produced in one scope are not claimable from another scope.
  const h2 = fixture(t, { workflowTimeoutMs: 30_000 });
  const sharedSession = await h2.registerReady({ instanceId: 'replica-a', bootId: 'boot-a' });
  h2.startProcess('ORD-CONTENT-SCOPE', 2);
  const fetchLease = await h2.poll(sharedSession, {
    requestId: 'content-fetch',
    freeSlots: 1,
    refs: ['crawler.fetch@1'],
  });
  const fetchTask = fetchLease.json().data.task;
  assert.ok(fetchTask);
  assert.equal(
    (
      await h2.report(fetchTask.id, {
        sessionId: sharedSession,
        leaseToken: fetchTask.leaseToken,
        attempt: fetchTask.attempt,
        status: 'SUCCEEDED',
        output: h2.fetchOutput,
        execution: h2.executionFor('crawler.fetch@1'),
      })
    ).statusCode,
    200,
  );
  const analyzeTaskRow = h2.db
    .prepare("SELECT id, storage_scope, state FROM tasks WHERE step_id = 'analyze'")
    .get() as { id: string; storage_scope: string; state: string };
  assert.equal(analyzeTaskRow.storage_scope, 'shared-store');
  assert.equal(analyzeTaskRow.state, 'QUEUED');
  const isolatedSession2 = await h2.registerReady({
    instanceId: 'replica-isolated',
    bootId: 'boot-iso',
    headers: workerHeaders('worker-b', 'token-b', 't1', 'a1'),
  });
  const isolatedAnalyze = await h2.poll(
    isolatedSession2,
    { requestId: 'content-analyze-iso', freeSlots: 1, refs: ['agent.analyze@1'] },
    workerHeaders('worker-b', 'token-b', 't1', 'a1'),
  );
  assert.equal(isolatedAnalyze.json().data.task, null);
  assert.equal(
    (h2.db.prepare('SELECT state FROM tasks WHERE id = ?').get(analyzeTaskRow.id) as { state: string }).state,
    'QUEUED',
  );
  const ownerAnalyze = await h2.poll(sharedSession, {
    requestId: 'content-analyze-owner',
    freeSlots: 1,
    refs: ['agent.analyze@1'],
  });
  assert.equal(ownerAnalyze.json().data.task?.id, analyzeTaskRow.id);
});

test('A16 外部写入超时进入核对项，不盲重试、不按零结算', async (t) => {
  const h = fixture(t, { workflowTimeoutMs: 5000, queueWaitMs: 300_000 });
  const sessionId = await h.registerReady({ instanceId: 'replica-a', bootId: 'boot-1' });
  const process = h.startProcess('ORDER-A16', 2);
  const fetchLease = await h.poll(sessionId, {
    requestId: 'a16-fetch',
    freeSlots: 1,
    refs: ['crawler.fetch@1'],
  });
  const fetchTask = fetchLease.json().data.task;
  assert.ok(fetchTask);
  assert.equal(
    (
      await h.report(fetchTask.id, {
        sessionId,
        leaseToken: fetchTask.leaseToken,
        attempt: fetchTask.attempt,
        status: 'SUCCEEDED',
        output: h.fetchOutput,
        execution: h.executionFor('crawler.fetch@1'),
      })
    ).statusCode,
    200,
  );
  const analyzeLease = await h.poll(sessionId, {
    requestId: 'a16-analyze',
    freeSlots: 1,
    refs: ['agent.analyze@1'],
  });
  const analyzeTask = analyzeLease.json().data.task;
  assert.ok(analyzeTask);
  assert.equal(analyzeTask.operationId, `op_${process.id}_analyze`);
  assert.equal(h.runtime.getResourceUsage(scope)[0].reserved, 120);

  // The worker performed the external call but its report was lost.
  h.advance(5000);
  h.runtime.sweepTimeouts();

  const row = h.db
    .prepare(
      'SELECT state, error_json, attempt, reserved_tokens, output_json FROM tasks WHERE id = ?',
    )
    .get(analyzeTask.id) as {
    state: string;
    error_json: string;
    attempt: number;
    reserved_tokens: number;
    output_json: string | null;
  };
  assert.equal(row.state, 'TIMED_OUT');
  assert.equal(row.attempt, 1);
  assert.equal(row.reserved_tokens, 0, 'reservation is released when entering reconciliation');
  assert.equal(JSON.parse(row.error_json).code, 'OUTCOME_UNKNOWN');
  assert.equal(row.output_json, null);
  const pending = h.runtime.getProcessRecord(process.id, scope);
  assert.equal(pending.state, 'PENDING_RECONCILIATION');
  assert.equal(pending.error?.code, 'OUTCOME_UNKNOWN');
  const usage = h.runtime.getResourceUsage(scope)[0];
  assert.equal(usage.reserved, 0, 'quota reservation is released to avoid leak');
  assert.equal(usage.used, 0, 'unknown usage must not be settled to zero');
  assert.equal(
    (h.db.prepare('SELECT COUNT(*) AS count FROM tasks WHERE process_id = ?').get(process.id) as { count: number }).count,
    2,
    'external write timeout must not enqueue a blind retry',
  );
  assert.equal(events(h.db, 'task.retry_scheduled').length, 0);

  const items = (await h.reconciliation()).items;
  assert.equal(items.length, 2);
  assert.deepEqual(items.map((item) => item.kind).sort(), ['OUTCOME_UNKNOWN', 'USAGE_UNKNOWN']);
  for (const item of items) {
    assert.equal(item.processId, process.id);
    assert.equal(item.taskId, analyzeTask.id);
    assert.equal(item.attempt, 1);
    assert.equal(item.operationId, `op_${process.id}_analyze`);
    assert.equal(item.capabilityKey, 'agent.analyze');
    assert.equal(item.capabilityVersion, 1);
    assert.equal(item.status, 'OPEN');
  }
  const outcomeItem = items.find((item) => item.kind === 'OUTCOME_UNKNOWN')!;
  assert.equal(outcomeItem.evidence?.capabilityRef, 'agent.analyze@1');
  assert.equal(outcomeItem.reason, 'EXECUTION_TIMEOUT');
  const usageItem = items.find((item) => item.kind === 'USAGE_UNKNOWN')!;
  assert.equal(usageItem.evidence?.reservedTokens, 120);
  assert.equal(usageItem.reason, 'USAGE_NOT_REPORTED');
  assert.equal((await h.reconciliation(workerHeaders('worker-c', 'token-c', 't2', 'a1'))).items.length, 0);

  const timedEvents = events(h.db, 'task.timed_out');
  assert.equal(timedEvents.length, 1);
  const payload = JSON.parse(String(timedEvents[0].payload_json)) as {
    error: { code: string };
    reconciliationItemIds: string[];
  };
  assert.equal(payload.error.code, 'OUTCOME_UNKNOWN');
  assert.equal(payload.reconciliationItemIds.length, 2);

  const late = await h.report(analyzeTask.id, {
    sessionId,
    leaseToken: analyzeTask.leaseToken,
    attempt: 1,
    status: 'SUCCEEDED',
    output: h.analyzeOutput,
    execution: h.executionFor('agent.analyze@1'),
    usage: { modelTokens: 80 },
  });
  assert.equal(late.statusCode, 409);
  assert.equal(late.json().code, 'STALE_LEASE');
  assert.equal(h.runtime.getResourceUsage(scope)[0].reserved, 0);
  assert.equal((await h.reconciliation()).items.length, 2);
  const info = await h.diagnosis(analyzeTask.id);
  assert.equal(info.taskState, 'TIMED_OUT');
  assert.equal(info.errorCode, 'OUTCOME_UNKNOWN');
  assert.equal(info.reason, 'OUTCOME_UNKNOWN');
});
