import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { ContractRegistry } from '../../foundation/runtime/contracts/schema-registry.ts';
import { executionContractDigest, fullContractDigest } from '../../foundation/runtime/contracts/digest.ts';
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
      {
        principalId: 'worker-d',
        token: 'token-d',
        scopes: [{ tenantId: 't1', appId: 'a2' }],
      },
    ],
  };
}

const auth = createAuthTokenService({ secret: 'v12-b3-test-secret' });
const knownTokens: Record<string, string> = {
  'token-a': 'worker-a',
  'token-b': 'worker-b',
  'token-c': 'worker-c',
  'token-d': 'worker-d',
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
  options: {
    releaseRefs?: string[];
    identity?: LocalWorkerIdentityConfig;
    workflowTimeoutMs?: number;
  } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-v12-b3-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const capabilitiesDir = path.join(dir, 'capabilities');
  const workflowsDir = path.join(dir, 'workflows');
  const schemasDir = path.join(dir, 'schemas');
  const servicesDir = path.join(dir, 'services');
  fs.mkdirSync(capabilitiesDir, { recursive: true });
  fs.mkdirSync(workflowsDir, { recursive: true });
  fs.mkdirSync(schemasDir, { recursive: true });
  fs.mkdirSync(servicesDir, { recursive: true });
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
  } else {
    const defaults = [
      {
        serviceId: 'crawler-service',
        title: '内容抓取服务',
        description: '抓取来源页面，保存原始内容并返回受控引用。',
        maintainer: 'orders-team',
        order: 1,
      },
      {
        serviceId: 'agent-service',
        title: '智能分析服务',
        description: '读取内容，生成摘要与 0 到 100 的内容评分。',
        maintainer: 'analysis-team',
        order: 2,
      },
      {
        serviceId: 'business-service',
        title: '业务归档服务',
        description: '按业务订单保存分析结果，并返回稳定保存回执。',
        maintainer: 'orders-team',
        order: 3,
      },
    ];
    for (const item of defaults) {
      fs.writeFileSync(
        path.join(servicesDir, `${item.serviceId}.json`),
        JSON.stringify(item, null, 2),
      );
    }
  }
  const agentServiceFile = path.join(servicesDir, 'agent-service.json');
  const agentService = JSON.parse(fs.readFileSync(agentServiceFile, 'utf8')) as Record<
    string,
    unknown
  >;
  agentService.title = '智能分析服务（契约说明）';
  agentService.description = '由 contracts/services 描述加载的分析服务。';
  fs.writeFileSync(agentServiceFile, JSON.stringify(agentService, null, 2));
  const workflowV2 = JSON.parse(
    fs.readFileSync(path.join(ordersDir, 'workflows/scrape-analyze-persist.v2.json'), 'utf8'),
  ) as { steps: Array<{ timeoutMs?: number }> };
  for (const step of workflowV2.steps) {
    step.timeoutMs = options.workflowTimeoutMs ?? 90_000;
  }
  fs.writeFileSync(
    path.join(workflowsDir, 'scrape-analyze-persist.v2.json'),
    JSON.stringify(workflowV2, null, 2),
  );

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
  const db = openDatabaseConnection(':memory:');
  ensureOrchestrationSchema(db);
  ensureGovernanceSchema(db);
  const heartbeatStore = createHeartbeatStore(db);
  const taskStats = createTaskStatsProvider(db);
  let clock = new Date(T0);
  const fullRelease = buildLocalReleaseManifest(capabilities.list(), {
    releaseId: 'test-release',
    build: 'test-build',
  });
  const releases: ReleaseManifest[] = options.releaseRefs
    ? [
        {
          ...fullRelease,
          bindings: fullRelease.bindings.filter((binding) =>
            (options.releaseRefs as string[]).includes(binding.ref),
          ),
        },
      ]
    : [fullRelease];
  const identity = options.identity ?? defaultIdentity();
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
    identity,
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

  function binding(ref: string, overrides: Record<string, unknown> = {}) {
    return {
      ref,
      digestFormat: 'execution-v2',
      contractDigest: executionContractDigest(capabilities.getByRef(ref)),
      ...overrides,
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
        binding('agent.analyze@1'),
        binding('business.persist@1'),
      ],
      ...overrides,
    };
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

  async function close(
    sessionId: string,
    payload: Record<string, unknown>,
    headers = workerHeaders(),
  ) {
    return app.inject({
      method: 'POST',
      url: `/api/v2/worker-sessions/${sessionId}/close`,
      headers,
      payload,
    });
  }

  async function instances(headers: Record<string, string> = workerHeaders(), serviceId?: string) {
    const response = await app.inject({
      method: 'GET',
      url: `/api/v2/instances${serviceId ? `?serviceId=${encodeURIComponent(serviceId)}` : ''}`,
      headers,
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().data as {
      observedAt: string;
      items: Array<{
        instanceId: string;
        sessionId: string;
        generation: number;
        state: string;
        online: boolean;
        heartbeatAgeMs: number;
        activeLeases: number;
        remainingSlots: number;
        maxConcurrency: number;
        serviceIds: string[];
        bindings: Array<{
          ref: string;
          eligible: boolean;
          blockedReasons: string[];
          remainingSlots: number;
          readiness: string;
        }>;
      }>;
      summary: {
        total: number;
        online: number;
        stale: number;
        expired: number;
        closed: number;
        busy: number;
      };
    };
  }

  function counts() {
    return {
      sessions: (
        db.prepare('SELECT COUNT(*) AS count FROM worker_sessions').get() as { count: number }
      ).count,
      bindings: (
        db.prepare('SELECT COUNT(*) AS count FROM session_capabilities').get() as {
          count: number;
        }
      ).count,
      events: (db.prepare('SELECT COUNT(*) AS count FROM events').get() as { count: number })
        .count,
      taskStates: (
        db.prepare('SELECT state FROM tasks ORDER BY id').all() as Array<{ state: string }>
      ).map((row) => row.state),
    };
  }

  return {
    app,
    runtime,
    sessions,
    db,
    capabilities,
    registration,
    binding,
    register,
    heartbeat,
    close,
    instances,
    counts,
    serviceCatalog,
    setClock(iso: string) {
      clock = new Date(iso);
    },
    advance(ms: number) {
      clock = new Date(clock.getTime() + ms);
    },
    nowIso: () => clock.toISOString(),
  };
}

test('A03 会话注册整批拒绝非法绑定、错误摘要和未授权引用且不形成可调度会话', async (t) => {
  const h = fixture(t, { releaseRefs: ['crawler.fetch@1'] });
  h.runtime.startProcess({
    workflowId: 'scrape-analyze-persist',
    version: 2,
    businessKey: 'ORDER-B3-A03',
    context: scope,
    input: { orderId: 'ORDER-B3-A03', sourceUrl: 'https://example.com/orders/a03' },
  });
  const baseline = h.counts();
  const valid = h.registration();
  const crawler = h.binding('crawler.fetch@1');
  const analyzeDigest = executionContractDigest(h.capabilities.getByRef('agent.analyze@1'));

  const invalid: Array<{
    payload: Record<string, unknown>;
    headers?: Record<string, string>;
    status: number;
    code: string;
  }> = [
    { payload: { ...valid, bindings: [] }, status: 400, code: 'INVALID_BINDINGS' },
    { payload: { ...valid, bindings: undefined }, status: 400, code: 'INVALID_BINDINGS' },
    {
      payload: {
        ...valid,
        bindings: [{ ...crawler, ref: 'crawler.fetch' }],
      },
      status: 400,
      code: 'INVALID_BINDINGS',
    },
    {
      payload: {
        ...valid,
        bindings: [{ ...crawler, ref: 'crawler.fetch@9' }],
      },
      status: 400,
      code: 'INVALID_BINDINGS',
    },
    {
      payload: {
        ...valid,
        bindings: [crawler, crawler],
      },
      status: 400,
      code: 'INVALID_BINDINGS',
    },
    {
      payload: {
        ...valid,
        bindings: [{ ...crawler, contractDigest: '0'.repeat(64) }],
      },
      status: 422,
      code: 'CONTRACT_MISMATCH',
    },
    {
      payload: {
        ...valid,
        bindings: [
          {
            ...crawler,
            digestFormat: 'full-v1',
            contractDigest: fullContractDigest(h.capabilities.getByRef('crawler.fetch@1')),
          },
        ],
      },
      status: 422,
      code: 'CONTRACT_MISMATCH',
    },
    {
      payload: {
        ...valid,
        bindings: [
          {
            ref: 'agent.analyze@1',
            digestFormat: 'execution-v2',
            contractDigest: analyzeDigest,
          },
        ],
      },
      status: 403,
      code: 'CAPABILITY_NOT_AUTHORIZED',
    },
    { payload: { ...valid, releaseId: 'unknown-release' }, status: 403, code: 'RELEASE_NOT_AUTHORIZED' },
    {
      payload: valid,
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token' },
      status: 401,
      code: 'AUTH_INVALID_TOKEN',
    },
    {
      payload: valid,
      headers: { 'content-type': 'application/json' },
      status: 401,
      code: 'AUTH_REQUIRED',
    },
  ];
  for (const item of invalid) {
    const response = await h.register(item.payload, item.headers);
    assert.equal(response.statusCode, item.status, `${JSON.stringify(item.payload)} -> ${response.body}`);
    assert.equal(response.json().code, item.code, response.body);
  }
  assert.deepEqual(h.counts(), baseline, 'rejected registrations must not change tasks or create sessions');
  assert.equal(h.counts().sessions, 0);
  assert.equal(h.counts().bindings, 0);
  const rejections = h.db
    .prepare("SELECT COUNT(*) AS count FROM management_events WHERE type IN ('session.registration_rejected', 'worker.auth_rejected')")
    .get() as { count: number };
  const registrationRejections = invalid.filter((item) => item.status !== 401).length;
  assert.ok(rejections.count >= registrationRejections);

  const accepted = await h.register({
    ...valid,
    bindings: [crawler],
  });
  assert.equal(accepted.statusCode, 200, accepted.body);
  const registered = accepted.json().data;
  assert.equal(registered.generation, 1);
  assert.equal(registered.state, 'STARTING');
  assert.equal(registered.online, false);
  assert.equal(registered.bindings.length, 1);
  assert.equal(registered.bindings[0].readiness, 'UNKNOWN');
  assert.equal(registered.heartbeatIntervalMs, 5000);
  assert.equal(registered.onlineTtlMs, 15000);
  assert.equal(registered.expireTtlMs, 30000);
  assert.equal(h.counts().sessions, 1);
  assert.equal(h.counts().bindings, 1);
  assert.deepEqual(h.counts().taskStates, baseline.taskStates);

  const beforeHeartbeat = h.db
    .prepare('SELECT last_seq, last_seen_at, status FROM worker_sessions WHERE session_id = ?')
    .get(registered.sessionId) as { last_seq: number; last_seen_at: string | null; status: string };
  const unbound = await h.heartbeat(registered.sessionId, {
    generation: 1,
    seq: 1,
    freeSlots: 1,
    bindings: [{ ref: 'agent.analyze@1', readiness: 'READY' }],
  });
  assert.equal(unbound.statusCode, 400);
  assert.equal(unbound.json().code, 'INVALID_BINDINGS');
  const afterRejected = h.db
    .prepare('SELECT last_seq, last_seen_at, status FROM worker_sessions WHERE session_id = ?')
    .get(registered.sessionId);
  assert.deepEqual(afterRejected, beforeHeartbeat);

  const ok = await h.heartbeat(registered.sessionId, {
    generation: 1,
    seq: 1,
    freeSlots: 1,
    bindings: [{ ref: 'crawler.fetch@1', readiness: 'READY' }],
  });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().data.state, 'ONLINE');
});

