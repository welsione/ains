import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { spawnSync } from 'node:child_process';
import { buildRootApp } from '../../apps/server/src/app.js';
import { startConsole, type ConsoleOptions } from '../../apps/server/src/console.js';
import { modules } from '../../.ains/generated/registry/server.js';
import type {
  DeploymentAdapter,
  ObservationSource,
} from '../../foundation/console/contracts/adapters.js';

const T0 = '2026-12-24T00:00:00.000Z';
const scope = { tenantId: 'demo-tenant', appId: 'demo-app' };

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
  } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-console-c8-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokens = {
    viewer: token(),
    operator: token(),
    admin: token(),
    auditor: token(),
    other: token(),
  };
  const identitiesFile = path.join(dir, 'identities.json');
  fs.writeFileSync(
    identitiesFile,
    JSON.stringify({
      identities: [
        { id: 'ops-1', token: tokens.operator, roles: ['operator'], scope },
        { id: 'admin-1', token: tokens.admin, roles: ['admin'], scope },
        { id: 'audit-1', token: tokens.auditor, roles: ['auditor'], scope },
        {
          id: 'other-admin',
          token: tokens.other,
          roles: ['admin'],
          scope: { tenantId: 'other-tenant', appId: 'other-app' },
        },
      ],
    }),
  );
  const clockRef = { current: new Date(T0) };
  const root = await buildRootApp({
    modules,
    dbPath: ':memory:',
    serveStatic: false,
    now: () => clockRef.current,
  });
  root.assets.rootDir = dir;
  t.after(async () => {
    await root.app.close();
  });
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
  const activeHandle = handle;
  t.after(async () => {
    await activeHandle.close().catch(() => {});
  });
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
  return { root, tokens, clockRef, call, handle: activeHandle, env };
}

test('C8 外部观测适配器只读、超时降级、过期标记与范围隔离', async (t) => {
  const sources: ObservationSource[] = [
    {
      sourceId: 'queue-observer',
      schemaVersion: '1.0',
      scope,
      timeoutMs: 500,
      observe: () => ({
        observedAt: T0,
        data: { queueDepth: 3, note: 'fresh' },
      }),
    },
    {
      sourceId: 'stale-observer',
      schemaVersion: '1.0',
      scope,
      maxStaleMs: 10_000,
      observe: () => ({
        observedAt: new Date(Date.parse(T0) - 60_000).toISOString(),
        data: { queueDepth: 9 },
      }),
    },
    {
      sourceId: 'failing-observer',
      schemaVersion: '1.0',
      scope,
      observe: () => {
        throw new Error('connect failed /private/secret token=abc');
      },
    },
    {
      sourceId: 'slow-observer',
      schemaVersion: '1.0',
      scope,
      timeoutMs: 20,
      observe: () => new Promise(() => {}),
    },
    {
      sourceId: 'other-scope',
      schemaVersion: '1.0',
      scope: { tenantId: 'other-tenant', appId: 'other-app' },
      observe: () => ({ observedAt: T0, data: { secret: true } }),
    },
    {
      sourceId: 'huge-observer',
      schemaVersion: '1.0',
      scope,
      observe: () => ({ observedAt: T0, data: { blob: 'x'.repeat(70_000) } }),
    },
    {
      sourceId: 'invalid-observer',
      schemaVersion: '1.0',
      scope,
      observe: () => ({ observedAt: 'not-a-time', data: { ok: false } }),
    },
  ];
  const h = await setup(t, { consoleOptions: { observations: sources } });
  const response = await h.call('/observations', { token: h.tokens.viewer });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.sampledAt, T0);
  const byId = new Map(
    (response.body.items as Array<{ sourceId: string }>).map((item) => [item.sourceId, item as any]),
  );
  assert.equal(byId.has('other-scope'), false);
  assert.equal(byId.get('queue-observer').status, 'OK');
  assert.deepEqual(byId.get('queue-observer').data, { queueDepth: 3, note: 'fresh' });
  assert.equal(byId.get('stale-observer').status, 'STALE');
  assert.deepEqual(byId.get('stale-observer').data, { queueDepth: 9 });
  assert.equal(byId.get('failing-observer').status, 'UNAVAILABLE');
  assert.equal(byId.get('failing-observer').errorCode, 'SOURCE_UNAVAILABLE');
  assert.equal(byId.get('failing-observer').data, null);
  assert.equal(byId.get('slow-observer').status, 'TIMEOUT');
  assert.equal(byId.get('slow-observer').errorCode, 'SOURCE_TIMEOUT');
  assert.equal(byId.get('huge-observer').status, 'INVALID');
  assert.equal(byId.get('huge-observer').errorCode, 'OBSERVATION_TOO_LARGE');
  assert.equal(byId.get('huge-observer').data, null);
  assert.equal(byId.get('invalid-observer').status, 'INVALID');
  assert.equal(byId.get('invalid-observer').errorCode, 'INVALID_OBSERVATION');
  assert.ok(!response.text.includes('/private/secret'));
  assert.ok(!response.text.includes('token=abc'));
  assert.equal((await h.call('/observations', { token: '' })).status, 401);
  const post = await h.call('/observations', {
    method: 'POST',
    token: h.tokens.viewer,
    body: {},
  });
  assert.equal(post.status, 404);
});

