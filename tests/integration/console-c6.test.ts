import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { buildRootApp } from '../../apps/server/src/app.js';
import { modules } from '../../.ains/generated/registry/server.js';
import type { TaskPage } from '../../foundation/console/contracts/snapshot.js';
import { buildAssociations, startConsole, type ConsoleOptions } from '../../apps/server/src/console.js';
import { openDatabaseConnection } from '../../foundation/runtime/server/database.js';

const token = randomBytes(32).toString('base64url');
const auth = { authorization: 'Bearer ' + token };

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  server.close();
  await once(server, 'close');
  return String(address.port);
}

async function setup(t: TestContext, options: { dbPath?: string; now?: () => Date } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-console-c6-'));
  const dbPath = options.dbPath ?? path.join(dir, 'test.sqlite');
  const root = await buildRootApp({
    modules,
    dbPath,
    serveStatic: false,
    now: options.now,
  });
  root.assets.rootDir = dir;
  const main = await root.app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await root.app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { root, dir, dbPath, main, env: {
    AINS_CONSOLE_ENABLED: 'true',
    AINS_CONSOLE_TOKEN: token,
    AINS_CONSOLE_PORT: new URL(main).port,
  } };
}

async function withConsole(
  t: TestContext,
  root: Awaited<ReturnType<typeof buildRootApp>>,
  env: Record<string, string>,
  scope = { tenantId: 't', appId: 'a' },
  options?: ConsoleOptions,
) {
  const handle = await startConsole(root, {
    ...env,
    AINS_CONSOLE_PORT: await freePort(),
    DEMO_TENANT_ID: scope.tenantId,
    DEMO_APP_ID: scope.appId,
  }, options);
  assert.ok(handle);
  t.after(() => handle.close());
  const read = async (resource: string, headers: Record<string, string> = auth) => {
    const response = await fetch(handle.address + 'api/v1/' + resource, { headers });
    const body = await response.json().catch(() => undefined);
    return { status: response.status, body };
  };
  return { handle, read };
}

function insertProcess(
  db: Awaited<ReturnType<typeof buildRootApp>>['db'],
  scope: { tenantId: string; appId: string },
  id: string,
  createdAt = '2026-01-01T00:00:00.000Z',
) {
  db.prepare(
    `INSERT INTO processes(id, tenant_id, app_id, workflow_id, workflow_version, definition_json,
       resolved_json, business_key, state, current_step, input_json, output_json, error_json,
       trace_id, created_at, updated_at)
     VALUES (?, ?, ?, 'w', 1, ?, NULL, ?, 'RUNNING', 's', '{}', NULL, NULL, ?, ?, ?)`,
  ).run(
    id,
    scope.tenantId,
    scope.appId,
    '{"id":"w","version":1,"inputSchema":"x","steps":[]}',
    'key-' + id,
    'trace-' + id,
    createdAt,
    createdAt,
  );
}

function insertTask(
  db: Awaited<ReturnType<typeof buildRootApp>>['db'],
  scope: { tenantId: string; appId: string },
  task: {
    id: string;
    processId: string;
    state?: string;
    capabilityKey?: string | null;
    capabilityVersion?: number | null;
    taskType?: string;
    workerId?: string | null;
    createdAt?: string;
    updatedAt?: string;
    availableAt?: string;
    deadlineAt?: string | null;
    input?: string;
  },
) {
  const at = task.createdAt ?? '2026-01-01T00:00:00.000Z';
  db.prepare(
    `INSERT INTO tasks(id, process_id, tenant_id, app_id, step_id, task_type, capability_key,
       capability_version, operation_id, attempt, state, input_json, output_json, error_json,
       execution_json, usage_json, reserved_tokens, worker_id, available_at, deadline_at,
       timeout_ms, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'step', ?, ?, ?, NULL, 1, ?, ?, NULL, NULL, NULL, NULL, 0, ?,
       ?, ?, 30000, ?, ?)`,
  ).run(
    task.id,
    task.processId,
    scope.tenantId,
    scope.appId,
    task.taskType ?? (task.capabilityKey ?? 'legacy-task'),
    task.capabilityKey ?? null,
    task.capabilityVersion ?? null,
    task.state ?? 'QUEUED',
    task.input ?? '{}',
    task.workerId ?? null,
    task.availableAt ?? at,
    task.deadlineAt ?? null,
    at,
    task.updatedAt ?? at,
  );
}

