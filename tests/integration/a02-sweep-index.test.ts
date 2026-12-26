import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildRootApp } from '../../apps/server/src/app.js';
import { modules } from '../../.ains/generated/registry/server.js';
import { executionContractDigest } from '../../foundation/runtime/contracts/digest.js';
import { createAuthTokenService } from '../../foundation/runtime/server/auth.js';
import { ConsoleCommandService } from '../../modules/orchestration/backend/public.js';
import type { ConsolePrincipal } from '../../foundation/console/contracts/commands.js';
import type { LocalWorkerIdentityConfig } from '../../modules/orchestration/backend/public.js';

const T0 = '2026-12-24T00:00:00.000Z';

const scopeA = { tenantId: 'a02-tenant-a', appId: 'a02-app' };
const scopeB = { tenantId: 'a02-tenant-b', appId: 'a02-app' };
const contextA = { ...scopeA, userId: 'a02-user-a' };
const contextB = { ...scopeB, userId: 'a02-user-b' };

const REF_FETCH = 'crawler.fetch@1';

function identity(): LocalWorkerIdentityConfig {
  return {
    mode: 'local',
    principals: [
      {
        principalId: 'a02-worker',
        token: 'a02-token',
        scopes: [scopeA, scopeB],
        storageScope: 'local',
      },
    ],
  };
}

const auth = createAuthTokenService({ secret: 'a02-test-secret' });

function workerHeaders(scope: { tenantId: string; appId: string }): Record<string, string> {
  return {
    'content-type': 'application/json',
    ...auth.authHeaders({
      sub: 'a02-worker',
      principalId: 'a02-worker',
      tenantId: scope.tenantId,
      appId: scope.appId,
      roles: ['worker'],
      storageScope: 'local',
    }),
  };
}

function bindingFor(
  root: Awaited<ReturnType<typeof buildRootApp>>,
  ref: string,
): { ref: string; digestFormat: string; contractDigest: string } {
  return {
    ref,
    digestFormat: 'execution-v2',
    contractDigest: executionContractDigest(root.capabilities.getByRef(ref)),
  };
}

async function openRoot(
  t: TestContext,
  options: {
    now?: () => Date;
    sweepIntervalMs?: number | false;
    queueWaitMs?: number;
  } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-a02-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = await buildRootApp({
    modules,
    dbPath: ':memory:',
    serveStatic: false,
    authSecret: 'a02-test-secret',
    workerIdentity: identity(),
    now: options.now ?? (() => new Date(T0)),
    ...(options.sweepIntervalMs !== undefined
      ? { sweepIntervalMs: options.sweepIntervalMs }
      : { sweepIntervalMs: false }),
    ...(options.queueWaitMs !== undefined ? { queueWaitMs: options.queueWaitMs } : {}),
  });
  let closed = false;
  t.after(async () => {
    if (closed) return;
    closed = true;
    const closable = root as unknown as { close?: () => Promise<void> };
    if (typeof closable.close === 'function') {
      await closable.close().catch(() => {});
    } else {
      await root.app.close().catch(() => {});
    }
  });
  return { root, dir };
}

function startV2(
  root: Awaited<ReturnType<typeof buildRootApp>>,
  scope: { tenantId: string; appId: string },
  businessKey: string,
) {
  return root.runtime.startProcess({
    workflowId: 'scrape-analyze-persist',
    version: 2,
    businessKey,
    context: { ...scope, userId: 'a02-seed' },
    input: { orderId: businessKey, sourceUrl: `https://example.com/a02/${businessKey}` },
  }).process;
}