test('A04 执行 60 秒、租约 90 秒期间持续心跳保持在线虽繁忙但不离线', async (t) => {
  const h = fixture(t);
  const registered = (
    await h.register(h.registration({ maxConcurrency: 1 }))
  ).json().data as { sessionId: string };
  const readyBindings = [
    { ref: 'crawler.fetch@1', readiness: 'READY' },
    { ref: 'agent.analyze@1', readiness: 'READY' },
    { ref: 'business.persist@1', readiness: 'READY' },
  ];
  const first = await h.heartbeat(registered.sessionId, {
    generation: 1,
    seq: 1,
    freeSlots: 1,
    bindings: readyBindings,
  });
  assert.equal(first.statusCode, 200, first.body);

  const started = h.runtime.startProcess({
    workflowId: 'scrape-analyze-persist',
    version: 2,
    businessKey: 'ORDER-B3-A04',
    context: scope,
    input: { orderId: 'ORDER-B3-A04', sourceUrl: 'https://example.com/orders/a04' },
  }).process;
  const leasedPoll = await h.app.inject({
    method: 'POST',
    url: `/api/v2/worker-sessions/${registered.sessionId}/poll`,
    headers: workerHeaders(),
    payload: { requestId: 'b3-a04-poll', freeSlots: 1, refs: ['crawler.fetch@1'] },
  });
  assert.equal(leasedPoll.statusCode, 200, leasedPoll.body);
  const leased = leasedPoll.json().data.task;
  assert.ok(leased);
  assert.equal(leased.processId, started.id);
  const leaseDeadline = leased.deadlineAt;
  assert.equal(leaseDeadline, new Date(Date.parse(T0) + 90_000).toISOString());

  let seq = 1;
  for (let step = 1; step <= 12; step += 1) {
    h.advance(5000);
    seq += 1;
    const beat = await h.heartbeat(registered.sessionId, {
      generation: 1,
      seq,
      freeSlots: 0,
      bindings: readyBindings,
    });
    assert.equal(beat.statusCode, 200, `heartbeat at ${step * 5}s failed: ${beat.body}`);
    assert.equal(beat.json().data.state, 'ONLINE');
  }

  const current = await h.instances();
  assert.equal(current.items.length, 1);
  const instance = current.items[0];
  assert.equal(instance.state, 'ONLINE');
  assert.equal(instance.online, true);
  assert.equal(instance.activeLeases, 1);
  assert.equal(instance.remainingSlots, 0);
  assert.equal(instance.heartbeatAgeMs, 0);
  assert.deepEqual(current.summary, {
    total: 1,
    online: 1,
    stale: 0,
    expired: 0,
    closed: 0,
    busy: 1,
  });
  const fetchBinding = instance.bindings.find((binding) => binding.ref === 'crawler.fetch@1');
  assert.ok(fetchBinding);
  assert.equal(fetchBinding.eligible, false);
  assert.ok(fetchBinding.blockedReasons.includes('NO_CAPACITY'));

  const taskRow = h.db
    .prepare('SELECT state, deadline_at FROM tasks WHERE id = ?')
    .get(leased.id) as { state: string; deadline_at: string };
  assert.equal(taskRow.state, 'LEASED');
  assert.equal(taskRow.deadline_at, leaseDeadline);
  assert.equal(h.nowIso(), new Date(Date.parse(T0) + 60_000).toISOString());
});