test('C6.1 task pagination is stable at one millisecond, scoped, bounded and immutable', async (t) => {
  const { root, env } = await setup(t);
  const scope = { tenantId: 't', appId: 'a' };
  insertProcess(root.db, scope, 'p-a');
  insertProcess(root.db, { tenantId: 'other', appId: 'a' }, 'p-other-tenant');
  insertProcess(root.db, { tenantId: 't', appId: 'other' }, 'p-other-app');
  const sameMs = '2026-01-01T00:00:00.000Z';
  // Insert in scrambled order; all share one timestamp so only stable ID ordering separates them.
  for (const i of [...Array(130).keys()].sort((a, b) => ((a * 37) % 131) - ((b * 37) % 131))) {
    const id = 't-' + String(i).padStart(3, '0');
    insertTask(root.db, scope, {
      id, processId: 'p-a', createdAt: sameMs, updatedAt: sameMs,
      state: i % 2 ? 'QUEUED' : 'SUCCEEDED',
      capabilityKey: i % 2 ? 'crawler.fetch' : 'agent.analyze',
      capabilityVersion: 1,
      workerId: i % 2 ? null : 'w-' + (i % 2),
      input: '{"secret":"private-input-' + i + '"}',
    });
  }
  insertTask(root.db, { tenantId: 'other', appId: 'a' }, {
    id: 'x-1', processId: 'p-other-tenant', capabilityKey: 'crawler.fetch', capabilityVersion: 1,
    input: '{"secret":"other-tenant"}',
  });
  insertTask(root.db, { tenantId: 't', appId: 'other' }, {
    id: 'x-2', processId: 'p-other-app', capabilityKey: 'crawler.fetch', capabilityVersion: 1,
    input: '{"secret":"other-app"}',
  });
  const { read } = await withConsole(t, root, env, scope);
  const changes = () => root.db.prepare('SELECT total_changes() AS n').get()?.n;
  const beforeFirstPage = changes();

  const first = await read('tasks?limit=50');
  assert.equal(changes(), beforeFirstPage, 'read pagination never writes');
  assert.equal(first.status, 200);
  assert.equal(first.body.items.length, 50);
  assert.ok(first.body.nextCursor);
  assert.equal(first.body.items[0].id, 't-129');
  assert.equal(first.body.items[49].id, 't-080');
  assert.ok((first.body.items as TaskPage['items']).every((task, index, all) =>
    index === 0 || (all[index - 1].createdAt > task.createdAt ||
      (all[index - 1].createdAt === task.createdAt && String(all[index - 1].id) > String(task.id)))));
  const body = JSON.stringify(first.body);
  assert.doesNotMatch(body, /private-input|other-tenant|other-app|input_json/);
  assert.ok(!first.body.items.some((task: { id: string }) => task.id.startsWith('x-')));

  // Insert a newer task and update an old task after the first page was read.
  insertTask(root.db, scope, {
    id: 't-new', processId: 'p-a', createdAt: '2026-01-01T00:00:00.001Z',
    updatedAt: '2026-01-01T00:00:00.001Z', capabilityKey: 'crawler.fetch', capabilityVersion: 1,
  });
  root.db.prepare("UPDATE tasks SET state = 'SUCCEEDED', updated_at = '2026-01-01T00:00:02.000Z' WHERE id = 't-000'").run();

  const seen = new Set(first.body.items.map((task: { id: string }) => task.id));
  let cursor: string | null = first.body.nextCursor;
  let updatedSeen: Record<string, unknown> | undefined;
  let pages = 1;
  while (cursor) {
    const page = await read('tasks?limit=50&cursor=' + encodeURIComponent(cursor));
    assert.equal(page.status, 200);
    pages++;
    for (const task of page.body.items as Array<Record<string, unknown>>) {
      assert.equal(seen.has(task.id as string), false, 'duplicate across pages: ' + task.id);
      seen.add(task.id as string);
      if (task.id === 't-000') updatedSeen = task;
    }
    cursor = page.body.nextCursor;
  }
  assert.equal(pages, 3);
  assert.equal(seen.size, 130, 'all 130 same-millisecond rows appear exactly once');
  assert.equal(seen.has('t-new'), false, 'new row inserted after first page is not mixed into later pages');
  assert.equal(updatedSeen?.state, 'SUCCEEDED', 'state updates are visible without moving the row');

  const beforeFresh = changes();
  const fresh = await read('tasks?limit=50');
  assert.equal(changes(), beforeFresh, 'read pagination never writes');
  assert.equal(fresh.body.items[0].id, 't-new');
  const allFresh: string[] = [];
  let freshCursor: string | null = fresh.body.nextCursor;
  allFresh.push(...fresh.body.items.map((task: { id: string }) => task.id));
  while (freshCursor) {
    const page = await read('tasks?limit=50&cursor=' + encodeURIComponent(freshCursor));
    allFresh.push(...page.body.items.map((task: { id: string }) => task.id));
    freshCursor = page.body.nextCursor;
  }
  assert.equal(changes(), beforeFresh, 'cursor pagination never writes');
  assert.equal(allFresh.length, 131);
  assert.equal(new Set(allFresh).size, 131);
  assert.equal(allFresh.includes('t-new'), true);

  assert.throws(() => root.db.prepare("UPDATE tasks SET created_at = 'x' WHERE id = 't-001'").run());
  assert.throws(() => root.db.prepare("UPDATE tasks SET id = 'x' WHERE id = 't-001'").run());
});

test('C6.1 task filters, cursor validation and scope rejection', async (t) => {
  const { root, env } = await setup(t);
  const scope = { tenantId: 't', appId: 'a' };
  insertProcess(root.db, scope, 'p-a');
  insertProcess(root.db, { tenantId: 't', appId: 'other' }, 'p-other');
  insertTask(root.db, scope, {
    id: 'f1', processId: 'p-a', state: 'QUEUED', capabilityKey: 'crawler.fetch',
    capabilityVersion: 1, workerId: 'w1', createdAt: '2026-01-01T00:00:04.000Z',
  });
  insertTask(root.db, scope, {
    id: 'f2', processId: 'p-a', state: 'LEASED', capabilityKey: 'crawler.fetch',
    capabilityVersion: 2, workerId: 'w1', createdAt: '2026-01-01T00:00:03.000Z',
  });
  insertTask(root.db, scope, {
    id: 'f3', processId: 'p-a', state: 'SUCCEEDED', capabilityKey: 'crawler.fetch',
    capabilityVersion: 1, workerId: 'w2', createdAt: '2026-01-01T00:00:02.000Z',
  });
  insertTask(root.db, scope, {
    id: 'f4', processId: 'p-a', state: 'QUEUED', taskType: 'crawler.fetch', workerId: 'w1',
    createdAt: '2026-01-01T00:00:01.000Z',
  });
  insertTask(root.db, { tenantId: 't', appId: 'other' }, {
    id: 'x1', processId: 'p-other', state: 'QUEUED', capabilityKey: 'crawler.fetch',
    capabilityVersion: 1, workerId: 'w1',
  });
  insertTask(root.db, { tenantId: 't', appId: 'other' }, {
    id: 'x2', processId: 'p-other', state: 'SUCCEEDED', capabilityKey: 'crawler.fetch',
    capabilityVersion: 1, workerId: 'w1', createdAt: '2026-01-01T00:00:00.000Z',
  });
  const { read } = await withConsole(t, root, env, scope);
  const ids = (response: { body: { items: Array<{ id: string }> } }) =>
    response.body.items.map((item) => item.id);

  assert.deepEqual(ids(await read('tasks?state=QUEUED')), ['f1', 'f4']);
  assert.deepEqual(ids(await read('tasks?capability=crawler.fetch@1')), ['f1', 'f3']);
  assert.deepEqual(ids(await read('tasks?capability=crawler.fetch@2')), ['f2']);
  assert.deepEqual(ids(await read('tasks?workerId=w1')), ['f1', 'f2', 'f4']);
  assert.deepEqual(ids(await read('tasks?state=QUEUED&capability=crawler.fetch@1&workerId=w1')), ['f1']);
  const legacy = await read('tasks?product=ignored');
  assert.deepEqual(legacy.body, { code: 'INVALID_QUERY' });
  assert.equal(legacy.status, 400);
  for (const invalid of [
    'tasks?limit=101', 'tasks?limit=0', 'tasks?limit=abc', 'tasks?state=BOGUS',
    'tasks?capability=crawler.fetch', 'tasks?capability=crawler.fetch@0', 'tasks?workerId=',
    'tasks?tenantId=other', 'tasks?already=locked',
  ]) {
    const response = await read(invalid);
    assert.equal(response.status, 400, invalid);
    assert.equal(response.body.code, 'INVALID_QUERY', invalid);
  }
  const capped = await read('tasks?limit=100');
  assert.equal(capped.status, 200);
  assert.equal(capped.body.limit, 100);

  const first = await read('tasks?limit=1&state=QUEUED');
  assert.ok(first.body.nextCursor);
  const raw = first.body.nextCursor as string;
  const tampered = raw.slice(0, -1) + (raw.endsWith('A') ? 'B' : 'A');
  for (const bad of [
    'tasks?cursor=not-a-cursor',
    'tasks?limit=1&cursor=' + encodeURIComponent(tampered),
    'tasks?limit=1&state=QUEUED&workerId=w1&cursor=' + encodeURIComponent(raw),
  ]) {
    const response = await read(bad);
    assert.equal(response.status, 400, bad);
    assert.equal(response.body.code, 'INVALID_CURSOR', bad);
  }
  // A cursor minted for a different tenant/app scope must be rejected even if signed by a server.
  const other = await withConsole(t, root, env, { tenantId: 't', appId: 'other' });
  const otherPage = await other.read('tasks?limit=1');
  assert.ok(otherPage.body.nextCursor);
  const crossed = await read('tasks?limit=1&cursor=' + encodeURIComponent(otherPage.body.nextCursor));
  assert.equal(crossed.status, 400);
  assert.equal(crossed.body.code, 'INVALID_CURSOR');
});