async function registerReady(
  root: Awaited<ReturnType<typeof buildRootApp>>,
  scope: { tenantId: string; appId: string },
  refs: string[],
  instanceId = 'replica-a02',
): Promise<string> {
  const headers = workerHeaders(scope);
  const registered = await root.app.inject({
    method: 'POST',
    url: '/api/v2/worker-sessions',
    headers,
    payload: {
      instanceId,
      bootId: `boot-${instanceId}`,
      releaseId: 'local-build',
      maxConcurrency: 1,
      bindings: refs.map((ref) => bindingFor(root, ref)),
    },
  });
  assert.equal(registered.statusCode, 200, registered.body);
  const session = registered.json().data as { sessionId: string; generation: number };
  const beat = await root.app.inject({
    method: 'PUT',
    url: `/api/v2/worker-sessions/${session.sessionId}/heartbeat`,
    headers,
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

async function pollV2(
  root: Awaited<ReturnType<typeof buildRootApp>>,
  scope: { tenantId: string; appId: string },
  sessionId: string,
  requestId: string,
  refs: string[] = [REF_FETCH],
) {
  return root.app.inject({
    method: 'POST',
    url: `/api/v2/worker-sessions/${sessionId}/poll`,
    headers: workerHeaders(scope),
    payload: { requestId, freeSlots: 1, refs },
  });
}

function taskRowsForProcess(
  root: Awaited<ReturnType<typeof buildRootApp>>,
  processId: string,
) {
  return root.db
    .prepare('SELECT * FROM tasks WHERE process_id = ? ORDER BY attempt ASC, created_at ASC')
    .all(processId) as Array<Record<string, any>>;
}

function eventCountForProcess(
  root: Awaited<ReturnType<typeof buildRootApp>>,
  processId: string,
): number {
  return Number(
    (
      root.db
        .prepare('SELECT COUNT(*) AS count FROM events WHERE process_id = ?')
        .get(processId) as { count: number }
    ).count,
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const V2_POLL_CANDIDATE_SQL = `SELECT t.id, t.process_id, t.tenant_id, t.app_id, t.step_id, t.task_type,
       t.capability_key, t.capability_version, t.operation_id, t.attempt,
       t.state, t.input_json, t.timeout_ms, t.available_at, t.deadline_at,
       t.storage_scope, t.created_at, p.resolved_json AS resolved_json,
       p.trace_id AS trace_id, p.workflow_id AS workflow_id,
       p.workflow_version AS workflow_version
FROM tasks t
JOIN processes p ON p.id = t.process_id
WHERE t.tenant_id = ? AND t.app_id = ? AND t.state = 'QUEUED'
  AND t.available_at <= ?
  AND (t.queue_deadline_at IS NULL OR t.queue_deadline_at > ?)
  AND t.capability_key IS NOT NULL AND t.capability_version IS NOT NULL
ORDER BY t.available_at ASC, t.created_at ASC, t.id ASC`;

function queryPlan(root: Awaited<ReturnType<typeof buildRootApp>>, sql: string, params: unknown[]) {
  return (
    root.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as never[])) as Array<{
      detail: string;
    }>
  )
    .map((row) => row.detail)
    .join('\n');
}

test('A02 跨租户隔离：租户 A 的 list/get/poll 不清扫租户 B 的过期 LEASED/QUEUED 任务', async (t) => {
  const { root } = await openRoot(t);
  const procA = startV2(root, scopeA, 'A02-A-ISOLATION');
  const procBLease = startV2(root, scopeB, 'A02-B-LEASE');
  const procBQueue = startV2(root, scopeB, 'A02-B-QUEUE');

  const bLeaseTask = taskRowsForProcess(root, procBLease.id)[0]!;
  const bQueueTask = taskRowsForProcess(root, procBQueue.id)[0]!;
  const past = new Date(Date.parse(T0) - 1_000).toISOString();
  root.db
    .prepare(
      `UPDATE tasks
       SET state = 'LEASED', worker_id = 'old-worker', session_id = NULL, deadline_at = ?
       WHERE id = ?`,
    )
    .run(past, bLeaseTask.id);
  root.db
    .prepare('UPDATE tasks SET queue_deadline_at = ? WHERE id = ?')
    .run(past, bQueueTask.id);

  const eventsBLeaseBefore = eventCountForProcess(root, procBLease.id);
  const eventsBQueueBefore = eventCountForProcess(root, procBQueue.id);

  // Tenant A read/write entrypoints must only sweep tenant A.
  root.runtime.listProcesses(contextA);
  root.runtime.getProcess(procA.id, contextA);
  const sessionA = await registerReady(root, scopeA, [REF_FETCH], 'replica-a');
  const polledA = await pollV2(root, scopeA, sessionA, 'a02-isolation-poll-a');
  assert.equal(polledA.statusCode, 200, polledA.body);
  assert.equal(polledA.json().data.task?.stepId, 'fetch');

  const bLeaseAfterA = root.db
    .prepare('SELECT state, worker_id, deadline_at, error_json FROM tasks WHERE id = ?')
    .get(bLeaseTask.id) as {
    state: string;
    worker_id: string | null;
    deadline_at: string | null;
    error_json: string | null;
  };
  assert.equal(bLeaseAfterA.state, 'LEASED');
  assert.equal(bLeaseAfterA.worker_id, 'old-worker');
  assert.equal(bLeaseAfterA.deadline_at, past);
  assert.equal(bLeaseAfterA.error_json, null);
  const bQueueAfterA = root.db
    .prepare('SELECT state, queue_deadline_at, error_json FROM tasks WHERE id = ?')
    .get(bQueueTask.id) as {
    state: string;
    queue_deadline_at: string | null;
    error_json: string | null;
  };
  assert.equal(bQueueAfterA.state, 'QUEUED');
  assert.equal(bQueueAfterA.queue_deadline_at, past);
  assert.equal(bQueueAfterA.error_json, null);
  assert.equal(
    taskRowsForProcess(root, procBLease.id).length,
    1,
    'tenant A must not enqueue retry tasks for tenant B',
  );
  assert.equal(
    eventCountForProcess(root, procBLease.id),
    eventsBLeaseBefore,
    'tenant A must not write tenant B lease events',
  );
  assert.equal(
    eventCountForProcess(root, procBQueue.id),
    eventsBQueueBefore,
    'tenant A must not write tenant B queue events',
  );

  // Tenant B's own scoped sweep (with an explicit small batch override) recovers both.
  root.runtime.sweepTimeouts(scopeB, { batchSize: 1 });
  const bLeaseAfterB = root.db
    .prepare('SELECT state, error_json FROM tasks WHERE id = ?')
    .get(bLeaseTask.id) as { state: string; error_json: string | null };
  assert.equal(bLeaseAfterB.state, 'TIMED_OUT');
  assert.equal(JSON.parse(bLeaseAfterB.error_json ?? '{}').code, 'TASK_TIMEOUT');
  const retryTask = taskRowsForProcess(root, procBLease.id).find(
    (row) => row.attempt === 2,
  );
  assert.ok(retryTask, 'tenant B lease timeout must enqueue attempt 2');
  assert.equal(retryTask.state, 'QUEUED');
  const bQueueAfterB = root.db
    .prepare('SELECT state, error_json FROM tasks WHERE id = ?')
    .get(bQueueTask.id) as { state: string; error_json: string | null };
  assert.equal(bQueueAfterB.state, 'TIMED_OUT');
  assert.equal(JSON.parse(bQueueAfterB.error_json ?? '{}').code, 'QUEUE_WAIT_EXCEEDED');
  assert.equal(root.runtime.getProcessRecord(procBQueue.id, contextB).state, 'FAILED');
  assert.ok(eventCountForProcess(root, procBLease.id) > eventsBLeaseBefore);
  assert.ok(eventCountForProcess(root, procBQueue.id) > eventsBQueueBefore);
});

test('A02 v2 poll 主动恢复：仅调用 sessions.poll 即超时过期租约并领取新 attempt', async (t) => {
  let clock = new Date(T0);
  const { root } = await openRoot(t, { now: () => clock });
  const process = startV2(root, scopeA, 'A02-ACTIVE-POLL');
  const session = await registerReady(root, scopeA, [REF_FETCH], 'replica-active');

  const firstPoll = await pollV2(root, scopeA, session, 'a02-active-1');
  assert.equal(firstPoll.statusCode, 200, firstPoll.body);
  const firstTask = firstPoll.json().data.task as { id: string; attempt: number };
  assert.ok(firstTask);
  assert.equal(firstTask.attempt, 1);

  // No read endpoint and no explicit sweepTimeouts call: only advance the clock
  // past the lease deadline and poll through the v2 worker route.
  clock = new Date(Date.parse(T0) + 5_001);
  const recoveryPoll = await pollV2(root, scopeA, session, 'a02-active-2');
  assert.equal(recoveryPoll.statusCode, 200, recoveryPoll.body);
  assert.equal(recoveryPoll.json().data.task, null);

  const rows = taskRowsForProcess(root, process.id);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, firstTask.id);
  assert.equal(rows[0].state, 'TIMED_OUT');
  assert.equal(JSON.parse(rows[0].error_json).code, 'TASK_TIMEOUT');
  assert.equal(rows[1].attempt, 2);
  assert.equal(rows[1].state, 'QUEUED');

  clock = new Date(Date.parse(T0) + 5_201);
  const retryPoll = await pollV2(root, scopeA, session, 'a02-active-3');
  assert.equal(retryPoll.statusCode, 200, retryPoll.body);
  const retryTask = retryPoll.json().data.task as { id: string; attempt: number } | null;
  assert.ok(retryTask, 'v2 poll must lease the retried attempt without any other read/sweep');
  assert.equal(retryTask.id, rows[1].id);
  assert.equal(retryTask.attempt, 2);
});

test('A02 后台 janitor：短间隔自动恢复过期任务，close 后定时器彻底停止且失败告警脱敏', async (t) => {
  const { root } = await openRoot(t, { sweepIntervalMs: 50 });
  const process = startV2(root, scopeA, 'A02-JANITOR');
  const task = taskRowsForProcess(root, process.id)[0]!;
  const past = new Date(Date.parse(T0) - 1_000).toISOString();
  root.db
    .prepare(
      `UPDATE tasks
       SET state = 'LEASED', worker_id = 'crashed-worker', session_id = NULL, deadline_at = ?
       WHERE id = ?`,
    )
    .run(past, task.id);

  const deadline = Date.now() + 2_000;
  let recovered = false;
  while (Date.now() < deadline) {
    const rows = taskRowsForProcess(root, process.id);
    if (rows.some((row) => row.id === task.id && row.state === 'TIMED_OUT')) {
      recovered = true;
      break;
    }
    await sleep(20);
  }
  assert.equal(recovered, true, 'background janitor must recover expired LEASED task');
  const rowsAfter = taskRowsForProcess(root, process.id);
  assert.equal(rowsAfter.find((row) => row.id === task.id)?.state, 'TIMED_OUT');
  assert.ok(rowsAfter.some((row) => row.attempt === 2 && row.state === 'QUEUED'));

  // Failure notifications must be sanitized and must not escape the timer.
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((arg) => String(arg)).join(' '));
  };
  const originalSweep = root.runtime.sweepTimeouts.bind(root.runtime);
  let sweepCalls = 0;
  root.runtime.sweepTimeouts = () => {
    sweepCalls += 1;
    throw new Error('connect failed /private/secret.sqlite token=super-secret');
  };
  try {
    await sleep(140);
    assert.ok(sweepCalls > 0, 'janitor interval should have fired');
    assert.ok(warnings.length > 0, 'janitor failure should emit a warning');
    for (const warning of warnings) {
      assert.equal(warning.includes('/private/secret'), false, warning);
      assert.equal(warning.includes('super-secret'), false, warning);
    }
  } finally {
    console.warn = originalWarn;
  }

  // Verify that the timer is actually cleared by root.close().
  let callsAfterOverride = 0;
  root.runtime.sweepTimeouts = () => {
    callsAfterOverride += 1;
  };
  await sleep(140);
  assert.ok(callsAfterOverride > 0, 'janitor should still be active before close');
  const close = (root as unknown as { close?: () => Promise<void> }).close;
  assert.equal(typeof close, 'function', 'RootApp must expose close()');
  await close!.call(root);
  const callsAtClose = callsAfterOverride;
  await sleep(220);
  assert.equal(
    callsAfterOverride,
    callsAtClose,
    'root.close() must clearInterval and stop further sweeps',
  );
  void originalSweep;
});