test('C8 部署适配器白名单、结果未知核对与数据/命令分离', async (t) => {
  const executions: Array<Record<string, unknown>> = [];
  const adapter: DeploymentAdapter = {
    adapterId: 'local-cluster',
    listTargets: () => [
      { deploymentId: 'web', title: 'Web 副本', replicas: 2, readyReplicas: 2, state: 'READY' },
      { deploymentId: 'worker', title: 'Worker 副本', replicas: 1, readyReplicas: 1, state: 'READY' },
    ],
    plan: (input) => ({
      summary: {
        targetId: input.targetId,
        planAction: input.action,
        replicas: input.params?.replicas ?? null,
        revision: input.params?.revision ?? null,
      },
    }),
    execute: (input) => {
      executions.push(input as unknown as Record<string, unknown>);
      if (input.targetId === 'worker') {
        return Promise.reject(new Error('network lost after request was sent'));
      }
      if (input.params?.revision === 'badrelease') {
        return { status: 'FAILED', errorCode: 'ROLLOUT_REJECTED' };
      }
      return {
        status: 'SUCCEEDED',
        result: { targetId: input.targetId, action: input.action, ok: true },
      };
    },
  };
  const observation: ObservationSource = {
    sourceId: 'cluster-observer',
    schemaVersion: '1.0',
    scope,
    observe: () => ({ observedAt: T0, data: { nodes: 3 } }),
  };
  const h = await setup(t, {
    consoleOptions: { deployments: [adapter], observations: [observation] },
  });
  const deployments = await h.call('/deployments', { token: h.tokens.viewer });
  assert.equal(deployments.status, 200);
  assert.equal(deployments.body.items.length, 2);
  assert.equal(deployments.body.items[0].adapterId, 'local-cluster');
  const observations = await h.call('/observations', { token: h.tokens.viewer });
  assert.equal(observations.body.items.length, 1);
  assert.equal(observations.body.items[0].sourceId, 'cluster-observer');
  assert.equal(JSON.stringify(deployments.body).includes('queueDepth'), false);

  const viewerPreview = await h.call('/commands/preview', {
    method: 'POST',
    token: h.tokens.viewer,
    body: { action: 'deployment.restart', targetType: 'deployment', targetId: 'web' },
  });
  assert.equal(viewerPreview.status, 403);
  const otherPreview = await h.call('/commands/preview', {
    method: 'POST',
    token: h.tokens.other,
    body: { action: 'deployment.restart', targetType: 'deployment', targetId: 'web' },
  });
  assert.equal(otherPreview.status, 403);
  assert.equal(otherPreview.body.code, 'SCOPE_FORBIDDEN');

  const preview = await h.call('/commands/preview', {
    method: 'POST',
    body: { action: 'deployment.restart', targetType: 'deployment', targetId: 'web' },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.allowed, true);
  assert.equal(preview.body.summary.adapterId, 'local-cluster');
  assert.equal(preview.body.summary.targetId, 'web');
  const submitted = await h.call('/commands', {
    method: 'POST',
    body: { previewId: preview.body.previewId, idempotencyKey: 'deploy-restart-1' },
  });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  assert.equal(submitted.body.status, 'SUCCEEDED');
  assert.equal(submitted.body.result.targetId, 'web');
  assert.equal(executions.length, 1);
  assert.deepEqual(Object.keys(executions[0]).sort(), [
    'action',
    'commandId',
    'params',
    'targetId',
    'timeoutMs',
  ]);
  const repeat = await h.call('/commands', {
    method: 'POST',
    body: { previewId: preview.body.previewId, idempotencyKey: 'deploy-restart-1' },
  });
  assert.equal(repeat.body.duplicate, true);
  assert.equal(executions.length, 1);
  const audit = await h.call('/audit?type=deployment.command.succeeded', {
    token: h.tokens.auditor,
  });
  assert.equal(audit.status, 200);
  assert.equal(audit.body.items.length, 1);

  // Structured parameter allowlist rejects shell/script payloads.
  for (const invalid of [
    { action: 'deployment.restart', targetType: 'deployment', targetId: 'web', params: { command: 'restart' } },
    { action: 'deployment.restart', targetType: 'deployment', targetId: 'web', params: { script: 'rm -rf /' } },
    { action: 'deployment.scale', targetType: 'deployment', targetId: 'web', params: { replicas: 101 } },
    { action: 'deployment.rollout', targetType: 'deployment', targetId: 'web', params: { revision: '../bad' } },
  ]) {
    const rejected = await h.call('/commands/preview', {
      method: 'POST',
      body: invalid,
    });
    assert.equal(rejected.status, 400, JSON.stringify(rejected.body));
    assert.equal(rejected.body.code, 'INVALID_PARAMS');
  }
  const scale = await h.call('/commands/preview', {
    method: 'POST',
    body: {
      action: 'deployment.scale',
      targetType: 'deployment',
      targetId: 'web',
      params: { replicas: 3 },
    },
  });
  assert.equal(scale.status, 200);
  assert.equal(scale.body.summary.replicas, 3);

  // Unknown adapter outcome becomes PENDING_RECONCILIATION and is not re-executed on retry.
  const pendingPreview = await h.call('/commands/preview', {
    method: 'POST',
    body: { action: 'deployment.restart', targetType: 'deployment', targetId: 'worker' },
  });
  assert.equal(pendingPreview.status, 200);
  const pending = await h.call('/commands', {
    method: 'POST',
    body: { previewId: pendingPreview.body.previewId, idempotencyKey: 'deploy-unknown-1' },
  });
  assert.equal(pending.status, 200, JSON.stringify(pending.body));
  assert.equal(pending.body.status, 'PENDING_RECONCILIATION');
  assert.equal(pending.body.errorCode, 'ADAPTER_RESULT_UNKNOWN');
  const executionsAfterPending = executions.length;
  const pendingRepeat = await h.call('/commands', {
    method: 'POST',
    body: { previewId: pendingPreview.body.previewId, idempotencyKey: 'deploy-unknown-1' },
  });
  assert.equal(pendingRepeat.body.duplicate, true);
  assert.equal(pendingRepeat.body.status, 'PENDING_RECONCILIATION');
  assert.equal(executions.length, executionsAfterPending);
  const pendingView = await h.call(`/commands/${pending.body.commandId}`);
  assert.equal(pendingView.body.status, 'PENDING_RECONCILIATION');
  const unknownAudit = await h.call('/audit?type=command.outcome_unknown', {
    token: h.tokens.auditor,
  });
  assert.equal(unknownAudit.body.items.length, 1);

  const failedPreview = await h.call('/commands/preview', {
    method: 'POST',
    body: {
      action: 'deployment.rollout',
      targetType: 'deployment',
      targetId: 'web',
      params: { revision: 'badrelease' },
    },
  });
  assert.equal(failedPreview.status, 200);
  const failed = await h.call('/commands', {
    method: 'POST',
    body: { previewId: failedPreview.body.previewId, idempotencyKey: 'deploy-fail-1' },
  });
  assert.equal(failed.status, 200);
  assert.equal(failed.body.status, 'FAILED');
  assert.equal(failed.body.errorCode, 'ROLLOUT_REJECTED');
});

test('C8 工程检查只读、开发命令预览确认门禁与生产禁写', async (t) => {
  // Engineering checks work with the viewer token and never write.
  const h = await setup(t);
  const checks = await h.call('/engineering/checks', { token: h.tokens.viewer });
  assert.equal(checks.status, 200, JSON.stringify(checks.body));
  assert.equal(checks.body.connected, true);
  const names = (checks.body.items as Array<{ name: string }>).map((item) => item.name);
  assert.deepEqual(names, ['module-manifest', 'capability-references', 'capability-catalog']);
  assert.equal(
    checks.body.items.find((item: { name: string }) => item.name === 'module-manifest').status,
    'PASS',
  );
  assert.equal(
    checks.body.items.find((item: { name: string }) => item.name === 'capability-references').status,
    'PASS',
  );

  // Dev tools preview is available, but source writes stay disabled without the
  // explicit non-production write switch.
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
        message: '模块已创建',
      };
    },
  };
  const disabled = await setup(t, { consoleOptions: { devTools } });
  const disabledPreview = await disabled.call('/dev/commands/preview', {
    method: 'POST',
    body: { kind: 'create_module', moduleId: 'customer', title: '客户管理' },
  });
  assert.equal(disabledPreview.status, 200, JSON.stringify(disabledPreview.body));
  assert.equal(disabledPreview.body.allowed, false);
  assert.equal(disabledPreview.body.writes, false);
  assert.equal(disabledPreview.body.reason, 'SOURCE_WRITE_DISABLED');
  const disabledConfirm = await disabled.call('/dev/commands', {
    method: 'POST',
    body: { previewId: disabledPreview.body.previewId },
  });
  assert.equal(disabledConfirm.status, 403);
  assert.equal(disabledConfirm.body.code, 'SOURCE_WRITE_DISABLED');
  assert.equal(calls.length, 0);

  // Production environment always blocks source writes even with the flag set.
  const production = await setup(t, {
    extraEnv: { AINS_CONSOLE_SOURCE_WRITE: 'true', NODE_ENV: 'production' },
    consoleOptions: { devTools },
  });
  const productionPreview = await production.call('/dev/commands/preview', {
    method: 'POST',
    body: { kind: 'create_module', moduleId: 'customer' },
  });
  assert.equal(productionPreview.body.allowed, false);
  assert.equal(productionPreview.body.reason, 'SOURCE_WRITE_DISABLED');

  // Explicit local write mode allows only admin + fixed create_module template.
  const enabled = await setup(t, {
    extraEnv: { AINS_CONSOLE_SOURCE_WRITE: 'true', NODE_ENV: 'test' },
    consoleOptions: { devTools },
  });
  const viewerPreview = await enabled.call('/dev/commands/preview', {
    method: 'POST',
    token: enabled.tokens.viewer,
    body: { kind: 'create_module', moduleId: 'customer' },
  });
  assert.equal(viewerPreview.status, 403);
  const operatorPreview = await enabled.call('/dev/commands/preview', {
    method: 'POST',
    token: enabled.tokens.operator,
    body: { kind: 'create_module', moduleId: 'customer' },
  });
  assert.equal(operatorPreview.status, 403);
  for (const invalid of [
    { kind: 'create_module', moduleId: '../escape' },
    { kind: 'execute_shell', moduleId: 'customer' },
    { kind: 'create_module', moduleId: 'customer', command: 'rm -rf /' },
    { kind: 'create_module', moduleId: 'foundation' },
  ]) {
    const rejected = await enabled.call('/dev/commands/preview', {
      method: 'POST',
      body: invalid,
    });
    assert.equal(rejected.status, 400, JSON.stringify(rejected.body));
    assert.equal(rejected.body.code, 'INVALID_DEV_COMMAND');
  }
  const preview = await enabled.call('/dev/commands/preview', {
    method: 'POST',
    body: { kind: 'create_module', moduleId: 'customer', title: '客户管理' },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.allowed, true);
  assert.equal(preview.body.writes, true);
  assert.deepEqual(preview.body.files, ['module.json', 'customer/backend/public.ts']);
  const confirmed = await enabled.call('/dev/commands', {
    method: 'POST',
    body: { previewId: preview.body.previewId },
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.status, 'SUCCEEDED');
  assert.equal(confirmed.body.created, true);
  assert.deepEqual(calls, [{ moduleId: 'customer', title: '客户管理' }]);
  const confirmedAgain = await enabled.call('/dev/commands', {
    method: 'POST',
    body: { previewId: preview.body.previewId },
  });
  assert.equal(confirmedAgain.status, 200);
  assert.deepEqual(confirmedAgain.body, confirmed.body);
  assert.equal(calls.length, 1);

  // The existing module CLI supports a no-write plan used by the preview.
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-module-plan-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  fs.mkdirSync(path.join(project, 'modules'));
  fs.writeFileSync(
    path.join(project, 'ains.config.json'),
    JSON.stringify({ appId: 'plan-test', moduleRoots: ['modules'], modules: [] }),
  );
  const cli = path.resolve('foundation/development/generators/module-cli.mjs');
  const planned = spawnSync(process.execPath, [cli, 'plan', 'customer'], {
    cwd: project,
    encoding: 'utf8',
  });
  assert.equal(planned.status, 0, planned.stderr);
  const parsed = JSON.parse(planned.stdout.trim()) as { moduleId: string; files: string[] };
  assert.equal(parsed.moduleId, 'customer');
  assert.ok(parsed.files.includes('module.json'));
  assert.equal(fs.existsSync(path.join(project, 'modules', 'customer')), false);
});