test('C6.2 associations link complete capability refs bidirectionally and keep legacy task names unbound', async (t) => {
  const { root, env } = await setup(t);
  const scope = { tenantId: 't', appId: 'a' };
  const legacyProcess = root.runtime.startProcess({
    workflowId: 'scrape-analyze-persist', version: 1, context: scope,
    businessKey: 'legacy-key', input: { orderId: 'legacy-order', sourceUrl: 'https://example.invalid/legacy' },
  }).process;
  const v2Process = root.runtime.startProcess({
    workflowId: 'scrape-analyze-persist', version: 2, context: scope,
    businessKey: 'v2-key', input: { orderId: 'v2-order', sourceUrl: 'https://example.invalid/v2' },
  }).process;
  assert.ok(legacyProcess.id && v2Process.id);
  const { read } = await withConsole(t, root, env, scope);
  const snapshotResponse = await read('snapshot');
  assert.equal(snapshotResponse.status, 200);
  const snapshot = snapshotResponse.body;

  const orders = snapshot.modules.find((m: { id: string }) => m.id === 'orders');
  assert.ok(orders);
  assert.deepEqual([...orders.capabilities].sort(), [
    'agent.analyze@1', 'business.persist@1', 'crawler.fetch@1',
  ]);
  assert.deepEqual([...orders.workflows].sort(), [
    'scrape-analyze-persist@1', 'scrape-analyze-persist@2',
  ]);
  assert.ok(orders.services.includes('crawler-service'));
  assert.ok(orders.services.includes('agent-service'));
  assert.ok(orders.services.includes('business-service'));

  const crawler = snapshot.services.find((s: { serviceId: string }) => s.serviceId === 'crawler-service');
  assert.ok(crawler);
  assert.deepEqual(crawler.capabilities, ['crawler.fetch@1']);
  assert.ok(crawler.modules.includes('orders'));
  assert.deepEqual([...crawler.workflows].sort(), [
    'scrape-analyze-persist@1', 'scrape-analyze-persist@2',
  ]);

  const fetchCapability = snapshot.capabilities.find((c: { ref: string }) => c.ref === 'crawler.fetch@1');
  assert.ok(fetchCapability);
  assert.ok(fetchCapability.modules.includes('orders'));
  assert.deepEqual(fetchCapability.consumers, ['scrape-analyze-persist@2']);
  const legacyWorkflow = snapshot.workflows.find((w: { ref: string }) => w.ref === 'scrape-analyze-persist@1');
  const v2Workflow = snapshot.workflows.find((w: { ref: string }) => w.ref === 'scrape-analyze-persist@2');
  assert.ok(legacyWorkflow && v2Workflow);
  assert.ok(legacyWorkflow.modules.includes('orders'));
  assert.deepEqual(legacyWorkflow.steps.map((s: { capabilityRef: string | null }) => s.capabilityRef), [null, null, null]);
  assert.deepEqual(v2Workflow.capabilities.sort(), [
    'agent.analyze@1', 'business.persist@1', 'crawler.fetch@1',
  ]);
  assert.ok(v2Workflow.services.includes('crawler-service'));

  const legacyTasks = await read('tasks?state=QUEUED');
  const legacyTask = legacyTasks.body.items.find((task: { taskType: string }) => task.taskType === 'scrape');
  assert.ok(legacyTask);
  assert.equal(legacyTask.capabilityRef, null);
  assert.equal(legacyTask.capabilityKey, null);
  assert.equal(legacyTask.capabilityVersion, null);
  const boundTasks = await read('tasks?capability=crawler.fetch@1');
  assert.equal(boundTasks.body.items.length, 1);
  assert.equal(boundTasks.body.items[0].processId, v2Process.id);
  assert.equal(boundTasks.body.items[0].capabilityRef, 'crawler.fetch@1');
  assert.ok(!boundTasks.body.items.some((task: { processId: string }) => task.processId === legacyProcess.id));

  const synthetic = buildAssociations({
    modules: [
      { id: 'orders', resources: [
        { kind: 'capability', key: 'crawler.fetch@1' },
        { kind: 'capability', key: 'crawler.fetch@2' },
        { kind: 'workflow', key: 'old-flow@1' },
        { kind: 'workflow', key: 'new-flow@1' },
        { kind: 'workflow', key: 'legacy-flow@1' },
      ] },
    ],
    capabilities: [
      { ref: 'crawler.fetch@1', owner: 'crawler-service', consumers: ['old-flow@1'] },
      { ref: 'crawler.fetch@2', owner: 'crawler-service', consumers: ['new-flow@1'] },
    ],
    workflows: [
      { ref: 'old-flow@1', steps: [{ serviceId: 'crawler-service', capabilityRef: 'crawler.fetch@1' }] },
      { ref: 'new-flow@1', steps: [{ serviceId: 'crawler-service', capabilityRef: 'crawler.fetch@2' }] },
      { ref: 'legacy-flow@1', steps: [{ serviceId: 'crawler-service', capabilityRef: null }] },
    ],
  });
  assert.deepEqual(synthetic.capabilities['crawler.fetch@1'].workflows, ['old-flow@1']);
  assert.deepEqual(synthetic.capabilities['crawler.fetch@2'].workflows, ['new-flow@1']);
  assert.deepEqual(synthetic.capabilities['crawler.fetch@1'].modules, ['orders']);
  assert.deepEqual(synthetic.workflows['old-flow@1'].capabilities, ['crawler.fetch@1']);
  assert.deepEqual(synthetic.workflows['legacy-flow@1'].capabilities, []);
  assert.deepEqual(synthetic.workflows['legacy-flow@1'].services, ['crawler-service']);
  assert.deepEqual(synthetic.modules.orders.capabilities.sort(), ['crawler.fetch@1', 'crawler.fetch@2']);
  assert.deepEqual(synthetic.services['crawler-service'].workflows.sort(), ['legacy-flow@1', 'new-flow@1', 'old-flow@1']);
});