test('A02 索引与 5 万行性能：v2 poll 命中队列索引且清扫查询命中新清扫索引', async (t) => {
  const { root } = await openRoot(t, { now: () => new Date(T0) });
  const process = startV2(root, scopeA, 'A02-INDEX-PERF');
  const queuedTask = taskRowsForProcess(root, process.id)[0]!;
  assert.equal(queuedTask.state, 'QUEUED');
  assert.equal(queuedTask.capability_key, 'crawler.fetch');

  const insert = root.db.prepare(
    `INSERT INTO tasks
      (id, process_id, tenant_id, app_id, step_id, task_type, capability_key,
       capability_version, operation_id, attempt, state, input_json, output_json,
       error_json, execution_json, usage_json, reserved_tokens, worker_id,
       available_at, deadline_at, queue_deadline_at, storage_scope, timeout_ms,
       created_at, updated_at)
     VALUES (?, ?, ?, ?, 'fetch', 'crawler.fetch', 'crawler.fetch', 1, ?, 1,
             'SUCCEEDED', '{}', NULL, NULL, NULL, NULL, 0, NULL, ?, NULL, ?, NULL,
             5000, ?, ?)`,
  );
  root.db.exec('BEGIN IMMEDIATE');
  try {
    for (let index = 0; index < 50_000; index += 1) {
      const at = new Date(Date.parse(T0) - 100_000 + index).toISOString();
      insert.run(
        `a02-hist-${index}`,
        process.id,
        scopeA.tenantId,
        scopeA.appId,
        `op-${index}`,
        at,
        at,
        at,
        at,
      );
    }
    root.db.exec('COMMIT');
  } catch (error) {
    root.db.exec('ROLLBACK');
    throw error;
  }

  const queuePlan = queryPlan(root, V2_POLL_CANDIDATE_SQL, [
    scopeA.tenantId,
    scopeA.appId,
    T0,
    T0,
  ]);
  assert.match(queuePlan, /idx_tasks_queue_poll/);
  assert.doesNotMatch(queuePlan, /idx_tasks_scope_capability_created/);
  assert.doesNotMatch(queuePlan, /USE TEMP B-TREE FOR ORDER BY/);

  // 20 executions of the actual candidate shape must be fast after the index.
  root.db
    .prepare(V2_POLL_CANDIDATE_SQL)
    .all(scopeA.tenantId, scopeA.appId, T0, T0);
  const startedAt = performance.now();
  for (let index = 0; index < 20; index += 1) {
    root.db
      .prepare(V2_POLL_CANDIDATE_SQL)
      .all(scopeA.tenantId, scopeA.appId, T0, T0);
  }
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < 100, `20 indexed candidate queries took ${elapsedMs.toFixed(2)}ms`);

  const leasedScopedPlan = queryPlan(
    root,
    `SELECT id, deadline_at FROM tasks
     WHERE tenant_id = ? AND app_id = ? AND state = 'LEASED'
       AND deadline_at IS NOT NULL AND deadline_at <= ?
     ORDER BY deadline_at ASC, id ASC LIMIT ?`,
    [scopeA.tenantId, scopeA.appId, T0, 100],
  );
  assert.match(leasedScopedPlan, /idx_tasks_scope_leased_deadline/);
  const leasedGlobalPlan = queryPlan(
    root,
    `SELECT id, deadline_at FROM tasks
     WHERE state = 'LEASED' AND deadline_at IS NOT NULL AND deadline_at <= ?
     ORDER BY deadline_at ASC, id ASC LIMIT ?`,
    [T0, 100],
  );
  assert.match(leasedGlobalPlan, /idx_tasks_leased_deadline/);
  const queuedScopedPlan = queryPlan(
    root,
    `SELECT id, queue_deadline_at FROM tasks
     WHERE tenant_id = ? AND app_id = ? AND state = 'QUEUED'
       AND queue_deadline_at IS NOT NULL AND queue_deadline_at <= ?
     ORDER BY queue_deadline_at ASC, id ASC LIMIT ?`,
    [scopeA.tenantId, scopeA.appId, T0, 100],
  );
  assert.match(queuedScopedPlan, /idx_tasks_scope_queued_deadline/);
  const queuedGlobalPlan = queryPlan(
    root,
    `SELECT id, queue_deadline_at FROM tasks
     WHERE state = 'QUEUED' AND queue_deadline_at IS NOT NULL AND queue_deadline_at <= ?
     ORDER BY queue_deadline_at ASC, id ASC LIMIT ?`,
    [T0, 100],
  );
  assert.match(queuedGlobalPlan, /idx_tasks_queued_deadline/);
  assert.doesNotMatch(leasedScopedPlan, /USE TEMP B-TREE FOR ORDER BY/);
  assert.doesNotMatch(leasedGlobalPlan, /USE TEMP B-TREE FOR ORDER BY/);
  assert.doesNotMatch(queuedScopedPlan, /USE TEMP B-TREE FOR ORDER BY/);
  assert.doesNotMatch(queuedGlobalPlan, /USE TEMP B-TREE FOR ORDER BY/);

  // Legacy databases without the queue index must still execute the poll query
  // without a hard "no such index" failure because the query has no INDEXED BY.
  root.db.exec('DROP INDEX idx_tasks_queue_poll');
  const legacyPlan = queryPlan(root, V2_POLL_CANDIDATE_SQL, [
    scopeA.tenantId,
    scopeA.appId,
    T0,
    T0,
  ]);
  assert.doesNotMatch(legacyPlan, /idx_tasks_queue_poll/);
  const legacyRows = root.db
    .prepare(V2_POLL_CANDIDATE_SQL)
    .all(scopeA.tenantId, scopeA.appId, T0, T0);
  assert.equal(legacyRows.length, 1);
});

