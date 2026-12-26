import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRootApp } from '../../apps/server/src/app.js';
import { modules as serverModules } from '../../.ains/generated/registry/server.js';
import { executionContractDigest } from '../../foundation/runtime/contracts/digest.js';
import { HttpError } from '../../foundation/runtime/core/errors.js';
import { createAuthTokenService } from '../../foundation/runtime/server/auth.js';
import { runSessionWorker } from '../../foundation/runtime/worker/session-loop.js';

const SCOPE = { tenantId: 'fp-tenant', appId: 'fp-app', userId: 'fp-user' };
const ALL_REFS = ['crawler.fetch@1', 'agent.analyze@1', 'business.persist@1'];

type Root = Awaited<ReturnType<typeof buildRootApp>>;

function userHeaders(root: Root, overrides: Partial<{
  sub: string;
  tenantId: string;
  appId: string;
  roles: Array<'user' | 'operator' | 'worker'>;
}> = {}) {
  return root.auth.authHeaders({
    sub: overrides.sub ?? SCOPE.userId,
    tenantId: overrides.tenantId ?? SCOPE.tenantId,
    appId: overrides.appId ?? SCOPE.appId,
    roles: overrides.roles ?? ['user'],
  });
}

function operatorHeaders(root: Root, overrides: { sub?: string; tenantId?: string; appId?: string } = {}) {
  return root.auth.authHeaders({
    sub: overrides.sub ?? 'fp-operator',
    tenantId: overrides.tenantId ?? SCOPE.tenantId,
    appId: overrides.appId ?? SCOPE.appId,
    roles: ['operator'],
  });
}

function workerHeaders(
  root: Root,
  overrides: { sub?: string; tenantId?: string; appId?: string } = {},
) {
  const principal = overrides.sub ?? 'fp-worker';
  return root.auth.authHeaders({
    sub: principal,
    principalId: principal,
    tenantId: overrides.tenantId ?? SCOPE.tenantId,
    appId: overrides.appId ?? SCOPE.appId,
    roles: ['worker'],
  });
}

async function openRoot(
  t: test.TestContext,
  options: Parameters<typeof buildRootApp>[0] extends infer P
    ? Partial<Omit<Extract<P, object>, 'modules'>>
    : never = {},
) {
  const root = await buildRootApp({
    modules: serverModules,
    dbPath: ':memory:',
    serveStatic: false,
    authSecret: 'first-principles-hardening-secret',
    sweepIntervalMs: false,
    ...options,
  });
  t.after(async () => {
    await root.close().catch(() => undefined);
  });
  return root;
}

