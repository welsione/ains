import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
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
  PolicyManagementService,
  RuntimePolicies,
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

const auth = createAuthTokenService({ secret: 'v12-b6-test-secret' });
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

function adminHeaders(userId = 'admin-a', tenantId = 't1', appId = 'a1'): Record<string, string> {
  return {
    'content-type': 'application/json',
    ...auth.authHeaders({
      sub: userId,
      tenantId,
      appId,
      roles: ['operator'],
    }),
  };
}

function fixture(
  t: test.TestContext,
  options: { workflowTimeoutMs?: number; queueWaitMs?: number; file?: boolean } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-v12-b6-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const capabilitiesDir = path.join(dir, 'capabilities');
  const workflowsDir = path.join(dir, 'workflows');
  const schemasDir = path.join(dir, 'schemas');
  for (const directory of [capabilitiesDir, workflowsDir, schemasDir]) {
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
  for (const [base, runtime] of [
    ['crawler.fetch', { implementationVersion: 'crawler-2.0.0', configVersion: 'fetch-demo-v2' }],
    [
      'agent.analyze',
      {
        implementationVersion: 'analyzer-2.0.0',
        configVersion: 'score-rules-v2',
        modelVersion: 'deterministic-demo-v1',
        promptVersion: 'summary-prompt-v1',
      },
    ],
    ['business.persist', { implementationVersion: 'persist-2.0.0', configVersion: 'sqlite-receipts-v2' }],
  ] as const) {
    const original = JSON.parse(
      fs.readFileSync(path.join(capabilitiesDir, `${base}.v1.json`), 'utf8'),
    ) as Record<string, unknown>;
    fs.writeFileSync(
      path.join(capabilitiesDir, `${base}.v2.json`),
      JSON.stringify(
        { ...original, version: 2, title: `${String(original.title)}（第二版）`, runtime },
        null,
        2,
      ),
    );
  }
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
  workflowV3.title = '抓取 → 分析第 2 版 → 归档第 2 版';
  for (const step of workflowV3.steps) {
    if (step.id === 'analyze') step.use = 'agent.analyze@2';
    if (step.id === 'save') step.use = 'business.persist@2';
  }
  fs.writeFileSync(
    path.join(workflowsDir, 'scrape-analyze-persist.v3.json'),
    JSON.stringify(workflowV3, null, 2),
  );

  const dbPath = options.file ? path.join(dir, 'b6.sqlite') : ':memory:';
  const clockRef = { current: new Date(T0) };
  const identity = defaultIdentity();

  interface Stack {
    app: ReturnType<typeof Fastify>;
    db: ReturnType<typeof openDatabaseConnection>;
    runtime: WorkflowRuntime;
    sessions: WorkerSessionService;
    policies: RuntimePolicies;
    management: PolicyManagementService;
    capabilities: CapabilityRegistry;
  }

  function buildStack(): Stack {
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
    const releases: ReleaseManifest[] = [
      buildLocalReleaseManifest(capabilities.list(), {
        releaseId: 'test-release',
        build: 'test-build',
      }),
    ];
    const policies = new RuntimePolicies({
      db,
      environment: 'test',
      now: () => clockRef.current,
    });
    const runtime = new WorkflowRuntime({
      db,
      registry,
      contracts,
      capabilities,
      heartbeatStore,
      now: () => clockRef.current,
      queueWaitMs: options.queueWaitMs ?? 300_000,
      environment: 'test',
      policies,
      defaultModelTokenBudget: 100_000,
    });
    const sessions = new WorkerSessionService({
      db,
      contracts,
      capabilities,
      environment: 'test',
      now: () => clockRef.current,
      identity,
      releases,
      policies,
    });
    const management = new PolicyManagementService({
      db,
      environment: 'test',
      now: () => clockRef.current,
      policies,
      capabilities,
      registry,
      sessions,
    });
    const app = Fastify({ logger: false });
    installAuthContext(app, auth);
    installHttpErrorHandler(app);
    registerGovernanceRoutes(app, {
      capabilities,
      taskStats,
      heartbeatStore,
      workflows: registry,
      now: () => clockRef.current,
    });
    registerOrchestrationRoutes(app, {
      runtime,
      registry,
      contracts,
      capabilities,
      db,
      sessions,
      management,
      serviceNodes: (context) => {
        const view = buildServiceNodes({
          capabilities,
          taskStats,
          heartbeatStore,
          context,
          now: clockRef.current,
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
    return { app, db, runtime, sessions, policies, management, capabilities };
  }

  let stack = buildStack();
  t.after(async () => {
    await stack.app.close();
    try {
      stack.db.close();
    } catch {
      // already closed by a restart test
    }
  });

  function binding(ref: string, capabilities = stack.capabilities) {
    return {
      ref,
      digestFormat: 'execution-v2',
      contractDigest: executionContractDigest(capabilities.getByRef(ref)),
    };
  }

  function readyBindings(
    refs: string[],
    overrides: Record<string, { readiness?: 'UNKNOWN' | 'READY' | 'NOT_READY'; reason?: string }> = {},
  ) {
    return refs.map((ref) => ({
      ref,
      readiness: overrides[ref]?.readiness ?? 'READY',
      ...(overrides[ref]?.reason ? { reason: overrides[ref].reason } : {}),
    }));
  }

  const h = {
    get app() {
      return stack.app;
    },
    get db() {
      return stack.db;
    },
    get runtime() {
      return stack.runtime;
    },
    get sessions() {
      return stack.sessions;
    },
    get policies() {
      return stack.policies;
    },
    get management() {
      return stack.management;
    },
    get capabilities() {
      return stack.capabilities;
    },
    dir,
    dbPath,
    binding,
    readyBindings,
    async restart() {
      await stack.app.close();
      try {
        stack.db.close();
      } catch {
        // already closed
      }
      stack = buildStack();
    },
    async registerSession(options2: {
      instanceId: string;
      bootId?: string;
      principal?: string;
      token?: string;
      tenant?: string;
      app?: string;
      maxConcurrency?: number;
      refs: string[];
      readiness?: Record<string, { readiness?: 'UNKNOWN' | 'READY' | 'NOT_READY'; reason?: string }>;
    }) {
      const principal = options2.principal ?? 'worker-a';
      const token = options2.token ?? 'token-a';
      const tenant = options2.tenant ?? 't1';
      const app = options2.app ?? 'a1';
      const maxConcurrency = options2.maxConcurrency ?? 1;
      const headers = workerHeaders(principal, token, tenant, app);
      const payload = {
        instanceId: options2.instanceId,
        bootId: options2.bootId ?? 'boot-1',
        releaseId: 'test-release',
        maxConcurrency,
        bindings: options2.refs.map((ref) => binding(ref)),
      };
      const registered = await h.app.inject({
        method: 'POST',
        url: '/api/v2/worker-sessions',
        headers,
        payload,
      });
      assert.equal(registered.statusCode, 200, registered.body);
      const data = registered.json().data as { sessionId: string; generation: number };
      const beat = await h.app.inject({
        method: 'PUT',
        url: `/api/v2/worker-sessions/${data.sessionId}/heartbeat`,
        headers,
        payload: {
          generation: data.generation,
          seq: 1,
          freeSlots: maxConcurrency,
          bindings: readyBindings(options2.refs, options2.readiness),
        },
      });
      assert.equal(beat.statusCode, 200, beat.body);
      return { ...data, headers, instanceId: options2.instanceId, maxConcurrency };
    },
    async heartbeat(
      sessionId: string,
      payload: Record<string, unknown>,
      headers = workerHeaders(),
    ) {
      return h.app.inject({
        method: 'PUT',
        url: `/api/v2/worker-sessions/${sessionId}/heartbeat`,
        headers,
        payload,
      });
    },
    async poll(
      sessionId: string,
      payload: Record<string, unknown>,
      headers = workerHeaders(),
    ) {
      return h.app.inject({
        method: 'POST',
        url: `/api/v2/worker-sessions/${sessionId}/poll`,
        headers,
        payload,
      });
    },
    async report(
      taskId: string,
      payload: Record<string, unknown>,
      headers = workerHeaders(),
    ) {
      return h.app.inject({
        method: 'POST',
        url: `/api/v2/tasks/${taskId}/report`,
        headers,
        payload,
      });
    },
    async closeSession(sessionId: string, generation: number, headers = workerHeaders()) {
      return h.app.inject({
        method: 'POST',
        url: `/api/v2/worker-sessions/${sessionId}/close`,
        headers,
        payload: { generation },
      });
    },
    async preview(
      action: string,
      targetType: string,
      targetId: string,
      options2: {
        actor?: string;
        tenant?: string;
        app?: string;
        reason?: string;
        params?: Record<string, unknown>;
      } = {},
    ) {
      return h.app.inject({
        method: 'POST',
        url: '/api/v2/changes/preview',
        headers: adminHeaders(options2.actor ?? 'admin-a', options2.tenant, options2.app),
        payload: {
          action,
          targetType,
          targetId,
          ...(options2.reason !== undefined ? { reason: options2.reason } : {}),
          ...(options2.params !== undefined ? { params: options2.params } : {}),
        },
      });
    },
    async apply(
      previewId: string,
      requestId: string,
      options2: {
        actor?: string;
        tenant?: string;
        app?: string;
        reason?: string;
      } = {},
    ) {
      return h.app.inject({
        method: 'POST',
        url: '/api/v2/changes',
        headers: adminHeaders(options2.actor ?? 'admin-a', options2.tenant, options2.app),
        payload: {
          previewId,
          requestId,
          ...(options2.reason !== undefined ? { reason: options2.reason } : {}),
        },
      });
    },
    async change(
      action: string,
      targetType: string,
      targetId: string,
      options2: {
        actor?: string;
        tenant?: string;
        app?: string;
        reason?: string;
        requestId?: string;
      } = {},
    ) {
      const preview = await h.preview(action, targetType, targetId, options2);
      assert.equal(preview.statusCode, 200, preview.body);
      const previewData = preview.json().data;
      const applied = await h.apply(
        previewData.previewId,
        options2.requestId ?? `req-${action}-${Date.now()}-${Math.random()}`,
        options2,
      );
      return { preview: previewData, applied };
    },
    async capabilityList(q?: string, headers = adminHeaders()) {
      const response = await h.app.inject({
        method: 'GET',
        url: `/api/v2/capabilities${q ? `?q=${encodeURIComponent(q)}` : ''}`,
        headers,
      });
      assert.equal(response.statusCode, 200, response.body);
      return response.json().data.items as Array<Record<string, any>>;
    },
    async capabilityDetail(ref: string, headers = adminHeaders()) {
      const response = await h.app.inject({
        method: 'GET',
        url: `/api/v2/capabilities/${encodeURIComponent(ref)}`,
        headers,
      });
      assert.equal(response.statusCode, 200, response.body);
      return response.json().data as Record<string, any>;
    },
    async capabilityImpact(ref: string, headers = adminHeaders()) {
      const response = await h.app.inject({
        method: 'GET',
        url: `/api/v2/capabilities/${encodeURIComponent(ref)}/impact`,
        headers,
      });
      assert.equal(response.statusCode, 200, response.body);
      return response.json().data as Record<string, any>;
    },
    async audit(query: Record<string, string> = {}, headers = adminHeaders()) {
      const search = new URLSearchParams(query).toString();
      const response = await h.app.inject({
        method: 'GET',
        url: `/api/v2/audit-events${search ? `?${search}` : ''}`,
        headers,
      });
      assert.equal(response.statusCode, 200, response.body);
      return response.json().data.items as Array<Record<string, any>>;
    },
    async instances(headers = workerHeaders()) {
      const response = await h.app.inject({
        method: 'GET',
        url: '/api/v2/instances',
        headers,
      });
      assert.equal(response.statusCode, 200, response.body);
      return response.json().data as {
        items: Array<{
          instanceId: string;
          sessionId: string;
          state: string;
          activeLeases: number;
          remainingSlots: number;
          serviceIds: string[];
          bindings: Array<{ ref: string; eligible: boolean; blockedReasons: string[] }>;
        }>;
        summary: Record<string, number>;
      };
    },
    startProcess(businessKey: string, version: 1 | 2 | 3 = 2) {
      return h.runtime.startProcess({
        workflowId: 'scrape-analyze-persist',
        version,
        businessKey,
        context: { tenantId: 't1', appId: 'a1', userId: 'operator' },
        input: { orderId: businessKey, sourceUrl: `https://example.com/orders/${businessKey}` },
      }).process;
    },
    executionFor(ref: string) {
      return h.capabilities.getByRef(ref).runtime;
    },
    advance(ms: number) {
      clockRef.current = new Date(clockRef.current.getTime() + ms);
    },
    nowIso: () => clockRef.current.toISOString(),
  };
  return h;
}

function reportSuccess(
  h: ReturnType<typeof fixture>,
  task: { id: string; leaseToken: string; attempt: number; sessionId: string },
  ref: string,
  output: unknown,
  usage?: { modelTokens: number },
  headers = workerHeaders(),
) {
  return h.report(
    task.id,
    {
      sessionId: task.sessionId,
      leaseToken: task.leaseToken,
      attempt: task.attempt,
      status: 'SUCCEEDED',
      output,
      execution: h.executionFor(ref),
      ...(usage ? { usage } : {}),
    },
    headers,
  );
}

test('A12 变更预览受修订号保护、暂停阻止新启动与新领取、原租约可回报、恢复不能绕过其他暂停层', async (t) => {
  const h = fixture(t, { workflowTimeoutMs: 90_000 });
  const refs = ['crawler.fetch@1', 'agent.analyze@1', 'business.persist@1'];
  const leaseSession = await h.registerSession({
    instanceId: 'replica-a',
    bootId: 'boot-a',
    refs,
  });
  const waitSession = await h.registerSession({
    instanceId: 'replica-b',
    bootId: 'boot-b',
    refs,
  });
  const allScope = { tenantId: 't1', appId: 'a1', userId: 'operator' };

  // P_lease: fetch completed, analyze leased before the pause.
  const pLease = h.startProcess('ORDER-PAUSE-LEASE', 2);
  const leaseFetch = (
    await h.poll(leaseSession.sessionId, {
      requestId: 'lease-fetch',
      freeSlots: 1,
      refs: ['crawler.fetch@1'],
    }, leaseSession.headers)
  ).json().data.task;
  assert.ok(leaseFetch);
  const fetchReport = await reportSuccess(
    h,
    { ...leaseFetch, sessionId: leaseSession.sessionId },
    'crawler.fetch@1',
    { contentRef: 'object://demo-content/b6/lease.html' },
    undefined,
    leaseSession.headers,
  );
  assert.equal(fetchReport.statusCode, 200, fetchReport.body);
  const analyzeLease = (
    await h.poll(leaseSession.sessionId, {
      requestId: 'lease-analyze',
      freeSlots: 1,
      refs: ['agent.analyze@1'],
    }, leaseSession.headers)
  ).json().data.task;
  assert.ok(analyzeLease);
  assert.equal(analyzeLease.operationId, `op_${pLease.id}_analyze`);

  // P_wait: fetch completed, analyze stays queued.
  h.startProcess('ORDER-PAUSE-WAIT', 2);
  const waitFetch = (
    await h.poll(waitSession.sessionId, {
      requestId: 'wait-fetch',
      freeSlots: 1,
      refs: ['crawler.fetch@1'],
    }, waitSession.headers)
  ).json().data.task;
  assert.ok(waitFetch);
  assert.equal(
    (
      await reportSuccess(
        h,
        { ...waitFetch, sessionId: waitSession.sessionId },
        'crawler.fetch@1',
        { contentRef: 'object://demo-content/b6/wait.html' },
        undefined,
        waitSession.headers,
      )
    ).statusCode,
    200,
  );
  assert.equal(h.sessions.eligibilitySessions(allScope).length, 2);

  const firstPreview = await h.preview('pause', 'capability', 'agent.analyze@1', {
    actor: 'admin-a',
    reason: 'model incident',
  });
  assert.equal(firstPreview.statusCode, 200, firstPreview.body);
  const previewA = firstPreview.json().data;
  assert.equal(previewA.revision, 0);
  assert.equal(previewA.allowed, true);
  assert.equal(previewA.impact.current.paused, false);
  assert.equal(previewA.impact.after.paused, true);
  assert.ok(
    previewA.impact.affected.workflows.some(
      (item: { workflowId: string; version: number; stepId: string }) =>
        item.workflowId === 'scrape-analyze-persist' && item.version === 2 && item.stepId === 'analyze',
    ),
  );
  assert.ok(previewA.impact.affected.activeTasks.leased >= 1);

  // Another admin changes an unrelated capability first, invalidating preview A.
  const otherPreview = await h.preview('pause', 'capability', 'business.persist@1', {
    actor: 'admin-b',
    reason: 'archiver maintenance',
  });
  assert.equal(otherPreview.statusCode, 200, otherPreview.body);
  const appliedB = await h.apply(
    otherPreview.json().data.previewId,
    'admin-b-request-1',
    { actor: 'admin-b', reason: 'archiver maintenance' },
  );
  assert.equal(appliedB.statusCode, 200, appliedB.body);
  assert.equal(appliedB.json().data.revision, 1);
  assert.equal(appliedB.json().data.auditEventId.length > 0, true);

  const staleApply = await h.apply(previewA.previewId, 'admin-a-request-1', {
    actor: 'admin-a',
    reason: 'model incident',
  });
  assert.equal(staleApply.statusCode, 409);
  assert.equal(staleApply.json().code, 'PREVIEW_STALE');

  const wrongActor = await h.apply(previewA.previewId, 'admin-b-request-2', {
    actor: 'admin-b',
  });
  assert.equal(wrongActor.statusCode, 403);
  assert.equal(wrongActor.json().code, 'PREVIEW_FORBIDDEN');

  // Fresh preview succeeds and is idempotent for the same request id.
  const freshPreview = await h.preview('pause', 'capability', 'agent.analyze@1', {
    actor: 'admin-a',
    reason: 'model incident',
  });
  assert.equal(freshPreview.statusCode, 200, freshPreview.body);
  const previewA2 = freshPreview.json().data;
  assert.equal(previewA2.revision, 1);
  const appliedA = await h.apply(previewA2.previewId, 'admin-a-request-2', {
    actor: 'admin-a',
    reason: 'model incident',
  });
  assert.equal(appliedA.statusCode, 200, appliedA.body);
  const appliedData = appliedA.json().data;
  assert.equal(appliedData.applied, true);
  assert.equal(appliedData.revision, 2);
  assert.equal(appliedData.effective.paused, true);
  const auditCount = (await h.audit({ targetId: 'agent.analyze@1' })).length;

  const replay = await h.apply(previewA2.previewId, 'admin-a-request-2', {
    actor: 'admin-a',
    reason: 'model incident',
  });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json().data, appliedData);
  assert.equal((await h.audit({ targetId: 'agent.analyze@1' })).length, auditCount);
  const reusePreview = await h.apply(previewA2.previewId, 'admin-a-request-3', {
    actor: 'admin-a',
  });
  assert.equal(reusePreview.statusCode, 409);
  assert.equal(reusePreview.json().code, 'PREVIEW_STALE');

  // New starts depending on the paused version are rejected; v3 (analyze@2) is unaffected.
  assert.throws(
    () => h.startProcess('ORDER-PAUSED-NEW', 2),
    (error: unknown) =>
      error instanceof Error &&
      (error as { code?: string }).code === 'CAPABILITY_PAUSED' &&
      (error as { details?: { ref?: string } }).details?.ref === 'agent.analyze@1',
  );
  const v3 = h.startProcess('ORDER-PAUSED-V3', 3);
  assert.equal(v3.workflowVersion, 3);
  // Idempotent resend of an existing process still returns the original instance.
  const retried = h.runtime.startProcess({
    workflowId: 'scrape-analyze-persist',
    version: 2,
    businessKey: 'ORDER-PAUSE-LEASE',
    context: allScope,
    input: {
      orderId: 'ORDER-PAUSE-LEASE',
      sourceUrl: 'https://example.com/orders/ORDER-PAUSE-LEASE',
    },
  });
  assert.equal(retried.idempotent, true);
  assert.equal(retried.process.id, pLease.id);

  // New claims for the paused version stop while the existing lease can still report.
  const blockedPoll = await h.poll(waitSession.sessionId, {
    requestId: 'wait-after-pause',
    freeSlots: 1,
    refs: ['agent.analyze@1'],
  }, waitSession.headers);
  assert.equal(blockedPoll.statusCode, 200, blockedPoll.body);
  assert.equal(blockedPoll.json().data.task, null);
  const detail = await h.capabilityDetail('agent.analyze@1');
  assert.equal(detail.paused, true);
  assert.equal(detail.eligibility.dispatchable, false);
  assert.ok(
    detail.eligibility.excluded.some((item: { reason: string }) => item.reason === 'CAPABILITY_PAUSED'),
  );
  const leaseReport = await reportSuccess(
    h,
    { ...analyzeLease, sessionId: leaseSession.sessionId },
    'agent.analyze@1',
    { analysisRef: 'object://demo-analysis/b6/lease.json', summary: 'ok', score: 88 },
    { modelTokens: 80 },
    leaseSession.headers,
  );
  assert.equal(leaseReport.statusCode, 200, leaseReport.body);
  assert.equal(leaseReport.json().data.task.state, 'SUCCEEDED');

  // Pause another layer, then resume the capability layer: still paused by service layer.
  const servicePause = await h.change('pause', 'service', 'agent-service', {
    actor: 'admin-a',
    reason: 'service wide maintenance',
  });
  assert.equal(servicePause.applied.statusCode, 200, servicePause.applied.body);
  const resumeCapPreview = await h.preview('resume', 'capability', 'agent.analyze@1', {
    actor: 'admin-a',
    reason: 'model recovered',
  });
  assert.equal(resumeCapPreview.statusCode, 200, resumeCapPreview.body);
  assert.equal(resumeCapPreview.json().data.impact.after.paused, true);
  const resumeCap = await h.apply(
    resumeCapPreview.json().data.previewId,
    'admin-a-request-4',
    { actor: 'admin-a', reason: 'model recovered' },
  );
  assert.equal(resumeCap.statusCode, 200, resumeCap.body);
  assert.equal(resumeCap.json().data.effective.paused, true);
  const stillBlocked = await h.poll(waitSession.sessionId, {
    requestId: 'wait-after-cap-resume',
    freeSlots: 1,
    refs: ['agent.analyze@1'],
  }, waitSession.headers);
  assert.equal(stillBlocked.json().data.task, null);
  const detailAfterCapResume = await h.capabilityDetail('agent.analyze@1');
  assert.equal(detailAfterCapResume.paused, true);
  assert.deepEqual(
    detailAfterCapResume.pauseReasons.map((item: { code: string }) => item.code),
    ['SERVICE_PAUSED'],
  );

  // Resuming the service layer finally re-enables dispatch.
  const resumeService = await h.change('resume', 'service', 'agent-service', {
    actor: 'admin-b',
    reason: 'maintenance done',
  });
  assert.equal(resumeService.applied.statusCode, 200, resumeService.applied.body);
  assert.equal(resumeService.applied.json().data.effective.paused, false);
  const unblocked = await h.poll(waitSession.sessionId, {
    requestId: 'wait-after-service-resume',
    freeSlots: 1,
    refs: ['agent.analyze@1'],
  }, waitSession.headers);
  assert.equal(unblocked.statusCode, 200, unblocked.body);
  assert.ok(unblocked.json().data.task, 'resume should allow the queued analyze task to be claimed');
  assert.equal(unblocked.json().data.task.processId, h.runtime.listProcesses(allScope).find((p) => p.businessKey === 'ORDER-PAUSE-WAIT')?.id);

  const auditEvents = await h.audit();
  assert.ok(auditEvents.some((event) => event.type === 'policy.changed' && event.actor === 'admin-a'));
  assert.ok(auditEvents.some((event) => event.type === 'policy.changed' && event.actor === 'admin-b'));
  assert.ok(
    auditEvents.some(
      (event) =>
        event.type === 'change.rejected' &&
        event.actor === 'admin-a' &&
        event.reason === 'PREVIEW_STALE',
    ),
  );
  const changed = auditEvents.find(
    (event) =>
      event.type === 'policy.changed' &&
      event.targetId === 'agent.analyze@1' &&
      event.actor === 'admin-a' &&
      event.reason === 'model incident',
  );
  assert.ok(changed);
  assert.equal(changed.before.paused, false);
  assert.equal(changed.after.paused, true);
  assert.ok(changed.traceId);
});

test('A14 管理查询、预览与确认受作用域隔离且跨域审计不可见', async (t) => {
  const h = fixture(t);
  await h.change('pause', 'capability', 'agent.analyze@1', {
    actor: 'admin-a',
    reason: 'tenant maintenance',
  });
  const t1Detail = await h.capabilityDetail('agent.analyze@1');
  assert.equal(t1Detail.paused, true);

  // Other tenant sees the static capability but not the t1 policy or audit.
  const otherHeaders = adminHeaders('admin-c', 't2', 'a1');
  const otherDetail = await h.capabilityDetail('agent.analyze@1', otherHeaders);
  assert.equal(otherDetail.paused, false);
  assert.equal(otherDetail.lifecycle, 'ACTIVE');
  assert.deepEqual(otherDetail.pauseReasons, []);
  assert.deepEqual(await h.audit({}, otherHeaders), []);
  const otherImpact = await h.capabilityImpact('agent.analyze@1', otherHeaders);
  assert.equal(otherImpact.paused, false);

  // Cross-tenant and cross-app confirmation of a t1 preview is rejected without changes.
  const preview = await h.preview('resume', 'capability', 'agent.analyze@1', {
    actor: 'admin-a',
  });
  assert.equal(preview.statusCode, 200, preview.body);
  const previewId = preview.json().data.previewId;
  const crossTenant = await h.apply(previewId, 'cross-1', {
    actor: 'admin-a',
    tenant: 't2',
    app: 'a1',
  });
  assert.equal(crossTenant.statusCode, 404);
  const crossApp = await h.apply(previewId, 'cross-2', {
    actor: 'admin-a',
    tenant: 't1',
    app: 'a2',
  });
  assert.equal(crossApp.statusCode, 404);
  assert.equal((await h.capabilityDetail('agent.analyze@1')).paused, true);

  // A t2 pause only affects t2.
  const t2Change = await h.change('pause', 'capability', 'crawler.fetch@1', {
    actor: 'admin-c',
    tenant: 't2',
    app: 'a1',
    reason: 't2 fetch pause',
  });
  assert.equal(t2Change.applied.statusCode, 200, t2Change.applied.body);
  assert.equal((await h.capabilityDetail('crawler.fetch@1')).paused, false);
  assert.equal(
    (await h.capabilityDetail('crawler.fetch@1', otherHeaders)).paused,
    true,
  );
});

test('A18 排空多服务进程列出全部影响项、停止新领取并在最后租约结束后退出', async (t) => {
  const h = fixture(t, { workflowTimeoutMs: 90_000 });
  const refs = ['crawler.fetch@1', 'agent.analyze@1', 'business.persist@1'];
  const session = await h.registerSession({
    instanceId: 'replica-a',
    bootId: 'boot-a',
    maxConcurrency: 1,
    refs,
  });
  h.startProcess('ORDER-DRAIN-1', 2);
  const lease = (
    await h.poll(session.sessionId, {
      requestId: 'drain-fetch-1',
      freeSlots: 1,
      refs: ['crawler.fetch@1'],
    }, session.headers)
  ).json().data.task;
  assert.ok(lease);
  h.startProcess('ORDER-DRAIN-2', 2);

  const preview = await h.preview('drain', 'instance', 'replica-a', {
    actor: 'admin-a',
    reason: 'rolling restart',
  });
  assert.equal(preview.statusCode, 200, preview.body);
  const impact = preview.json().data.impact;
  assert.deepEqual(
    [...impact.affected.services].sort(),
    ['agent-service', 'business-service', 'crawler-service'],
  );
  assert.deepEqual(
    [...impact.affected.capabilities].sort(),
    ['agent.analyze@1', 'business.persist@1', 'crawler.fetch@1'],
  );
  assert.equal(impact.affected.activeLeases, 1);
  assert.equal(impact.affected.queuedTasks >= 1, true);
  assert.equal(impact.current.draining, false);
  assert.equal(impact.after.draining, true);
  const previewId = preview.json().data.previewId;
  const applied = await h.apply(previewId, 'drain-request-1', {
    actor: 'admin-a',
    reason: 'rolling restart',
  });
  assert.equal(applied.statusCode, 200, applied.body);
  assert.equal(applied.json().data.effective.draining, true);

  // Existing lease still occupies the slot; close is refused until it is released.
  const closeBusy = await h.closeSession(session.sessionId, 1, session.headers);
  assert.equal(closeBusy.statusCode, 409);
  assert.equal(closeBusy.json().code, 'ACTIVE_LEASES_REMAIN');

  // The original lease can still report; new dispatch stays stopped even with free capacity.
  const reported = await reportSuccess(
    h,
    { ...lease, sessionId: session.sessionId },
    'crawler.fetch@1',
    { contentRef: 'object://demo-content/b6/drain.html' },
    undefined,
    session.headers,
  );
  assert.equal(reported.statusCode, 200, reported.body);
  const blocked = await h.poll(session.sessionId, {
    requestId: 'drain-poll-after-report',
    freeSlots: 1,
    refs: ['crawler.fetch@1'],
  }, session.headers);
  assert.equal(blocked.statusCode, 200, blocked.body);
  assert.equal(blocked.json().data.task, null);
  const listed = await h.instances();
  const instance = listed.items.find((item) => item.instanceId === 'replica-a');
  assert.ok(instance);
  assert.equal(instance.activeLeases, 0);
  assert.equal(instance.remainingSlots, 1);
  assert.ok(
    instance.bindings.every((binding) => binding.blockedReasons.includes('DRAINING')),
  );

  const closed = await h.closeSession(session.sessionId, 1, session.headers);
  assert.equal(closed.statusCode, 200, closed.body);
  assert.equal(closed.json().data.state, 'CLOSED');

  // Undrain lets a new generation resume claims.
  const undrain = await h.change('undrain', 'instance', 'replica-a', {
    actor: 'admin-a',
    reason: 'restart finished',
  });
  assert.equal(undrain.applied.statusCode, 200, undrain.applied.body);
  assert.equal(undrain.applied.json().data.effective.draining, false);
  const resumed = await h.registerSession({
    instanceId: 'replica-a',
    bootId: 'boot-b',
    maxConcurrency: 1,
    refs,
  });
  assert.equal(resumed.generation, 2);
  const next = await h.poll(resumed.sessionId, {
    requestId: 'drain-poll-after-undrain',
    freeSlots: 1,
    refs: ['crawler.fetch@1'],
  }, resumed.headers);
  assert.equal(next.statusCode, 200, next.body);
  assert.ok(next.json().data.task, 'an undrained instance should resume claiming tasks');
});

test('A17 弃用阻止新启动、在途流程保留历史、退役被未来依赖阻塞并列出清单', async (t) => {
  const h = fixture(t, { workflowTimeoutMs: 90_000 });
  const refs = ['crawler.fetch@1', 'agent.analyze@1', 'business.persist@1', 'agent.analyze@2', 'business.persist@2'];
  const session = await h.registerSession({
    instanceId: 'replica-a',
    bootId: 'boot-a',
    maxConcurrency: 2,
    refs,
  });
  const oldProcess = h.startProcess('ORDER-DEPRECATE-OLD', 2);
  const fetchLease = (
    await h.poll(session.sessionId, {
      requestId: 'dep-fetch',
      freeSlots: 1,
      refs: ['crawler.fetch@1'],
    }, session.headers)
  ).json().data.task;
  assert.ok(fetchLease);
  assert.equal(
    (
      await reportSuccess(
        h,
        { ...fetchLease, sessionId: session.sessionId },
        'crawler.fetch@1',
        { contentRef: 'object://demo-content/b6/dep.html' },
        undefined,
        session.headers,
      )
    ).statusCode,
    200,
  );

  const deprecate = await h.preview('deprecate', 'capability', 'agent.analyze@1', {
    actor: 'admin-a',
    reason: 'new analyzer released',
  });
  assert.equal(deprecate.statusCode, 200, deprecate.body);
  const deprecateData = deprecate.json().data;
  assert.equal(deprecateData.impact.after.lifecycle, 'DEPRECATED');
  assert.equal(deprecateData.allowed, true);
  const deprecated = await h.apply(deprecateData.previewId, 'deprecate-1', {
    actor: 'admin-a',
    reason: 'new analyzer released',
  });
  assert.equal(deprecated.statusCode, 200, deprecated.body);
  assert.equal(deprecated.json().data.effective.lifecycle, 'DEPRECATED');

  // New workflow binding/start on the deprecated version is rejected.
  assert.throws(
    () => h.startProcess('ORDER-DEPRECATE-NEW', 2),
    (error: unknown) =>
      error instanceof Error && (error as { code?: string }).code === 'CAPABILITY_DEPRECATED',
  );
  // v3 only depends on current versions and can still start.
  const v3 = h.startProcess('ORDER-DEPRECATE-V3', 3);
  assert.equal(v3.workflowVersion, 3);

  const detail = await h.capabilityDetail('agent.analyze@1');
  assert.equal(detail.lifecycle, 'DEPRECATED');
  assert.equal(detail.bindable, false);
  assert.equal(detail.bindableReason, 'LIFECYCLE_DEPRECATED');

  // Retire is blocked by future step, active task and workflow reference.
  const retirePreview = await h.preview('retire', 'capability', 'agent.analyze@1', {
    actor: 'admin-a',
    reason: 'remove old analyzer',
  });
  assert.equal(retirePreview.statusCode, 200, retirePreview.body);
  const retireData = retirePreview.json().data;
  assert.equal(retireData.allowed, false);
  const codes = retireData.impact.blockers.map((blocker: { code: string }) => blocker.code);
  assert.ok(codes.includes('FUTURE_STEP'));
  assert.ok(codes.includes('ACTIVE_TASKS'));
  assert.ok(codes.includes('WORKFLOW_REFERENCE'));
  assert.ok(
    retireData.impact.blockers.some(
      (blocker: { code: string; details?: { processId?: string; stepId?: string } }) =>
        blocker.code === 'FUTURE_STEP' &&
        blocker.details?.processId === oldProcess.id &&
        blocker.details?.stepId === 'analyze',
    ),
  );
  const blockedRetire = await h.apply(retireData.previewId, 'retire-1', {
    actor: 'admin-a',
    reason: 'remove old analyzer',
  });
  assert.equal(blockedRetire.statusCode, 409);
  assert.equal(blockedRetire.json().code, 'POLICY_BLOCKED');

  // In-flight v2 can still finish on its pinned version; history stays queryable.
  const analyzeLease = (
    await h.poll(session.sessionId, {
      requestId: 'dep-analyze',
      freeSlots: 1,
      refs: ['agent.analyze@1'],
    }, session.headers)
  ).json().data.task;
  assert.ok(analyzeLease);
  assert.equal(
    (
      await reportSuccess(
        h,
        { ...analyzeLease, sessionId: session.sessionId },
        'agent.analyze@1',
        { analysisRef: 'object://demo-analysis/b6/dep.json', summary: 'old', score: 80 },
        { modelTokens: 80 },
        session.headers,
      )
    ).statusCode,
    200,
  );
  const saveLease = (
    await h.poll(session.sessionId, {
      requestId: 'dep-save',
      freeSlots: 1,
      refs: ['business.persist@1'],
    }, session.headers)
  ).json().data.task;
  assert.ok(saveLease);
  assert.equal(
    (
      await reportSuccess(
        h,
        { ...saveLease, sessionId: session.sessionId },
        'business.persist@1',
        { recordId: 'rec-dep-old', persistedAt: h.nowIso() },
        undefined,
        session.headers,
      )
    ).statusCode,
    200,
  );
  const history = await h.app.inject({
    method: 'GET',
    url: `/api/processes/${oldProcess.id}`,
    headers: adminHeaders(),
  });
  assert.equal(history.statusCode, 200, history.body);
  assert.equal(history.json().data.process.state, 'COMPLETED');
  assert.equal(history.json().data.process.workflowVersion, 2);
  assert.deepEqual(
    history.json().data.process.resolved.capabilities.map((pin: { ref: string }) => pin.ref),
    ['crawler.fetch@1', 'agent.analyze@1', 'business.persist@1'],
  );

});

test('A13 三实例升级演练：停掉旧分析、新版继续、排空退出、恢复旧版与退役阻塞', async (t) => {
  const h = fixture(t, { workflowTimeoutMs: 90_000 });
  const jia = await h.registerSession({
    instanceId: 'replica-jia',
    bootId: 'boot-jia',
    maxConcurrency: 1,
    refs: ['crawler.fetch@1', 'agent.analyze@1', 'business.persist@1'],
  });
  const yi = await h.registerSession({
    instanceId: 'replica-yi',
    bootId: 'boot-yi',
    maxConcurrency: 1,
    refs: ['agent.analyze@1', 'agent.analyze@2', 'business.persist@1', 'business.persist@2'],
    readiness: {
      'agent.analyze@1': { readiness: 'NOT_READY', reason: 'MODEL_UNAVAILABLE' },
    },
  });
  const bing = await h.registerSession({
    instanceId: 'replica-bing',
    bootId: 'boot-bing',
    maxConcurrency: 2,
    refs: ['crawler.fetch@1', 'agent.analyze@2', 'business.persist@2'],
  });

  // T0: 甲 runs old order P1 (fetch leased), 乙 is idle with old model failing, 丙 is normal.
  const p1 = h.startProcess('ORDER-UPGRADE-P1', 2);
  const p1Fetch = (
    await h.poll(jia.sessionId, {
      requestId: 'jia-p1-fetch',
      freeSlots: 1,
      refs: ['crawler.fetch@1'],
    }, jia.headers)
  ).json().data.task;
  assert.ok(p1Fetch);
  assert.equal(p1Fetch.processId, p1.id);

  // Old order P2 reaches the old analyzer and waits; new order P3 reaches the new analyzer.
  const p2 = h.startProcess('ORDER-UPGRADE-P2', 2);
  const p2Fetch = (
    await h.poll(bing.sessionId, {
      requestId: 'bing-p2-fetch',
      freeSlots: 2,
      refs: ['crawler.fetch@1'],
    }, bing.headers)
  ).json().data.task;
  assert.ok(p2Fetch);
  assert.equal(p2Fetch.processId, p2.id);
  assert.equal(
    (
      await reportSuccess(
        h,
        { ...p2Fetch, sessionId: bing.sessionId },
        'crawler.fetch@1',
        { contentRef: 'object://demo-content/b6/p2.html' },
        undefined,
        bing.headers,
      )
    ).statusCode,
    200,
  );
  const p3 = h.startProcess('ORDER-UPGRADE-P3', 3);
  const p3Fetch = (
    await h.poll(bing.sessionId, {
      requestId: 'bing-p3-fetch',
      freeSlots: 2,
      refs: ['crawler.fetch@1'],
    }, bing.headers)
  ).json().data.task;
  assert.ok(p3Fetch);
  assert.equal(p3Fetch.processId, p3.id);
  assert.equal(
    (
      await reportSuccess(
        h,
        { ...p3Fetch, sessionId: bing.sessionId },
        'crawler.fetch@1',
        { contentRef: 'object://demo-content/b6/p3.html' },
        undefined,
        bing.headers,
      )
    ).statusCode,
    200,
  );

  // T1: 甲 enters drain; preview lists all three services on the process.
  const drainPreview = await h.preview('drain', 'instance', 'replica-jia', {
    actor: 'admin-a',
    reason: 'upgrade rollout',
  });
  assert.equal(drainPreview.statusCode, 200, drainPreview.body);
  const drainData = drainPreview.json().data;
  assert.deepEqual(
    [...drainData.impact.affected.services].sort(),
    ['agent-service', 'business-service', 'crawler-service'],
  );
  assert.equal(drainData.impact.affected.activeLeases, 1);
  const drainApplied = await h.apply(drainData.previewId, 'upgrade-drain-jia', {
    actor: 'admin-a',
    reason: 'upgrade rollout',
  });
  assert.equal(drainApplied.statusCode, 200, drainApplied.body);

  // T2: old analyzer unavailable (甲 drained, 乙 model failed, 丙 lacks @1) while new version runs.
  const oldWait = await h.poll(yi.sessionId, {
    requestId: 'yi-old-analyze',
    freeSlots: 1,
    refs: ['agent.analyze@1'],
  }, yi.headers);
  assert.equal(oldWait.statusCode, 200, oldWait.body);
  assert.equal(oldWait.json().data.task, null);
  const oldImpact = await h.capabilityImpact('agent.analyze@1');
  assert.equal(oldImpact.eligibility.dispatchable, false);
  assert.ok(
    oldImpact.eligibility.excluded.some(
      (item: { reason: string }) => item.reason === 'MODEL_UNAVAILABLE',
    ),
  );
  assert.ok(
    oldImpact.futureSteps.some(
      (step: { processId: string; stepId: string }) =>
        step.processId === p2.id && step.stepId === 'analyze',
    ),
  );
  assert.ok(
    (await h.instances()).items.find((item) => item.instanceId === 'replica-bing')?.state === 'ONLINE',
  );

  // New flow P3 completes on the new analyzer version while old analyze stays blocked.
  const p3Analyze = (
    await h.poll(yi.sessionId, {
      requestId: 'yi-new-analyze',
      freeSlots: 1,
      refs: ['agent.analyze@2'],
    }, yi.headers)
  ).json().data.task;
  assert.ok(p3Analyze);
  assert.equal(p3Analyze.processId, p3.id);
  assert.equal(p3Analyze.capabilityVersion, 2);
  assert.equal(
    (
      await reportSuccess(
        h,
        { ...p3Analyze, sessionId: yi.sessionId },
        'agent.analyze@2',
        { analysisRef: 'object://demo-analysis/b6/p3.json', summary: 'new', score: 93 },
        { modelTokens: 80 },
        yi.headers,
      )
    ).statusCode,
    200,
  );
  const p3Save = (
    await h.poll(yi.sessionId, {
      requestId: 'yi-new-save',
      freeSlots: 1,
      refs: ['business.persist@2'],
    }, yi.headers)
  ).json().data.task;
  assert.ok(p3Save);
  assert.equal(
    (
      await reportSuccess(
        h,
        { ...p3Save, sessionId: yi.sessionId },
        'business.persist@2',
        { recordId: 'rec-upgrade-p3', persistedAt: h.nowIso() },
        undefined,
        yi.headers,
      )
    ).statusCode,
    200,
  );
  assert.equal(h.runtime.getProcessRecord(p3.id, { tenantId: 't1', appId: 'a1', userId: 'op' }).state, 'COMPLETED');

  // T3: 甲 reports its original lease and exits; 乙 restores the old model and drains backlog.
  h.advance(1000);
  assert.equal(
    (
      await reportSuccess(
        h,
        { ...p1Fetch, sessionId: jia.sessionId },
        'crawler.fetch@1',
        { contentRef: 'object://demo-content/b6/p1.html' },
        undefined,
        jia.headers,
      )
    ).statusCode,
    200,
  );
  const jiaClosed = await h.closeSession(jia.sessionId, 1, jia.headers);
  assert.equal(jiaClosed.statusCode, 200, jiaClosed.body);
  const restoreBeat = await h.heartbeat(
    yi.sessionId,
    {
      generation: 1,
      seq: 2,
      freeSlots: 1,
      bindings: h.readyBindings(['agent.analyze@1', 'agent.analyze@2', 'business.persist@1', 'business.persist@2']),
    },
    yi.headers,
  );
  assert.equal(restoreBeat.statusCode, 200, restoreBeat.body);
  for (const process of [p2, p1]) {
    const analyze = (
      await h.poll(yi.sessionId, {
        requestId: `yi-old-analyze-${process.id}`,
        freeSlots: 1,
        refs: ['agent.analyze@1'],
      }, yi.headers)
    ).json().data.task;
    assert.ok(analyze, `expected analyze task for ${process.businessKey}`);
    assert.equal(analyze.processId, process.id);
    assert.equal(
      (
        await reportSuccess(
          h,
          { ...analyze, sessionId: yi.sessionId },
          'agent.analyze@1',
          { analysisRef: `object://demo-analysis/b6/${process.id}.json`, summary: 'old restored', score: 86 },
          { modelTokens: 80 },
          yi.headers,
        )
      ).statusCode,
      200,
    );
    const save = (
      await h.poll(yi.sessionId, {
        requestId: `yi-old-save-${process.id}`,
        freeSlots: 1,
        refs: ['business.persist@1'],
      }, yi.headers)
    ).json().data.task;
    assert.ok(save);
    assert.equal(
      (
        await reportSuccess(
          h,
          { ...save, sessionId: yi.sessionId },
          'business.persist@1',
          { recordId: `rec-upgrade-${process.businessKey}`, persistedAt: h.nowIso() },
          undefined,
          yi.headers,
        )
      ).statusCode,
      200,
    );
    assert.equal(
      h.runtime.getProcessRecord(process.id, { tenantId: 't1', appId: 'a1', userId: 'op' }).state,
      'COMPLETED',
    );
  }

  // T4: retiring old analyze is still blocked by the old workflow binding; historical records remain.
  const finalImpact = await h.capabilityImpact('agent.analyze@1');
  assert.equal(finalImpact.futureSteps.length, 0);
  assert.equal(finalImpact.activeLeases, 0);
  assert.ok(
    finalImpact.retireBlockers.some((blocker: { code: string }) => blocker.code === 'WORKFLOW_REFERENCE'),
  );
  assert.equal(finalImpact.pendingConfirmation.includes('EXTERNAL_CONSUMERS'), true);
  const retirePreview = await h.preview('retire', 'capability', 'agent.analyze@1', {
    actor: 'admin-a',
    reason: 'cleanup old analyzer',
  });
  assert.equal(retirePreview.json().data.allowed, false);
  const retireApply = await h.apply(retirePreview.json().data.previewId, 'upgrade-retire', {
    actor: 'admin-a',
    reason: 'cleanup old analyzer',
  });
  assert.equal(retireApply.statusCode, 409);
  assert.equal(retireApply.json().code, 'POLICY_BLOCKED');
  assert.ok(retireApply.json().details.blockers.some((blocker: { code: string }) => blocker.code === 'WORKFLOW_REFERENCE'));

  const history = await h.app.inject({
    method: 'GET',
    url: `/api/processes/${p2.id}`,
    headers: adminHeaders(),
  });
  assert.equal(history.statusCode, 200, history.body);
  assert.equal(history.json().data.process.state, 'COMPLETED');
  assert.equal(history.json().data.process.workflowVersion, 2);
  const audits = await h.audit({ targetId: 'replica-jia' });
  assert.ok(audits.some((event) => event.type === 'policy.changed'));
});

test('A15 平台重启后租约、暂停、排空、预留保留，过期任务只恢复一次且旧会话不自动上线', async (t) => {
  const h = fixture(t, {
    file: true,
    workflowTimeoutMs: 5000,
    queueWaitMs: 300_000,
  });
  const refs = ['crawler.fetch@1', 'agent.analyze@1', 'business.persist@1'];
  const session = await h.registerSession({
    instanceId: 'replica-a',
    bootId: 'boot-a',
    maxConcurrency: 1,
    refs,
  });

  // A queued analyze task holds a reservation before the restart.
  const reserveProcess = h.startProcess('ORDER-RESTART-RESERVE', 2);
  const seedPoll = await h.poll(
    session.sessionId,
    { requestId: 'b6-restart-seed-fetch', freeSlots: 1, refs: ['crawler.fetch@1'] },
    session.headers,
  );
  assert.equal(seedPoll.statusCode, 200, seedPoll.body);
  const seedFetch = seedPoll.json().data.task;
  assert.ok(seedFetch);
  const seedReport = await h.report(
    seedFetch.id,
    {
      sessionId: session.sessionId,
      leaseToken: seedFetch.leaseToken,
      attempt: seedFetch.attempt,
      status: 'SUCCEEDED',
      output: { contentRef: 'object://demo-content/b6/reserve.html' },
      execution: h.capabilities.getByRef('crawler.fetch@1').runtime,
    },
    session.headers,
  );
  assert.equal(seedReport.statusCode, 200, seedReport.body);
  const reservedTask = h.runtime
    .getProcess(reserveProcess.id, { tenantId: 't1', appId: 'a1', userId: 'op' })
    .tasks.find((task) => task.stepId === 'analyze');
  assert.ok(reservedTask);
  assert.equal(reservedTask.state, 'QUEUED');
  assert.equal(h.runtime.getResourceUsage({ tenantId: 't1', appId: 'a1', userId: 'op' })[0].reserved, 120);

  // A leased task that will be overdue after restart.
  const leaseProcess = h.startProcess('ORDER-RESTART-LEASE', 2);
  const leased = (
    await h.poll(session.sessionId, {
      requestId: 'restart-lease',
      freeSlots: 1,
      refs: ['crawler.fetch@1'],
    }, session.headers)
  ).json().data.task;
  assert.ok(leased);
  assert.equal(leased.processId, leaseProcess.id);

  // Persist pause on analyze@1 and drain on replica-a.
  await h.change('pause', 'capability', 'agent.analyze@1', {
    actor: 'admin-a',
    reason: 'restart maintenance',
  });
  const drain = await h.change('drain', 'instance', 'replica-a', {
    actor: 'admin-a',
    reason: 'restart maintenance',
  });
  assert.equal(drain.applied.statusCode, 200, drain.applied.body);
  const revisionBefore = h.policies.getRevision({ tenantId: 't1', appId: 'a1', userId: 'op' });
  assert.equal(revisionBefore, 2);
  const snapshot = {
    leasedTaskId: leased.id,
    leaseToken: leased.leaseToken,
    deadlineAt: leased.deadlineAt,
    sessionId: session.sessionId,
    generation: 1,
    reservedTaskId: reservedTask.id,
    reservedTokens: (
      h.db.prepare('SELECT reserved_tokens FROM tasks WHERE id = ?').get(reservedTask.id) as {
        reserved_tokens: number;
      }
    ).reserved_tokens,
    sessionStatus: (
      h.db
        .prepare('SELECT status, generation, last_seq FROM worker_sessions WHERE session_id = ?')
        .get(session.sessionId) as { status: string; generation: number; last_seq: number }
    ),
  };

  // Time passes while the platform is down: the lease expires and the session is no longer online.
  h.advance(20_000);
  await h.restart();

  // Old session persisted, is stale (not auto-online), and cannot poll.
  assert.equal(
    (h.db.prepare('SELECT COUNT(*) AS count FROM worker_sessions').get() as { count: number }).count,
    1,
  );
  const afterSession = h.db
    .prepare('SELECT status, generation, last_seq FROM worker_sessions WHERE session_id = ?')
    .get(session.sessionId) as { status: string; generation: number; last_seq: number };
  assert.deepEqual({ ...afterSession }, { ...snapshot.sessionStatus });
  assert.equal(afterSession.status, 'ACTIVE');
  assert.equal(afterSession.generation, 1);
  const instances = await h.instances();
  assert.equal(instances.items.length, 1);
  assert.equal(instances.items[0].state, 'STALE');
  assert.equal(instances.items[0].sessionId, session.sessionId);
  const stalePoll = await h.poll(session.sessionId, {
    requestId: 'after-restart-poll',
    freeSlots: 1,
    refs: ['crawler.fetch@1'],
  }, session.headers);
  assert.equal(stalePoll.statusCode, 409);
  assert.equal(stalePoll.json().code, 'HEARTBEAT_STALE');

  // Policy revision, pause, drain and reservation survived the restart.
  assert.equal(h.policies.getRevision({ tenantId: 't1', appId: 'a1', userId: 'op' }), 2);
  const detail = await h.capabilityDetail('agent.analyze@1');
  assert.equal(detail.paused, true);
  const undrainPreview = await h.preview('undrain', 'instance', 'replica-a', {
    actor: 'admin-a',
  });
  assert.equal(undrainPreview.statusCode, 200, undrainPreview.body);
  assert.equal(undrainPreview.json().data.impact.current.draining, true);
  assert.equal(undrainPreview.json().data.impact.after.draining, false);
  assert.equal(h.runtime.getResourceUsage({ tenantId: 't1', appId: 'a1', userId: 'op' })[0].reserved, 120);
  assert.equal(
    (h.db.prepare('SELECT reserved_tokens FROM tasks WHERE id = ?').get(reservedTask.id) as {
      reserved_tokens: number;
    }).reserved_tokens,
    120,
  );
  const leaseRow = h.db
    .prepare('SELECT state, deadline_at, session_id, worker_id FROM tasks WHERE id = ?')
    .get(leased.id) as { state: string; deadline_at: string; session_id: string; worker_id: string };
  assert.equal(leaseRow.state, 'LEASED');
  assert.equal(leaseRow.deadline_at, snapshot.deadlineAt);
  assert.equal(leaseRow.session_id, snapshot.sessionId);
  assert.equal(leaseRow.worker_id, 'replica-a');

  // First sweep after restart expires the overdue lease exactly once and creates one retry.
  h.runtime.sweepTimeouts();
  h.runtime.sweepTimeouts();
  const fetchTasks = h.db
    .prepare(
      `SELECT id, attempt, state, error_json FROM tasks
       WHERE process_id = ? AND step_id = 'fetch' ORDER BY attempt`,
    )
    .all(leaseProcess.id) as Array<{
    id: string;
    attempt: number;
    state: string;
    error_json: string | null;
  }>;
  assert.equal(fetchTasks.length, 2);
  assert.equal(fetchTasks[0].state, 'TIMED_OUT');
  assert.equal(JSON.parse(fetchTasks[0].error_json ?? '{}').code, 'TASK_TIMEOUT');
  assert.equal(fetchTasks[1].attempt, 2);
  assert.equal(fetchTasks[1].state, 'QUEUED');
  assert.equal(
    (h.db.prepare('SELECT COUNT(*) AS count FROM tasks WHERE process_id = ?').get(leaseProcess.id) as { count: number }).count,
    2,
  );
  // The queued reservation was not touched by the sweep.
  assert.equal(
    (h.db.prepare('SELECT state, reserved_tokens FROM tasks WHERE id = ?').get(reservedTask.id) as {
      state: string;
      reserved_tokens: number;
    }).reserved_tokens,
    120,
  );
});

test('A15 追加式迁移兼容旧库：升级原库保留记录与新增结构', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-v12-b6-migrate-'));
  try {
    const dbPath = path.join(dir, 'old.sqlite');
    const db = openDatabaseConnection(dbPath);
    db.exec(`
      CREATE TABLE processes (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, app_id TEXT NOT NULL,
        workflow_id TEXT NOT NULL, workflow_version INTEGER NOT NULL,
        definition_json TEXT NOT NULL, business_key TEXT NOT NULL, state TEXT NOT NULL,
        current_step TEXT, input_json TEXT NOT NULL, output_json TEXT, error_json TEXT,
        trace_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, process_id TEXT NOT NULL, tenant_id TEXT NOT NULL,
        app_id TEXT NOT NULL, step_id TEXT NOT NULL, task_type TEXT NOT NULL,
        attempt INTEGER NOT NULL, state TEXT NOT NULL, input_json TEXT NOT NULL,
        output_json TEXT, error_json TEXT, worker_id TEXT, available_at TEXT NOT NULL,
        deadline_at TEXT, timeout_ms INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, process_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL, app_id TEXT NOT NULL, type TEXT NOT NULL,
        payload_json TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE resource_usage (
        tenant_id TEXT NOT NULL, app_id TEXT NOT NULL, resource TEXT NOT NULL,
        used INTEGER NOT NULL DEFAULT 0, reserved INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (tenant_id, app_id, resource)
      );
      INSERT INTO processes VALUES ('p-old','t1','a1','wf',1,'{"id":"wf","version":1,"inputSchema":"x","steps":[]}','BIZ-OLD','COMPLETED',NULL,'{}','{"ok":true}',NULL,'trace-old','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');
      INSERT INTO tasks VALUES ('t-old','p-old','t1','a1','step','legacy',1,'SUCCEEDED','{}','{"v":1}',NULL,'old-worker','2026-01-01T00:00:00.000Z',NULL,1000,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');
      INSERT INTO resource_usage VALUES ('t1','a1','modelTokens',42,0);
    `);
    ensureOrchestrationSchema(db);
    ensureOrchestrationSchema(db);
    const processRow = db.prepare('SELECT id, business_key FROM processes WHERE id = ?').get('p-old') as {
      id: string;
      business_key: string;
    };
    assert.deepEqual({ ...processRow }, { id: 'p-old', business_key: 'BIZ-OLD' });
    const taskRow = db.prepare('SELECT id, output_json FROM tasks WHERE id = ?').get('t-old') as {
      id: string;
      output_json: string;
    };
    assert.deepEqual({ ...taskRow }, { id: 't-old', output_json: '{"v":1}' });
    const taskColumns = (db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map(
      (row) => row.name,
    );
    for (const column of [
      'capability_key',
      'capability_version',
      'session_id',
      'queue_deadline_at',
      'storage_scope',
      'cancel_requested_at',
      'report_digest',
      'last_diagnosis_json',
    ]) {
      assert.ok(taskColumns.includes(column), `missing migrated column ${column}`);
    }
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
    ).map((row) => row.name);
    for (const table of [
      'worker_sessions',
      'session_capabilities',
      'management_events',
      'request_receipts',
      'reconciliation_items',
      'runtime_policies',
      'policy_scopes',
      'change_previews',
      'capability_lifecycle',
    ]) {
      assert.ok(tables.includes(table), `missing migrated table ${table}`);
    }
    assert.equal(
      (db.prepare('SELECT used FROM resource_usage WHERE tenant_id = ? AND app_id = ?').get('t1', 'a1') as { used: number }).used,
      42,
    );
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