test('A02 分批清扫：超过单批数量的过期任务含外部写全部恢复并保留预留与核对项', async (t) => {
  const { root } = await openRoot(t, { now: () => new Date(T0) });
  const past = new Date(Date.parse(T0) - 1_000).toISOString();
  const leaseProcesses = Array.from({ length: 105 }, (_, index) =>
    startV2(root, scopeA, `A02-BATCH-LEASE-${index}`),
  );
  const queueProcesses = Array.from({ length: 105 }, (_, index) =>
    startV2(root, scopeA, `A02-BATCH-QUEUE-${index}`),
  );

  const externalProcess = leaseProcesses[0];
  const externalTask = taskRowsForProcess(root, externalProcess.id)[0]!;
  root.db
    .prepare(
      `UPDATE tasks
       SET step_id = 'analyze', task_type = 'agent.analyze', capability_key = 'agent.analyze',
           capability_version = 1, operation_id = ?, state = 'LEASED',
           worker_id = 'old-worker', session_id = NULL, deadline_at = ?,
           reserved_tokens = 120
       WHERE id = ?`,
    )
    .run(`op_${externalProcess.id}_analyze`, past, externalTask.id);
  root.db
    .prepare(
      `UPDATE processes SET current_step = 'analyze' WHERE id = ?`,
    )
    .run(externalProcess.id);
  root.db
    .prepare(
      `INSERT INTO resource_usage (tenant_id, app_id, resource, used, reserved)
       VALUES (?, ?, 'modelTokens', 0, 120)
       ON CONFLICT (tenant_id, app_id, resource)
       DO UPDATE SET reserved = resource_usage.reserved + 120`,
    )
    .run(scopeA.tenantId, scopeA.appId);

  const leaseIds: string[] = [];
  for (const process of leaseProcesses.slice(1)) {
    const task = taskRowsForProcess(root, process.id)[0]!;
    leaseIds.push(task.id);
    root.db
      .prepare(
        `UPDATE tasks
         SET state = 'LEASED', worker_id = 'old-worker', session_id = NULL, deadline_at = ?
         WHERE id = ?`,
      )
      .run(past, task.id);
  }
  for (const process of queueProcesses) {
    const task = taskRowsForProcess(root, process.id)[0]!;
    root.db
      .prepare('UPDATE tasks SET queue_deadline_at = ? WHERE id = ?')
      .run(past, task.id);
  }

  root.runtime.sweepTimeouts(scopeA);

  assert.equal(
    taskRowsForProcess(root, externalProcess.id).find((row) => row.id === externalTask.id)
      ?.state,
    'TIMED_OUT',
  );
  assert.equal(root.runtime.getProcessRecord(externalProcess.id, contextA).state, 'PENDING_RECONCILIATION');
  const items = root.db
    .prepare(
      `SELECT kind, status, evidence_json FROM reconciliation_items
       WHERE task_id = ? AND attempt = 1 ORDER BY kind`,
    )
    .all(externalTask.id) as Array<{ kind: string; status: string; evidence_json: string }>;
  assert.deepEqual(
    items.map((item) => item.kind).sort(),
    ['OUTCOME_UNKNOWN', 'USAGE_UNKNOWN'],
  );
  const usageItem = items.find((item) => item.kind === 'USAGE_UNKNOWN');
  assert.ok(usageItem);
  assert.equal(JSON.parse(usageItem.evidence_json).reservedTokens, 120);
  const usage = root.runtime.getResourceUsage(contextA)[0];
  assert.equal(usage.reserved, 0);
  assert.equal(usage.used, 0);
  const releasedTask = taskRowsForProcess(root, externalProcess.id).find(
    (row) => row.id === externalTask.id,
  );
  assert.equal(releasedTask?.reserved_tokens, 0);

  for (const id of leaseIds) {
    const row = root.db
      .prepare('SELECT state, error_json FROM tasks WHERE id = ?')
      .get(id) as { state: string; error_json: string | null };
    assert.equal(row.state, 'TIMED_OUT');
    assert.equal(JSON.parse(row.error_json ?? '{}').code, 'TASK_TIMEOUT');
  }
  for (const process of queueProcesses) {
    const row = taskRowsForProcess(root, process.id).find((item) => item.attempt === 1)!;
    assert.equal(row.state, 'TIMED_OUT');
    assert.equal(JSON.parse(row.error_json).code, 'QUEUE_WAIT_EXCEEDED');
    assert.equal(root.runtime.getProcessRecord(process.id, contextA).state, 'FAILED');
  }
  const retried = leaseProcesses
    .slice(1)
    .filter((process) => taskRowsForProcess(root, process.id).some((row) => row.attempt === 2));
  assert.equal(retried.length, leaseIds.length);
});