test('C6.3 history view uses the instance definition whitelist, next edges and falls back on corrupt history', async (t) => {
  const { root, env } = await setup(t);
  const scope = { tenantId: 't', appId: 'a' };
  const started = root.runtime.startProcess({
    workflowId: 'scrape-analyze-persist', version: 2, context: scope,
    businessKey: 'history-business-key', input: { orderId: 'private-order-history', sourceUrl: 'https://example.invalid/private' },
  });
  const processId = started.process.id;
  root.db.prepare("UPDATE tasks SET state = 'SUCCEEDED' WHERE process_id = ? AND step_id = 'fetch'").run(processId);
  root.db.prepare("UPDATE processes SET current_step = 'analyze' WHERE id = ?").run(processId);
  for (let i = 0; i < 3; i++) {
    root.db.prepare(
      "INSERT INTO events(process_id,tenant_id,app_id,type,payload_json,occurred_at,created_at) VALUES(?,'t','a','HISTORY_TEST','{\"secret\":\"event-payload-secret\"}','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')",
    ).run(processId);
  }
  const { read } = await withConsole(t, root, env, scope);
  const currentResponse = await read('processes/' + processId);
  assert.equal(currentResponse.status, 200);
  const history = currentResponse.body.history;
  assert.equal(history.available, true);
  assert.equal(history.reason, null);
  assert.deepEqual(history.steps.map((step: { id: string }) => step.id), ['fetch', 'analyze', 'save']);
  assert.deepEqual(history.steps.map((step: { capabilityRef: string | null }) => step.capabilityRef),
    ['crawler.fetch@1', 'agent.analyze@1', 'business.persist@1']);
  const fetchStep = history.steps.find((step: { id: string }) => step.id === 'fetch');
  const analyzeStep = history.steps.find((step: { id: string }) => step.id === 'analyze');
  const saveStep = history.steps.find((step: { id: string }) => step.id === 'save');
  assert.deepEqual([fetchStep.executed, fetchStep.current, fetchStep.attempted], [true, false, true]);
  assert.deepEqual([analyzeStep.executed, analyzeStep.current, analyzeStep.attempted], [false, true, false]);
  assert.deepEqual([saveStep.executed, saveStep.current, saveStep.attempted], [false, false, false]);
  assert.deepEqual(history.edges, [
    { from: 'analyze', to: 'save' }, { from: 'fetch', to: 'analyze' },
  ]);
  const bodyText = JSON.stringify(currentResponse.body);
  assert.doesNotMatch(bodyText, /private-order-history|history-business-key|event-payload-secret|\$input\.|\$fetch\.|inputSchema|outputSchema|definition_json|resolved_json/);
  assert.ok(currentResponse.body.events.items.length >= 3);

  // Replace the stored instance definition with a removed historical version whose step order is scrambled.
  const historicalDefinition = {
    id: 'removed-flow', version: 7, title: '旧流程', inputSchema: 'SECRET_SCHEMA_MARKER',
    steps: [
      { id: 'z', title: '步骤 Z', task: 'analyze', outputSchema: 'SECRET_OUTPUT_MARKER', next: 'm' },
      { id: 'a', title: '步骤 A', use: 'crawler.fetch@9', input: { sourceUrl: 'SECRET_BINDING_MARKER' }, next: 'z' },
      { id: 'm', title: '步骤 M', use: 'agent.analyze@1', input: {}, next: null },
    ],
  };
  root.db.prepare("UPDATE processes SET workflow_id = 'removed-flow', workflow_version = 7, definition_json = ?, resolved_json = NULL, current_step = 'z' WHERE id = ?")
    .run(JSON.stringify(historicalDefinition), processId);
  const removedResponse = await read('processes/' + processId);
  assert.equal(removedResponse.status, 200);
  assert.equal(removedResponse.body.process.workflowVersion, 7);
  const removed = removedResponse.body.history;
  assert.equal(removed.available, true);
  assert.deepEqual(removed.steps.map((step: { id: string }) => step.id), ['z', 'a', 'm']);
  assert.deepEqual(removed.steps.find((step: { id: string }) => step.id === 'a').capabilityRef, 'crawler.fetch@9');
  assert.equal(removed.steps.find((step: { id: string }) => step.id === 'z').capabilityRef, null);
  assert.equal(removed.steps.find((step: { id: string }) => step.id === 'z').taskType, 'analyze');
  assert.deepEqual(removed.edges, [
    { from: 'a', to: 'z' }, { from: 'z', to: 'm' },
  ]);
  assert.ok(!removed.edges.some((edge: { from: string; to: string }) => edge.from === 'a' && edge.to === 'm'));
  const removedText = JSON.stringify(removedResponse.body);
  assert.doesNotMatch(removedText, /SECRET_SCHEMA_MARKER|SECRET_OUTPUT_MARKER|SECRET_BINDING_MARKER|\$input|inputSchema|outputSchema|definition_json/);

  // Corrupt and missing historical definitions never fail the detail endpoint; events remain available.
  for (const [raw, reason] of [['{broken', 'DEFINITION_INVALID'], ['{"steps":"no"}', 'DEFINITION_INVALID'], ['', 'DEFINITION_MISSING']] as const) {
    root.db.prepare('UPDATE processes SET definition_json = ? WHERE id = ?').run(raw, processId);
    const fallback = await read('processes/' + processId);
    assert.equal(fallback.status, 200);
    assert.equal(fallback.body.history.available, false);
    assert.equal(fallback.body.history.reason, reason);
    assert.deepEqual(fallback.body.history.steps, []);
    assert.deepEqual(fallback.body.history.edges, []);
    assert.ok(fallback.body.events.items.length >= 3);
  }
  const otherScope = await withConsole(t, root, env, { tenantId: 'other', appId: 'a' });
  assert.equal((await otherScope.read('processes/' + processId)).status, 404);
});