test('A05 心跳 14999/15000/30000 毫秒边界、乱序序号不续命与重新注册', async (t) => {
  const h = fixture(t);
  const registered = (
    await h.register(h.registration())
  ).json().data as { sessionId: string };
  const ready = [
    { ref: 'crawler.fetch@1', readiness: 'READY' },
    { ref: 'agent.analyze@1', readiness: 'READY' },
    { ref: 'business.persist@1', readiness: 'READY' },
  ];
  const beat = async (seq: number, generation = 1, freeSlots = 1) =>
    h.heartbeat(registered.sessionId, {
      generation,
      seq,
      freeSlots,
      bindings: ready,
    });
  const first = await beat(1);
  assert.equal(first.statusCode, 200);
  assert.equal(first.json().data.online, true);

  h.advance(14_999);
  let view = (await h.instances()).items[0];
  assert.equal(view.state, 'ONLINE');
  assert.equal(view.online, true);
  assert.equal(view.bindings.find((b) => b.ref === 'crawler.fetch@1')?.eligible, true);

  h.advance(1);
  view = (await h.instances()).items[0];
  assert.equal(view.state, 'STALE');
  assert.equal(view.online, false);
  const staleBinding = view.bindings.find((b) => b.ref === 'crawler.fetch@1');
  assert.equal(staleBinding?.eligible, false);
  assert.ok(staleBinding?.blockedReasons.includes('HEARTBEAT_STALE'));

  const replay = await beat(1);
  assert.equal(replay.statusCode, 409);
  assert.equal(replay.json().code, 'STALE_HEARTBEAT');
  view = (await h.instances()).items[0];
  assert.equal(view.state, 'STALE');
  assert.equal(view.heartbeatAgeMs, 15_000);

  h.advance(14_999);
  assert.equal((await h.instances()).items[0].state, 'STALE');
  h.advance(1);
  assert.equal((await h.instances()).items[0].state, 'EXPIRED');

  const late = await beat(2);
  assert.equal(late.statusCode, 409);
  assert.equal(late.json().code, 'SESSION_EXPIRED');
  const row = h.db
    .prepare('SELECT status, closed_at FROM worker_sessions WHERE session_id = ?')
    .get(registered.sessionId) as { status: string; closed_at: string };
  assert.equal(row.status, 'EXPIRED');
  assert.equal(row.closed_at, new Date(Date.parse(T0) + 30_000).toISOString());

  // Re-registering the same instance creates the next generation.
  const again = await h.register(h.registration());
  assert.equal(again.statusCode, 200, again.body);
  const gen2 = again.json().data as { sessionId: string; generation: number; state: string };
  assert.equal(gen2.generation, 2);
  assert.notEqual(gen2.sessionId, registered.sessionId);
  assert.equal(gen2.state, 'STARTING');
  const gen2Beat = async (seq: number, generation = 2) =>
    h.heartbeat(gen2.sessionId, {
      generation,
      seq,
      freeSlots: 1,
      bindings: ready,
    });
  assert.equal((await gen2Beat(1)).statusCode, 200);

  h.advance(15_000);
  assert.equal((await h.instances()).items[0].state, 'STALE');
  const recovered = await gen2Beat(2);
  assert.equal(recovered.statusCode, 200);
  assert.equal(recovered.json().data.state, 'ONLINE');
  assert.equal((await h.instances()).items[0].state, 'ONLINE');

  h.advance(14_999);
  assert.equal((await h.instances()).items[0].state, 'ONLINE');
  h.advance(1);
  assert.equal((await h.instances()).items[0].state, 'STALE');
  h.advance(15_000);
  assert.equal((await h.instances()).items[0].state, 'EXPIRED');
});