test('A02 ConsoleCommandService.submit 取消流程不在外层事务内清扫且不跨租户', async (t) => {
  const { root } = await openRoot(t, { now: () => new Date(T0) });
  const cancelTarget = startV2(root, scopeA, 'A02-CONSOLE-CANCEL');
  const bProcess = startV2(root, scopeB, 'A02-CONSOLE-B-LEASED');
  const bTask = taskRowsForProcess(root, bProcess.id)[0]!;
  const past = new Date(Date.parse(T0) - 1_000).toISOString();
  root.db
    .prepare(
      `UPDATE tasks
       SET state = 'LEASED', worker_id = 'old-worker', session_id = NULL, deadline_at = ?
       WHERE id = ?`,
    )
    .run(past, bTask.id);
  const eventsBBefore = eventCountForProcess(root, bProcess.id);

  const originalSweep = root.runtime.sweepTimeouts.bind(root.runtime);
  let nestedSweep = false;
  let sweepCalls = 0;
  root.runtime.sweepTimeouts = (scope, options) => {
    sweepCalls += 1;
    if ((root.db as unknown as { isTransaction?: boolean }).isTransaction) {
      nestedSweep = true;
    }
    return originalSweep(scope, options);
  };

  const commands = new ConsoleCommandService({
    db: root.db,
    environment: root.environment,
    now: () => new Date(T0),
    scope: scopeA,
    policies: root.policies,
    management: root.management,
    runtime: root.runtime,
  });
  const actor: ConsolePrincipal = {
    id: 'a02-operator',
    roles: ['operator'],
    permissions: ['process.cancel'],
    scope: scopeA,
  };
  const preview = await commands.preview(
    {
      action: 'process.cancel',
      targetType: 'process',
      targetId: cancelTarget.id,
      reason: 'a02 cancel',
    },
    actor,
  );
  assert.equal(preview.allowed, true);
  const result = await commands.submit(
    {
      previewId: preview.previewId,
      idempotencyKey: 'a02-console-cancel',
      reason: 'a02 cancel',
    },
    actor,
  );
  assert.equal(result.status, 'SUCCEEDED');
  assert.equal(nestedSweep, false, 'cancel submit must not sweep inside outer transaction');
  assert.ok(sweepCalls <= 1, 'at most one pre-transaction scoped sweep is allowed');
  assert.equal(root.runtime.getProcessRecord(cancelTarget.id, contextA).state, 'CANCELLED');

  const bAfter = root.db
    .prepare('SELECT state, worker_id, deadline_at FROM tasks WHERE id = ?')
    .get(bTask.id) as { state: string; worker_id: string | null; deadline_at: string | null };
  assert.equal(bAfter.state, 'LEASED');
  assert.equal(bAfter.worker_id, 'old-worker');
  assert.equal(bAfter.deadline_at, past);
  assert.equal(eventCountForProcess(root, bProcess.id), eventsBBefore);
  assert.equal(taskRowsForProcess(root, bProcess.id).length, 1);
});

