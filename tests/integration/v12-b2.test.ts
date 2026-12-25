import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { ContractRegistry } from '../../foundation/runtime/contracts/schema-registry.ts';
import { openDatabaseConnection } from '../../foundation/runtime/server/database.ts';
import { installHttpErrorHandler } from '../../foundation/runtime/server/http.ts';
import {
  CapabilityRegistry,
  buildServiceNodes,
  createHeartbeatStore,
  ensureGovernanceSchema,
  registerGovernanceRoutes,
  type CatalogWorkflowDefinitionLike,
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
} from '../../modules/orchestration/backend/public.ts';
import { createSessionHandle } from './v2-session-helper.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const ordersDir = path.join(root, 'examples/order-analysis/modules/orders/contracts');
const T0 = '2026-12-24T00:00:00.000Z';
const headers = {
  'content-type': 'application/json',
  'x-tenant-id': 'b2-tenant',
  'x-app-id': 'b2-app',
  'x-user-id': 'b2-user',
};
const context = { tenantId: 'b2-tenant', appId: 'b2-app', userId: 'b2-user' };

const scrapeOutput = {
  orderId: 'LEGACY-1',
  sourceUrl: 'https://example.com/orders/legacy-1',
  contentRef: 'object://demo-content/legacy/content.html',
  contentHash: 'a'.repeat(64),
  bytes: 123,
};
const analyzeOutput = {
  orderId: 'LEGACY-1',
  contentRef: 'object://demo-content/legacy/content.html',
  analysisRef: 'object://demo-analysis/legacy/analysis.json',
  summary: 'legacy analysis',
  score: 88,
};
const persistOutput = {
  orderId: 'LEGACY-1',
  analysisRef: 'object://demo-analysis/legacy/analysis.json',
  recordId: 'rec-legacy-1',
  persistedAt: T0,
};