test('A06 同副本重启换代：旧会话不能心跳或重新抢占，旧租约继续占位', async (t) => {
  const h = fixture(t);
  const first = await h.register(h.registration({ maxConcurrency: 2 }));
  assert.equal(first.statusCode, 200, first.body);
  const s1 = first.json().data as { sessionId: string; generation: number };
  const ready = [
    { ref: 'crawler.fetch@1', readiness: 'READY' },
    { ref: 'agent.analyze@1', readiness: 'READY' },
    { ref: 'business.persist@1', readiness: 'READY' },
  ];
  const firstBeat = await h.heartbeat(s1.sessionId, {
    generation: 1,
    seq: 1,
    freeSlots: 2,
    bindings: ready,
  });
  assert.equal(firstBeat.statusCode, 200, firstBeat.body);

  h.runtime.startProcess({
    workflowId: 'scrape-analyze-persist',
    version: 2,
    businessKey: 'ORDER-B3-A06',
    context: scope,
    input: { orderId: 'ORDER-B3-A06', sourceUrl: 'https://example.com/orders/a06' },
  });
  const oldPoll = await h.app.inject({
    method: 'POST',
    url: `/api/v2/worker-sessions/${s1.sessionId}/poll`,
    headers: workerHeaders(),
    payload: { requestId: 'b3-a06-poll', freeSlots: 1, refs: ['crawler.fetch@1'] },
  });
  assert.equal(oldPoll.statusCode, 200, oldPoll.body);
  const oldLease = oldPoll.json().data.task;
  assert.ok(oldLease);
  const oldDeadline = oldLease.deadlineAt;

  h.advance(1000);
  const second = await h.register(h.registration({ bootId: 'boot-2', maxConcurrency: 2 }));
  assert.equal(second.statusCode, 200, second.body);
  const s2 = second.json().data as { sessionId: string; generation: number; state: string };
  assert.equal(s2.generation, 2);
  assert.notEqual(s2.sessionId, s1.sessionId);
  assert.equal(s2.state, 'STARTING');
  const s1Row = h.db
    .prepare('SELECT status, closed_at, replaced_by FROM worker_sessions WHERE session_id = ?')
    .get(s1.sessionId) as { status: string; closed_at: string; replaced_by: string };
  assert.equal(s1Row.status, 'REPLACED');
  assert.equal(s1Row.replaced_by, s2.sessionId);
  assert.equal(s1Row.closed_at, h.nowIso());

  const oldBeat = await h.heartbeat(s1.sessionId, {
    generation: 1,
    seq: 2,
    freeSlots: 2,
    bindings: ready,
  });
  assert.equal(oldBeat.statusCode, 409);
  assert.equal(oldBeat.json().code, 'SESSION_REPLACED');

  const oldBootRegister = await h.register(h.registration({ maxConcurrency: 2 }));
  assert.equal(oldBootRegister.statusCode, 409);
  assert.equal(oldBootRegister.json().code, 'SESSION_REPLACED');

  const newBeat = await h.heartbeat(s2.sessionId, {
    generation: 2,
    seq: 1,
    freeSlots: 2,
    bindings: ready,
  });
  assert.equal(newBeat.statusCode, 200, newBeat.body);

  const current = await h.instances();
  assert.equal(current.items.length, 1, 'only the current generation is shown per instance');
  const instance = current.items[0];
  assert.equal(instance.sessionId, s2.sessionId);
  assert.equal(instance.generation, 2);
  assert.equal(instance.state, 'ONLINE');
  assert.equal(instance.activeLeases, 1, 'replaced session lease still occupies capacity');
  assert.equal(instance.remainingSlots, 1);
  const fetchBinding = instance.bindings.find((binding) => binding.ref === 'crawler.fetch@1');
  assert.equal(fetchBinding?.eligible, true);
  assert.equal(fetchBinding?.remainingSlots, 1);

  const eligibilitySessions = h.sessions.eligibilitySessions(scope);
  assert.deepEqual(
    eligibilitySessions.map((session) => session.sessionId),
    [s2.sessionId],
    'replaced sessions are excluded from eligibility',
  );
  const leaseRow = h.db
    .prepare('SELECT state, worker_id, deadline_at FROM tasks WHERE id = ?')
    .get(oldLease.id) as { state: string; worker_id: string; deadline_at: string };
  assert.equal(leaseRow.state, 'LEASED');
  assert.equal(leaseRow.worker_id, 'replica-a');
  assert.equal(leaseRow.deadline_at, oldDeadline);
  const audits = h.db
    .prepare("SELECT COUNT(*) AS count FROM management_events WHERE type = 'session.replaced'")
    .get() as { count: number };
  assert.equal(audits.count, 1);
});