test('C6.4 metrics follow fixed clock boundaries, zero samples, cancel, retry and late heartbeat', async (t) => {
  let current = new Date('2026-06-01T12:00:00.000Z');
  const now = () => new Date(current);
  const { root, env } = await setup(t, { now });
  const scope = { tenantId: 't', appId: 'a' };
  const other = { tenantId: 'other', appId: 'a' };
  const insertProcessRow = (
    s: typeof scope, id: string, workflowId: string, version: number, state: string, updatedAt: string,
  ) => {
    root.db.prepare(
      `INSERT INTO processes(id, tenant_id, app_id, workflow_id, workflow_version, definition_json,
         resolved_json, business_key, state, current_step, input_json, output_json, error_json,
         trace_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '{"id":"w","version":1,"inputSchema":"x","steps":[]}', NULL, ?, ?, NULL,
         '{}', NULL, NULL, ?, ?, ?)`,
    ).run(id, s.tenantId, s.appId, workflowId, version, 'key-' + id, state, 'trace-' + id, updatedAt, updatedAt);
  };
  insertProcessRow(scope, 'p-c1', 'wf-a', 1, 'COMPLETED', '2026-06-01T11:55:00.000Z');
  insertProcessRow(scope, 'p-c2', 'wf-a', 1, 'COMPLETED', '2026-06-01T12:00:00.000Z');
  insertProcessRow(scope, 'p-f0', 'wf-a', 1, 'FAILED', '2026-06-01T11:54:59.999Z');
  insertProcessRow(scope, 'p-f1', 'wf-a', 1, 'FAILED', '2026-06-01T12:00:00.001Z');
  insertProcessRow(scope, 'p-f2', 'wf-a', 1, 'FAILED', '2026-06-01T11:58:00.000Z');
  insertProcessRow(scope, 'p-x', 'wf-b', 1, 'CANCELLED', '2026-06-01T11:57:00.000Z');
  insertProcessRow(scope, 'p-c3', 'wf-b', 1, 'COMPLETED', '2026-06-01T11:57:30.000Z');
  insertProcessRow(other, 'p-other', 'wf-a', 1, 'FAILED', '2026-06-01T11:57:00.000Z');

  const insertTaskRow = (
    s: typeof scope, id: string, task: {
      state: string; key?: string | null; version?: number | null; taskType?: string;
      updatedAt: string; availableAt?: string; deadlineAt?: string | null; attempt?: number;
    },
  ) => {
    root.db.prepare(
      `INSERT INTO tasks(id, process_id, tenant_id, app_id, step_id, task_type, capability_key,
         capability_version, operation_id, attempt, state, input_json, output_json, error_json,
         execution_json, usage_json, reserved_tokens, worker_id, available_at, deadline_at,
         timeout_ms, created_at, updated_at)
       VALUES (?, 'p-c1', ?, ?, 'step', ?, ?, ?, NULL, ?, ?, '{}', NULL, NULL, NULL, NULL, 0, NULL,
         ?, ?, 30000, ?, ?)`,
    ).run(
      id, s.tenantId, s.appId,
      task.taskType ?? task.key ?? 'legacy',
      task.key ?? null, task.version ?? null, task.attempt ?? 1, task.state,
      task.availableAt ?? '2026-05-01T00:00:00.000Z', task.deadlineAt ?? null,
      task.updatedAt, task.updatedAt,
    );
  };
  // Attempts: inclusive [from, to] boundaries; cancelled excluded; retries count as two attempts.
  insertTaskRow(scope, 'a1', { state: 'SUCCEEDED', key: 'crawler.fetch', version: 1, updatedAt: '2026-06-01T11:55:00.000Z' });
  insertTaskRow(scope, 'a2', { state: 'FAILED', key: 'crawler.fetch', version: 1, updatedAt: '2026-06-01T12:00:00.000Z' });
  insertTaskRow(scope, 'a3', { state: 'TIMED_OUT', key: 'crawler.fetch', version: 1, updatedAt: '2026-06-01T11:58:00.000Z' });
  insertTaskRow(scope, 'a4', { state: 'CANCELLED', key: 'crawler.fetch', version: 1, updatedAt: '2026-06-01T11:58:00.000Z' });
  insertTaskRow(scope, 'a5', { state: 'SUCCEEDED', key: 'crawler.fetch', version: 1, updatedAt: '2026-06-01T11:54:59.999Z' });
  insertTaskRow(scope, 'a6', { state: 'SUCCEEDED', key: 'crawler.fetch', version: 1, updatedAt: '2026-06-01T12:00:00.001Z' });
  insertTaskRow(scope, 'r1', { state: 'FAILED', key: 'agent.analyze', version: 1, updatedAt: '2026-06-01T11:59:00.000Z', attempt: 1 });
  insertTaskRow(scope, 'r2', { state: 'SUCCEEDED', key: 'agent.analyze', version: 1, updatedAt: '2026-06-01T11:59:30.000Z', attempt: 2 });
  insertTaskRow(scope, 'legacy-failed', { state: 'FAILED', taskType: 'scrape', updatedAt: '2026-06-01T11:59:00.000Z' });
  insertTaskRow(other, 'other-a', { state: 'SUCCEEDED', key: 'crawler.fetch', version: 1, updatedAt: '2026-06-01T11:59:00.000Z' });
  // Queue gauge as of now (12:00:00): available_at <= now is waiting, > now is backoff; deadline <= now is expired.
  insertTaskRow(scope, 'q1', { state: 'QUEUED', key: 'crawler.fetch', version: 1, updatedAt: '2026-06-01T11:59:00.000Z', availableAt: '2026-06-01T12:00:00.000Z' });
  insertTaskRow(scope, 'q2', { state: 'QUEUED', key: 'crawler.fetch', version: 1, updatedAt: '2026-06-01T11:59:00.000Z', availableAt: '2026-06-01T12:00:00.001Z' });
  insertTaskRow(scope, 'q3', { state: 'LEASED', key: 'agent.analyze', version: 1, updatedAt: '2026-06-01T11:59:00.000Z', availableAt: '2026-06-01T11:50:00.000Z', deadlineAt: '2026-06-01T12:00:00.001Z' });
  insertTaskRow(scope, 'q4', { state: 'LEASED', key: 'agent.analyze', version: 1, updatedAt: '2026-06-01T11:59:00.000Z', availableAt: '2026-06-01T11:50:00.000Z', deadlineAt: '2026-06-01T12:00:00.000Z' });
  insertTaskRow(scope, 'q5', { state: 'LEASED', key: 'agent.analyze', version: 1, updatedAt: '2026-06-01T11:59:00.000Z', availableAt: '2026-06-01T11:50:00.000Z', deadlineAt: null });
  insertTaskRow(scope, 'legacy-queued', { state: 'QUEUED', taskType: 'scrape', updatedAt: '2026-06-01T11:59:00.000Z', availableAt: '2026-06-01T11:59:00.000Z' });
  insertTaskRow(other, 'other-q', { state: 'QUEUED', key: 'crawler.fetch', version: 1, updatedAt: '2026-06-01T11:59:00.000Z', availableAt: '2026-06-01T11:59:00.000Z' });
  root.heartbeatStore.touch(scope, 'w-online', ['crawler.fetch'], '2026-06-01T11:59:45.000Z');
  root.heartbeatStore.touch(scope, 'w-late', ['agent.analyze'], '2026-06-01T11:59:44.999Z');
  root.heartbeatStore.touch(scope, 'w-new', ['agent.analyze'], '2026-06-01T12:00:00.000Z');
  root.heartbeatStore.touch(other, 'w-other', ['crawler.fetch'], '2026-06-01T11:59:59.000Z');

  const { read } = await withConsole(t, root, env, scope, { now });
  const changes = () => root.db.prepare('SELECT total_changes() AS n').get()?.n;
  const before = changes();
  const response = await read('metrics?window=5m');
  assert.equal(response.status, 200);
  assert.equal(changes(), before, 'metrics query never writes');
  assert.deepEqual(response.body.scope, scope);
  assert.deepEqual(response.body.window, {
    key: '5m', durationMs: 300000,
    from: '2026-06-01T11:55:00.000Z', to: '2026-06-01T12:00:00.000Z',
  });
  assert.equal(response.body.updatedAt, '2026-06-01T12:00:00.000Z');
  assert.equal(response.body.sampledAt, '2026-06-01T12:00:00.000Z');

  assert.deepEqual(
    { waiting: response.body.queue.waiting, backoff: response.body.queue.backoff,
      leased: response.body.queue.leased, expired: response.body.queue.expired },
    { waiting: 2, backoff: 1, leased: 2, expired: 1 });
  assert.equal(response.body.queue.queueDeadline.value, null);
  assert.equal(response.body.queue.queueDeadline.unknownReason, 'QUEUE_DEADLINE_NOT_RECORDED');
  assert.equal(response.body.attempts.succeeded, 2);
  assert.equal(response.body.attempts.failed, 3);
  assert.equal(response.body.attempts.timedOut, 1);
  assert.equal(response.body.attempts.cancelled, 1);
  assert.equal(response.body.attempts.numerator, 2);
  assert.equal(response.body.attempts.denominator, 6);
  assert.ok(Math.abs(response.body.attempts.rate - 2 / 6) < 1e-9);
  assert.equal(response.body.attempts.unknownReason, null);
  assert.equal(response.body.attempts.businessRejected.value, null);
  assert.equal(response.body.attempts.businessRejected.unknownReason, 'BUSINESS_REJECTION_NOT_RECORDED');
  assert.equal(response.body.workflow.numerator, 3);
  assert.equal(response.body.workflow.denominator, 4);
  assert.ok(Math.abs(response.body.workflow.rate - 0.75) < 1e-9);
  assert.equal(response.body.workflow.cancelled, 1);
  const wfA = response.body.byWorkflow.find((item: { ref: string }) => item.ref === 'wf-a@1');
  assert.equal(wfA.numerator, 2);
  assert.equal(wfA.denominator, 3);
  assert.ok(Math.abs(wfA.rate - 2 / 3) < 1e-9);
  const wfEmpty = response.body.byWorkflow.find((item: { ref: string }) => item.ref === 'scrape-analyze-persist@2');
  assert.equal(wfEmpty.numerator, 0);
  assert.equal(wfEmpty.denominator, 0);
  assert.equal(wfEmpty.rate, null);
  assert.equal(wfEmpty.unknownReason, 'NO_SAMPLES');

  const crawler = response.body.capabilities.find((item: { ref: string }) => item.ref === 'crawler.fetch@1');
  assert.deepEqual(
    [crawler.queue.waiting, crawler.queue.backoff, crawler.queue.leased, crawler.queue.expired],
    [1, 1, 0, 0]);
  assert.deepEqual(
    [crawler.attempts.numerator, crawler.attempts.denominator, crawler.attempts.cancelled],
    [1, 3, 1]);
  assert.ok(Math.abs(crawler.attempts.rate - 1 / 3) < 1e-9);
  const analyze = response.body.capabilities.find((item: { ref: string }) => item.ref === 'agent.analyze@1');
  assert.deepEqual(
    [analyze.queue.waiting, analyze.queue.backoff, analyze.queue.leased, analyze.queue.expired],
    [0, 0, 2, 1]);
  assert.deepEqual([analyze.attempts.numerator, analyze.attempts.denominator], [1, 2]);
  assert.ok(Math.abs(analyze.attempts.rate - 0.5) < 1e-9);
  const persist = response.body.capabilities.find((item: { ref: string }) => item.ref === 'business.persist@1');
  assert.equal(persist.attempts.denominator, 0);
  assert.equal(persist.attempts.rate, null);
  assert.equal(persist.attempts.unknownReason, 'NO_SAMPLES');
  assert.equal(persist.attempts.numerator, 0);

  const crawlerService = response.body.services.find((item: { serviceId: string }) => item.serviceId === 'crawler-service');
  assert.equal(crawlerService.status, 'ONLINE');
  assert.deepEqual(
    [crawlerService.queue.waiting, crawlerService.queue.backoff, crawlerService.queue.leased, crawlerService.queue.expired],
    [1, 1, 0, 0]);
  assert.deepEqual([crawlerService.attempts.numerator, crawlerService.attempts.denominator], [1, 3]);
  const agentService = response.body.services.find((item: { serviceId: string }) => item.serviceId === 'agent-service');
  assert.equal(agentService.status, 'ONLINE');
  assert.deepEqual([agentService.queue.leased, agentService.queue.expired], [2, 1]);
  const businessService = response.body.services.find((item: { serviceId: string }) => item.serviceId === 'business-service');
  assert.equal(businessService.status, 'OFFLINE');
  assert.equal(businessService.attempts.rate, null);
  assert.equal(businessService.attempts.unknownReason, 'NO_SAMPLES');

  assert.deepEqual(response.body.unbound.queue.waiting, 1);
  assert.equal(response.body.unbound.queue.backoff, 0);
  assert.equal(response.body.unbound.attempts.failed, 1);
  assert.equal(response.body.unbound.attempts.denominator, 1);
  assert.equal(response.body.unbound.attempts.rate, 0);

  assert.deepEqual(
    [response.body.workers.total, response.body.workers.online, response.body.workers.offline],
    [3, 2, 1]);
  assert.equal(response.body.latency.p95Ms, null);
  assert.equal(response.body.latency.unknownReason, 'ATTEMPT_START_TIME_NOT_RECORDED');
  assert.ok(response.body.unknown.some((item: { metric: string; unknownReason: string }) =>
    item.metric === 'queue.nextDeadline' && item.unknownReason === 'QUEUE_DEADLINE_NOT_RECORDED'));
  assert.ok(response.body.unknown.some((item: { metric: string; unknownReason: string }) =>
    item.unknownReason === 'BUSINESS_REJECTION_NOT_RECORDED'));
  assert.equal(typeof response.body.throughput.perMinute, 'number');
  for (const invalid of ['metrics?window=2m', 'metrics?window=', 'metrics?window=5m&tenantId=other', 'metrics?window=5m&window=15m']) {
    const bad = await read(invalid);
    assert.equal(bad.status, 400, invalid);
    assert.equal(bad.body.code, 'INVALID_QUERY', invalid);
  }
  const defaults = await read('metrics');
  assert.equal(defaults.status, 200);
  assert.equal(defaults.body.window.key, '15m');
  assert.equal(defaults.body.window.durationMs, 900000);
});

