import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { buildRootApp } from '../../apps/server/src/app.js';
import { startConsole, type ConsoleOptions } from '../../apps/server/src/console.js';
import { modules } from '../../.ains/generated/registry/server.js';
import { openDatabaseConnection } from '../../foundation/runtime/server/database.js';
import type { DeploymentAdapter } from '../../foundation/console/contracts/adapters.js';

const T0 = '2026-12-24T00:00:00.000Z';
const scope = { tenantId: 'demo-tenant', appId: 'demo-app' };
const SENSITIVE_ERROR =
  'socket /private/secret/host:5432 token=abc123 refused';

async function freePort(): Promise<string> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  server.close();
  await once(server, 'close');
  return String(address.port);
}

function token(): string {
  return randomBytes(32).toString('base64url');
}

async function setup(
  t: TestContext,
  options: {
    extraEnv?: Record<string, string | undefined>;
    consoleOptions?: ConsoleOptions;
    fileDb?: boolean;
    rootEnvironment?: string;
    assetsRootDir?: string;
    beforeStart?: (root: Awaited<ReturnType<typeof buildRootApp>>) => void;
  } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-console-s02-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokens = {
    viewer: token(),
    operator: token(),
    admin: token(),
    auditor: token(),
  };
  const identitiesFile = path.join(dir, 'identities.json');
  fs.writeFileSync(
    identitiesFile,
    JSON.stringify({
      identities: [
        { id: 'ops-1', token: tokens.operator, roles: ['operator'], scope },
        { id: 'admin-1', token: tokens.admin, roles: ['admin'], scope },
        { id: 'audit-1', token: tokens.auditor, roles: ['auditor'], scope },
      ],
    }),
  );
  const dbPath = options.fileDb
    ? path.join(dir, 'console.sqlite')
    : ':memory:';
  const clockRef = { current: new Date(T0) };
  const root = await buildRootApp({
    modules,
    dbPath,
    serveStatic: false,
    now: () => clockRef.current,
    ...(options.rootEnvironment !== undefined ? { environment: options.rootEnvironment } : {}),
  });
  root.assets.rootDir = options.assetsRootDir ?? dir;
  t.after(async () => {
    await root.app.close();
  });
  options.beforeStart?.(root);
  const env: NodeJS.ProcessEnv = {
    AINS_CONSOLE_ENABLED: 'true',
    AINS_CONSOLE_MODE: 'management',
    AINS_CONSOLE_TOKEN: tokens.viewer,
    AINS_CONSOLE_PORT: await freePort(),
    AINS_CONSOLE_IDENTITIES_FILE: identitiesFile,
    DEMO_TENANT_ID: scope.tenantId,
    DEMO_APP_ID: scope.appId,
    ...(options.extraEnv ?? {}),
  };
  const handle = await startConsole(root, env, {
    sampleIntervalMs: 10_000,
    minRefreshIntervalMs: 10,
    now: () => clockRef.current,
    ...(options.consoleOptions ?? {}),
  });
  assert.ok(handle, 'console should start');
  let activeHandle = handle;
  t.after(async () => {
    await activeHandle.close().catch(() => {});
  });
  const setHandle = (next: NonNullable<typeof handle>) => {
    activeHandle = next;
  };
  async function call(
    route: string,
    request: {
      method?: string;
      token?: string;
      body?: unknown;
    } = {},
  ) {
    const response = await fetch(activeHandle.address + 'api/v1' + route, {
      method: request.method ?? 'GET',
      headers: {
        authorization: 'Bearer ' + (request.token ?? tokens.admin),
        ...(request.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
    });
    const text = await response.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: response.status, body, text };
  }
  return { root, tokens, clockRef, call, setHandle, env, dbPath, dir };
}

test('S02 部署异常脱敏：异步拒绝、同步抛错和超时均不泄露原始错误并保留 recovery', async (t) => {
  const deployments = new Map<string, string>();
  const adapter: DeploymentAdapter = {
    adapterId: 's02-secret-cluster',
    listTargets: () => [
      { deploymentId: 'web-async', title: 'Web Async', replicas: 1, readyReplicas: 1, state: 'READY' },
      { deploymentId: 'web-sync', title: 'Web Sync', replicas: 1, readyReplicas: 1, state: 'READY' },
      { deploymentId: 'web-timeout', title: 'Web Timeout', replicas: 1, readyReplicas: 1, state: 'READY' },
      { deploymentId: 'web-plan-error', title: 'Web Plan Error', replicas: 1, readyReplicas: 1, state: 'READY' },
    ],
    plan: (input) => {
      if (input.targetId === 'web-plan-error') throw new Error(SENSITIVE_ERROR);
      return { summary: {} };
    },
    execute: (input) => {
      deployments.set(input.commandId, input.targetId);
      if (input.targetId === 'web-async') {
        return Promise.reject(new Error(SENSITIVE_ERROR));
      }
      if (input.targetId === 'web-sync') {
        throw new Error(SENSITIVE_ERROR);
      }
      return new Promise(() => {});
    },
  };
  const h = await setup(t, {
    consoleOptions: { deployments: [adapter], deploymentTimeoutMs: 40 },
  });

  for (const targetId of ['web-async', 'web-sync', 'web-timeout']) {
    const preview = await h.call('/commands/preview', {
      method: 'POST',
      body: {
        action: 'deployment.restart',
        targetType: 'deployment',
        targetId,
      },
    });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.allowed, true, JSON.stringify(preview.body));
    const submitted = await h.call('/commands', {
      method: 'POST',
      body: {
        previewId: preview.body.previewId,
        idempotencyKey: `s02-${targetId}`,
      },
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    assert.equal(submitted.body.status, 'PENDING_RECONCILIATION');
    assert.equal(submitted.body.errorCode, 'ADAPTER_RESULT_UNKNOWN');
    const result = submitted.body.result as Record<string, any>;
    assert.equal(result.externalStatus, 'UNKNOWN');
    assert.equal(result.outcome, null);
    assert.equal(
      result.reason,
      targetId === 'web-timeout'
        ? 'DEPLOYMENT_ADAPTER_TIMEOUT'
        : 'DEPLOYMENT_ADAPTER_ERROR',
    );
    assert.deepEqual(result.recovery, {
      commandId: submitted.body.commandId,
      previewId: preview.body.previewId,
      adapterId: 's02-secret-cluster',
      action: 'deployment.restart',
      targetType: 'deployment',
      targetId,
      params: {},
    });

    const list = await h.call('/commands?limit=200');
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const detail = await h.call(`/commands/${submitted.body.commandId}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.body.errorCode, 'ADAPTER_RESULT_UNKNOWN');
    assert.deepEqual(detail.body.result.recovery, result.recovery);
    const audit = await h.call('/audit?limit=200');
    assert.equal(audit.status, 200, JSON.stringify(audit.body));

    for (const response of [submitted, list, detail, audit]) {
      assert.ok(!response.text.includes('/private/secret'), response.text);
      assert.ok(!response.text.includes('abc123'), response.text);
      assert.ok(!response.text.includes('socket '), response.text);
      assert.ok(!response.text.includes(SENSITIVE_ERROR), response.text);
    }

    const commandRow = h.root.db
      .prepare('SELECT result_json, error_code FROM console_commands WHERE command_id = ?')
      .get(submitted.body.commandId) as { result_json: string; error_code: string };
    assert.equal(commandRow.error_code, 'ADAPTER_RESULT_UNKNOWN');
    assert.ok(!commandRow.result_json.includes('/private/secret'));
    assert.ok(!commandRow.result_json.includes('abc123'));
    const transitionRows = h.root.db
      .prepare('SELECT detail_json FROM console_command_transitions WHERE command_id = ?')
      .all(submitted.body.commandId) as Array<{ detail_json: string | null }>;
    for (const row of transitionRows) {
      assert.ok(!(row.detail_json ?? '').includes('/private/secret'));
      assert.ok(!(row.detail_json ?? '').includes('abc123'));
    }
    const auditRows = h.root.db
      .prepare(`SELECT reason, after_json FROM management_events WHERE type = 'command.outcome_unknown'`)
      .all() as Array<{ reason: string | null; after_json: string | null }>;
    assert.ok(auditRows.length > 0);
    for (const row of auditRows) {
      assert.ok(!(row.reason ?? '').includes('/private/secret'));
      assert.ok(!(row.after_json ?? '').includes('/private/secret'));
      assert.ok(!(row.after_json ?? '').includes('abc123'));
    }
  }

  const planError = await h.call('/commands/preview', {
    method: 'POST',
    body: {
      action: 'deployment.restart',
      targetType: 'deployment',
      targetId: 'web-plan-error',
    },
  });
  assert.equal(planError.status, 503);
  assert.deepEqual(planError.body, { code: 'UNAVAILABLE' });
  assert.ok(!planError.text.includes('/private/secret'));
  assert.ok(!planError.text.includes('abc123'));
});

test('S02 生产环境源码写入门禁同时覆盖 NODE_ENV、AINS_ENVIRONMENT 与 environment 选项', async (t) => {
  const scenarios: Array<{
    name: string;
    extraEnv: Record<string, string | undefined>;
    environment?: string;
    rootEnvironment?: string;
  }> = [
    {
      name: 'NODE_ENV=production',
      extraEnv: { AINS_CONSOLE_SOURCE_WRITE: 'true', NODE_ENV: 'production' },
    },
    {
      name: 'AINS_ENVIRONMENT=production without NODE_ENV',
      extraEnv: { AINS_CONSOLE_SOURCE_WRITE: 'true', AINS_ENVIRONMENT: 'production' },
    },
    {
      name: 'AINS_ENVIRONMENT=production with NODE_ENV=development',
      extraEnv: {
        AINS_CONSOLE_SOURCE_WRITE: 'true',
        NODE_ENV: 'development',
        AINS_ENVIRONMENT: 'production',
      },
    },
    {
      name: 'trimmed mixed-case AINS_ENVIRONMENT= Production ',
      extraEnv: {
        AINS_CONSOLE_SOURCE_WRITE: 'true',
        NODE_ENV: 'development',
        AINS_ENVIRONMENT: ' Production ',
      },
    },
    {
      name: 'environment option production',
      extraEnv: {
        AINS_CONSOLE_SOURCE_WRITE: 'true',
        NODE_ENV: 'development',
        AINS_ENVIRONMENT: 'local',
      },
      environment: 'production',
    },
    {
      name: 'trimmed mixed-case environment option',
      extraEnv: {
        AINS_CONSOLE_SOURCE_WRITE: 'true',
        NODE_ENV: 'test',
        AINS_ENVIRONMENT: 'local',
      },
      environment: ' Production ',
    },
    {
      name: 'root app environment production',
      extraEnv: {
        AINS_CONSOLE_SOURCE_WRITE: 'true',
        NODE_ENV: 'test',
        AINS_ENVIRONMENT: 'local',
      },
      rootEnvironment: 'production',
    },
    {
      name: 'root production cannot be overridden by development option',
      extraEnv: {
        AINS_CONSOLE_SOURCE_WRITE: 'true',
        NODE_ENV: 'test',
        AINS_ENVIRONMENT: 'local',
      },
      rootEnvironment: 'production',
      environment: 'development',
    },
    {
      name: 'root production cannot be overridden by local option',
      extraEnv: {
        AINS_CONSOLE_SOURCE_WRITE: 'true',
        NODE_ENV: 'test',
        AINS_ENVIRONMENT: 'local',
      },
      rootEnvironment: 'production',
      environment: 'local',
    },
  ];

  for (const scenario of scenarios) {
    const calls: Array<{ moduleId: string; title?: string }> = [];
    const devTools = {
      enabled: true,
      sourceWrite: true,
      planCreateModule: (moduleId: string) => ['module.json', `${moduleId}/backend/public.ts`],
      createModule: (moduleId: string, title?: string) => {
        calls.push({ moduleId, ...(title ? { title } : {}) });
        return {
          created: true,
          files: ['module.json', `${moduleId}/backend/public.ts`],
          message: 'created',
        };
      },
    };
    const h = await setup(t, {
      extraEnv: scenario.extraEnv,
      ...(scenario.rootEnvironment !== undefined
        ? { rootEnvironment: scenario.rootEnvironment }
        : {}),
      consoleOptions: {
        devTools,
        ...(scenario.environment !== undefined ? { environment: scenario.environment } : {}),
      },
    });
    const preview = await h.call('/dev/commands/preview', {
      method: 'POST',
      body: { kind: 'create_module', moduleId: 'customer', title: '客户管理' },
    });
    assert.equal(preview.status, 200, `${scenario.name}: ${JSON.stringify(preview.body)}`);
    assert.equal(preview.body.allowed, false, scenario.name);
    assert.equal(preview.body.writes, false, scenario.name);
    assert.equal(preview.body.reason, 'SOURCE_WRITE_DISABLED', scenario.name);
    const submitted = await h.call('/dev/commands', {
      method: 'POST',
      body: { previewId: preview.body.previewId },
    });
    assert.equal(submitted.status, 403, `${scenario.name}: ${JSON.stringify(submitted.body)}`);
    assert.equal(submitted.body.code, 'SOURCE_WRITE_DISABLED', scenario.name);
    assert.equal(calls.length, 0, `${scenario.name} must not call createModule`);
  }

  const allowedCalls: Array<{ moduleId: string; title?: string }> = [];
  const allowedDevTools = {
    enabled: true,
    sourceWrite: true,
    planCreateModule: (moduleId: string) => ['module.json', `${moduleId}/backend/public.ts`],
    createModule: (moduleId: string, title?: string) => {
      allowedCalls.push({ moduleId, ...(title ? { title } : {}) });
      return {
        created: true,
        files: ['module.json', `${moduleId}/backend/public.ts`],
        message: 'created',
      };
    },
  };
  const allowed = await setup(t, {
    extraEnv: {
      AINS_CONSOLE_SOURCE_WRITE: 'true',
      NODE_ENV: 'test',
      AINS_ENVIRONMENT: 'local',
    },
    consoleOptions: { devTools: allowedDevTools },
  });
  const allowedPreview = await allowed.call('/dev/commands/preview', {
    method: 'POST',
    body: { kind: 'create_module', moduleId: 'customer' },
  });
  assert.equal(allowedPreview.status, 200, JSON.stringify(allowedPreview.body));
  assert.equal(allowedPreview.body.allowed, true);
  assert.equal(allowedPreview.body.writes, true);
  const allowedSubmit = await allowed.call('/dev/commands', {
    method: 'POST',
    body: { previewId: allowedPreview.body.previewId },
  });
  assert.equal(allowedSubmit.status, 200, JSON.stringify(allowedSubmit.body));
  assert.equal(allowedSubmit.body.status, 'SUCCEEDED');
  assert.deepEqual(allowedCalls, [{ moduleId: 'customer' }]);
});

test('S02 真实 AINS_CONSOLE_DEV_TOOLS 双开关下 devToolsFor 解析多行 JSON 且生产禁写', async (t) => {
  const allowed = await setup(t, {
    assetsRootDir: process.cwd(),
    extraEnv: {
      AINS_CONSOLE_DEV_TOOLS: 'true',
      AINS_CONSOLE_SOURCE_WRITE: 'true',
      NODE_ENV: 'test',
      AINS_ENVIRONMENT: 'local',
    },
  });
  const preview = await allowed.call('/dev/commands/preview', {
    method: 'POST',
    body: { kind: 'create_module', moduleId: 'customer', title: '客户管理' },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.allowed, true, JSON.stringify(preview.body));
  assert.equal(preview.body.writes, true, JSON.stringify(preview.body));
  assert.ok(
    (preview.body.files as string[]).includes('module.json'),
    JSON.stringify(preview.body),
  );

  const production = await setup(t, {
    assetsRootDir: process.cwd(),
    extraEnv: {
      AINS_CONSOLE_DEV_TOOLS: 'true',
      AINS_CONSOLE_SOURCE_WRITE: 'true',
      NODE_ENV: 'production',
      AINS_ENVIRONMENT: 'local',
    },
  });
  const productionPreview = await production.call('/dev/commands/preview', {
    method: 'POST',
    body: { kind: 'create_module', moduleId: 'customer', title: '客户管理' },
  });
  assert.equal(productionPreview.status, 200, JSON.stringify(productionPreview.body));
  assert.equal(productionPreview.body.allowed, false);
  assert.equal(productionPreview.body.writes, false);
  assert.equal(productionPreview.body.reason, 'SOURCE_WRITE_DISABLED');
  const productionSubmit = await production.call('/dev/commands', {
    method: 'POST',
    body: { previewId: productionPreview.body.previewId },
  });
  assert.equal(productionSubmit.status, 403);
  assert.equal(productionSubmit.body.code, 'SOURCE_WRITE_DISABLED');

  const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-devtools-log-'));
  t.after(() => fs.rmSync(fakeRoot, { recursive: true, force: true }));
  const fakeCli = path.join(fakeRoot, 'foundation/development/generators/module-cli.mjs');
  fs.mkdirSync(path.dirname(fakeCli), { recursive: true });
  fs.writeFileSync(
    fakeCli,
    [
      "console.log('module plan starting {not json}');",
      "console.log('progress: loading project config');",
      "console.log(JSON.stringify({ moduleId: 'customer', title: 'customer', files: ['module.json', 'customer/backend/public.ts'] }, null, 2));",
    ].join('\n'),
  );
  const withLogs = await setup(t, {
    assetsRootDir: fakeRoot,
    extraEnv: {
      AINS_CONSOLE_DEV_TOOLS: 'true',
      AINS_CONSOLE_SOURCE_WRITE: 'true',
      NODE_ENV: 'test',
      AINS_ENVIRONMENT: 'local',
    },
  });
  const withLogsPreview = await withLogs.call('/dev/commands/preview', {
    method: 'POST',
    body: { kind: 'create_module', moduleId: 'customer' },
  });
  assert.equal(withLogsPreview.status, 200, JSON.stringify(withLogsPreview.body));
  assert.equal(withLogsPreview.body.allowed, true);
  assert.deepEqual(withLogsPreview.body.files, ['module.json', 'customer/backend/public.ts']);
});

test('S02 devToolsFor 严格校验计划结构并提取最后一个合法计划对象', async (t) => {
  const makeCliRoot = (source: string) => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-devtools-plan-shape-'));
    t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
    const cli = path.join(rootDir, 'foundation/development/generators/module-cli.mjs');
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.writeFileSync(cli, source);
    return rootDir;
  };
  const previewFor = async (source: string) => {
    const h = await setup(t, {
      assetsRootDir: makeCliRoot(source),
      extraEnv: {
        AINS_CONSOLE_DEV_TOOLS: 'true',
        AINS_CONSOLE_SOURCE_WRITE: 'true',
        NODE_ENV: 'test',
        AINS_ENVIRONMENT: 'local',
      },
    });
    return h.call('/dev/commands/preview', {
      method: 'POST',
      body: { kind: 'create_module', moduleId: 'customer' },
    });
  };

  const invalidOutputs: Array<{ name: string; source: string }> = [
    {
      name: 'only level json',
      source: "console.log(JSON.stringify({ level: 'info' }));",
    },
    {
      name: 'missing files',
      source: "console.log(JSON.stringify({ moduleId: 'customer' }));",
    },
    {
      name: 'files contains non-string',
      source:
        "console.log(JSON.stringify({ moduleId: 'customer', files: ['module.json', 42] }));",
    },
  ];
  for (const invalid of invalidOutputs) {
    const response = await previewFor(invalid.source);
    assert.equal(response.status, 400, `${invalid.name}: ${response.text}`);
    assert.equal(response.body.code, 'MODULE_PREVIEW_FAILED', invalid.name);
  }

  const validSource = [
    "console.log(JSON.stringify({ level: 'info', message: 'starting {with} \"braces\"' }));",
    "console.log(JSON.stringify({ moduleId: 'customer', title: 'customer {v2}', files: ['module.json', 'customer/backend/public.ts'] }, null, 2));",
    "console.log(JSON.stringify({ level: 'info', message: 'done } { \"quoted\"' }));",
  ].join('\n');
  const valid = await previewFor(validSource);
  assert.equal(valid.status, 200, JSON.stringify(valid.body));
  assert.equal(valid.body.allowed, true);
  assert.deepEqual(valid.body.files, ['module.json', 'customer/backend/public.ts']);
});

test('S02 SQLite 只读连接严格应用 timeoutMs、非法值归一化且写锁下短超时失败', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-db-s02-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'timeout.sqlite');
  const writer = openDatabaseConnection(dbPath, { journalMode: false });
  t.after(() => writer.close());
  writer.exec('CREATE TABLE timeout_probe (id INTEGER PRIMARY KEY, value TEXT);');
  writer
    .prepare('INSERT INTO timeout_probe (value) VALUES (?)')
    .run('seed');

  const busyTimeout = (connection: ReturnType<typeof openDatabaseConnection>) =>
    (connection.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout;

  assert.equal(busyTimeout(writer), 5000, 'business write connection keeps default timeout');
  const readonlyDefault = openDatabaseConnection(dbPath, { readOnly: true });
  assert.equal(busyTimeout(readonlyDefault), 5000);
  readonlyDefault.close();

  const readonly250 = openDatabaseConnection(dbPath, {
    readOnly: true,
    timeoutMs: 250,
  });
  assert.equal(busyTimeout(readonly250), 250);
  readonly250.close();

  const invalidTimeouts: unknown[] = [
    0,
    -0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    1.5,
    2_147_483_648,
  ];
  for (const value of invalidTimeouts) {
    const label = Object.is(value, -0) ? '-0' : String(value);
    const normalized = openDatabaseConnection(dbPath, {
      readOnly: true,
      timeoutMs: value as number,
    });
    assert.equal(busyTimeout(normalized), 5000, label);
    normalized.close();
  }

  const lock = openDatabaseConnection(dbPath, { journalMode: false });
  t.after(() => lock.close());
  const readonly = openDatabaseConnection(dbPath, {
    readOnly: true,
    timeoutMs: 120,
  });
  t.after(() => readonly.close());
  lock.exec('BEGIN EXCLUSIVE');
  const started = performance.now();
  assert.throws(
    () => readonly.prepare('SELECT COUNT(*) AS n FROM timeout_probe').all(),
    /locked|busy/i,
  );
  const elapsed = performance.now() - started;
  assert.ok(
    elapsed >= 60 && elapsed < 1200,
    `read lock wait should follow timeoutMs=120, took ${elapsed.toFixed(1)}ms`,
  );
  lock.exec('ROLLBACK');
});

test('S02 控制台 dbTimeoutMs 全部非法值安全回退 250 且 0/-0 不触发 TypeError', async (t) => {
  const invalidValues: unknown[] = [
    0,
    -0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    1.5,
    2_147_483_648,
  ];
  for (const value of invalidValues) {
    const label = Object.is(value, -0) ? '-0' : String(value);
    const h = await setup(t, {
      fileDb: true,
      consoleOptions: { dbTimeoutMs: value as number },
      beforeStart: (root) => {
        root.db.exec('PRAGMA journal_mode = DELETE;');
      },
    });
    const lock = openDatabaseConnection(h.dbPath, { journalMode: false });
    try {
      lock.exec('BEGIN EXCLUSIVE');
      const started = performance.now();
      const blocked = await h.call('/tasks', { token: h.tokens.viewer });
      const elapsed = performance.now() - started;
      assert.equal(blocked.status, 503, `${label}: ${JSON.stringify(blocked.body)}`);
      assert.deepEqual(blocked.body, { code: 'UNAVAILABLE' }, label);
      assert.ok(!blocked.text.includes('database is locked'), label);
      assert.ok(!blocked.text.includes(h.dbPath), label);
      assert.ok(
        elapsed >= 120 && elapsed < 1200,
        `${label}: expected ~250ms busy_timeout fallback, took ${elapsed.toFixed(1)}ms`,
      );
    } finally {
      try {
        lock.exec('ROLLBACK');
      } catch {
        // ignore rollback failures during cleanup
      }
      lock.close();
    }
  }
});

test('S02 控制台读路径与命令写路径遇 SQLITE_BUSY 返回脱敏 503 且不泄露 SQLite 文本', async (t) => {
  const executions: string[] = [];
  const adapter: DeploymentAdapter = {
    adapterId: 's02-busy-cluster',
    listTargets: () => [
      { deploymentId: 'web', title: 'Web', replicas: 1, readyReplicas: 1, state: 'READY' },
    ],
    plan: () => ({ summary: {} }),
    execute: (input) => {
      executions.push(input.commandId);
      return { status: 'SUCCEEDED', result: { ok: true } };
    },
  };
  const h = await setup(t, {
    fileDb: true,
    consoleOptions: { deployments: [adapter], dbTimeoutMs: 120 },
    beforeStart: (root) => {
      root.db.exec('PRAGMA journal_mode = DELETE;');
      root.db.exec('PRAGMA busy_timeout = 120;');
    },
  });

  const preview = await h.call('/commands/preview', {
    method: 'POST',
    body: { action: 'deployment.restart', targetType: 'deployment', targetId: 'web' },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));

  const lock = openDatabaseConnection(h.dbPath, { journalMode: false });
  t.after(() => lock.close());

  lock.exec('BEGIN IMMEDIATE');
  try {
    const blockedWrite = await h.call('/commands', {
      method: 'POST',
      body: {
        previewId: preview.body.previewId,
        idempotencyKey: 's02-busy-write',
      },
    });
    assert.equal(blockedWrite.status, 503, JSON.stringify(blockedWrite.body));
    assert.deepEqual(blockedWrite.body, { code: 'UNAVAILABLE' });
    assert.ok(!blockedWrite.text.includes('database is locked'));
    assert.ok(!blockedWrite.text.includes(h.dbPath));
    assert.equal(executions.length, 0);
    const row = h.root.db
      .prepare('SELECT COUNT(*) AS n FROM console_commands WHERE idempotency_key = ?')
      .get('s02-busy-write') as { n: number };
    assert.equal(row.n, 0, 'locked write must not consume preview or persist a command');
  } finally {
    lock.exec('ROLLBACK');
  }

  // The write path recovers with the same preview/key after the lock is released.
  const recoveredWrite = await h.call('/commands', {
    method: 'POST',
    body: {
      previewId: preview.body.previewId,
      idempotencyKey: 's02-busy-write',
    },
  });
  assert.equal(recoveredWrite.status, 200, JSON.stringify(recoveredWrite.body));
  assert.equal(recoveredWrite.body.status, 'SUCCEEDED');
  assert.equal(executions.length, 1);

  // In rollback-journal mode an EXCLUSIVE writer blocks console reads; the
  // read-only connection must honor dbTimeoutMs=120 instead of waiting 5s.
  const readLock = openDatabaseConnection(h.dbPath, { journalMode: false });
  t.after(() => readLock.close());
  readLock.exec('BEGIN EXCLUSIVE');
  try {
    const started = performance.now();
    const blockedRead = await h.call('/tasks', { token: h.tokens.viewer });
    const elapsed = performance.now() - started;
    assert.equal(blockedRead.status, 503, JSON.stringify(blockedRead.body));
    assert.deepEqual(blockedRead.body, { code: 'UNAVAILABLE' });
    assert.ok(!blockedRead.text.includes('database is locked'));
    assert.ok(!blockedRead.text.includes(h.dbPath));
    assert.ok(
      elapsed >= 60 && elapsed < 1500,
      `console read should fail near dbTimeoutMs=120, took ${elapsed.toFixed(1)}ms`,
    );
  } finally {
    readLock.exec('ROLLBACK');
  }
});

test(
  'S02 多进程并发冷打开同一 SQLite 文件库零 database is locked 失败',
  { timeout: 60_000 },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-cold-open-s02-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const databaseUrl = pathToFileURL(
      path.resolve('foundation/runtime/server/database.ts'),
    ).href;
    const childScript = path.join(dir, 'cold-open-child.mjs');
    fs.writeFileSync(
      childScript,
      `
import fs from 'node:fs';
import { openDatabaseConnection } from ${JSON.stringify(databaseUrl)};

const [readyFile, goFile, dbPath] = process.argv.slice(2);
fs.writeFileSync(readyFile, 'ready');
while (!fs.existsSync(goFile)) {
  await new Promise((resolve) => setTimeout(resolve, 1));
}
try {
  const db = openDatabaseConnection(dbPath, { timeoutMs: 5000 });
  db.exec('CREATE TABLE IF NOT EXISTS cold_open_probe (id INTEGER PRIMARY KEY, value TEXT);');
  const insert = db.prepare('INSERT INTO cold_open_probe (value) VALUES (?)');
  for (let index = 0; index < 6; index += 1) {
    insert.run('p' + process.pid + '-' + index);
  }
  db.close();
  process.stdout.write('OK');
} catch (error) {
  process.stderr.write(String(error instanceof Error ? error.message : error));
  process.exitCode = 1;
}
`,
    );

    for (let round = 0; round < 2; round += 1) {
      const roundDir = path.join(dir, `round-${round}`);
      fs.mkdirSync(roundDir);
      const dbPath = path.join(roundDir, 'shared.sqlite');
      const goFile = path.join(roundDir, 'go');
      const childCount = 10;
      const children: Array<ReturnType<typeof spawn>> = [];
      const readyFiles: string[] = [];
      const results = Array.from({ length: childCount }, (_value, index) => {
        const readyFile = path.join(roundDir, `ready-${index}`);
        readyFiles.push(readyFile);
        const child = spawn(
          process.execPath,
          ['--import', 'tsx', childScript, readyFile, goFile, dbPath],
          { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] },
        );
        children.push(child);
        let stdout = '';
        let stderr = '';
        child.stdout!.on('data', (chunk) => {
          stdout += String(chunk);
        });
        child.stderr!.on('data', (chunk) => {
          stderr += String(chunk);
        });
        return new Promise<{
          index: number;
          code: number | null;
          signal: NodeJS.Signals | null;
          stdout: string;
          stderr: string;
          error?: Error;
        }>((resolve) => {
          let spawnError: Error | undefined;
          child.on('error', (error) => {
            spawnError = error;
          });
          child.on('close', (code, signal) => {
            resolve({
              index,
              code,
              signal,
              stdout,
              stderr,
              ...(spawnError ? { error: spawnError } : {}),
            });
          });
        });
      });
      try {
        const readyDeadline = Date.now() + 15_000;
        while (readyFiles.some((file) => !fs.existsSync(file))) {
          if (Date.now() > readyDeadline) {
            throw new Error('timed out waiting for cold-open children');
          }
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        fs.writeFileSync(goFile, 'go');
        const settled = await Promise.all(results);
        const failures = settled.filter(
          (item) =>
            item.error ||
            item.code !== 0 ||
            item.stdout !== 'OK' ||
            /locked|busy/i.test(item.stderr),
        );
        assert.deepEqual(
          failures,
          [],
          `round ${round} cold-open failures: ${JSON.stringify(failures)}`,
        );
      } finally {
        for (const child of children) {
          if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
        }
      }
    }
  },
);