test('A02 sweepIntervalMs 边界校验：非法值回落默认且无 Node Timeout 告警或忙轮询', async (t) => {
  const warningEvents: string[] = [];
  const onWarning = (warning: Error) => {
    warningEvents.push(`${warning.name}: ${warning.message}`);
  };
  process.on('warning', onWarning);
  t.after(() => process.off('warning', onWarning));

  const cases: Array<{
    value: number | false;
    expectDisabled: boolean;
    expectConfigWarning: boolean;
  }> = [
    { value: 0, expectDisabled: true, expectConfigWarning: false },
    { value: -0, expectDisabled: true, expectConfigWarning: false },
    { value: false, expectDisabled: true, expectConfigWarning: false },
    { value: -1, expectDisabled: false, expectConfigWarning: true },
    { value: 1.5, expectDisabled: false, expectConfigWarning: true },
    { value: 5, expectDisabled: false, expectConfigWarning: true },
    { value: Number.NaN, expectDisabled: false, expectConfigWarning: true },
    { value: Number.POSITIVE_INFINITY, expectDisabled: false, expectConfigWarning: true },
    { value: 2_147_483_648, expectDisabled: false, expectConfigWarning: true },
  ];

  for (const testCase of cases) {
    const configWarnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      configWarnings.push(args.map((arg) => String(arg)).join(' '));
    };
    let root: Awaited<ReturnType<typeof buildRootApp>>;
    try {
      ({ root } = await openRoot(t, { sweepIntervalMs: testCase.value }));
    } finally {
      console.warn = originalWarn;
    }
    if (testCase.expectConfigWarning) {
      assert.ok(
        configWarnings.length > 0,
        `invalid sweepIntervalMs ${String(testCase.value)} must emit a sanitized warning`,
      );
      assert.ok(
        configWarnings.some((warning) => warning.includes('sweepIntervalMs') && warning.includes('5000')),
        `warning should be sanitized: ${configWarnings.join(' | ')}`,
      );
    } else {
      assert.equal(
        configWarnings.length,
        0,
        `disabled sweepIntervalMs ${String(testCase.value)} must not warn`,
      );
    }

    let sweepCalls = 0;
    root.runtime.sweepTimeouts = () => {
      sweepCalls += 1;
    };
    await sleep(100);
    assert.equal(
      sweepCalls,
      0,
      `sweepIntervalMs=${String(testCase.value)} must not busy-poll (calls=${sweepCalls})`,
    );
    await root.close();
  }

  assert.deepEqual(
    warningEvents.filter((warning) =>
      /Timeout(?:Overflow|Negative|NaN)Warning|Timeout(?:Overflow|Negative|NaN)/.test(warning),
    ),
    [],
  );
});

