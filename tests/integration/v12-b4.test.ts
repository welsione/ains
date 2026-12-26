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
  loadServiceDescriptions,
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

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const ordersDir = path.join(root, 'examples/order-analysis/modules/orders/contracts');
const T0 = '2026-12-24T00:00:00.000Z';
const scope = { tenantId: 't1', appId: 'a1', userId: 'worker-a' };

function defaultIdentity(): LocalWorkerIdentityConfig {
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
      },
      {
        principalId: 'worker-b',
        token: 'token-b',
        scopes: [{ tenantId: 't1', appId: 'a1' }],
      },
      {
        principalId: 'worker-c',
        token: 'token-c',
        scopes: [{ tenantId: 't2', appId: 'a1' }],
      },
    ],
  };
}

const auth = createAuthTokenService({ secret: 'v12-b4-test-secret' });
const knownTokens: Record<string, string> = {
  'token-a': 'worker-a',
  'token-b': 'worker-b',
  'token-c': 'worker-c',
};
function workerHeaders(
  principal = 'worker-a',
  token = 'token-a',
  tenantId = 't1',
  appId = 'a1',
): Record<string, string> {
  if (knownTokens[token] !== principal) {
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
    }),
  };
}

function fixture(
  t: test.TestContext,
  options: { workflowTimeoutMs?: number; file?: boolean } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-v12-b4-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const capabilitiesDir = path.join(dir, 'capabilities');
  const workflowsDir = path.join(dir, 'workflows');
  const schemasDir = path.join(dir, 'schemas');
  const servicesDir = path.join(dir, 'services');
  for (const directory of [capabilitiesDir, workflowsDir, schemasDir, servicesDir]) {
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
  const exampleServicesDir = path.join(ordersDir, 'services');
  if (fs.existsSync(exampleServicesDir)) {
    for (const file of fs.readdirSync(exampleServicesDir)) {
      if (file.endsWith('.json')) {
        fs.copyFileSync(path.join(exampleServicesDir, file), path.join(servicesDir, file));
      }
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
  ) as {
    steps: Array<{ id: string; use?: string; timeoutMs?: number }>;
  };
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

  const dbPath = options.file ? path.join(dir, 'b4.sqlite') : ':memory:';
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
  const serviceCatalog = loadServiceDescriptions(servicesDir);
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
    environment: 'test',
    defaultModelTokenBudget: 100_000,
  });
  const sessions = new WorkerSessionService({
    db,
    contracts,
    capabilities,
    environment: 'test',
    now: () => clock,
    identity: defaultIdentity(),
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
    services: serviceCatalog,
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
        services: serviceCatalog,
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
    const refs = [
      'crawler.fetch@1',
      'crawler.fetch@2',
      'agent.analyze@1',
      'business.persist@1',
    ];
    return refs.map((ref) => ({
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

  async function instances(headers = workerHeaders()) {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/instances',
      headers,
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().data as {
      items: Array<{
        sessionId: string;
        activeLeases: number;
        remainingSlots: number;
        state: string;
        bindings: Array<{ ref: string; eligible: boolean; blockedReasons: string[] }>;
      }>;
    };
  }

  function startProcess(
    businessKey: string,
    version: 2 | 3 = 2,
    processScope: { tenantId: string; appId: string; userId: string } = scope,
  ) {
    return runtime.startProcess({
      workflowId: 'scrape-analyze-persist',
      version,
      businessKey,
      context: processScope,
      input: { orderId: businessKey, sourceUrl: `https://example.com/orders/${businessKey}` },
    }).process;
  }

  function executionFor(ref: string) {
    return capabilities.getByRef(ref).runtime;
  }

  return {
    app,
    runtime,
    sessions,
    db,
    dbPath,
    dir,
    capabilitiesDir,
    schemasDir,
    capabilities,
    registration,
    binding,
    readyBindings,
    register,
    heartbeat,
    poll,
    report,
    instances,
    startProcess,
    executionFor,
    noop() {
      // Placeholder to keep helper grouping stable.
    },
    setClock(iso: string) {
      clock = new Date(iso);
    },
    advance(ms: number) {
      clock = new Date(clock.getTime() + ms);
    },
    nowIso: () => clock.toISOString(),
  };
}

function taskCount(db: ReturnType<typeof openDatabaseConnection>) {
  return (db.prepare('SELECT COUNT(*) AS count FROM tasks').get() as { count: number }).count;
}

function eventsOf(db: ReturnType<typeof openDatabaseConnection>, type?: string) {
  return db
    .prepare(type ? 'SELECT * FROM events WHERE type = ? ORDER BY id' : 'SELECT * FROM events ORDER BY id')
    .all(...(type ? [type] : [])) as Array<Record<string, unknown>>;
}

test('A07 精确版本、依赖失败隔离与请求空位限制共享同一执行位', async (t) => {
  const h = fixture(t, { workflowTimeoutMs: 30_000 });
  const registered = await h.register(h.registration());
  assert.equal(registered.statusCode, 200, registered.body);
  const sessionId = registered.json().data.sessionId as string;

  const firstBeat = await h.heartbeat(sessionId, {
    generation: 1,
    seq: 1,
    freeSlots: 1,
    bindings: h.readyBindings({
      'crawler.fetch@2': { readiness: 'NOT_READY', reason: 'MODEL_UNAVAILABLE' },
    }),
  });
  assert.equal(firstBeat.statusCode, 200, firstBeat.body);

  const v3 = h.startProcess('ORDER-V3', 3);
  h.advance(1000);
  const v2 = h.startProcess('ORDER-V2', 2);

  const emptyFilter = await h.poll(sessionId, {
    requestId: 'p-empty',
    freeSlots: 1,
    refs: [],
  });
  assert.equal(emptyFilter.statusCode, 400);
  assert.equal(emptyFilter.json().code, 'INVALID_BINDINGS');

  const zeroSlots = await h.poll(sessionId, { requestId: 'p-zero', freeSlots: 0 });
  assert.equal(zeroSlots.statusCode, 200);
  assert.equal(zeroSlots.json().data.task, null);

  const first = await h.poll(sessionId, { requestId: 'p-1', freeSlots: 1 });
  assert.equal(first.statusCode, 200, first.body);
  const leased = first.json().data.task;
  assert.ok(leased, 'healthy @1 task must be leased even when an older @2 task is blocked');
  assert.equal(leased.processId, v2.id);
  assert.equal(leased.capabilityKey, 'crawler.fetch');
  assert.equal(leased.capabilityVersion, 1);
  assert.equal(leased.sessionId, sessionId);
  assert.match(leased.leaseToken, /^[A-Za-z0-9_-]{20,}$/);

  const second = await h.poll(sessionId, { requestId: 'p-2', freeSlots: 1 });
  assert.equal(second.statusCode, 200);
  assert.equal(second.json().data.task, null, 'single slot cannot issue a second lease');
  assert.equal(
    (h.db.prepare("SELECT COUNT(*) AS count FROM tasks WHERE state = 'LEASED'").get() as { count: number }).count,
    1,
  );

  const reportFetch = await h.report(leased.id, {
    sessionId,
    leaseToken: leased.leaseToken,
    attempt: leased.attempt,
    status: 'SUCCEEDED',
    output: { contentRef: 'object://demo-content/b4/fetch.html' },
    execution: h.executionFor('crawler.fetch@1'),
  });
  assert.equal(reportFetch.statusCode, 200, reportFetch.body);

  const filteredWrong = await h.poll(sessionId, {
    requestId: 'p-only-v2',
    freeSlots: 1,
    refs: ['crawler.fetch@2'],
  });
  assert.equal(filteredWrong.statusCode, 200);
  assert.equal(filteredWrong.json().data.task, null, 'unready @2 binding must not be dispatched');

  const analyze = await h.poll(sessionId, { requestId: 'p-3', freeSlots: 1 });
  assert.equal(analyze.statusCode, 200, analyze.body);
  const analyzeTask = analyze.json().data.task;
  assert.ok(analyzeTask);
  assert.equal(analyzeTask.capabilityKey, 'agent.analyze');
  assert.equal(analyzeTask.capabilityVersion, 1);
  assert.equal(analyzeTask.processId, v2.id);

  const reportAnalyze = await h.report(analyzeTask.id, {
    sessionId,
    leaseToken: analyzeTask.leaseToken,
    attempt: analyzeTask.attempt,
    status: 'SUCCEEDED',
    output: {
      analysisRef: 'object://demo-analysis/b4/analysis.json',
      summary: 'ok',
      score: 90,
    },
    execution: h.executionFor('agent.analyze@1'),
    usage: { modelTokens: 80 },
  });
  assert.equal(reportAnalyze.statusCode, 200, reportAnalyze.body);

  const restoreBeat = await h.heartbeat(sessionId, {
    generation: 1,
    seq: 2,
    freeSlots: 1,
    bindings: h.readyBindings(),
  });
  assert.equal(restoreBeat.statusCode, 200, restoreBeat.body);

  const v2Task = await h.poll(sessionId, { requestId: 'p-4', freeSlots: 1 });
  assert.equal(v2Task.statusCode, 200, v2Task.body);
  const leasedV2 = v2Task.json().data.task;
  assert.ok(leasedV2);
  assert.equal(leasedV2.processId, v3.id);
  assert.equal(leasedV2.capabilityVersion, 2);
  assert.equal(leasedV2.capabilityKey, 'crawler.fetch');

  const unknownFilter = await h.poll(sessionId, {
    requestId: 'p-unknown',
    freeSlots: 1,
    refs: ['crawler.fetch@9'],
  });
  assert.equal(unknownFilter.statusCode, 400);
  assert.equal(unknownFilter.json().code, 'INVALID_BINDINGS');
});

test('A07 两个独立连接并发轮询同一执行位只有一个成功', async (t) => {
  const h = fixture(t, { file: true, workflowTimeoutMs: 30_000 });
  const registered = await h.register(
    h.registration({ bindings: [h.binding('crawler.fetch@1')] }),
  );
  assert.equal(registered.statusCode, 200, registered.body);
  const sessionId = registered.json().data.sessionId as string;
  const beat = await h.heartbeat(sessionId, {
    generation: 1,
    seq: 1,
    freeSlots: 1,
    bindings: [{ ref: 'crawler.fetch@1', readiness: 'READY' }],
  });
  assert.equal(beat.statusCode, 200, beat.body);
  h.startProcess('ORDER-CONCURRENT', 2);

  const readyA = path.join(h.dir, 'ready-a');
  const readyB = path.join(h.dir, 'ready-b');
  const go = path.join(h.dir, 'go');
  const outA = path.join(h.dir, 'out-a.json');
  const outB = path.join(h.dir, 'out-b.json');
  const script = path.join(root, 'tests/fixtures/v12/poll-once.ts');
  const spawnChild = (requestId: string, readyFile: string, outputFile: string) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', script],
      {
        cwd: root,
        env: {
          ...process.env,
          DB_PATH: h.dbPath,
          CAPS_DIR: h.capabilitiesDir,
          SCHEMAS_DIR: h.schemasDir,
          SESSION_ID: sessionId,
          REQUEST_ID: requestId,
          PRINCIPAL_ID: 'worker-a',
          TENANT: 't1',
          APP: 'a1',
          NOW: T0,
          READY_FILE: readyFile,
          GO_FILE: go,
          OUTPUT_FILE: outputFile,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    return { child, stderr: () => stderr };
  };
  const childA = spawnChild('concurrent-a', readyA, outA);
  const childB = spawnChild('concurrent-b', readyB, outB);
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(readyA) && fs.existsSync(readyB)) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(fs.existsSync(readyA) && fs.existsSync(readyB), 'child processes failed to become ready');
  fs.writeFileSync(go, 'go');
  const exits = await Promise.all(
    [childA, childB].map(
      (entry) =>
        new Promise<number>((resolve) => {
          entry.child.once('exit', (code) => resolve(code ?? 1));
        }),
    ),
  );
  assert.deepEqual(exits, [0, 0], `${childA.stderr()} ${childB.stderr()}`);
  const resultA = JSON.parse(fs.readFileSync(outA, 'utf8')) as {
    ok: boolean;
    taskId?: string | null;
  };
  const resultB = JSON.parse(fs.readFileSync(outB, 'utf8')) as {
    ok: boolean;
    taskId?: string | null;
  };
  assert.equal(resultA.ok, true);
  assert.equal(resultB.ok, true);
  const winners = [resultA.taskId, resultB.taskId].filter((id) => typeof id === 'string');
  assert.equal(winners.length, 1, 'exactly one concurrent poll may receive the lease');
  assert.equal(
    (h.db.prepare("SELECT COUNT(*) AS count FROM tasks WHERE state = 'LEASED'").get() as { count: number }).count,
    1,
  );
  assert.equal(eventsOf(h.db, 'task.leased').length, 1);
  assert.equal(
    (h.db.prepare("SELECT COUNT(*) AS count FROM request_receipts WHERE action = 'session.poll'").get() as { count: number }).count,
    1,
    'only the winning lease poll persists a request receipt',
  );
});

test('A08 领取 requestId 幂等、参数冲突与过期租约不复用', async (t) => {
  const h = fixture(t, { workflowTimeoutMs: 5000 });
  const registered = await h.register(h.registration());
  const sessionId = registered.json().data.sessionId as string;
  assert.equal(
    (
      await h.heartbeat(sessionId, {
        generation: 1,
        seq: 1,
        freeSlots: 1,
        bindings: h.readyBindings(),
      })
    ).statusCode,
    200,
  );
  const firstProcess = h.startProcess('ORDER-POLL-1', 2);

  const first = await h.poll(sessionId, { requestId: 'poll-1', freeSlots: 1 });
  assert.equal(first.statusCode, 200, first.body);
  const task = first.json().data.task;
  assert.ok(task);
  assert.equal(task.processId, firstProcess.id);
  const eventsAfterFirst = eventsOf(h.db, 'task.leased').length;

  const replay = await h.poll(sessionId, { requestId: 'poll-1', freeSlots: 1 });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json().data, first.json().data);
  assert.equal(eventsOf(h.db, 'task.leased').length, eventsAfterFirst);

  const conflictFree = await h.poll(sessionId, { requestId: 'poll-1', freeSlots: 0 });
  assert.equal(conflictFree.statusCode, 409);
  assert.equal(conflictFree.json().code, 'REQUEST_CONFLICT');
  const conflictRefs = await h.poll(sessionId, {
    requestId: 'poll-1',
    freeSlots: 1,
    refs: ['crawler.fetch@1'],
  });
  assert.equal(conflictRefs.statusCode, 409);
  assert.equal(conflictRefs.json().code, 'REQUEST_CONFLICT');

  const secondProcess = h.startProcess('ORDER-POLL-2', 2);
  h.advance(5001);
  const expiredReplay = await h.poll(sessionId, { requestId: 'poll-1', freeSlots: 1 });
  assert.equal(expiredReplay.statusCode, 409);
  assert.equal(expiredReplay.json().code, 'LEASE_EXPIRED');
  const queuedSecond = h.db
    .prepare('SELECT id, state FROM tasks WHERE process_id = ?')
    .get(secondProcess.id) as { id: string; state: string };
  assert.equal(queuedSecond.state, 'QUEUED', 'expired poll request must not lease another task');

  const fresh = await h.poll(sessionId, { requestId: 'poll-2', freeSlots: 1 });
  assert.equal(fresh.statusCode, 200, fresh.body);
  assert.equal(fresh.json().data.task?.processId, secondProcess.id);
});

test('A08 回报幂等、内容冲突、凭证、真实实现、输出与用量校验', async (t) => {
  const h = fixture(t, { workflowTimeoutMs: 30_000 });
  const registered = await h.register(h.registration());
  const sessionId = registered.json().data.sessionId as string;
  assert.equal(
    (
      await h.heartbeat(sessionId, {
        generation: 1,
        seq: 1,
        freeSlots: 1,
        bindings: h.readyBindings(),
      })
    ).statusCode,
    200,
  );
  const process = h.startProcess('ORDER-REPORT', 2);
  const poll1 = await h.poll(sessionId, { requestId: 'report-poll-1', freeSlots: 1 });
  const fetchTask = poll1.json().data.task;
  assert.ok(fetchTask);

  const wrongToken = await h.report(fetchTask.id, {
    sessionId,
    leaseToken: 'wrong-token',
    attempt: fetchTask.attempt,
    status: 'SUCCEEDED',
    output: { contentRef: 'object://demo-content/b4/fetch.html' },
    execution: h.executionFor('crawler.fetch@1'),
  });
  assert.equal(wrongToken.statusCode, 409);
  assert.equal(wrongToken.json().code, 'STALE_LEASE');

  const wrongAttempt = await h.report(fetchTask.id, {
    sessionId,
    leaseToken: fetchTask.leaseToken,
    attempt: fetchTask.attempt + 1,
    status: 'SUCCEEDED',
    output: { contentRef: 'object://demo-content/b4/fetch.html' },
    execution: h.executionFor('crawler.fetch@1'),
  });
  assert.equal(wrongAttempt.statusCode, 409);
  assert.equal(wrongAttempt.json().code, 'STALE_ATTEMPT');

  const missingExecution = await h.report(fetchTask.id, {
    sessionId,
    leaseToken: fetchTask.leaseToken,
    attempt: fetchTask.attempt,
    status: 'SUCCEEDED',
    output: { contentRef: 'object://demo-content/b4/fetch.html' },
  });
  assert.equal(missingExecution.statusCode, 422);
  assert.equal(missingExecution.json().code, 'CONTRACT_MISMATCH');

  const wrongExecution = await h.report(fetchTask.id, {
    sessionId,
    leaseToken: fetchTask.leaseToken,
    attempt: fetchTask.attempt,
    status: 'SUCCEEDED',
    output: { contentRef: 'object://demo-content/b4/fetch.html' },
    execution: { implementationVersion: 'crawler-9.9.9', configVersion: 'fetch-demo-v1' },
  });
  assert.equal(wrongExecution.statusCode, 422);
  assert.equal(wrongExecution.json().code, 'CONTRACT_MISMATCH');

  const fetchReport = {
    sessionId,
    leaseToken: fetchTask.leaseToken,
    attempt: fetchTask.attempt,
    status: 'SUCCEEDED',
    output: { contentRef: 'object://demo-content/b4/fetch.html' },
    execution: h.executionFor('crawler.fetch@1'),
  };
  const accepted = await h.report(fetchTask.id, fetchReport);
  assert.equal(accepted.statusCode, 200, accepted.body);
  assert.equal(accepted.json().data.accepted, true);
  assert.equal(accepted.json().data.duplicate, false);
  assert.equal(accepted.json().data.task.state, 'SUCCEEDED');
  assert.equal(accepted.json().data.process.currentStep, 'analyze');

  const succeededEvents = eventsOf(h.db, 'task.succeeded').length;
  const retry = await h.report(fetchTask.id, fetchReport);
  assert.equal(retry.statusCode, 200, retry.body);
  assert.equal(retry.json().data.duplicate, true);
  assert.equal(eventsOf(h.db, 'task.succeeded').length, succeededEvents);
  assert.equal(taskCount(h.db), 2);
  const processRow = h.runtime.getProcessRecord(process.id, scope);
  assert.equal(processRow.state, 'RUNNING');
  assert.equal(processRow.currentStep, 'analyze');

  const conflict = await h.report(fetchTask.id, {
    ...fetchReport,
    output: { contentRef: 'object://demo-content/b4/DIFFERENT.html' },
  });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().code, 'REPORT_CONFLICT');

  const poll2 = await h.poll(sessionId, { requestId: 'report-poll-2', freeSlots: 1 });
  const analyzeTask = poll2.json().data.task;
  assert.ok(analyzeTask);
  assert.equal(analyzeTask.capabilityKey, 'agent.analyze');

  const missingUsage = await h.report(analyzeTask.id, {
    sessionId,
    leaseToken: analyzeTask.leaseToken,
    attempt: analyzeTask.attempt,
    status: 'SUCCEEDED',
    output: {
      analysisRef: 'object://demo-analysis/b4/analysis.json',
      summary: 'ok',
      score: 88,
    },
    execution: h.executionFor('agent.analyze@1'),
  });
  assert.equal(missingUsage.statusCode, 422);
  assert.equal(missingUsage.json().code, 'USAGE_REQUIRED');
  assert.equal(
    (h.db.prepare('SELECT state FROM tasks WHERE id = ?').get(analyzeTask.id) as { state: string }).state,
    'LEASED',
  );

  const analyzeReport = await h.report(analyzeTask.id, {
    sessionId,
    leaseToken: analyzeTask.leaseToken,
    attempt: analyzeTask.attempt,
    status: 'SUCCEEDED',
    output: {
      analysisRef: 'object://demo-analysis/b4/analysis.json',
      summary: 'ok',
      score: 88,
    },
    execution: h.executionFor('agent.analyze@1'),
    usage: { modelTokens: 80 },
  });
  assert.equal(analyzeReport.statusCode, 200, analyzeReport.body);
  assert.equal(analyzeReport.json().data.process.currentStep, 'save');

  const poll3 = await h.poll(sessionId, { requestId: 'report-poll-3', freeSlots: 1 });
  const persistTask = poll3.json().data.task;
  assert.ok(persistTask);
  assert.equal(persistTask.capabilityKey, 'business.persist');
  const badOutput = await h.report(persistTask.id, {
    sessionId,
    leaseToken: persistTask.leaseToken,
    attempt: persistTask.attempt,
    status: 'SUCCEEDED',
    output: { recordId: 'rec-bad' },
    execution: h.executionFor('business.persist@1'),
  });
  assert.equal(badOutput.statusCode, 422);
  assert.equal(badOutput.json().code, 'CONTRACT_VIOLATION');
  const failedProcess = h.runtime.getProcessRecord(process.id, scope);
  assert.equal(failedProcess.state, 'FAILED');
  assert.equal(failedProcess.error?.code, 'CONTRACT_VIOLATION');

  const tokens = [fetchTask.leaseToken, analyzeTask.leaseToken, persistTask.leaseToken];
  const eventText = JSON.stringify(eventsOf(h.db));
  const instanceText = JSON.stringify(await h.instances());
  for (const token of tokens) {
    assert.ok(!eventText.includes(token), 'lease token leaked into process events');
    assert.ok(!instanceText.includes(token), 'lease token leaked into instance view');
  }
  const hashes = h.db.prepare('SELECT lease_token_hash FROM tasks').all() as Array<{
    lease_token_hash: string | null;
  }>;
  for (const row of hashes) {
    if (row.lease_token_hash === null) continue;
    assert.match(row.lease_token_hash, /^[a-f0-9]{64}$/);
    for (const token of tokens) assert.notEqual(row.lease_token_hash, token);
  }
});

test('A06 换代后旧会话只能回报原有效租约，旧租约占位释放后新会话领取新任务', async (t) => {
  const h = fixture(t, { workflowTimeoutMs: 90_000 });
  const firstRegistration = await h.register(h.registration({ maxConcurrency: 1 }));
  const s1 = firstRegistration.json().data.sessionId as string;
  assert.equal(
    (
      await h.heartbeat(s1, {
        generation: 1,
        seq: 1,
        freeSlots: 1,
        bindings: h.readyBindings(),
      })
    ).statusCode,
    200,
  );
  const firstProcess = h.startProcess('ORDER-RESTART-1', 2);
  const leased = await h.poll(s1, { requestId: 'old-poll', freeSlots: 1 });
  assert.equal(leased.statusCode, 200, leased.body);
  const oldTask = leased.json().data.task;
  assert.ok(oldTask);
  assert.equal(oldTask.processId, firstProcess.id);

  h.advance(1000);
  const secondProcess = h.startProcess('ORDER-RESTART-2', 2);
  h.advance(1000);
  const secondRegistration = await h.register(
    h.registration({ bootId: 'boot-2', maxConcurrency: 1 }),
  );
  assert.equal(secondRegistration.statusCode, 200, secondRegistration.body);
  const s2 = secondRegistration.json().data.sessionId as string;
  assert.equal(secondRegistration.json().data.generation, 2);
  assert.equal(
    (
      await h.heartbeat(s2, {
        generation: 2,
        seq: 1,
        freeSlots: 1,
        bindings: h.readyBindings(),
      })
    ).statusCode,
    200,
  );

  const oldPoll = await h.poll(s1, { requestId: 'old-poll-2', freeSlots: 1 });
  assert.equal(oldPoll.statusCode, 409);
  assert.equal(oldPoll.json().code, 'SESSION_REPLACED');

  const blockedNew = await h.poll(s2, { requestId: 'new-poll-1', freeSlots: 1 });
  assert.equal(blockedNew.statusCode, 200);
  assert.equal(
    blockedNew.json().data.task,
    null,
    'old lease must keep occupying the replica slot after replacement',
  );

  const wrongSessionReport = await h.report(oldTask.id, {
    sessionId: s2,
    leaseToken: oldTask.leaseToken,
    attempt: oldTask.attempt,
    status: 'SUCCEEDED',
    output: { contentRef: 'object://demo-content/b4/old.html' },
    execution: h.executionFor('crawler.fetch@1'),
  });
  assert.equal(wrongSessionReport.statusCode, 409);
  assert.equal(wrongSessionReport.json().code, 'SESSION_MISMATCH');

  const oldReport = await h.report(oldTask.id, {
    sessionId: s1,
    leaseToken: oldTask.leaseToken,
    attempt: oldTask.attempt,
    status: 'SUCCEEDED',
    output: { contentRef: 'object://demo-content/b4/old.html' },
    execution: h.executionFor('crawler.fetch@1'),
  });
  assert.equal(oldReport.statusCode, 200, oldReport.body);
  assert.equal(oldReport.json().data.task.state, 'SUCCEEDED');
  assert.equal(oldReport.json().data.process.currentStep, 'analyze');

  const next = await h.poll(s2, { requestId: 'new-poll-2', freeSlots: 1 });
  assert.equal(next.statusCode, 200, next.body);
  const nextTask = next.json().data.task;
  assert.ok(nextTask);
  assert.equal(nextTask.processId, secondProcess.id);
  assert.equal(nextTask.capabilityKey, 'crawler.fetch');
});

test('A14 新协议领取与回报跨域、冒名与旧路径拒绝且凭证不泄露', async (t) => {
  const h = fixture(t, { workflowTimeoutMs: 30_000 });
  const first = await h.register(h.registration());
  const s1 = first.json().data.sessionId as string;
  assert.equal(
    (
      await h.heartbeat(s1, {
        generation: 1,
        seq: 1,
        freeSlots: 1,
        bindings: h.readyBindings(),
      })
    ).statusCode,
    200,
  );
  const process = h.startProcess('ORDER-ISOLATION', 2);
  const otherTenantSession = await h.register(
    h.registration({ instanceId: 'replica-other', bootId: 'boot-other' }),
    workerHeaders('worker-c', 'token-c', 't2', 'a1'),
  );
  assert.equal(otherTenantSession.statusCode, 200, otherTenantSession.body);
  const sOther = otherTenantSession.json().data.sessionId as string;
  assert.equal(
    (
      await h.heartbeat(
        sOther,
        { generation: 1, seq: 1, freeSlots: 1, bindings: h.readyBindings() },
        workerHeaders('worker-c', 'token-c', 't2', 'a1'),
      )
    ).statusCode,
    200,
  );

  const impersonatedPoll = await h.poll(
    s1,
    { requestId: 'evil-poll-1', freeSlots: 1 },
    workerHeaders('worker-b', 'token-b', 't1', 'a1'),
  );
  assert.equal(impersonatedPoll.statusCode, 403);
  assert.equal(impersonatedPoll.json().code, 'SESSION_FORBIDDEN');

  const crossTenantPoll = await h.poll(
    s1,
    { requestId: 'evil-poll-2', freeSlots: 1 },
    workerHeaders('worker-c', 'token-c', 't2', 'a1'),
  );
  assert.equal(crossTenantPoll.statusCode, 404);

  const isolatedPoll = await h.poll(
    sOther,
    { requestId: 'other-poll-1', freeSlots: 1 },
    workerHeaders('worker-c', 'token-c', 't2', 'a1'),
  );
  assert.equal(isolatedPoll.statusCode, 200);
  assert.equal(isolatedPoll.json().data.task, null, 'other tenant must not see this task');
  assert.equal(
    (h.db.prepare('SELECT state FROM tasks WHERE process_id = ?').get(process.id) as { state: string }).state,
    'QUEUED',
  );

  const validPoll = await h.poll(s1, { requestId: 'good-poll-1', freeSlots: 1 });
  assert.equal(validPoll.statusCode, 200, validPoll.body);
  const task = validPoll.json().data.task;
  assert.ok(task);
  assert.equal(task.processId, process.id);
  const validReport = {
    sessionId: s1,
    leaseToken: task.leaseToken,
    attempt: task.attempt,
    status: 'SUCCEEDED',
    output: { contentRef: 'object://demo-content/b4/iso.html' },
    execution: h.executionFor('crawler.fetch@1'),
  };

  const impersonatedReport = await h.report(
    task.id,
    validReport,
    workerHeaders('worker-b', 'token-b', 't1', 'a1'),
  );
  assert.equal(impersonatedReport.statusCode, 403);
  assert.equal(impersonatedReport.json().code, 'SESSION_FORBIDDEN');

  const crossTenantReport = await h.report(
    task.id,
    validReport,
    workerHeaders('worker-c', 'token-c', 't2', 'a1'),
  );
  assert.equal(crossTenantReport.statusCode, 404);

  const crossTenantTaskWithOwnSession = await h.report(
    task.id,
    { ...validReport, sessionId: sOther },
    workerHeaders('worker-c', 'token-c', 't2', 'a1'),
  );
  assert.equal(crossTenantTaskWithOwnSession.statusCode, 404);

  const wrongSessionId = await h.report(task.id, {
    ...validReport,
    sessionId: sOther,
  });
  assert.equal(wrongSessionId.statusCode, 404);

  const wrongToken = await h.report(task.id, {
    ...validReport,
    leaseToken: 'forged-token',
  });
  assert.equal(wrongToken.statusCode, 409);
  assert.equal(wrongToken.json().code, 'STALE_LEASE');

  const legacyReport = await h.app.inject({
    method: 'POST',
    url: `/api/tasks/${task.id}/report`,
    headers: workerHeaders(),
    payload: {
      attempt: task.attempt,
      status: 'SUCCEEDED',
      output: { contentRef: 'object://demo-content/b4/iso.html' },
    },
  });
  assert.equal(legacyReport.statusCode, 404);

  assert.equal(
    (h.db.prepare('SELECT state FROM tasks WHERE id = ?').get(task.id) as { state: string }).state,
    'LEASED',
  );

  const accepted = await h.report(task.id, validReport);
  assert.equal(accepted.statusCode, 200, accepted.body);
  assert.equal(accepted.json().data.accepted, true);

  const auditRows = h.db
    .prepare('SELECT * FROM management_events ORDER BY id')
    .all() as Array<Record<string, unknown>>;
  const denied = auditRows.filter(
    (row) =>
      row.type === 'session.access_denied' ||
      row.type === 'report.rejected' ||
      row.type === 'worker.auth_rejected',
  );
  assert.ok(denied.length >= 4, JSON.stringify(auditRows.map((row) => row.type)));

  const serialized = JSON.stringify({
    events: eventsOf(h.db),
    audit: auditRows,
    instances: await h.instances(),
  });
  assert.ok(!serialized.includes(task.leaseToken), 'lease token must not leak to events, audit or views');
  const finalTask = h.db
    .prepare('SELECT session_id, lease_token_hash, report_digest FROM tasks WHERE id = ?')
    .get(task.id) as {
    session_id: string;
    lease_token_hash: string | null;
    report_digest: string | null;
  };
  assert.equal(finalTask.session_id, s1);
  assert.match(finalTask.lease_token_hash ?? '', /^[a-f0-9]{64}$/);
  assert.notEqual(finalTask.lease_token_hash, task.leaseToken);
  assert.match(finalTask.report_digest ?? '', /^[a-f0-9]{64}$/);
});
