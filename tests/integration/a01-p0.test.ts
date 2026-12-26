import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildRootApp } from '../../apps/server/src/app.js';
import { modules } from '../../.ains/generated/registry/server.js';
import { executionContractDigest } from '../../foundation/runtime/contracts/digest.js';
import { openDatabaseConnection } from '../../foundation/runtime/server/database.js';
import { createAuthTokenService } from '../../foundation/runtime/server/auth.js';
import {
  WorkflowRuntime,
  WorkerSessionService,
  buildLocalReleaseManifest,
  ensureOrchestrationSchema,
  type LocalWorkerIdentityConfig,
  type ReleaseManifest,
} from '../../modules/orchestration/backend/public.js';

const T0 = '2026-12-24T00:00:00.000Z';
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const scope = { tenantId: 'a01-tenant', appId: 'a01-app', userId: 'a01-user' };

function identity(): LocalWorkerIdentityConfig {
  return {
    mode: 'local',
    principals: [
      {
        principalId: 'a01-worker',
        token: 'a01-token',
        scopes: [scope],
        storageScope: 'local',
      },
    ],
  };
}

const auth = createAuthTokenService({ secret: 'a01-p0-test-secret' });

function workerHeaders(): Record<string, string> {
  return {
    'content-type': 'application/json',
    ...auth.authHeaders({
      sub: 'a01-worker',
      principalId: 'a01-worker',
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
  t: test.TestContext,
  options: {
    dbPath?: string;
    environment?: string;
    now?: () => Date;
  } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-a01-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = options.dbPath ?? path.join(dir, 'app.sqlite');
  const clock = options.now ?? (() => new Date(T0));
  const root = await buildRootApp({
    modules,
    dbPath,
    serveStatic: false,
    authSecret: 'a01-p0-test-secret',
    environment: options.environment,
    workerIdentity: identity(),
    now: clock,
  });
  t.after(async () => {
    await root.app.close().catch(() => {});
  });
  return { root, dir, dbPath, clock };
}

async function registerReady(
  root: Awaited<ReturnType<typeof buildRootApp>>,
  refs: string[],
): Promise<string> {
  const registered = await root.app.inject({
    method: 'POST',
    url: '/api/v2/worker-sessions',
    headers: workerHeaders(),
    payload: {
      instanceId: 'replica-a',
      bootId: 'boot-a',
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
    headers: workerHeaders(),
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

test('A01-P0-1 旧 poll/report 不能绕过 v2 能力任务：两种声明都领不到、旧回报 409 且不推进', async (t) => {
  const { root } = await openRoot(t);
  const started = root.runtime.startProcess({
    workflowId: 'scrape-analyze-persist',
    version: 2,
    businessKey: 'A01-P0-1-BYPASS',
    context: scope,
    input: { orderId: 'A01-P0-1-BYPASS', sourceUrl: 'https://example.com/a01/bypass' },
  }).process;
  const task = root.db
    .prepare('SELECT id, state, capability_key, capability_version FROM tasks WHERE process_id = ?')
    .get(started.id) as {
    id: string;
    state: string;
    capability_key: string | null;
    capability_version: number | null;
  };
  assert.equal(task.state, 'QUEUED');
  assert.equal(task.capability_key, 'crawler.fetch');
  assert.equal(task.capability_version, 1);

  const legacyHeaders = {
    'content-type': 'application/json',
    ...auth.authHeaders({
      sub: scope.userId,
      tenantId: scope.tenantId,
      appId: scope.appId,
      roles: ['user'],
    }),
  };
  for (const taskTypes of [['crawler.fetch@1'], ['scrape']]) {
    const polled = await root.app.inject({
      method: 'POST',
      url: '/api/tasks/poll',
      headers: legacyHeaders,
      payload: { workerId: 'legacy-worker', taskTypes },
    });
    assert.equal(polled.statusCode, 404, polled.body);
    const row = root.db
      .prepare('SELECT state, worker_id FROM tasks WHERE id = ?')
      .get(task.id) as { state: string; worker_id: string | null };
    assert.equal(row.state, 'QUEUED');
    assert.equal(row.worker_id, null);
  }

  // Even a capability task that already looks like a legacy lease must be
  // rejected by the old report endpoint without mutating the task or process.
  root.db
    .prepare(
      `UPDATE tasks SET state = 'LEASED', worker_id = 'legacy-worker', session_id = NULL,
         deadline_at = ? WHERE id = ?`,
    )
    .run(new Date(Date.parse(T0) + 60_000).toISOString(), task.id);
  const eventsBefore = (
    root.db.prepare('SELECT COUNT(*) AS count FROM events WHERE process_id = ?').get(started.id) as {
      count: number;
    }
  ).count;
  const report = await root.app.inject({
    method: 'POST',
    url: `/api/tasks/${task.id}/report`,
    headers: legacyHeaders,
    payload: {
      attempt: 1,
      status: 'SUCCEEDED',
      output: { contentRef: 'object://demo-content/a01/bypass.html' },
    },
  });
  assert.equal(report.statusCode, 404, report.body);
  const after = root.db
    .prepare('SELECT state FROM tasks WHERE id = ?')
    .get(task.id) as { state: string };
  assert.equal(after.state, 'LEASED');
  const processAfter = root.runtime.getProcessRecord(started.id, scope);
  assert.equal(processAfter.state, 'RUNNING');
  assert.equal(processAfter.currentStep, 'fetch');
  const eventsAfter = (
    root.db.prepare('SELECT COUNT(*) AS count FROM events WHERE process_id = ?').get(started.id) as {
      count: number;
    }
  ).count;
  assert.equal(eventsAfter, eventsBefore);
});

test('A01-P0-1 旧 reportTask 补充 deadline_at 过期校验', async (t) => {
  let now = new Date(T0);
  const { root } = await openRoot(t, { now: () => now });
  const started = root.runtime.startProcess({
    workflowId: 'scrape-analyze-persist',
    version: 1,
    businessKey: 'A01-P0-1-DEADLINE',
    context: scope,
    input: { orderId: 'A01-P0-1-DEADLINE', sourceUrl: 'https://example.com/a01/deadline' },
  }).process;
  const task = root.runtime.pollTask({
    workerId: 'legacy-worker',
    taskTypes: ['scrape'],
    context: scope,
  });
  assert.ok(task);
  now = new Date(Date.parse(T0) + 10_000);
  // Isolate the in-transaction deadline guard from the pre-transaction sweep.
  root.runtime.sweepTimeouts = () => {};
  assert.throws(
    () =>
      root.runtime.reportTask(
        task.id,
        {
          attempt: 1,
          status: 'SUCCEEDED',
          output: {
            orderId: 'A01-P0-1-DEADLINE',
            sourceUrl: 'https://example.com/a01/deadline',
            contentRef: 'object://demo-content/a01/deadline.html',
            contentHash: 'a'.repeat(64),
            bytes: 1,
          },
        },
        scope,
      ),
    (error: unknown) =>
      error instanceof Error &&
      (error as { status?: number }).status === 409 &&
      (error as { code?: string }).code === 'LEASE_EXPIRED',
  );
  const row = root.db.prepare('SELECT state FROM tasks WHERE id = ?').get(task.id) as {
    state: string;
  };
  assert.equal(row.state, 'LEASED');
  assert.equal(root.runtime.getProcessRecord(started.id, scope).currentStep, 'scrape');
});

test('A01-P0-1 cancelProcess 对无 session 的外部写租约保留预留并生成核对项', async (t) => {
  const { root } = await openRoot(t);
  const started = root.runtime.startProcess({
    workflowId: 'scrape-analyze-persist',
    version: 2,
    businessKey: 'A01-P0-1-CANCEL',
    context: scope,
    input: { orderId: 'A01-P0-1-CANCEL', sourceUrl: 'https://example.com/a01/cancel' },
  }).process;
  const sessionId = await registerReady(root, [
    'crawler.fetch@1',
    'agent.analyze@1',
    'business.persist@1',
  ]);
  const polled = await root.app.inject({
    method: 'POST',
    url: `/api/v2/worker-sessions/${sessionId}/poll`,
    headers: workerHeaders(),
    payload: { requestId: 'a01-fetch', freeSlots: 1, refs: ['crawler.fetch@1'] },
  });
  assert.equal(polled.statusCode, 200, polled.body);
  const fetchTask = polled.json().data.task;
  assert.ok(fetchTask);
  const reported = await root.app.inject({
    method: 'POST',
    url: `/api/v2/tasks/${fetchTask.id}/report`,
    headers: workerHeaders(),
    payload: {
      sessionId,
      leaseToken: fetchTask.leaseToken,
      attempt: fetchTask.attempt,
      status: 'SUCCEEDED',
      output: { contentRef: 'object://demo-content/a01/cancel.html' },
      execution: root.capabilities.getByRef('crawler.fetch@1').runtime,
    },
  });
  assert.equal(reported.statusCode, 200, reported.body);

  const analyzeTask = root.db
    .prepare(
      `SELECT id, state, reserved_tokens FROM tasks
       WHERE process_id = ? AND step_id = 'analyze'`,
    )
    .get(started.id) as { id: string; state: string; reserved_tokens: number };
  assert.equal(analyzeTask.state, 'QUEUED');
  assert.equal(analyzeTask.reserved_tokens, 120);
  root.db
    .prepare(
      `UPDATE tasks SET state = 'LEASED', worker_id = 'legacy-worker', session_id = NULL,
         deadline_at = ? WHERE id = ?`,
    )
    .run(new Date(Date.parse(T0) + 60_000).toISOString(), analyzeTask.id);
  assert.equal(root.runtime.getResourceUsage(scope)[0].reserved, 120);

  const cancelled = root.runtime.cancelProcess(started.id, scope, 'a01 external write cancel');
  assert.equal(cancelled.state, 'CANCELLED');

  const usage = root.runtime.getResourceUsage(scope)[0];
  assert.equal(usage.reserved, 120, 'external write reservation must remain in usage');
  const row = root.db
    .prepare('SELECT state, reserved_tokens, cancel_requested_at FROM tasks WHERE id = ?')
    .get(analyzeTask.id) as {
    state: string;
    reserved_tokens: number;
    cancel_requested_at: string | null;
  };
  assert.equal(row.state, 'LEASED');
  assert.equal(row.reserved_tokens, 120);
  assert.ok(row.cancel_requested_at);
  const items = root.db
    .prepare(
      `SELECT kind, status, evidence_json FROM reconciliation_items
       WHERE task_id = ? AND attempt = 1 ORDER BY kind`,
    )
    .all(analyzeTask.id) as Array<{ kind: string; status: string; evidence_json: string }>;
  assert.deepEqual(
    items.map((item) => item.kind),
    ['OUTCOME_UNKNOWN', 'USAGE_UNKNOWN'],
  );
  assert.ok(items.every((item) => item.status === 'OPEN'));
  const usageItem = items.find((item) => item.kind === 'USAGE_UNKNOWN');
  assert.ok(usageItem);
  assert.equal(JSON.parse(usageItem.evidence_json).reservedTokens, 120);
});

test('A01-P0-2 单物理库绑定单 environment：同库跨环境 RootApp/Runtime/Session 全部拒绝，同环境归一化可重启', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-a01-env-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'app.sqlite');
  const first = await buildRootApp({
    modules,
    dbPath,
    serveStatic: false,
    authSecret: 'a01-p0-test-secret',
    environment: ' PROD ',
    workerIdentity: identity(),
    now: () => new Date(T0),
  });
  try {
    const meta = first.db
      .prepare("SELECT value FROM ains_database_meta WHERE key = 'environment'")
      .get() as { value: string } | undefined;
    assert.equal(meta?.value, 'prod');
    first.runtime.startProcess({
      workflowId: 'scrape-analyze-persist',
      version: 2,
      businessKey: 'A01-P0-2-ENV',
      context: scope,
      input: { orderId: 'A01-P0-2-ENV', sourceUrl: 'https://example.com/a01/env' },
    });
  } finally {
    await first.app.close();
  }

  const reopen = await buildRootApp({
    modules,
    dbPath,
    serveStatic: false,
    authSecret: 'a01-p0-test-secret',
    environment: 'prod',
    workerIdentity: identity(),
    now: () => new Date(T0),
  });
  try {
    const process = reopen.runtime
      .listProcesses(scope)
      .find((item) => item.businessKey === 'A01-P0-2-ENV');
    assert.ok(process, 'same normalized environment must reopen the same database');
  } finally {
    await reopen.app.close();
  }

  await assert.rejects(
    () =>
      buildRootApp({
        modules,
        dbPath,
        serveStatic: false,
        environment: 'dev',
        workerIdentity: identity(),
        now: () => new Date(T0),
      }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'ENVIRONMENT_MISMATCH');
      const text = `${(error as Error).message} ${JSON.stringify((error as { details?: unknown }).details ?? null)}`;
      assert.ok(!text.includes(dbPath), 'error must not leak database path');
      return true;
    },
  );

  const donor = await buildRootApp({
    modules,
    dbPath,
    serveStatic: false,
    environment: 'prod',
    workerIdentity: identity(),
    now: () => new Date(T0),
  });
  const fresh = openDatabaseConnection(dbPath);
  try {
    assert.throws(
      () =>
        new WorkflowRuntime({
          db: fresh,
          registry: donor.registry,
          contracts: donor.contracts,
          capabilities: donor.capabilities,
          environment: 'dev',
        }),
      (error: unknown) => (error as { code?: string }).code === 'ENVIRONMENT_MISMATCH',
    );
    const releases: ReleaseManifest[] = [buildLocalReleaseManifest(donor.capabilities.list())];
    assert.throws(
      () =>
        new WorkerSessionService({
          db: fresh,
          contracts: donor.contracts,
          capabilities: donor.capabilities,
          environment: 'dev',
          identity: identity(),
          releases,
        }),
      (error: unknown) => (error as { code?: string }).code === 'ENVIRONMENT_MISMATCH',
    );
    const readonly = openDatabaseConnection(dbPath, { readOnly: true });
    try {
      assert.throws(
        () => ensureOrchestrationSchema(readonly, { environment: 'dev' }),
        (error: unknown) => (error as { code?: string }).code === 'ENVIRONMENT_MISMATCH',
      );
      assert.doesNotThrow(() => ensureOrchestrationSchema(readonly, { environment: ' PROD ' }));
    } finally {
      readonly.close();
    }
  } finally {
    fresh.close();
    await donor.app.close();
  }
});

test('A01-P0-2 旧库升级：单一已有环境自动校验回填，混存多环境拒绝', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-a01-legacy-env-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const legacyPath = path.join(dir, 'legacy.sqlite');
  const legacy = openDatabaseConnection(legacyPath);
  try {
    ensureOrchestrationSchema(legacy);
    legacy.prepare(
      `INSERT INTO change_previews
        (preview_id, environment, tenant_id, app_id, actor, action, target_type,
         target_id, params_json, base_revision, expires_at, created_at)
       VALUES ('legacy-preview', ' Staging ', ?, ?, 'ops', 'pause', 'capability',
               'agent.analyze@1', '{}', 0, ?, ?)`,
    ).run(scope.tenantId, scope.appId, T0, T0);
    assert.throws(
      () => ensureOrchestrationSchema(legacy, { environment: 'prod' }),
      (error: unknown) => (error as { code?: string }).code === 'ENVIRONMENT_MISMATCH',
    );
    ensureOrchestrationSchema(legacy, { environment: ' STAGING ' });
    const meta = legacy
      .prepare("SELECT value FROM ains_database_meta WHERE key = 'environment'")
      .get() as { value: string };
    assert.equal(meta.value, 'staging');
    ensureOrchestrationSchema(legacy, { environment: 'staging' });
  } finally {
    legacy.close();
  }

  const mixedPath = path.join(dir, 'mixed.sqlite');
  const mixed = openDatabaseConnection(mixedPath);
  try {
    ensureOrchestrationSchema(mixed);
    const insert = mixed.prepare(
      `INSERT INTO change_previews
        (preview_id, environment, tenant_id, app_id, actor, action, target_type,
         target_id, params_json, base_revision, expires_at, created_at)
       VALUES (?, ?, ?, ?, 'ops', 'pause', 'capability', 'agent.analyze@1', '{}', 0, ?, ?)`,
    );
    insert.run('preview-prod', 'prod', scope.tenantId, scope.appId, T0, T0);
    insert.run('preview-dev', 'dev', scope.tenantId, scope.appId, T0, T0);
    assert.throws(
      () => ensureOrchestrationSchema(mixed, { environment: 'prod' }),
      (error: unknown) => (error as { code?: string }).code === 'ENVIRONMENT_MISMATCH',
    );
    const metaExists = mixed
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'ains_database_meta'")
      .get();
    if (metaExists) {
      const meta = mixed
        .prepare("SELECT value FROM ains_database_meta WHERE key = 'environment'")
        .get() as { value: string } | undefined;
      assert.equal(meta, undefined, 'conflicting legacy database must not be bound');
    }
  } finally {
    mixed.close();
  }
});

interface ColdOpenResult {
  ok: boolean;
  environment: string;
  code: string | null;
  errcode: number | null;
  name: string | null;
  message: string;
}

function coldOpenChild(dbPath: string, environment: string): Promise<ColdOpenResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', 'tests/fixtures/a01/cold-open.ts'],
      {
        cwd: repoRoot,
        env: { ...process.env, DB_PATH: dbPath, ENVIRONMENT: environment },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`cold open timeout for ${environment}`));
    }, 20_000);
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`cold open exited ${code ?? signal}: ${stderr.slice(-1000)}`));
        return;
      }
      const line = stdout.trim().split('\n').at(-1) ?? '';
      try {
        resolve(JSON.parse(line) as ColdOpenResult);
      } catch (error) {
        reject(new Error(`invalid child output (${line}): ${stderr.slice(-1000)}`));
      }
    });
  });
}