async function registerReady(
  root: Root,
  refs: string[] = ALL_REFS,
  instanceId = 'fp-worker',
): Promise<string> {
  const headers = workerHeaders(root);
  const registered = await root.app.inject({
    method: 'POST',
    url: '/api/v2/worker-sessions',
    headers,
    payload: {
      instanceId,
      bootId: `boot-${instanceId}`,
      releaseId: 'local-build',
      maxConcurrency: 1,
      bindings: refs.map((ref) => ({
        ref,
        digestFormat: 'execution-v2',
        contractDigest: executionContractDigest(root.capabilities.getByRef(ref)),
      })),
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

async function poll(
  root: Root,
  sessionId: string,
  requestId: string,
  refs: string[] | undefined,
  waitMs = 0,
) {
  return root.app.inject({
    method: 'POST',
    url: `/api/v2/worker-sessions/${sessionId}/poll`,
    headers: workerHeaders(root),
    payload: {
      requestId,
      freeSlots: 1,
      ...(refs ? { refs } : {}),
      ...(waitMs > 0 ? { waitMs } : {}),
    },
  });
}

async function reportSuccess(
  root: Root,
  sessionId: string,
  task: { id: string; attempt: number; leaseToken: string },
  ref: string,
  output: Record<string, unknown>,
  usage?: Record<string, number>,
) {
  return root.app.inject({
    method: 'POST',
    url: `/api/v2/tasks/${task.id}/report`,
    headers: workerHeaders(root),
    payload: {
      sessionId,
      leaseToken: task.leaseToken,
      attempt: task.attempt,
      status: 'SUCCEEDED',
      output,
      execution: root.capabilities.getByRef(ref).runtime,
      ...(usage ? { usage } : {}),
    },
  });
}

async function createPendingExternalWrite(
  root: Root,
  clock: { advance(ms: number): void },
  businessKey: string,
) {
  const sessionId = await registerReady(root);
  const started = root.runtime.startProcess({
    workflowId: 'scrape-analyze-persist',
    version: 2,
    businessKey,
    context: SCOPE,
    input: {
      orderId: businessKey,
      sourceUrl: `https://example.com/orders/${encodeURIComponent(businessKey)}`,
    },
  }).process;

  const fetchPoll = await poll(root, sessionId, `${businessKey}-fetch`, ['crawler.fetch@1']);
  assert.equal(fetchPoll.statusCode, 200, fetchPoll.body);
  const fetchTask = fetchPoll.json().data.task;
  assert.ok(fetchTask);
  const fetchReport = await reportSuccess(
    root,
    sessionId,
    fetchTask,
    'crawler.fetch@1',
    { contentRef: `object://demo-content/${businessKey}/fetch.html` },
  );
  assert.equal(fetchReport.statusCode, 200, fetchReport.body);

  const analyzePoll = await poll(root, sessionId, `${businessKey}-analyze`, ['agent.analyze@1']);
  assert.equal(analyzePoll.statusCode, 200, analyzePoll.body);
  const analyzeTask = analyzePoll.json().data.task;
  assert.ok(analyzeTask);
  assert.equal(root.runtime.getResourceUsage(SCOPE)[0].reserved, 120);

  clock.advance(6_000);
  root.runtime.sweepTimeouts({ tenantId: SCOPE.tenantId, appId: SCOPE.appId });

  const pending = root.runtime.getProcessRecord(started.id, SCOPE);
  assert.equal(pending.state, 'PENDING_RECONCILIATION');
  assert.equal(pending.error?.code, 'OUTCOME_UNKNOWN');
  const usage = root.runtime.getResourceUsage(SCOPE)[0];
  assert.equal(usage.reserved, 0);
  assert.equal(usage.used, 0);
  const taskRow = root.db
    .prepare('SELECT state, reserved_tokens FROM tasks WHERE id = ?')
    .get(analyzeTask.id) as { state: string; reserved_tokens: number };
  assert.equal(taskRow.state, 'TIMED_OUT');
  assert.equal(taskRow.reserved_tokens, 0);

  const rows = root.db
    .prepare(
      `SELECT item_id, kind, evidence_json, status FROM reconciliation_items
       WHERE task_id = ? AND attempt = 1 ORDER BY kind`,
    )
    .all(analyzeTask.id) as Array<{
    item_id: string;
    kind: string;
    evidence_json: string;
    status: string;
  }>;
  assert.deepEqual(rows.map((row) => row.kind), ['OUTCOME_UNKNOWN', 'USAGE_UNKNOWN']);
  assert.ok(rows.every((row) => row.status === 'OPEN'));
  const usageRow = rows.find((row) => row.kind === 'USAGE_UNKNOWN');
  assert.ok(usageRow);
  assert.equal(JSON.parse(usageRow.evidence_json).reservedTokens, 120);
  return {
    sessionId,
    processId: started.id,
    analyzeTaskId: analyzeTask.id,
    outcomeItem: rows.find((row) => row.kind === 'OUTCOME_UNKNOWN')!,
    usageItem: usageRow,
  };
}

test('Pillar A: unified signed-token auth boundary, roles, CORS and config.js', async (t) => {
  const previousCors = process.env.AINS_CORS_ORIGINS;
  delete process.env.AINS_CORS_ORIGINS;
  t.after(() => {
    if (previousCors === undefined) delete process.env.AINS_CORS_ORIGINS;
    else process.env.AINS_CORS_ORIGINS = previousCors;
  });

  const root = await openRoot(t, { authSecret: 'pillar-a-secret' });

  const missing = await root.app.inject({ method: 'GET', url: '/api/processes' });
  assert.equal(missing.statusCode, 401);
  assert.equal(missing.json().code, 'AUTH_REQUIRED');

  const validToken = root.auth.issue({
    sub: SCOPE.userId,
    tenantId: SCOPE.tenantId,
    appId: SCOPE.appId,
    roles: ['user'],
  });
  const tampered = `${validToken.slice(0, -1)}${validToken.endsWith('a') ? 'b' : 'a'}`;
  const tamperedResponse = await root.app.inject({
    method: 'GET',
    url: '/api/processes',
    headers: { authorization: `Bearer ${tampered}` },
  });
  assert.equal(tamperedResponse.statusCode, 401);
  assert.equal(tamperedResponse.json().code, 'AUTH_INVALID_TOKEN');

  const expiredToken = root.auth.issue({
    sub: SCOPE.userId,
    tenantId: SCOPE.tenantId,
    appId: SCOPE.appId,
    roles: ['user'],
    exp: Math.floor(Date.now() / 1000) - 60,
  });
  const expiredResponse = await root.app.inject({
    method: 'GET',
    url: '/api/processes',
    headers: { authorization: `Bearer ${expiredToken}` },
  });
  assert.equal(expiredResponse.statusCode, 401);
  assert.equal(expiredResponse.json().code, 'AUTH_INVALID_TOKEN');

  const spoofedOnly = await root.app.inject({
    method: 'GET',
    url: '/api/processes',
    headers: {
      'x-user-id': 'admin',
      'x-tenant-id': SCOPE.tenantId,
      'x-app-id': SCOPE.appId,
    },
  });
  assert.equal(spoofedOnly.statusCode, 401);
  assert.equal(spoofedOnly.json().code, 'AUTH_REQUIRED');

  // Signed token claims remain authoritative even when legacy spoof headers are present.
  const created = await root.app.inject({
    method: 'POST',
    url: '/api/processes',
    headers: {
      ...userHeaders(root),
      'x-user-id': 'admin',
      'x-tenant-id': 'spoof-tenant',
      'x-app-id': 'spoof-app',
    },
    payload: {
      workflowId: 'scrape-analyze-persist',
      version: 2,
      businessKey: 'FP-AUTH-SCOPE',
      input: { orderId: 'FP-AUTH-SCOPE', sourceUrl: 'https://example.com/fp/auth-scope' },
    },
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().data.tenantId, SCOPE.tenantId);
  assert.equal(created.json().data.appId, SCOPE.appId);

  const userPreview = await root.app.inject({
    method: 'POST',
    url: '/api/v2/changes/preview',
    headers: userHeaders(root),
    payload: { action: 'pause', targetType: 'capability', targetId: 'agent.analyze@1' },
  });
  assert.equal(userPreview.statusCode, 403);
  assert.equal(userPreview.json().code, 'OPERATOR_FORBIDDEN');

  const userWorkerRegister = await root.app.inject({
    method: 'POST',
    url: '/api/v2/worker-sessions',
    headers: userHeaders(root),
    payload: {},
  });
  assert.equal(userWorkerRegister.statusCode, 403);
  assert.equal(userWorkerRegister.json().code, 'WORKER_FORBIDDEN');

  const operatorPreview = await root.app.inject({
    method: 'POST',
    url: '/api/v2/changes/preview',
    headers: operatorHeaders(root),
    payload: {
      action: 'pause',
      targetType: 'capability',
      targetId: 'agent.analyze@1',
      reason: 'operator preview',
    },
  });
  assert.equal(operatorPreview.statusCode, 200, operatorPreview.body);
  assert.equal(operatorPreview.json().data.allowed, true);

  const workerRegister = await root.app.inject({
    method: 'POST',
    url: '/api/v2/worker-sessions',
    headers: workerHeaders(root),
    payload: {
      instanceId: 'fp-auth-worker',
      bootId: 'boot-auth',
      releaseId: 'local-build',
      maxConcurrency: 1,
      bindings: ALL_REFS.map((ref) => ({
        ref,
        digestFormat: 'execution-v2',
        contractDigest: executionContractDigest(root.capabilities.getByRef(ref)),
      })),
    },
  });
  assert.equal(workerRegister.statusCode, 200, workerRegister.body);

  // CORS is off by default and only enabled for an explicit allowlist.
  const defaultCors = await root.app.inject({
    method: 'OPTIONS',
    url: '/api/health',
    headers: {
      origin: 'https://evil.example',
      'access-control-request-method': 'GET',
    },
  });
  assert.equal(defaultCors.headers['access-control-allow-origin'], undefined);

  const allowedRoot = await openRoot(t, {
    authSecret: 'pillar-a-cors-secret',
    corsOrigins: ['https://allowed.example'],
    webAuthToken: 'web-token-from-test',
    apiBaseUrl: 'https://api.example.test',
  });
  const allowedCors = await allowedRoot.app.inject({
    method: 'GET',
    url: '/api/health',
    headers: { origin: 'https://allowed.example' },
  });
  assert.equal(allowedCors.headers['access-control-allow-origin'], 'https://allowed.example');
  const deniedCors = await allowedRoot.app.inject({
    method: 'GET',
    url: '/api/health',
    headers: { origin: 'https://evil.example' },
  });
  assert.equal(deniedCors.headers['access-control-allow-origin'], undefined);

  const config = await allowedRoot.app.inject({ method: 'GET', url: '/config.js' });
  assert.equal(config.statusCode, 200);
  assert.match(String(config.headers['content-type']), /application\/javascript/);
  assert.equal(config.headers['cache-control'], 'no-store');
  const configMatch = /window\.__AINS_CONFIG__ = (\{.*\});/.exec(config.body);
  assert.ok(configMatch, config.body);
  const webConfig = JSON.parse(configMatch[1]) as {
    apiBaseUrl: string;
    authToken: string;
  };
  assert.equal(webConfig.apiBaseUrl, 'https://api.example.test');
  assert.equal(webConfig.authToken, 'web-token-from-test');
});

test('Pillar A: malformed tokens and missing auth return 401 identically in dev/test/prod', async () => {
  const nowIso = '2026-12-24T00:00:00.000Z';
  for (const environment of ['development', 'test', 'production']) {
    const root = await buildRootApp({
      modules: serverModules,
      dbPath: ':memory:',
      serveStatic: false,
      sweepIntervalMs: false,
      authSecret: 'pillar-a-env-secret',
      environment,
      now: () => new Date(nowIso),
    });
    try {
      const missing = await root.app.inject({ method: 'GET', url: '/api/processes' });
      assert.equal(missing.statusCode, 401, `${environment} missing: ${missing.body}`);
      assert.equal(missing.json().code, 'AUTH_REQUIRED');
      for (const authorization of [
        'Bearer garbage',
        'Bearer ains1.bad!.bad',
        'Bearer ains1.eyJzdWIiOiJ4In0.bad',
      ]) {
        const malformed = await root.app.inject({
          method: 'GET',
          url: '/api/processes',
          headers: { authorization },
        });
        assert.equal(malformed.statusCode, 401, `${environment} ${authorization}: ${malformed.body}`);
        assert.equal(malformed.json().code, 'AUTH_INVALID_TOKEN');
      }
      const nowSeconds = Math.floor(Date.parse(nowIso) / 1000);
      const expired = root.auth.issue({
        sub: SCOPE.userId,
        tenantId: SCOPE.tenantId,
        appId: SCOPE.appId,
        roles: ['user'],
        iat: nowSeconds - 120,
        exp: nowSeconds - 60,
      });
      const expiredResponse = await root.app.inject({
        method: 'GET',
        url: '/api/processes',
        headers: { authorization: `Bearer ${expired}` },
      });
      assert.equal(expiredResponse.statusCode, 401, `${environment} expired: ${expiredResponse.body}`);
      assert.equal(expiredResponse.json().code, 'AUTH_INVALID_TOKEN');
    } finally {
      await root.close().catch(() => undefined);
    }
  }
});

test('Pillar B: removed legacy and debug routes return 404 even with valid tokens', async (t) => {
  const root = await openRoot(t, { authSecret: 'pillar-b-secret' });
  const actors = [
    { role: 'user', headers: userHeaders(root) },
    { role: 'operator', headers: operatorHeaders(root) },
    { role: 'worker', headers: workerHeaders(root) },
  ];
  const attempts = [
    { method: 'POST' as const, url: '/api/tasks/poll', payload: {} },
    {
      method: 'POST' as const,
      url: '/api/tasks/t1/report',
      payload: { attempt: 1, status: 'SUCCEEDED', output: {} },
    },
    { method: 'GET' as const, url: '/api/debug/queue' },
  ];
  for (const actor of actors) {
    for (const attempt of attempts) {
      const response = await root.app.inject({
        ...attempt,
        headers: actor.headers,
      });
      assert.equal(
        response.statusCode,
        404,
        `${actor.role} ${attempt.method} ${attempt.url}: ${response.body}`,
      );
    }
  }
});

test('Pillar C: idle polls write nothing, long-poll wakes on enqueue and workspace cleans bounded batches', async (t) => {
  const clock = { current: new Date('2026-12-24T00:00:00.000Z') };
  const root = await openRoot(t, {
    authSecret: 'pillar-c-secret',
    now: () => clock.current,
  });
  const sessionId = await registerReady(root);
  const database = root.db;

  const totalChanges = () =>
    Number((database.prepare('SELECT total_changes() AS n').get() as { n: number }).n);
  const receiptsCount = () =>
    Number(
      (
        database.prepare('SELECT COUNT(*) AS n FROM request_receipts').get() as { n: number }
      ).n,
    );
  const eventsCount = () =>
    Number((database.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n);
  const sessionRow = () =>
    database
      .prepare('SELECT status, last_seq, last_seen_at, updated_at FROM worker_sessions WHERE session_id = ?')
      .get(sessionId) as Record<string, unknown>;

  const beforeWrites = totalChanges();
  const beforeReceipts = receiptsCount();
  const beforeEvents = eventsCount();
  const beforeSession = sessionRow();

  for (let index = 0; index < 4; index += 1) {
    const idle = await poll(root, sessionId, `idle-poll-${index}`, ['crawler.fetch@1']);
    assert.equal(idle.statusCode, 200, idle.body);
    assert.equal(idle.json().data.task, null);
  }
  const idleWait = await poll(root, sessionId, 'idle-wait', ['crawler.fetch@1'], 30);
  assert.equal(idleWait.statusCode, 200, idleWait.body);
  assert.equal(idleWait.json().data.task, null);

  assert.equal(totalChanges(), beforeWrites, 'idle poll/wait must not write SQLite rows');
  assert.equal(receiptsCount(), beforeReceipts, 'idle poll must not create request receipts');
  assert.equal(eventsCount(), beforeEvents);
  assert.deepEqual(sessionRow(), beforeSession);

  // A concurrent long-poll wakes immediately when work is enqueued in the same scope.
  const waitStarted = Date.now();
  const waiting = poll(root, sessionId, 'wake-poll', ['crawler.fetch@1'], 5_000);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const enqueueStarted = Date.now();
  root.runtime.startProcess({
    workflowId: 'scrape-analyze-persist',
    version: 2,
    businessKey: 'FP-WAKE-1',
    context: SCOPE,
    input: { orderId: 'FP-WAKE-1', sourceUrl: 'https://example.com/fp/wake-1' },
  });
  const woke = await waiting;
  const wakeElapsed = Date.now() - enqueueStarted;
  assert.equal(woke.statusCode, 200, woke.body);
  const leased = woke.json().data.task;
  assert.ok(leased);
  assert.equal(leased.stepId, 'fetch');
  assert.ok(wakeElapsed < 1_000, `long-poll wake took ${wakeElapsed}ms`);
  assert.ok(Date.now() - waitStarted < 1_000, 'long-poll should not wait for its timeout');

  // Bounded expired cleanup removes only expired rows in requested batch sizes.
  const expiredAt = new Date(clock.current.getTime() - 1_000).toISOString();
  const futureAt = new Date(clock.current.getTime() + 600_000).toISOString();
  const insertReceipt = database.prepare(
    `INSERT INTO request_receipts
      (environment, tenant_id, app_id, principal_id, action, request_id,
       request_digest, response_json, expires_at, created_at)
     VALUES ('local', ?, ?, 'cleanup-worker', 'session.poll', ?, 'digest', '{}', ?, ?)`,
  );
  const insertPreview = database.prepare(
    `INSERT INTO change_previews
      (preview_id, environment, tenant_id, app_id, actor, action, target_type,
       target_id, params_json, blockers_json, base_revision, expires_at, created_at,
       consumed_at, consumed_command_id)
     VALUES (?, 'local', ?, ?, 'operator', 'pause', 'capability', 'agent.analyze@1',
       '{}', NULL, 0, ?, ?, NULL, NULL)`,
  );
  for (let index = 0; index < 5; index += 1) {
    insertReceipt.run(
      SCOPE.tenantId,
      SCOPE.appId,
      `expired-receipt-${index}`,
      expiredAt,
      expiredAt,
    );
    insertPreview.run(
      `expired-preview-${index}`,
      SCOPE.tenantId,
      SCOPE.appId,
      expiredAt,
      expiredAt,
    );
  }
  insertReceipt.run(SCOPE.tenantId, SCOPE.appId, 'live-receipt', futureAt, expiredAt);
  insertPreview.run('live-preview', SCOPE.tenantId, SCOPE.appId, futureAt, expiredAt);

  const expiredReceiptCount = () =>
    Number(
      (
        database
          .prepare(
            "SELECT COUNT(*) AS n FROM request_receipts WHERE request_id LIKE 'expired-receipt-%'",
          )
          .get() as { n: number }
      ).n,
    );
  const expiredPreviewCount = () =>
    Number(
      (
        database
          .prepare(
            "SELECT COUNT(*) AS n FROM change_previews WHERE preview_id LIKE 'expired-preview-%'",
          )
          .get() as { n: number }
      ).n,
    );

  assert.deepEqual(root.sessions.cleanupExpired({ limit: 2 }), {
    requestReceipts: 2,
    changePreviews: 2,
  });
  assert.equal(expiredReceiptCount(), 3);
  assert.equal(expiredPreviewCount(), 3);
  assert.deepEqual(root.sessions.cleanupExpired({ limit: 2 }), {
    requestReceipts: 2,
    changePreviews: 2,
  });
  assert.equal(expiredReceiptCount(), 1);
  assert.equal(expiredPreviewCount(), 1);
  assert.deepEqual(root.sessions.cleanupExpired({ limit: 100 }), {
    requestReceipts: 1,
    changePreviews: 1,
  });
  assert.equal(expiredReceiptCount(), 0);
  assert.equal(expiredPreviewCount(), 0);
  assert.deepEqual(root.sessions.cleanupExpired(), { requestReceipts: 0, changePreviews: 0 });
  assert.equal(
    (
      database
        .prepare("SELECT COUNT(*) AS n FROM request_receipts WHERE request_id = 'live-receipt'")
        .get() as { n: number }
    ).n,
    1,
  );
  assert.equal(
    (
      database
        .prepare("SELECT COUNT(*) AS n FROM change_previews WHERE preview_id = 'live-preview'")
        .get() as { n: number }
    ).n,
    1,
  );
});

test('Pillar C: runSessionWorker clean stop aborts in-flight long-poll and closes the session', async () => {
  const auth = createAuthTokenService({ secret: 'pillar-c-worker-secret' });
  const signedWorkerToken = auth.issue({
    sub: 'fp-worker',
    principalId: 'fp-worker',
    tenantId: SCOPE.tenantId,
    appId: SCOPE.appId,
    roles: ['worker'],
  });
  let stopped = false;
  const calls: string[] = [];
  let pollAbortObserved = false;
  let closeBody: Record<string, unknown> | undefined;
  let markPollStarted!: () => void;
  const pollStarted = new Promise<void>((resolve) => {
    markPollStarted = resolve;
  });

  const jsonResponse = (data: unknown, status = 200) =>
    new Response(JSON.stringify({ status: status === 200 ? 0 : status, msg: 'ok', data }), {
      status,
      headers: { 'content-type': 'application/json' },
    });

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url}`);
    if (url.endsWith('/api/v2/worker-sessions') && method === 'POST') {
      return jsonResponse({ sessionId: 'fp-session', generation: 1, maxConcurrency: 1 });
    }
    if (url.endsWith('/heartbeat') && method === 'PUT') {
      return jsonResponse({
        observedAt: new Date().toISOString(),
        sessionId: 'fp-session',
        generation: 1,
        seq: 1,
        state: 'ONLINE',
        online: true,
        freeSlots: 1,
        heartbeatIntervalMs: 5_000,
        onlineTtlMs: 15_000,
        expireTtlMs: 30_000,
      });
    }
    if (url.endsWith('/poll') && method === 'POST') {
      markPollStarted();
      return await new Promise<Response>((_resolve, reject) => {
        const abort = () => {
          pollAbortObserved = true;
          reject(new Error('poll aborted'));
        };
        const signal = init?.signal;
        if (signal?.aborted) abort();
        else signal?.addEventListener('abort', abort, { once: true });
      });
    }
    if (url.endsWith('/close') && method === 'POST') {
      closeBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return jsonResponse({
        sessionId: 'fp-session',
        state: 'CLOSED',
        closedAt: new Date().toISOString(),
      });
    }
    throw new Error(`unexpected ${method} ${url}`);
  }) as typeof fetch;

  const run = runSessionWorker({
    config: {
      baseUrl: 'http://127.0.0.1:9',
      tenantId: SCOPE.tenantId,
      appId: SCOPE.appId,
      instanceId: 'fp-stop-worker',
      bootId: 'fp-stop-boot',
      releaseId: 'local-build',
      token: signedWorkerToken,
      heartbeatIntervalMs: 60_000,
    },
    bindings: [
      {
        ref: 'crawler.fetch@1',
        digestFormat: 'execution-v2',
        contractDigest: '0'.repeat(64),
      },
    ],
    executeTask: () => ({ output: {} }),
    fetchImpl,
    shouldStop: () => stopped,
    logger: { log() {}, warn() {} },
  });

  await pollStarted;
  stopped = true;
  await run;

  assert.equal(pollAbortObserved, true, 'in-flight long-poll signal must be aborted');
  assert.ok(closeBody, 'worker must send session close on clean stop');
  assert.equal(closeBody.reason, 'worker_shutdown');
  assert.equal(closeBody.generation, 1);
  assert.ok(
    calls.some((entry) => entry === 'POST http://127.0.0.1:9/api/v2/worker-sessions/fp-session/close'),
    JSON.stringify(calls),
  );
});

test('Pillar D: EXTERNAL_WRITE timeout enters PENDING_RECONCILIATION and conserves quota', async (t) => {
  const clockState = { current: new Date('2026-12-24T00:00:00.000Z') };
  const clock = {
    advance(ms: number) {
      clockState.current = new Date(clockState.current.getTime() + ms);
    },
  };
  const root = await openRoot(t, {
    authSecret: 'pillar-d-timeout-secret',
    now: () => clockState.current,
  });
  const pending = await createPendingExternalWrite(root, clock, 'FP-D-TIMEOUT');
  assert.equal(pending.outcomeItem.status, 'OPEN');
  assert.equal(pending.usageItem.status, 'OPEN');

  const plainUser = await root.app.inject({
    method: 'POST',
    url: `/api/v2/reconciliation/${pending.outcomeItem.item_id}/resolve`,
    headers: userHeaders(root),
    payload: { resolution: 'CONFIRMED_FAILED' },
  });
  assert.equal(plainUser.statusCode, 403);
  assert.equal(plainUser.json().code, 'OPERATOR_FORBIDDEN');
  const stillOpen = root.db
    .prepare('SELECT status FROM reconciliation_items WHERE item_id = ?')
    .get(pending.outcomeItem.item_id) as { status: string };
  assert.equal(stillOpen.status, 'OPEN');
});

test('Pillar D: CONFIRMED_SUCCEEDED advances the workflow and completes it', async (t) => {
  const clockState = { current: new Date('2026-12-24T00:00:00.000Z') };
  const clock = {
    advance(ms: number) {
      clockState.current = new Date(clockState.current.getTime() + ms);
    },
  };
  const root = await openRoot(t, {
    authSecret: 'pillar-d-succeeded-secret',
    now: () => clockState.current,
  });
  const pending = await createPendingExternalWrite(root, clock, 'FP-D-SUCCEEDED');
  const analysisOutput = {
    analysisRef: 'object://demo-analysis/fp-d/analysis.json',
    summary: 'reconciled success',
    score: 92,
  };

  const resolved = await root.app.inject({
    method: 'POST',
    url: `/api/v2/reconciliation/${pending.outcomeItem.item_id}/resolve`,
    headers: operatorHeaders(root),
    payload: {
      resolution: 'CONFIRMED_SUCCEEDED',
      output: analysisOutput,
      reason: 'external write confirmed',
      idempotencyKey: 'fp-succeeded-1',
    },
  });
  assert.equal(resolved.statusCode, 200, resolved.body);
  const resolvedData = resolved.json().data;
  assert.equal(resolvedData.idempotent, false);
  assert.equal(resolvedData.item.status, 'RESOLVED');
  assert.equal(resolvedData.item.resolution, 'CONFIRMED_SUCCEEDED');
  assert.equal(resolvedData.process.state, 'RUNNING');
  assert.equal(resolvedData.process.currentStep, 'save');

  const eventsBeforeReplay = Number(
    (root.db.prepare('SELECT COUNT(*) AS n FROM events WHERE process_id = ?').get(pending.processId) as { n: number }).n,
  );
  const usageBeforeReplay = root.runtime.getResourceUsage(SCOPE)[0];
  const replay = await root.app.inject({
    method: 'POST',
    url: `/api/v2/reconciliation/${pending.outcomeItem.item_id}/resolve`,
    headers: operatorHeaders(root),
    payload: {
      resolution: 'CONFIRMED_SUCCEEDED',
      output: analysisOutput,
      reason: 'external write confirmed',
      idempotencyKey: 'fp-succeeded-1',
    },
  });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.json().data.idempotent, true);
  assert.equal(
    Number(
      (
        root.db
          .prepare('SELECT COUNT(*) AS n FROM events WHERE process_id = ?')
          .get(pending.processId) as { n: number }
      ).n,
    ),
    eventsBeforeReplay,
  );
  assert.deepEqual(root.runtime.getResourceUsage(SCOPE)[0], usageBeforeReplay);

  const savePoll = await poll(root, pending.sessionId, 'fp-succeeded-save', ['business.persist@1']);
  assert.equal(savePoll.statusCode, 200, savePoll.body);
  const saveTask = savePoll.json().data.task;
  assert.ok(saveTask);
  assert.equal(saveTask.stepId, 'save');
  const saveReport = await reportSuccess(
    root,
    pending.sessionId,
    saveTask,
    'business.persist@1',
    { recordId: 'rec-fp-d', persistedAt: clockState.current.toISOString() },
  );
  assert.equal(saveReport.statusCode, 200, saveReport.body);
  assert.equal(root.runtime.getProcessRecord(pending.processId, SCOPE).state, 'COMPLETED');
});

test('Pillar D: CONFIRMED_FAILED fails without quota leak, replay is idempotent and conflicts return 409', async (t) => {
  const clockState = { current: new Date('2026-12-24T00:00:00.000Z') };
  const clock = {
    advance(ms: number) {
      clockState.current = new Date(clockState.current.getTime() + ms);
    },
  };
  const root = await openRoot(t, {
    authSecret: 'pillar-d-failed-secret',
    now: () => clockState.current,
  });
  const pending = await createPendingExternalWrite(root, clock, 'FP-D-FAILED');
  const payload = {
    resolution: 'CONFIRMED_FAILED',
    error: {
      code: 'CONFIRMED_LOST',
      message: 'external write confirmed failed',
      retryable: false,
    },
    reason: 'confirmed lost',
    idempotencyKey: 'fp-failed-1',
  };

  const resolved = await root.app.inject({
    method: 'POST',
    url: `/api/v2/reconciliation/${pending.outcomeItem.item_id}/resolve`,
    headers: operatorHeaders(root),
    payload,
  });
  assert.equal(resolved.statusCode, 200, resolved.body);
  const resolvedData = resolved.json().data;
  assert.equal(resolvedData.idempotent, false);
  assert.equal(resolvedData.item.resolution, 'CONFIRMED_FAILED');
  assert.equal(resolvedData.process.state, 'FAILED');
  assert.equal(resolvedData.process.error?.code, 'CONFIRMED_LOST');
  const usageAfter = root.runtime.getResourceUsage(SCOPE)[0];
  assert.equal(usageAfter.reserved, 0);
  assert.equal(usageAfter.used, 0);
  const task = root.db
    .prepare('SELECT state, reserved_tokens FROM tasks WHERE id = ?')
    .get(pending.analyzeTaskId) as { state: string; reserved_tokens: number };
  assert.equal(task.state, 'FAILED');
  assert.equal(task.reserved_tokens, 0);

  const eventCount = () =>
    Number(
      (
        root.db
          .prepare('SELECT COUNT(*) AS n FROM events WHERE process_id = ?')
          .get(pending.processId) as { n: number }
      ).n,
    );
  const eventsBefore = eventCount();
  const replay = await root.app.inject({
    method: 'POST',
    url: `/api/v2/reconciliation/${pending.outcomeItem.item_id}/resolve`,
    headers: operatorHeaders(root),
    payload,
  });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.json().data.idempotent, true);
  assert.equal(replay.json().data.process.state, 'FAILED');
  assert.equal(eventCount(), eventsBefore);
  assert.deepEqual(root.runtime.getResourceUsage(SCOPE)[0], usageAfter);

  const conflict = await root.app.inject({
    method: 'POST',
    url: `/api/v2/reconciliation/${pending.outcomeItem.item_id}/resolve`,
    headers: operatorHeaders(root),
    payload: { resolution: 'RETRY', reason: 'conflicting resolution' },
  });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().code, 'RECONCILIATION_CONFLICT');
  assert.equal(eventCount(), eventsBefore);
});

test('Pillar D: RETRY re-enqueues a fresh attempt and wakes a waiting worker', async (t) => {
  const clockState = { current: new Date('2026-12-24T00:00:00.000Z') };
  const clock = {
    advance(ms: number) {
      clockState.current = new Date(clockState.current.getTime() + ms);
    },
  };
  const root = await openRoot(t, {
    authSecret: 'pillar-d-retry-secret',
    now: () => clockState.current,
  });
  const pending = await createPendingExternalWrite(root, clock, 'FP-D-RETRY');

  const waiting = poll(root, pending.sessionId, 'fp-retry-wait', ['agent.analyze@1'], 5_000);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const resolveStarted = Date.now();
  const resolved = await root.app.inject({
    method: 'POST',
    url: `/api/v2/reconciliation/${pending.outcomeItem.item_id}/resolve`,
    headers: operatorHeaders(root),
    payload: {
      resolution: 'RETRY',
      reason: 'retry external write',
      idempotencyKey: 'fp-retry-1',
    },
  });
  assert.equal(resolved.statusCode, 200, resolved.body);
  const resolvedData = resolved.json().data;
  assert.equal(resolvedData.item.resolution, 'RETRY');
  assert.equal(resolvedData.process.state, 'RUNNING');
  assert.equal(resolvedData.process.currentStep, 'analyze');

  const woke = await waiting;
  const wakeElapsed = Date.now() - resolveStarted;
  assert.equal(woke.statusCode, 200, woke.body);
  const retryTask = woke.json().data.task;
  assert.ok(retryTask, 'RETRY must wake the waiting worker with a fresh attempt');
  assert.equal(retryTask.processId, pending.processId);
  assert.equal(retryTask.stepId, 'analyze');
  assert.equal(retryTask.attempt, 2);
  assert.notEqual(retryTask.id, pending.analyzeTaskId);
  assert.ok(wakeElapsed < 1_000, `waiting worker wake took ${wakeElapsed}ms`);

  const rows = (root.db
    .prepare(
      `SELECT attempt, state FROM tasks
       WHERE process_id = ? AND step_id = 'analyze' ORDER BY attempt ASC`,
    )
    .all(pending.processId) as Array<{ attempt: number; state: string }>).map((row) => ({
    attempt: row.attempt,
    state: row.state,
  }));
  assert.deepEqual(rows, [
    { attempt: 1, state: 'TIMED_OUT' },
    { attempt: 2, state: 'LEASED' },
  ]);
});

test('Pillar E: non-production error boundary hides internal details while HttpError stays structured', async (t) => {
  for (const environment of ['development', 'test']) {
    const root = await openRoot(t, { authSecret: 'pillar-e-secret', environment });
    root.app.get('/api/_test/unhandled', async () => {
      throw new Error(`SQLITE_ERROR: no such table secret_credentials; at Object.stack ${environment}`);
    });
    root.app.get('/api/_test/http-error', async () => {
      throw new HttpError(409, 'STRUCTURED_CONFLICT', 'structured conflict message');
    });
    root.app.get('/api/_test/bad-request', async () => {
      throw new HttpError(400, 'BAD_REQUEST_TEST', 'bad request test message');
    });

    const unhandled = await root.app.inject({ method: 'GET', url: '/api/_test/unhandled' });
    assert.equal(unhandled.statusCode, 500, unhandled.body);
    assert.deepEqual(unhandled.json(), {
      status: 500,
      code: 'INTERNAL_ERROR',
      msg: 'Internal server error',
    });
    for (const secret of ['SQLITE_ERROR', 'secret_credentials', 'Object.stack']) {
      assert.equal(unhandled.body.includes(secret), false, `leaked ${secret}`);
    }

    const structured = await root.app.inject({ method: 'GET', url: '/api/_test/http-error' });
    assert.equal(structured.statusCode, 409, structured.body);
    assert.deepEqual(structured.json(), {
      status: 409,
      code: 'STRUCTURED_CONFLICT',
      msg: 'structured conflict message',
    });

    const badRequest = await root.app.inject({ method: 'GET', url: '/api/_test/bad-request' });
    assert.equal(badRequest.statusCode, 400, badRequest.body);
    assert.deepEqual(badRequest.json(), {
      status: 400,
      code: 'BAD_REQUEST_TEST',
      msg: 'bad request test message',
    });
  }
});

test('Regression 1: CONFIRMED_SUCCEEDED with invalid output returns 422 with zero DB mutations and allows valid replay', async (t) => {
  let nowMs = Date.parse('2026-12-24T04:00:00.000Z');
  const clock = { advance(ms: number) { nowMs += ms; } };
  const root = await openRoot(t, {
    authSecret: 'regression-1-secret',
    now: () => new Date(nowMs),
  });
  const pending = await createPendingExternalWrite(root, clock, 'REG-INVALID-OUTPUT-1');

  // Replay with invalid output (missing required fields for agent.analyze@1 outputSchema).
  const invalid = await root.app.inject({
    method: 'POST',
    url: `/api/v2/reconciliation/${encodeURIComponent(pending.outcomeItem.item_id)}/resolve`,
    headers: operatorHeaders(root),
    payload: {
      resolution: 'CONFIRMED_SUCCEEDED',
      output: { summary: 12345 },
      reason: 'bad operator payload',
    },
  });
  assert.equal(invalid.statusCode, 422, invalid.body);
  assert.equal(invalid.json().code, 'CONTRACT_VIOLATION');

  // Verify ZERO DB state changes: process remains PENDING_RECONCILIATION, both items stay OPEN, task stays TIMED_OUT.
  assert.equal(root.runtime.getProcessRecord(pending.processId, SCOPE).state, 'PENDING_RECONCILIATION');
  const itemsAfterInvalid = (root.db
    .prepare('SELECT kind, status FROM reconciliation_items WHERE task_id = ? ORDER BY kind')
    .all(pending.analyzeTaskId) as Array<{ kind: string; status: string }>).map((row) => ({ kind: row.kind, status: row.status }));
  assert.deepEqual(itemsAfterInvalid, [
    { kind: 'OUTCOME_UNKNOWN', status: 'OPEN' },
    { kind: 'USAGE_UNKNOWN', status: 'OPEN' },
  ]);
  const taskAfterInvalid = root.db
    .prepare('SELECT state FROM tasks WHERE id = ?')
    .get(pending.analyzeTaskId) as { state: string };
  assert.equal(taskAfterInvalid.state, 'TIMED_OUT');

  // Subsequent replay with valid output succeeds and completes the workflow.
  const valid = await root.app.inject({
    method: 'POST',
    url: `/api/v2/reconciliation/${encodeURIComponent(pending.outcomeItem.item_id)}/resolve`,
    headers: operatorHeaders(root),
    payload: {
      resolution: 'CONFIRMED_SUCCEEDED',
      output: {
        analysisRef: 'object://demo-analysis/reg1.json',
        summary: 'replayed valid output',
        score: 91,
      },
      reason: 'corrected operator payload',
    },
  });
  assert.equal(valid.statusCode, 200, valid.body);
  assert.equal(valid.json().data.item.status, 'RESOLVED');
  assert.equal(valid.json().data.process.state, 'RUNNING');

  const savePoll = await poll(root, pending.sessionId, 'reg1-save', ['business.persist@1']);
  assert.equal(savePoll.statusCode, 200, savePoll.body);
  const saveTask = savePoll.json().data.task;
  assert.ok(saveTask);
  const saveReport = await reportSuccess(root, pending.sessionId, saveTask, 'business.persist@1', {
    recordId: 'rec-reg1',
    persistedAt: new Date(nowMs).toISOString(),
  });
  assert.equal(saveReport.statusCode, 200, saveReport.body);
  assert.equal(root.runtime.getProcessRecord(pending.processId, SCOPE).state, 'COMPLETED');
});

test('Regression 2: OUTCOME_UNKNOWN auto-settles USAGE_UNKNOWN and USAGE_UNKNOWN forbids RETRY or workflow takeover', async (t) => {
  let nowMs = Date.parse('2026-12-24T05:00:00.000Z');
  const clock = { advance(ms: number) { nowMs += ms; } };
  const root = await openRoot(t, {
    authSecret: 'regression-2-secret',
    now: () => new Date(nowMs),
  });

  // Part A: Resolving OUTCOME_UNKNOWN automatically settles paired USAGE_UNKNOWN in the same transaction.
  const pendingA = await createPendingExternalWrite(root, clock, 'REG-PAIR-AUTO-1');
  const resolvedOutcome = await root.app.inject({
    method: 'POST',
    url: `/api/v2/reconciliation/${encodeURIComponent(pendingA.outcomeItem.item_id)}/resolve`,
    headers: operatorHeaders(root),
    payload: { resolution: 'CONFIRMED_FAILED', reason: 'upstream rejected' },
  });
  assert.equal(resolvedOutcome.statusCode, 200, resolvedOutcome.body);
  const usageRowA = root.db
    .prepare('SELECT status, resolution_json FROM reconciliation_items WHERE item_id = ?')
    .get(pendingA.usageItem.item_id) as { status: string; resolution_json: string };
  assert.equal(usageRowA.status, 'RESOLVED');
  const usageResolutionA = JSON.parse(usageRowA.resolution_json) as Record<string, unknown>;
  assert.equal(usageResolutionA.resolution, 'CONFIRMED_FAILED');
  assert.equal(usageResolutionA.linkedItemId, pendingA.outcomeItem.item_id);
  assert.equal(usageResolutionA.autoSettled, true);

  // Replaying the same resolution on the auto-settled USAGE_UNKNOWN item is idempotent (200), not 409.
  const replayUsageA = await root.app.inject({
    method: 'POST',
    url: `/api/v2/reconciliation/${encodeURIComponent(pendingA.usageItem.item_id)}/resolve`,
    headers: operatorHeaders(root),
    payload: { resolution: 'CONFIRMED_FAILED', reason: 'upstream rejected' },
  });
  assert.equal(replayUsageA.statusCode, 200, replayUsageA.body);
  assert.equal(replayUsageA.json().data.idempotent, true);

  // Part B: Direct RETRY on USAGE_UNKNOWN is forbidden (400) and cannot enqueue a 2nd attempt or brick OUTCOME_UNKNOWN.
  const rootB = await openRoot(t, { authSecret: 'regression-2b-secret', now: () => new Date(nowMs) });
  const pendingB = await createPendingExternalWrite(rootB, clock, 'REG-USAGE-GUARD-1');
  const retryUsage = await rootB.app.inject({
    method: 'POST',
    url: `/api/v2/reconciliation/${encodeURIComponent(pendingB.usageItem.item_id)}/resolve`,
    headers: operatorHeaders(rootB),
    payload: { resolution: 'RETRY', reason: 'should be rejected' },
  });
  assert.equal(retryUsage.statusCode, 400, retryUsage.body);
  assert.equal(retryUsage.json().code, 'USAGE_RECONCILIATION_RETRY_FORBIDDEN');
  const attemptsAfterRetry = rootB.db
    .prepare(`SELECT COUNT(*) AS count FROM tasks WHERE process_id = ? AND step_id = 'analyze'`)
    .get(pendingB.processId) as { count: number };
  assert.equal(attemptsAfterRetry.count, 1);
  assert.equal(rootB.runtime.getProcessRecord(pendingB.processId, SCOPE).state, 'PENDING_RECONCILIATION');

  // Usage-only settlement on USAGE_UNKNOWN leaves OUTCOME_UNKNOWN OPEN and process PENDING_RECONCILIATION.
  const settleUsage = await rootB.app.inject({
    method: 'POST',
    url: `/api/v2/reconciliation/${encodeURIComponent(pendingB.usageItem.item_id)}/resolve`,
    headers: operatorHeaders(rootB),
    payload: { resolution: 'CONFIRMED_FAILED', reason: 'zero usage confirmed' },
  });
  assert.equal(settleUsage.statusCode, 200, settleUsage.body);
  assert.equal(rootB.runtime.getProcessRecord(pendingB.processId, SCOPE).state, 'PENDING_RECONCILIATION');
  const outcomeRowB = rootB.db
    .prepare('SELECT status FROM reconciliation_items WHERE item_id = ?')
    .get(pendingB.outcomeItem.item_id) as { status: string };
  assert.equal(outcomeRowB.status, 'OPEN');
});

test('Regression 3: /config.js token is user-only with finite exp and OperationsPage has no x-user-id dependency', async (t) => {
  const secret = 'regression-3-secret';
  const nowSec = Math.floor(Date.now() / 1000);
  const root = await openRoot(t, {
    authSecret: secret,
    webAuthToken: createAuthTokenService({ secret }).issue({
      sub: 'local-user',
      tenantId: SCOPE.tenantId,
      appId: SCOPE.appId,
      roles: ['user'],
      exp: nowSec + 12 * 60 * 60,
    }),
  });

  const configRes = await root.app.inject({ method: 'GET', url: '/config.js' });
  assert.equal(configRes.statusCode, 200, configRes.body);
  const match = configRes.body.match(/"authToken":"(ains1\.[^"]+)"/);
  assert.ok(match, `expected authToken in /config.js: ${configRes.body}`);
  const token = match[1];
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as {
    roles: string[];
    exp?: number;
    iat: number;
  };
  assert.deepEqual(claims.roles, ['user']);
  assert.equal(claims.roles.includes('operator'), false);
  assert.equal(typeof claims.exp, 'number');
  assert.ok((claims.exp as number) > claims.iat);

  // Operator endpoint rejects the /config.js user token with 403 and accepts a real operator Bearer token.
  const previewAsUser = await root.app.inject({
    method: 'POST',
    url: '/api/v2/changes/preview',
    headers: { authorization: `Bearer ${token}` },
    payload: { action: 'pause', targetType: 'capability', targetId: 'agent.analyze@1' },
  });
  assert.equal(previewAsUser.statusCode, 403, previewAsUser.body);

  const previewAsOperator = await root.app.inject({
    method: 'POST',
    url: '/api/v2/changes/preview',
    headers: operatorHeaders(root),
    payload: { action: 'pause', targetType: 'capability', targetId: 'agent.analyze@1' },
  });
  assert.equal(previewAsOperator.statusCode, 200, previewAsOperator.body);

  // Static verification: OperationsPage.tsx no longer uses x-user-id and server main mints exp.
  const opsSrc = fs.readFileSync(path.resolve('modules/governance/frontend/pages/OperationsPage.tsx'), 'utf8');
  assert.equal(opsSrc.includes('x-user-id'), false);
  assert.equal(opsSrc.includes('Bearer '), true);
  const serverMainSrc = fs.readFileSync(path.resolve('apps/server/src/main.ts'), 'utf8');
  assert.equal(serverMainSrc.includes('exp:'), true);
});

test('Regression 4: AINS_WORKER_TOKEN works without AINS_AUTH_SECRET and Vite proxies /config.js', async (t) => {
  const root = await openRoot(t, { authSecret: 'regression-4-secret' });
  const scopedWorkerToken = root.auth.issue({
    sub: 'scoped-worker',
    principalId: 'scoped-worker',
    tenantId: SCOPE.tenantId,
    appId: SCOPE.appId,
    roles: ['worker'],
    releases: ['local-build'],
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const binding = {
    ref: 'crawler.fetch@1',
    digestFormat: 'execution-v2',
    contractDigest: executionContractDigest(root.capabilities.getByRef('crawler.fetch@1')),
  };
  const registerRes = await root.app.inject({
    method: 'POST',
    url: '/api/v2/worker-sessions',
    headers: { authorization: `Bearer ${scopedWorkerToken}` },
    payload: {
      instanceId: 'scoped-worker-1',
      bootId: 'boot-scoped-1',
      releaseId: 'local-build',
      maxConcurrency: 1,
      bindings: [binding],
    },
  });
  assert.equal(registerRes.statusCode, 200, registerRes.body);

  // Verify worker entry supports AINS_WORKER_TOKEN without AINS_AUTH_SECRET, dev launcher strips AINS_AUTH_SECRET from worker, and Vite proxies /config.js.
  for (const workerFile of ['apps/worker/src/main.ts', 'templates/application/apps/worker/src/main.ts']) {
    const src = fs.readFileSync(path.resolve(workerFile), 'utf8');
    assert.equal(src.includes('AINS_WORKER_TOKEN'), true, workerFile);
  }
  for (const devFile of ['scripts/dev.mjs', 'templates/application/scripts/dev.mjs']) {
    const src = fs.readFileSync(path.resolve(devFile), 'utf8');
    assert.equal(src.includes('AINS_WORKER_TOKEN'), true, devFile);
    assert.equal(src.includes('delete workerEnv.AINS_AUTH_SECRET'), true, devFile);
  }
  for (const viteFile of ['apps/web/vite.config.ts', 'templates/application/apps/web/vite.config.ts']) {
    const src = fs.readFileSync(path.resolve(viteFile), 'utf8');
    assert.equal(src.includes("'/config.js'"), true, viteFile);
  }
});