test('A02 v2 poll 未注册 refs 的 400 请求在清扫前返回且不写入', async (t) => {
  const { root } = await openRoot(t, { now: () => new Date(T0), sweepIntervalMs: false });
  const activeProcess = startV2(root, scopeA, 'A02-BAD-REFS-ACTIVE');
  const expiredProcess = startV2(root, scopeA, 'A02-BAD-REFS-EXPIRED');
  const expiredTask = taskRowsForProcess(root, expiredProcess.id)[0]!;
  const past = new Date(Date.parse(T0) - 1_000).toISOString();
  root.db
    .prepare(
      `UPDATE tasks
       SET state = 'LEASED', worker_id = 'old-worker', session_id = NULL, deadline_at = ?
       WHERE id = ?`,
    )
    .run(past, expiredTask.id);
  const eventsBefore = eventCountForProcess(root, expiredProcess.id);
  const session = await registerReady(root, scopeA, [REF_FETCH], 'replica-bad-refs');

  const originalSweep = root.runtime.sweepTimeouts.bind(root.runtime);
  let sweepCalls = 0;
  root.runtime.sweepTimeouts = (scope, options) => {
    sweepCalls += 1;
    return originalSweep(scope, options);
  };

  const response = await pollV2(root, scopeA, session, 'a02-bad-refs', ['crawler.fetch@9']);
  assert.equal(response.statusCode, 400, response.body);
  assert.equal(response.json().code, 'INVALID_BINDINGS');
  assert.equal(sweepCalls, 0, 'invalid poll filter must return before sweepTimeouts');
  const row = root.db
    .prepare('SELECT state, deadline_at, error_json FROM tasks WHERE id = ?')
    .get(expiredTask.id) as {
    state: string;
    deadline_at: string | null;
    error_json: string | null;
  };
  assert.equal(row.state, 'LEASED');
  assert.equal(row.deadline_at, past);
  assert.equal(row.error_json, null);
  assert.equal(eventCountForProcess(root, expiredProcess.id), eventsBefore);
  assert.equal(taskRowsForProcess(root, expiredProcess.id).length, 1);
  void activeProcess;
});