async function waitFor<T>(
  label: string,
  predicate: () => Promise<T | undefined | null | false>,
  timeoutMs = 2000,
): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('timeout waiting for ' + label);
}

test('C6.5 collector uses a read-only connection, caches, marks stale, handles concurrent tabs and closes cleanly', async (t) => {
  const { root, env, dbPath, main } = await setup(t);
  const scope = { tenantId: 't', appId: 'a' };
  insertProcess(root.db, scope, 'p-cache');
  insertTask(root.db, scope, {
    id: 'cache-task', processId: 'p-cache', state: 'QUEUED',
    capabilityKey: 'crawler.fetch', capabilityVersion: 1,
  });
  const ro = openDatabaseConnection(dbPath, { readOnly: true });
  assert.equal(ro.isOpen, true);
  assert.throws(() => ro.exec('CREATE TABLE readonly_probe (x INTEGER)'));
  ro.close();

  const options: ConsoleOptions = {
    sampleIntervalMs: 10_000, staleAfterMs: 25, minRefreshIntervalMs: 10_000,
    rateLimit: { capacity: 100, refillPerSecond: 100 },
  };
  const consoleA = await withConsole(t, root, env, scope, options);
  const stats = consoleA.handle.stats();
  assert.equal(stats.storage, 'readonly');
  assert.equal(stats.closed, false);
  assert.ok(stats.samples >= 1);
  assert.ok(stats.lastDurationMs >= 0);
  assert.ok(stats.lastBytes > 0);

  const first = await consoleA.read('snapshot');
  assert.equal(first.status, 200);
  assert.equal(first.body.sampling.ok, true);
  assert.equal(first.body.sampling.stale, false);
  assert.equal(first.body.sampling.error, null);
  assert.equal(first.body.sampling.sampleIntervalMs, 10_000);
  assert.equal(first.body.sampling.staleAfterMs, 25);
  assert.ok(first.body.sampling.bytes > 0);
  assert.equal(first.body.processes.items.some((item: { id: string }) => item.id === 'p-cache'), true);

  await new Promise(resolve => setTimeout(resolve, 45));
  const stale = await consoleA.read('snapshot');
  assert.equal(stale.status, 200);
  assert.equal(stale.body.sampling.stale, true);
  assert.ok(stale.body.sampling.ageMs >= 25);
  assert.equal(stale.body.sampling.sampledAt, first.body.sampling.sampledAt);
  const samplesBefore = consoleA.handle.stats().samples;

  const tabs = await Promise.all(Array.from({ length: 6 }, () => consoleA.read('snapshot')));
  for (const tab of tabs) {
    assert.equal(tab.status, 200);
    assert.equal(tab.body.sampling.sampledAt, first.body.sampling.sampledAt);
  }
  assert.equal(consoleA.handle.stats().samples, samplesBefore, 'concurrent tabs share one cached sample');

  // Insert through the business connection after the cached sample; cached response stays isolated from writes.
  const beforeWrites = root.db.prepare('SELECT total_changes() AS n').get()?.n;
  insertTask(root.db, scope, {
    id: 'later-task', processId: 'p-cache', state: 'SUCCEEDED',
    capabilityKey: 'crawler.fetch', capabilityVersion: 1,
  });
  assert.ok(Number(root.db.prepare('SELECT total_changes() AS n').get()?.n) > Number(beforeWrites));
  const cached = await consoleA.read('snapshot');
  assert.equal(cached.body.sampling.sampledAt, first.body.sampling.sampledAt);

  await consoleA.handle.close();
  assert.equal(consoleA.handle.stats().closed, true);
  const afterCloseSamples = consoleA.handle.stats().samples;
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(consoleA.handle.stats().samples, afterCloseSamples, 'closed collector leaves no timer behind');
  assert.equal((await fetch(main + '/api/health')).status, 200, 'business host unaffected by console shutdown');
  await assert.rejects(fetch(consoleA.handle.address + 'api/v1/snapshot'));
  insertTask(root.db, scope, {
    id: 'post-close-task', processId: 'p-cache', state: 'FAILED',
    capabilityKey: 'crawler.fetch', capabilityVersion: 1,
  });
});