test('A06 会话关闭后拒绝心跳并显示为已关闭', async (t) => {
  const h = fixture(t);
  const registered = (await h.register(h.registration())).json().data as {
    sessionId: string;
    generation: number;
  };
  assert.equal(
    (
      await h.heartbeat(registered.sessionId, {
        generation: 1,
        seq: 1,
        freeSlots: 1,
        bindings: [{ ref: 'crawler.fetch@1', readiness: 'READY' }],
      })
    ).statusCode,
    200,
  );
  const closed = await h.close(registered.sessionId, { generation: 1, reason: 'maintenance' });
  assert.equal(closed.statusCode, 200, closed.body);
  assert.equal(closed.json().data.state, 'CLOSED');

  const repeat = await h.close(registered.sessionId, { generation: 1 });
  assert.equal(repeat.statusCode, 200);
  assert.equal(repeat.json().data.state, 'CLOSED');

  const afterClose = await h.heartbeat(registered.sessionId, {
    generation: 1,
    seq: 2,
    freeSlots: 1,
  });
  assert.equal(afterClose.statusCode, 409);
  assert.equal(afterClose.json().code, 'SESSION_CLOSED');
  const view = (await h.instances()).items[0];
  assert.equal(view.state, 'CLOSED');
  assert.equal(view.online, false);
  assert.equal((await h.instances()).summary.closed, 1);
});