async function runColdOpenBatch(dbPath: string, environments: string[]) {
  return Promise.all(environments.map((environment) => coldOpenChild(dbPath, environment)));
}

function assertNoSqliteFailure(results: ColdOpenResult[], dbPath: string) {
  for (const result of results) {
    assert.notEqual(
      result.code,
      'ERR_SQLITE_ERROR',
      `raw SQLite failure: ${result.message}`,
    );
    assert.ok(!/duplicate column name/i.test(result.message), result.message);
    assert.ok(!/no such table/i.test(result.message), result.message);
    if (!result.ok) {
      assert.equal(result.ok, false);
      assert.equal(result.code, 'ENVIRONMENT_MISMATCH', JSON.stringify(result));
      assert.ok(!result.message.includes(dbPath), 'mismatch error must not leak db path');
    }
  }
}

test('A01-P0-2 多进程并发冷启动：同环境全部成功，跨环境恰一方胜出且失败者稳定 ENVIRONMENT_MISMATCH', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-a01-cold-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  for (let round = 0; round < 5; round += 1) {
    const dbPath = path.join(dir, `mixed-${round}.sqlite`);
    const results = await runColdOpenBatch(dbPath, ['prod', 'dev', 'prod', 'dev', 'prod', 'dev']);
    assertNoSqliteFailure(results, dbPath);
    const winners = new Set(results.filter((item) => item.ok).map((item) => item.environment));
    assert.equal(winners.size, 1, `round ${round}: ${JSON.stringify(results)}`);
    const winner = Array.from(winners)[0];
    const losers = results.filter((item) => !item.ok);
    assert.equal(results.filter((item) => item.ok).length, 3, JSON.stringify(results));
    assert.equal(losers.length, 3, JSON.stringify(results));
    assert.ok(losers.every((item) => item.environment !== winner));
    const db = openDatabaseConnection(dbPath);
    try {
      const meta = db
        .prepare("SELECT value FROM ains_database_meta WHERE key = 'environment'")
        .get() as { value: string };
      assert.equal(meta.value, winner);
    } finally {
      db.close();
    }
  }

  for (let round = 0; round < 2; round += 1) {
    const dbPath = path.join(dir, `same-${round}.sqlite`);
    const results = await runColdOpenBatch(dbPath, Array(6).fill(' PROD '));
    assertNoSqliteFailure(results, dbPath);
    assert.ok(results.every((item) => item.ok), JSON.stringify(results));
    const db = openDatabaseConnection(dbPath);
    try {
      const meta = db
        .prepare("SELECT value FROM ains_database_meta WHERE key = 'environment'")
        .get() as { value: string };
      assert.equal(meta.value, 'prod');
    } finally {
      db.close();
    }
  }
});