test('C6.5 collector isolates busy failures, recovers, rate limits, backs off on slow samples and reports stats', async (t) => {
  const { root, env } = await setup(t);
  const scope = { tenantId: 't', appId: 'a' };
  insertProcess(root.db, scope, 'p-failure');
  insertTask(root.db, scope, {
    id: 'failure-task', processId: 'p-failure', state: 'QUEUED',
    capabilityKey: 'crawler.fetch', capabilityVersion: 1,
  });
  const originalList = root.registry.list.bind(root.registry);
  const busy = Object.assign(new Error('database is locked at /private/secret/path'), {
    code: 'ERR_SQLITE_ERROR', errcode: 5,
  });
  root.registry.list = () => { throw busy; };

  const failureConsole = await withConsole(t, root, env, scope, {
    sampleIntervalMs: 15, maxSampleIntervalMs: 60, staleAfterMs: 100, minRefreshIntervalMs: 15,
    rateLimit: { capacity: 100, refillPerSecond: 100 },
  });
  const failed = await waitFor('sanitized 503 after sample failure', async () => {
    const response = await failureConsole.read('snapshot');
    return response.status === 503 ? response : undefined;
  }, 1000);
  assert.deepEqual(failed.body, { code: 'UNAVAILABLE' });
  assert.ok(!JSON.stringify(failed.body).includes('secret'));
  const failedStats = failureConsole.handle.stats();
  assert.ok(failedStats.failures >= 1);
  assert.ok(failedStats.consecutiveFailures >= 1);
  assert.equal(failedStats.lastError, 'DATABASE_BUSY');

  root.registry.list = originalList;
  const recovered = await waitFor('fresh snapshot after provider recovers', async () => {
    const response = await failureConsole.read('snapshot');
    return response.status === 200 && response.body.sampling.ok ? response : undefined;
  }, 1500);
  assert.equal(recovered.body.sampling.error, null);
  assert.equal(failureConsole.handle.stats().consecutiveFailures, 0);
  await failureConsole.handle.close();

  // Rate limit with a low-capacity bucket.
  const limitedConsole = await withConsole(t, root, env, scope, {
    sampleIntervalMs: 10_000, minRefreshIntervalMs: 10_000,
    rateLimit: { capacity: 2, refillPerSecond: 0 },
  });
  assert.equal((await limitedConsole.read('snapshot')).status, 200);
  assert.equal((await limitedConsole.read('snapshot')).status, 200);
  const limited = await limitedConsole.read('snapshot');
  assert.equal(limited.status, 429);
  assert.deepEqual(limited.body, { code: 'RATE_LIMITED' });
  assert.ok(limitedConsole.handle.stats().rateLimited >= 1);
  await limitedConsole.handle.close();

  // Zero time budget forces every sample to be marked slow and backs off sampling.
  const slowConsole = await withConsole(t, root, env, scope, {
    sampleIntervalMs: 20, maxSampleIntervalMs: 200, sampleBudgetMs: 0,
    staleAfterMs: 10_000, minRefreshIntervalMs: 100_000,
    rateLimit: { capacity: 100, refillPerSecond: 100 },
  });
  const slowInitial = slowConsole.handle.stats();
  assert.ok(slowInitial.slowSamples >= 1);
  assert.ok(slowInitial.currentIntervalMs > 20);
  const slowSnapshot = await slowConsole.read('snapshot');
  assert.equal(slowSnapshot.status, 200);
  assert.equal(slowSnapshot.body.sampling.slow, true);
  assert.ok(slowSnapshot.body.sampling.durationMs >= 0);
  await new Promise(resolve => setTimeout(resolve, 110));
  const slowLater = slowConsole.handle.stats();
  assert.ok(slowLater.samples >= 2);
  assert.ok(slowLater.samples < 12, 'adaptive backoff prevents sample pile-up');
  assert.ok(slowLater.currentIntervalMs > slowInitial.currentIntervalMs || slowLater.currentIntervalMs === 200);
  await slowConsole.handle.close();
  assert.equal(slowConsole.handle.stats().closed, true);
});