function fixture(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-v12-b2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const capabilitiesDir = path.join(dir, 'capabilities');
  const workflowsDir = path.join(dir, 'workflows');
  const schemasDir = path.join(dir, 'schemas');
  fs.mkdirSync(capabilitiesDir, { recursive: true });
  fs.mkdirSync(workflowsDir, { recursive: true });
  fs.mkdirSync(schemasDir, { recursive: true });
  for (const file of fs.readdirSync(path.join(ordersDir, 'capabilities'))) {
    if (!file.endsWith('.json')) continue;
    fs.copyFileSync(
      path.join(ordersDir, 'capabilities', file),
      path.join(capabilitiesDir, file),
    );
  }
  for (const file of fs.readdirSync(path.join(ordersDir, 'schemas'))) {
    if (!file.endsWith('.schema.json')) continue;
    fs.copyFileSync(path.join(ordersDir, 'schemas', file), path.join(schemasDir, file));
  }
  for (const file of fs.readdirSync(path.join(ordersDir, 'workflows'))) {
    if (!file.endsWith('.json')) continue;
    fs.copyFileSync(path.join(ordersDir, 'workflows', file), path.join(workflowsDir, file));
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
  const analyzeV1 = JSON.parse(
    fs.readFileSync(path.join(capabilitiesDir, 'agent.analyze.v1.json'), 'utf8'),
  ) as Record<string, unknown>;
  fs.writeFileSync(
    path.join(capabilitiesDir, 'agent.analyze.v2.json'),
    JSON.stringify(
      {
        ...analyzeV1,
        version: 2,
        title: '分析内容并评分（第二版）',
        runtime: { implementationVersion: 'analyzer-2.0.0', configVersion: 'score-rules-v2' },
      },
      null,
      2,
    ),
  );
  const workflowV2 = JSON.parse(
    fs.readFileSync(path.join(ordersDir, 'workflows/scrape-analyze-persist.v2.json'), 'utf8'),
  ) as { steps: Array<{ id: string; use?: string; input: Record<string, string> }> };
  fs.writeFileSync(
    path.join(workflowsDir, 'scrape-analyze-persist.v3.json'),
    JSON.stringify(
      {
        id: 'scrape-analyze-persist',
        version: 3,
        title: '抓取第 2 版 → 分析第 2 版 → 落库',
        inputSchema: 'workflow-input@1',
        steps: workflowV2.steps.map((step) =>
          step.id === 'fetch'
            ? { ...step, use: 'crawler.fetch@2' }
            : step.id === 'analyze'
              ? { ...step, use: 'agent.analyze@2' }
              : step,
        ),
      },
      null,
      2,
    ),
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
  const db = openDatabaseConnection(':memory:');
  ensureOrchestrationSchema(db);
  ensureGovernanceSchema(db);
  const heartbeatStore = createHeartbeatStore(db);
  const taskStats = createTaskStatsProvider(db);
  let clock = new Date(T0);
  const runtime = new WorkflowRuntime({
    db,
    registry,
    contracts,
    capabilities,
    heartbeatStore,
    now: () => clock,
    defaultModelTokenBudget: 100_000,
  });
  const principal = {
    principalId: 'b2-worker',
    token: 'b2-token',
    scopes: [{ tenantId: context.tenantId, appId: context.appId }],
    storageScope: 'shared-store',
  };
  const releases = [
    buildLocalReleaseManifest(capabilities.list(), {
      releaseId: 'b2-release',
      build: 'b2-test',
    }),
  ];
  const sessions = new WorkerSessionService({
    db,
    contracts,
    capabilities,
    now: () => clock,
    identity: { mode: 'local', principals: [principal] },
    releases,
  });
  const app = Fastify({ logger: false });
  installHttpErrorHandler(app);
  registerGovernanceRoutes(app, {
    capabilities,
    taskStats,
    heartbeatStore,
    workflows: registry,
    now: () => clock,
    onlineRefs: (scope) => sessions.onlineRefs(scope),
  });
  registerOrchestrationRoutes(app, {
    runtime,
    registry,
    contracts,
    capabilities,
    db,
    sessions,
    serviceNodes: (scope) => {
      const view = buildServiceNodes({
        capabilities,
        taskStats,
        heartbeatStore,
        context: scope,
        now: clock,
        extraOnlineRefs: sessions.onlineRefs(scope),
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

  async function pollRaw(payload: Record<string, unknown>, workerHeaders = headers) {
    return app.inject({
      method: 'POST',
      url: '/api/tasks/poll',
      headers: workerHeaders,
      payload,
    });
  }

  async function poll(workerId: string, taskTypes: unknown) {
    const response = await pollRaw({ workerId, taskTypes } as Record<string, unknown>);
    assert.equal(response.statusCode, 200, response.body);
    return response.json().data.task as {
      id: string;
      processId: string;
      stepId: string;
      taskType: string;
      capabilityKey: string | null;
      capabilityVersion: number | null;
      attempt: number;
    } | null;
  }

  function sessionHandle(workerId: string, refs: string[]) {
    return createSessionHandle({
      sessions,
      runtime,
      capabilities,
      context,
      principal,
      releaseId: 'b2-release',
      refs,
      instanceId: workerId,
      bootId: `${workerId}-boot`,
    });
  }

  return {
    app,
    runtime,
    db,
    sessions,
    heartbeatStore,
    registry,
    pollRaw,
    poll,
    sessionHandle,
    nowIso: () => clock.toISOString(),
    advance(ms: number) {
      clock = new Date(clock.getTime() + ms);
    },
    start(businessKey: string, version: 1 | 2 | 3) {
      return runtime.startProcess({
        workflowId: 'scrape-analyze-persist',
        version,
        businessKey,
        context,
        input: {
          orderId: businessKey,
          sourceUrl: `https://example.com/orders/${businessKey}`,
        },
      }).process;
    },
  };
}

function taskRows(db: ReturnType<typeof openDatabaseConnection>) {
  return db
    .prepare('SELECT id, state, capability_key, capability_version, attempt FROM tasks ORDER BY created_at, id')
    .all() as Array<{
    id: string;
    state: string;
    capability_key: string | null;
    capability_version: number | null;
    attempt: number;
  }>;
}

async function submitLegacyFlow(
  h: ReturnType<typeof fixture>,
  orderId = 'LEGACY-1',
) {
  const process = h.start(orderId, 1);
  const poll = async () => {
    const response = await h.pollRaw({ workerId: 'legacy-worker', taskTypes: ['scrape', 'analyze', 'persist'] });
    assert.equal(response.statusCode, 200);
    return response.json().data.task as {
      id: string;
      stepId: string;
      taskType: string;
      capabilityKey: string | null;
      attempt: number;
    } | null;
  };
  const scrape = await poll();
  assert.ok(scrape);
  assert.equal(scrape.taskType, 'scrape');
  assert.equal(scrape.capabilityKey, null);
  h.runtime.reportTask(
    scrape.id,
    { attempt: scrape.attempt, status: 'SUCCEEDED', output: scrapeOutput },
    context,
  );
  const analyze = await poll();
  assert.ok(analyze);
  assert.equal(analyze.taskType, 'analyze');
  h.runtime.reportTask(
    analyze.id,
    { attempt: analyze.attempt, status: 'SUCCEEDED', output: analyzeOutput },
    context,
  );
  const persist = await poll();
  assert.ok(persist);
  assert.equal(persist.taskType, 'persist');
  h.runtime.reportTask(
    persist.id,
    { attempt: persist.attempt, status: 'SUCCEEDED', output: persistOutput },
    context,
  );
  return process;
}

test('A01 同名能力两版本并存时按精确 key@version 领取并跳过不匹配队首', async (t) => {
  const h = fixture(t);
  // The @2 task is queued first; the @1 task sits behind it.
  const v3 = h.start('ORDER-V3', 3);
  h.advance(1000);
  const v2 = h.start('ORDER-V2', 2);
  assert.deepEqual(
    taskRows(h.db).map((row) => `${row.capability_key}@${row.capability_version}`),
    ['crawler.fetch@2', 'crawler.fetch@1'],
  );

  const v1Worker = h.sessionHandle('v1-worker', ['crawler.fetch@1']);
  const onlyV1 = v1Worker.poll(['crawler.fetch@1']);
  assert.ok(onlyV1, 'v1 worker must skip the @2 queue head and claim the @1 task');
  assert.equal(onlyV1.processId, v2.id);
  assert.equal(onlyV1.capabilityVersion, 1);
  assert.equal(onlyV1.taskType, 'crawler.fetch');

  const again = v1Worker.poll(['crawler.fetch@1']);
  assert.equal(again, null);
  assert.equal(
    taskRows(h.db).find((row) => row.capability_version === 2)?.state,
    'QUEUED',
    'a v1-only worker must not claim the @2 task',
  );

  // The legacy route never claims capability-bound tasks, even with the bare alias.
  const bare = await h.poll('bare-worker', ['crawler.fetch']);
  assert.equal(bare, null);
  assert.equal(taskRows(h.db).find((row) => row.capability_version === 2)?.state, 'QUEUED');

  const v2Worker = h.sessionHandle('v2-worker', ['crawler.fetch@2']);
  const v2Task = v2Worker.poll(['crawler.fetch@2']);
  assert.ok(v2Task);
  assert.equal(v2Task.processId, v3.id);
  assert.equal(v2Task.capabilityVersion, 2);

  // Version-specific view: only the version declared by an online worker is online.
  const nodes = await h.app.inject({ method: 'GET', url: '/api/service-nodes', headers });
  assert.equal(nodes.statusCode, 200);
  const crawler = nodes
    .json()
    .data.items.find((item: { serviceId: string }) => item.serviceId === 'crawler-service');
  assert.deepEqual(
    crawler.capabilities.map((capability: { ref: string; online: boolean }) => [
      capability.ref,
      capability.online,
    ]),
    [
      ['crawler.fetch@1', true],
      ['crawler.fetch@2', true],
    ],
  );

  const workflows = await h.app.inject({ method: 'GET', url: '/api/workflows', headers });
  assert.equal(workflows.statusCode, 200);
  const v3Item = workflows
    .json()
    .data.items.find((item: { version: number }) => item.version === 3);
  const fetchStep = v3Item.steps.find((step: { id: string }) => step.id === 'fetch');
  assert.equal(fetchStep.capabilityRef, 'crawler.fetch@2');
  assert.equal(fetchStep.serviceStatus, 'ONLINE');
});

test('A03 非法任务声明整批拒绝且不改变心跳和任务', async (t) => {
  const h = fixture(t);
  const process = h.start('ORDER-VALIDATE', 2);
  const beforeRows = taskRows(h.db);
  const eventsBefore = (
    h.db.prepare('SELECT COUNT(*) AS count FROM events').get() as { count: number }
  ).count;

  const invalidPayloads: Array<Record<string, unknown>> = [
    { workerId: 'bad-worker' },
    { workerId: 'bad-worker', taskTypes: [] },
    { workerId: 'bad-worker', taskTypes: 'crawler.fetch@1' },
    { workerId: 'bad-worker', taskTypes: ['crawler.fetch@1', 42] },
    { workerId: 'bad-worker', taskTypes: ['crawler.fetch@1', ''] },
    { workerId: 'bad-worker', taskTypes: ['crawler.fetch@1', 'crawler.fetch@1'] },
    { workerId: 'bad-worker', taskTypes: ['crawler.fetch', 'crawler.fetch@1'] },
    { workerId: 'bad-worker', taskTypes: ['unknown.capability'] },
    { workerId: 'bad-worker', taskTypes: ['crawler.fetch@99'] },
    { workerId: 'bad-worker', taskTypes: ['crawler.fetch@x'] },
    { workerId: 'bad-worker', taskTypes: ['crawler.fetch@1', 'not-a-ref'] },
  ];
  for (const payload of invalidPayloads) {
    const response = await h.pollRaw(payload);
    assert.equal(response.statusCode, 400, `expected 400 for ${JSON.stringify(payload)}: ${response.body}`);
    assert.ok(response.json().code, 'error response must carry a code');
  }
  assert.deepEqual(taskRows(h.db), beforeRows, 'invalid polls must not change tasks');
  assert.equal(
    (h.db.prepare('SELECT COUNT(*) AS count FROM events').get() as { count: number }).count,
    eventsBefore,
  );
  assert.equal(
    (h.db.prepare('SELECT COUNT(*) AS count FROM worker_heartbeats').get() as { count: number }).count,
    0,
    'invalid polls must not create heartbeats',
  );

  // Direct runtime calls use the same validation.
  assert.throws(
    () => h.runtime.pollTask({ workerId: 'bad-worker', taskTypes: [], context }),
    (error: unknown) =>
      error instanceof Error && (error as { status?: number }).status === 400,
  );

  // A qualified worker can still claim the untouched task afterwards.
  const valid = h
    .sessionHandle('good-worker', ['crawler.fetch@1'])
    .poll(['crawler.fetch@1']);
  assert.ok(valid);
  assert.equal(valid.processId, process.id);
  assert.equal(valid.capabilityVersion, 1);
});

test('A03 旧裸 key 不领取能力任务且契约摘要不一致时跳过候选', async (t) => {
  const h = fixture(t);
  const v3Process = h.start('ORDER-V3-FIRST', 3);
  h.advance(1000);
  const v2Process = h.start('ORDER-V2-SECOND', 2);

  assert.equal(await h.poll('alias-worker', ['crawler.fetch']), null);
  assert.equal(await h.poll('alias-worker', ['crawler.fetch@1']), null);
  assert.ok(
    taskRows(h.db).every((row) => row.state === 'QUEUED'),
    'legacy poll must not claim capability tasks with bare or full refs',
  );

  const leased = h
    .sessionHandle('alias-worker', ['crawler.fetch@1'])
    .poll(['crawler.fetch@1']);
  assert.ok(leased);
  assert.equal(leased.processId, v2Process.id);
  assert.notEqual(leased.processId, v3Process.id);
  assert.equal(leased.capabilityVersion, 1);
  assert.equal(leased.stepId, 'fetch');

  // Tamper with the pinned contract digest of the remaining task's process.
  h.start('ORDER-V2-TAMPER', 2);
  h.advance(1000);
  const tampered = h.db
    .prepare(
      `SELECT t.id, t.process_id, t.state, p.resolved_json FROM tasks t
       JOIN processes p ON p.id = t.process_id
       WHERE p.business_key = 'ORDER-V2-TAMPER'`,
    )
    .get() as { id: string; process_id: string; state: string; resolved_json: string };
  const resolved = JSON.parse(tampered.resolved_json) as {
    capabilities: Array<{ stepId: string; contractDigest: string }>;
  };
  resolved.capabilities[0].contractDigest = '0'.repeat(64);
  h.db
    .prepare('UPDATE processes SET resolved_json = ? WHERE id = ?')
    .run(JSON.stringify(resolved), tampered.process_id);

  const secondWorker = h.sessionHandle('alias-worker-2', ['crawler.fetch@1']);
  assert.equal(secondWorker.poll(['crawler.fetch@1']), null);
  assert.equal(
    taskRows(h.db).find((row) => row.id === tampered.id)?.state,
    'QUEUED',
    'digest mismatch must not lease the task',
  );
});

test('A13 新旧流程并存：旧任务只走旧处理器，停用旧分析阻塞 v2 但 v3 继续，恢复后完成', async (t) => {
  const h = fixture(t);
  const legacy = h.start('LEGACY-1', 1);
  h.advance(1000);
  const v2 = h.start('CAP-OLD', 2);
  h.advance(1000);
  const v3 = h.start('CAP-NEW', 3);

  const legacyDone = await submitLegacyFlow(h, 'LEGACY-1');
  assert.equal(legacyDone.id, legacy.id);
  const legacyDetail = h.runtime.getProcess(legacy.id, context);
  assert.equal(legacyDetail.process.state, 'COMPLETED');
  assert.equal(legacyDetail.tasks.length, 3);
  assert.ok(legacyDetail.tasks.every((task) => task.capabilityKey === null));

  // Workers provide the new analyzer @2 and both fetchers, but not the old analyzer @1.
  const newRefs = [
    'crawler.fetch@2',
    'crawler.fetch@1',
    'agent.analyze@2',
    'business.persist@1',
  ];
  const newWorker = h.sessionHandle('new-worker', newRefs);
  h.advance(1000);
  const fetchOld = newWorker.poll(newRefs);
  assert.ok(fetchOld);
  assert.equal(fetchOld.processId, v2.id);
  assert.equal(fetchOld.capabilityKey, 'crawler.fetch');
  assert.equal(fetchOld.capabilityVersion, 1);
  newWorker.report(fetchOld, {
    status: 'SUCCEEDED',
    output: { contentRef: 'object://demo-content/cap-old/content.html' },
  });

  h.advance(1000);
  const fetchNew = newWorker.poll(newRefs);
  assert.ok(fetchNew);
  assert.equal(fetchNew.processId, v3.id);
  assert.equal(fetchNew.capabilityVersion, 2);
  newWorker.report(fetchNew, {
    status: 'SUCCEEDED',
    output: { contentRef: 'object://demo-content/cap-new/content.html' },
  });

  h.advance(1000);
  const analyzeNew = newWorker.poll(newRefs);
  assert.ok(analyzeNew);
  assert.equal(analyzeNew.processId, v3.id);
  assert.equal(analyzeNew.capabilityKey, 'agent.analyze');
  assert.equal(analyzeNew.capabilityVersion, 2);
  newWorker.report(analyzeNew, {
    status: 'SUCCEEDED',
    output: { analysisRef: 'object://demo-analysis/cap-new/analysis.json', summary: 'v2 analyzer', score: 91 },
    usage: { modelTokens: 70 },
  });

  h.advance(1000);
  const saveNew = newWorker.poll(newRefs);
  assert.ok(saveNew);
  assert.equal(saveNew.processId, v3.id);
  assert.equal(saveNew.capabilityKey, 'business.persist');
  newWorker.report(saveNew, {
    status: 'SUCCEEDED',
    output: { recordId: 'rec-cap-new', persistedAt: h.nowIso() },
  });
  assert.equal(h.runtime.getProcessRecord(v3.id, context).state, 'COMPLETED');

  // Only v2's old analyze@1 remains queued and no declared worker can claim it.
  assert.equal(newWorker.poll(newRefs), null);
  assert.equal(h.runtime.getProcessRecord(v2.id, context).state, 'RUNNING');
  assert.equal(h.runtime.getProcessRecord(v2.id, context).currentStep, 'analyze');
  const oldAnalyze = taskRows(h.db).find(
    (row) => row.state === 'QUEUED' && row.capability_key === 'agent.analyze' && row.capability_version === 1,
  );
  assert.ok(oldAnalyze, 'v2 old analyze@1 must remain queued');

  // Management view resolves per-step status by the exact required version.
  const workflows = await h.app.inject({ method: 'GET', url: '/api/workflows', headers });
  assert.equal(workflows.statusCode, 200);
  const items = workflows.json().data.items as Array<{
    version: number;
    steps: Array<{ id: string; capabilityRef: string | null; serviceStatus: string; serviceId: string }>;
  }>;
  const oldFlow = items.find((item) => item.version === 2)!;
  const newFlow = items.find((item) => item.version === 3)!;
  const oldAnalyzeStep = oldFlow.steps.find((step) => step.id === 'analyze')!;
  const newAnalyzeStep = newFlow.steps.find((step) => step.id === 'analyze')!;
  assert.equal(oldAnalyzeStep.capabilityRef, 'agent.analyze@1');
  assert.equal(oldAnalyzeStep.serviceId, 'agent-service');
  assert.equal(oldAnalyzeStep.serviceStatus, 'OFFLINE');
  assert.equal(newAnalyzeStep.capabilityRef, 'agent.analyze@2');
  assert.equal(newAnalyzeStep.serviceStatus, 'ONLINE');

  // Historical pinned contract for the running v2 instance is unchanged.
  const v2Detail = h.runtime.getProcess(v2.id, context);
  assert.equal(v2Detail.process.workflowVersion, 2);
  assert.deepEqual(
    v2Detail.process.resolved?.capabilities.map((pin) => pin.ref),
    ['crawler.fetch@1', 'agent.analyze@1', 'business.persist@1'],
  );
  assert.equal(v2Detail.process.resolved?.capabilities[1].contractDigest.length, 64);

  // Restoring the old analyzer lets v2 finish on its original version.
  const oldWorker = h.sessionHandle('old-worker', ['agent.analyze@1']);
  const restored = oldWorker.poll(['agent.analyze@1']);
  assert.ok(restored);
  assert.equal(restored.processId, v2.id);
  assert.equal(restored.capabilityKey, 'agent.analyze');
  assert.equal(restored.capabilityVersion, 1);
  oldWorker.report(restored, {
    status: 'SUCCEEDED',
    output: { analysisRef: 'object://demo-analysis/cap-old/analysis.json', summary: 'v1 analyzer', score: 84 },
    usage: { modelTokens: 70 },
  });
  h.advance(1000);
  const saveOld = newWorker.poll(newRefs);
  assert.ok(saveOld);
  assert.equal(saveOld.processId, v2.id);
  assert.equal(saveOld.capabilityKey, 'business.persist');
  newWorker.report(saveOld, {
    status: 'SUCCEEDED',
    output: { recordId: 'rec-cap-old', persistedAt: h.nowIso() },
  });
  assert.equal(h.runtime.getProcessRecord(v2.id, context).state, 'COMPLETED');
});