test('A14 跨租户、跨应用与冒名会话均被拒绝且审计可查', async (t) => {
  const h = fixture(t);
  const registered = (await h.register(h.registration())).json().data as {
    sessionId: string;
    generation: number;
  };
  const ready = [
    { ref: 'crawler.fetch@1', readiness: 'READY' },
    { ref: 'agent.analyze@1', readiness: 'READY' },
    { ref: 'business.persist@1', readiness: 'READY' },
  ];
  assert.equal(
    (
      await h.heartbeat(registered.sessionId, {
        generation: 1,
        seq: 1,
        freeSlots: 1,
        bindings: ready,
      })
    ).statusCode,
    200,
  );
  const snapshot = () =>
    h.db
      .prepare(
        'SELECT status, generation, last_seq, last_seen_at, free_slots FROM worker_sessions WHERE session_id = ?',
      )
      .get(registered.sessionId);
  const before = snapshot();

  const noAuth = await h.app.inject({
    method: 'PUT',
    url: `/api/v2/worker-sessions/${registered.sessionId}/heartbeat`,
    headers: { 'content-type': 'application/json' },
    payload: { generation: 1, seq: 2, freeSlots: 1 },
  });
  assert.equal(noAuth.statusCode, 401);
  assert.equal(noAuth.json().code, 'AUTH_REQUIRED');

  const wrongTenant = await h.heartbeat(
    registered.sessionId,
    { generation: 1, seq: 2, freeSlots: 1 },
    workerHeaders('worker-a', 'token-a', 't2', 'a1'),
  );
  assert.equal(wrongTenant.statusCode, 404);

  const impersonated = await h.heartbeat(
    registered.sessionId,
    { generation: 1, seq: 2, freeSlots: 1 },
    workerHeaders('worker-b', 'token-b', 't1', 'a1'),
  );
  assert.equal(impersonated.statusCode, 403);
  assert.equal(impersonated.json().code, 'SESSION_FORBIDDEN');

  const crossTenant = await h.heartbeat(
    registered.sessionId,
    { generation: 1, seq: 2, freeSlots: 1 },
    workerHeaders('worker-c', 'token-c', 't2', 'a1'),
  );
  assert.equal(crossTenant.statusCode, 404);

  const crossApp = await h.heartbeat(
    registered.sessionId,
    { generation: 1, seq: 2, freeSlots: 1 },
    workerHeaders('worker-d', 'token-d', 't1', 'a2'),
  );
  assert.equal(crossApp.statusCode, 404);

  assert.deepEqual(snapshot(), before, 'rejected accesses must not mutate the session');
  assert.equal((await h.instances(workerHeaders())).items.length, 1);
  assert.equal((await h.instances(workerHeaders('worker-c', 'token-c', 't2', 'a1'))).items.length, 0);
  assert.equal((await h.instances(workerHeaders('worker-d', 'token-d', 't1', 'a2'))).items.length, 0);

  // Same instance id in another app is a separate scope.
  const otherApp = await h.register(
    h.registration({ bootId: 'boot-a2' }),
    workerHeaders('worker-a', 'token-a', 't1', 'a2'),
  );
  assert.equal(otherApp.statusCode, 200, otherApp.body);
  assert.equal((await h.instances(workerHeaders())).items.length, 1);
  assert.equal((await h.instances(workerHeaders('worker-a', 'token-a', 't1', 'a2'))).items.length, 1);

  const auditRows = h.db
    .prepare('SELECT * FROM management_events ORDER BY id')
    .all() as Array<Record<string, unknown>>;
  const denied = auditRows.filter(
    (row) => row.type === 'session.access_denied' || row.type === 'worker.auth_rejected',
  );
  assert.ok(denied.length >= 4, JSON.stringify(auditRows.map((row) => row.type)));
  const auditText = JSON.stringify(auditRows);
  assert.ok(!auditText.includes('token-a'));
  assert.ok(!auditText.includes('token-b'));
  assert.ok(!auditText.includes('token-c'));
});

test('A14 没有有效签名 Worker 令牌时默认拒绝注册', async (t) => {
  const h = fixture(t, { identity: { mode: 'local', principals: [] } });
  const missing = await h.register(h.registration(), {
    'content-type': 'application/json',
  });
  assert.equal(missing.statusCode, 401);
  assert.equal(missing.json().code, 'AUTH_REQUIRED');
  const invalid = await h.register(h.registration(), {
    'content-type': 'application/json',
    authorization: 'Bearer wrong-token',
  });
  assert.equal(invalid.statusCode, 401);
  assert.equal(invalid.json().code, 'AUTH_INVALID_TOKEN');
  const userOnly = await h.register(
    h.registration(),
    auth.authHeaders({
      sub: 'viewer',
      tenantId: 't1',
      appId: 'a1',
      roles: ['user'],
    }),
  );
  assert.equal(userOnly.statusCode, 403);
  assert.equal(userOnly.json().code, 'WORKER_FORBIDDEN');
  assert.equal(h.counts().sessions, 0);
});

test('B3 服务说明由 contracts/services 描述加载而非硬编码元数据', async (t) => {
  const h = fixture(t);
  const response = await h.app.inject({
    method: 'GET',
    url: '/api/v2/services',
    headers: workerHeaders(),
  });
  assert.equal(response.statusCode, 200);
  const agent = response
    .json()
    .data.items.find((item: { serviceId: string }) => item.serviceId === 'agent-service');
  assert.equal(agent.title, '智能分析服务（契约说明）');
  assert.equal(agent.description, '由 contracts/services 描述加载的分析服务。');
  assert.equal(h.serviceCatalog.get('crawler-service')?.order, 1);
});
