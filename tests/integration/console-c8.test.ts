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
import { sha256Hex } from '../../foundation/runtime/contracts/digest.js';
import { stableJson } from '../../foundation/runtime/core/stable-json.js';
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
    fileDb?: boolean;
    beforeStart?: (root: Awaited<ReturnType<typeof buildRootApp>>) => void;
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
    dbPath: options.fileDb ? path.join(dir, 'console.sqlite') : ':memory:',
    serveStatic: false,
    now: () => clockRef.current,
  });
  root.assets.rootDir = dir;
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
  return { root, tokens, clockRef, call, setHandle, handle: activeHandle, env };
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

test('S01 部署预览阻塞项在预览与提交复核时均拒绝且无副作用', async (t) => {
  const executions: Array<Record<string, unknown>> = [];
  let blockersByTarget: Record<string, Array<{ code: string; message: string }>> = {
    blocked: [{ code: 'TARGET_NOT_READY', message: 'target is not ready' }],
  };
  const adapter: DeploymentAdapter = {
    adapterId: 's01-blocked-cluster',
    listTargets: () => [
      { deploymentId: 'web', title: 'Web', replicas: 1, readyReplicas: 1, state: 'READY' },
      { deploymentId: 'blocked', title: 'Blocked', replicas: 1, readyReplicas: 0, state: 'DEGRADED' },
    ],
    plan: (input) => ({
      summary: { targetId: input.targetId },
      blockers: blockersByTarget[input.targetId] ?? [],
    }),
    execute: (input) => {
      executions.push(input as unknown as Record<string, unknown>);
      return { status: 'SUCCEEDED', result: { targetId: input.targetId, ok: true } };
    },
  };
  const h = await setup(t, { consoleOptions: { deployments: [adapter] } });

  const blockedPreview = await h.call('/commands/preview', {
    method: 'POST',
    body: { action: 'deployment.restart', targetType: 'deployment', targetId: 'blocked' },
  });
  assert.equal(blockedPreview.status, 200, JSON.stringify(blockedPreview.body));
  assert.equal(blockedPreview.body.allowed, false);
  assert.equal(blockedPreview.body.blockers[0].code, 'TARGET_NOT_READY');
  // Even if the blocker disappears later, an originally blocked preview must stay rejected.
  blockersByTarget = {};
  const blockedSubmit = await h.call('/commands', {
    method: 'POST',
    body: { previewId: blockedPreview.body.previewId, idempotencyKey: 's01-blocked-original' },
  });
  assert.equal(blockedSubmit.status, 409, JSON.stringify(blockedSubmit.body));
  assert.equal(blockedSubmit.body.code, 'PREVIEW_BLOCKED');
  assert.equal(blockedSubmit.body.details.blockers[0].code, 'TARGET_NOT_READY');
  assert.equal(executions.length, 0);
  assert.equal((await h.call('/commands')).body.items.length, 0);

  const preview = await h.call('/commands/preview', {
    method: 'POST',
    body: { action: 'deployment.restart', targetType: 'deployment', targetId: 'web' },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.allowed, true);
  blockersByTarget = { web: [{ code: 'TARGET_NOT_READY', message: 'target became unavailable' }] };
  const revalidated = await h.call('/commands', {
    method: 'POST',
    body: { previewId: preview.body.previewId, idempotencyKey: 's01-revalidate' },
  });
  assert.equal(revalidated.status, 409, JSON.stringify(revalidated.body));
  assert.equal(revalidated.body.code, 'PREVIEW_BLOCKED');
  assert.equal(revalidated.body.details.blockers[0].code, 'TARGET_NOT_READY');
  assert.equal(executions.length, 0);
  assert.equal((await h.call('/commands')).body.items.length, 0);
  // The rejected submit did not create a command or consume the preview; after recovery it can be retried.
  blockersByTarget = {};
  const recovered = await h.call('/commands', {
    method: 'POST',
    body: { previewId: preview.body.previewId, idempotencyKey: 's01-revalidate' },
  });
  assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
  assert.equal(recovered.body.status, 'SUCCEEDED');
  assert.equal(executions.length, 1);
});

test('S01 部署预览原子单次消费且换键或并发均不重放', async (t) => {
  let executions = 0;
  let delayMs = 0;
  const adapter: DeploymentAdapter = {
    adapterId: 's01-single-use-cluster',
    listTargets: () => [{ deploymentId: 'web', title: 'Web', replicas: 1, readyReplicas: 1, state: 'READY' }],
    plan: () => ({ summary: {} }),
    execute: async () => {
      executions += 1;
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return { status: 'SUCCEEDED', result: { ok: true } };
    },
  };
  const h = await setup(t, { consoleOptions: { deployments: [adapter] } });
  const preview = await h.call('/commands/preview', {
    method: 'POST',
    body: { action: 'deployment.restart', targetType: 'deployment', targetId: 'web' },
  });
  assert.equal(preview.status, 200);
  const first = await h.call('/commands', {
    method: 'POST',
    body: { previewId: preview.body.previewId, idempotencyKey: 's01-deploy-1' },
  });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.status, 'SUCCEEDED');
  const sameKey = await h.call('/commands', {
    method: 'POST',
    body: { previewId: preview.body.previewId, idempotencyKey: 's01-deploy-1' },
  });
  assert.equal(sameKey.status, 200, JSON.stringify(sameKey.body));
  assert.equal(sameKey.body.duplicate, true);
  assert.equal(sameKey.body.commandId, first.body.commandId);
  assert.equal(executions, 1);
  const reused = await h.call('/commands', {
    method: 'POST',
    body: { previewId: preview.body.previewId, idempotencyKey: 's01-deploy-2' },
  });
  assert.equal(reused.status, 409, JSON.stringify(reused.body));
  assert.equal(reused.body.code, 'PREVIEW_STALE');
  assert.equal(executions, 1);

  const concurrentPreview = await h.call('/commands/preview', {
    method: 'POST',
    body: { action: 'deployment.restart', targetType: 'deployment', targetId: 'web' },
  });
  assert.equal(concurrentPreview.status, 200);
  delayMs = 25;
  const concurrent = await Promise.all([
    h.call('/commands', { method: 'POST', body: { previewId: concurrentPreview.body.previewId, idempotencyKey: 's01-deploy-c1' } }),
    h.call('/commands', { method: 'POST', body: { previewId: concurrentPreview.body.previewId, idempotencyKey: 's01-deploy-c2' } }),
  ]);
  assert.deepEqual(concurrent.map((item) => item.status).sort(), [200, 409]);
  assert.equal(concurrent.find((item) => item.status === 409)?.body.code, 'PREVIEW_STALE');
  assert.equal(executions, 2);
  const commands = await h.call('/commands?limit=200');
  assert.equal(
    commands.body.items.filter((item: { previewId: string }) => item.previewId === concurrentPreview.body.previewId).length,
    1,
  );

  const sameKeyPreview = await h.call('/commands/preview', {
    method: 'POST',
    body: { action: 'deployment.restart', targetType: 'deployment', targetId: 'web' },
  });
  assert.equal(sameKeyPreview.status, 200);
  const sameKeyConcurrent = await Promise.all([
    h.call('/commands', { method: 'POST', body: { previewId: sameKeyPreview.body.previewId, idempotencyKey: 's01-deploy-same' } }),
    h.call('/commands', { method: 'POST', body: { previewId: sameKeyPreview.body.previewId, idempotencyKey: 's01-deploy-same' } }),
  ]);
  assert.deepEqual(sameKeyConcurrent.map((item) => item.status), [200, 200]);
  assert.equal(sameKeyConcurrent[0].body.commandId, sameKeyConcurrent[1].body.commandId);
  assert.equal(executions, 3);
  const finalView = await h.call(`/commands/${sameKeyConcurrent[0].body.commandId}`);
  assert.equal(finalView.body.status, 'SUCCEEDED');
});

test('S01 部署命令审计不可写时执行前拒绝、执行后回写失败转待核对且不重放', async (t) => {
  let executions = 0;
  const adapter: DeploymentAdapter = {
    adapterId: 's01-audit-cluster',
    listTargets: () => [{ deploymentId: 'web', title: 'Web', replicas: 1, readyReplicas: 1, state: 'READY' }],
    plan: () => ({ summary: {} }),
    execute: () => {
      executions += 1;
      return { status: 'SUCCEEDED', result: { targetId: 'web', ok: true } };
    },
  };
  const h = await setup(t, { consoleOptions: { deployments: [adapter] } });

  const prePreview = await h.call('/commands/preview', {
    method: 'POST',
    body: { action: 'deployment.restart', targetType: 'deployment', targetId: 'web' },
  });
  assert.equal(prePreview.status, 200);
  h.root.db.exec(`
    CREATE TRIGGER s01_audit_deny_all
    BEFORE INSERT ON management_events
    BEGIN
      SELECT RAISE(ABORT, 'audit unavailable');
    END;
  `);
  let preflightFailed;
  try {
    preflightFailed = await h.call('/commands', {
      method: 'POST',
      body: { previewId: prePreview.body.previewId, idempotencyKey: 's01-audit-pre' },
    });
  } finally {
    h.root.db.exec('DROP TRIGGER s01_audit_deny_all;');
  }
  assert.equal(preflightFailed.status, 503);
  assert.equal(preflightFailed.body.code, 'UNAVAILABLE');
  assert.equal(executions, 0);
  assert.equal((await h.call('/commands')).body.items.length, 0);
  const preConsumed = h.root.db.prepare(
    'SELECT consumed_at FROM change_previews WHERE preview_id = ?',
  ).get(prePreview.body.previewId) as { consumed_at: string | null };
  assert.equal(preConsumed.consumed_at, null);
  const recovered = await h.call('/commands', {
    method: 'POST',
    body: { previewId: prePreview.body.previewId, idempotencyKey: 's01-audit-pre' },
  });
  assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
  assert.equal(recovered.body.status, 'SUCCEEDED');
  assert.equal(executions, 1);

  const postPreview = await h.call('/commands/preview', {
    method: 'POST',
    body: { action: 'deployment.restart', targetType: 'deployment', targetId: 'web' },
  });
  assert.equal(postPreview.status, 200);
  h.root.db.exec(`
    CREATE TRIGGER s01_audit_deny_result
    BEFORE INSERT ON management_events
    WHEN NEW.type = 'deployment.command.succeeded'
    BEGIN
      SELECT RAISE(ABORT, 'audit secret /private/path');
    END;
  `);
  let degraded;
  try {
    degraded = await h.call('/commands', {
      method: 'POST',
      body: { previewId: postPreview.body.previewId, idempotencyKey: 's01-audit-post' },
    });
  } finally {
    h.root.db.exec('DROP TRIGGER s01_audit_deny_result;');
  }
  assert.equal(degraded.status, 200, JSON.stringify(degraded.body));
  assert.equal(degraded.body.status, 'PENDING_RECONCILIATION');
  assert.equal(degraded.body.errorCode, 'AUDIT_WRITE_FAILED');
  assert.equal(executions, 2);
  assert.equal(JSON.stringify(degraded.body).includes('audit secret'), false);
  const degradedView = await h.call(`/commands/${degraded.body.commandId}`);
  assert.equal(degradedView.body.status, 'PENDING_RECONCILIATION');
  assert.equal(degradedView.body.errorCode, 'AUDIT_WRITE_FAILED');
  assert.equal(degradedView.body.result.recovery.previewId, postPreview.body.previewId);
  assert.equal(degradedView.body.result.recovery.params.replicas, undefined);
  assert.ok(degradedView.body.transitions.some((item: { status: string }) => item.status === 'PENDING_RECONCILIATION'));
  const postRetry = await h.call('/commands', {
    method: 'POST',
    body: { previewId: postPreview.body.previewId, idempotencyKey: 's01-audit-post' },
  });
  assert.equal(postRetry.status, 200, JSON.stringify(postRetry.body));
  assert.equal(postRetry.body.duplicate, true);
  assert.equal(postRetry.body.commandId, degraded.body.commandId);
  assert.equal(postRetry.body.status, 'PENDING_RECONCILIATION');
  assert.equal(executions, 2);
  const postReuse = await h.call('/commands', {
    method: 'POST',
    body: { previewId: postPreview.body.previewId, idempotencyKey: 's01-audit-post-2' },
  });
  assert.equal(postReuse.status, 409, JSON.stringify(postReuse.body));
  assert.equal(postReuse.body.code, 'PREVIEW_STALE');
  assert.equal(executions, 2);
  const audit = await h.call('/audit?limit=200', { token: h.tokens.auditor });
  const types = audit.body.items.map((item: { type: string }) => item.type);
  assert.ok(types.includes('deployment.command.started'));
  assert.ok(types.includes('command.outcome_unknown'));
  assert.equal(JSON.stringify(audit.body).includes('audit secret'), false);

  const fallbackPreview = await h.call('/commands/preview', {
    method: 'POST',
    body: { action: 'deployment.restart', targetType: 'deployment', targetId: 'web' },
  });
  assert.equal(fallbackPreview.status, 200);
  h.root.db.exec(`
    CREATE TRIGGER s01_audit_deny_after_start
    BEFORE INSERT ON management_events
    WHEN NEW.type <> 'deployment.command.started'
    BEGIN
      SELECT RAISE(ABORT, 'post audit unavailable');
    END;
  `);
  let fallback;
  try {
    fallback = await h.call('/commands', {
      method: 'POST',
      body: { previewId: fallbackPreview.body.previewId, idempotencyKey: 's01-audit-fallback' },
    });
  } finally {
    h.root.db.exec('DROP TRIGGER s01_audit_deny_after_start;');
  }
  assert.equal(fallback.status, 200, JSON.stringify(fallback.body));
  assert.equal(fallback.body.status, 'PENDING_RECONCILIATION');
  assert.equal(fallback.body.errorCode, 'AUDIT_WRITE_FAILED');
  assert.equal(executions, 3);
  assert.equal(JSON.stringify(fallback.body).includes('post audit unavailable'), false);
  const fallbackView = await h.call(`/commands/${fallback.body.commandId}`);
  assert.equal(fallbackView.body.status, 'PENDING_RECONCILIATION');
  assert.ok(fallbackView.body.auditEventId, 'preflight audit id should remain traceable');
  assert.ok(fallbackView.body.transitions.some((item: { status: string }) => item.status === 'PENDING_RECONCILIATION'));
  const fallbackRetry = await h.call('/commands', {
    method: 'POST',
    body: { previewId: fallbackPreview.body.previewId, idempotencyKey: 's01-audit-fallback' },
  });
  assert.equal(fallbackRetry.status, 200, JSON.stringify(fallbackRetry.body));
  assert.equal(fallbackRetry.body.duplicate, true);
  assert.equal(fallbackRetry.body.commandId, fallback.body.commandId);
  assert.equal(fallbackRetry.body.status, 'PENDING_RECONCILIATION');
  assert.equal(executions, 3);
});

test('S01 陈旧 RUNNING 部署命令同键重试转待核对且不自动重放', async (t) => {
  let executions = 0;
  const adapter: DeploymentAdapter = {
    adapterId: 's01-stale-cluster',
    listTargets: () => [{ deploymentId: 'web', title: 'Web', replicas: 1, readyReplicas: 1, state: 'READY' }],
    plan: () => ({ summary: {} }),
    execute: () => {
      executions += 1;
      return { status: 'SUCCEEDED', result: { ok: true } };
    },
  };
  const h = await setup(t, { consoleOptions: { deployments: [adapter] } });
  const preview = await h.call('/commands/preview', {
    method: 'POST',
    body: { action: 'deployment.restart', targetType: 'deployment', targetId: 'web' },
  });
  assert.equal(preview.status, 200);
  const previewId = preview.body.previewId as string;
  const key = 's01-stale-running';
  const digest = sha256Hex(stableJson({ previewId, idempotencyKey: key, reason: null }));
  h.root.db.prepare(
    `INSERT INTO console_commands
      (command_id, environment, tenant_id, app_id, action, target_type, target_id, actor,
       idempotency_key, request_digest, preview_id, expected_revision, status, reason,
       result_json, error_code, audit_event_id, created_at, updated_at)
     VALUES ('stale-running-cmd', 'local', ?, ?, 'deployment.restart', 'deployment', 'web', 'admin-1',
             ?, ?, ?, 0, 'RUNNING', NULL, NULL, NULL, NULL, ?, ?)`,
  ).run(scope.tenantId, scope.appId, key, digest, previewId, T0, T0);
  h.root.db.prepare(
    `UPDATE change_previews SET consumed_at = ?, consumed_command_id = 'stale-running-cmd'
     WHERE preview_id = ?`,
  ).run(T0, previewId);
  h.clockRef.current = new Date(Date.parse(T0) + 10_000);
  const retry = await h.call('/commands', {
    method: 'POST',
    body: { previewId, idempotencyKey: key },
  });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.duplicate, true);
  assert.equal(retry.body.commandId, 'stale-running-cmd');
  assert.equal(retry.body.status, 'PENDING_RECONCILIATION');
  assert.equal(retry.body.errorCode, 'ADAPTER_RESULT_UNKNOWN');
  assert.equal(retry.body.result.recovery.previewId, previewId);
  assert.equal(executions, 0);
  const view = await h.call('/commands/stale-running-cmd');
  assert.equal(view.body.status, 'PENDING_RECONCILIATION');
  assert.ok(view.body.transitions.some((item: { status: string }) => item.status === 'PENDING_RECONCILIATION'));
  const reuse = await h.call('/commands', {
    method: 'POST',
    body: { previewId, idempotencyKey: 's01-stale-running-new' },
  });
  assert.equal(reuse.status, 409, JSON.stringify(reuse.body));
  assert.equal(reuse.body.code, 'PREVIEW_STALE');
  assert.equal(executions, 0);
});

test('S01 修复：进程重启后陈旧 RUNNING 部署命令无需原幂等键自动恢复且不重放', async (t) => {
  let executions = 0;
  const adapter: DeploymentAdapter = {
    adapterId: 's01-restart-cluster',
    listTargets: () => [
      { deploymentId: 'web', title: 'Web', replicas: 5, readyReplicas: 5, state: 'READY' },
    ],
    plan: () => ({ summary: {} }),
    execute: () => {
      executions += 1;
      return { status: 'SUCCEEDED', result: { ok: true } };
    },
  };
  const consoleOptions: ConsoleOptions = { deployments: [adapter] };
  const h = await setup(t, { fileDb: true, consoleOptions });
  const preview = await h.call('/commands/preview', {
    method: 'POST',
    body: {
      action: 'deployment.scale',
      targetType: 'deployment',
      targetId: 'web',
      params: { replicas: 5 },
    },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const previewId = preview.body.previewId as string;
  const key = 's01-stale-restart-key';
  const commandId = 'stale-restart-cmd';
  const digest = sha256Hex(stableJson({ previewId, idempotencyKey: key, reason: null }));
  h.root.db.prepare(
    `INSERT INTO console_commands
      (command_id, environment, tenant_id, app_id, action, target_type, target_id, actor,
       idempotency_key, request_digest, preview_id, expected_revision, status, reason,
       result_json, error_code, audit_event_id, created_at, updated_at)
     VALUES (?, 'local', ?, ?, 'deployment.scale', 'deployment', 'web', 'admin-1',
             ?, ?, ?, 0, 'RUNNING', NULL, NULL, NULL, NULL, ?, ?)`,
  ).run(commandId, scope.tenantId, scope.appId, key, digest, previewId, T0, T0);
  h.root.db.prepare(
    `UPDATE change_previews SET consumed_at = ?, consumed_command_id = ?
     WHERE preview_id = ?`,
  ).run(T0, commandId, previewId);

  h.clockRef.current = new Date(Date.parse(T0) + 10_000);
  await h.handle.close();
  const restarted = await startConsole(
    h.root,
    { ...h.env, AINS_CONSOLE_PORT: await freePort() },
    {
      sampleIntervalMs: 10_000,
      minRefreshIntervalMs: 10,
      now: () => h.clockRef.current,
      ...consoleOptions,
    },
  );
  assert.ok(restarted, 'console should restart');
  h.setHandle(restarted);
  t.after(async () => {
    await restarted.close().catch(() => {});
  });

  // Startup/initialization sweep recovers the stale deployment command.
  const startupRow = h.root.db
    .prepare('SELECT status, error_code, result_json FROM console_commands WHERE command_id = ?')
    .get(commandId) as { status: string; error_code: string; result_json: string };
  assert.equal(startupRow.status, 'PENDING_RECONCILIATION');
  assert.equal(startupRow.error_code, 'ADAPTER_RESULT_UNKNOWN');
  const startupResult = JSON.parse(startupRow.result_json) as {
    recovery: Record<string, unknown>;
  };
  assert.deepEqual(startupResult.recovery, {
    commandId,
    previewId,
    adapterId: 's01-restart-cluster',
    action: 'deployment.scale',
    targetType: 'deployment',
    targetId: 'web',
    params: { replicas: 5 },
  });

  // Discovery works without the original idempotency key.
  const list = await h.call('/commands?limit=200');
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const listed = (list.body.items as Array<Record<string, any>>).find(
    (item) => item.commandId === commandId,
  );
  assert.ok(listed);
  assert.equal(listed.status, 'PENDING_RECONCILIATION');
  assert.deepEqual(listed.result.recovery, startupResult.recovery);
  assert.ok(
    (listed.transitions as Array<{ status: string }>).some(
      (item) => item.status === 'PENDING_RECONCILIATION',
    ),
  );
  const detail = await h.call(`/commands/${commandId}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.status, 'PENDING_RECONCILIATION');
  assert.deepEqual(detail.body.result.recovery, startupResult.recovery);
  const audit = await h.call('/audit?type=command.outcome_unknown', {
    token: h.tokens.auditor,
  });
  assert.equal(audit.status, 200);
  assert.equal(
    audit.body.items.filter((item: { targetId: string }) => item.targetId === 'web').length,
    1,
  );

  const reuse = await h.call('/commands', {
    method: 'POST',
    body: { previewId, idempotencyKey: 's01-stale-restart-new-key' },
  });
  assert.equal(reuse.status, 409, JSON.stringify(reuse.body));
  assert.equal(reuse.body.code, 'PREVIEW_STALE');

  const retry = await h.call('/commands', {
    method: 'POST',
    body: { previewId, idempotencyKey: key },
  });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.duplicate, true);
  assert.equal(retry.body.commandId, commandId);
  assert.equal(retry.body.status, 'PENDING_RECONCILIATION');
  assert.equal(retry.body.errorCode, 'ADAPTER_RESULT_UNKNOWN');
  assert.equal(executions, 0);
});

test('S01 修复：适配器超时待核对结果包含完整 recovery 元数据', async (t) => {
  const adapter: DeploymentAdapter = {
    adapterId: 's01-timeout-cluster',
    listTargets: () => [
      { deploymentId: 'web', title: 'Web', replicas: 1, readyReplicas: 1, state: 'READY' },
    ],
    plan: () => ({ summary: {} }),
    execute: () =>
      new Promise((resolve) =>
        setTimeout(() => resolve({ status: 'SUCCEEDED', result: { late: true } }), 250),
      ),
  };
  const h = await setup(t, {
    consoleOptions: { deployments: [adapter], deploymentTimeoutMs: 30 },
  });
  const preview = await h.call('/commands/preview', {
    method: 'POST',
    body: {
      action: 'deployment.scale',
      targetType: 'deployment',
      targetId: 'web',
      params: { replicas: 7 },
    },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const submitted = await h.call('/commands', {
    method: 'POST',
    body: { previewId: preview.body.previewId, idempotencyKey: 's01-timeout-scale-7' },
  });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  assert.equal(submitted.body.status, 'PENDING_RECONCILIATION');
  assert.equal(submitted.body.errorCode, 'ADAPTER_RESULT_UNKNOWN');
  const recovery = {
    commandId: submitted.body.commandId,
    previewId: preview.body.previewId,
    adapterId: 's01-timeout-cluster',
    action: 'deployment.scale',
    targetType: 'deployment',
    targetId: 'web',
    params: { replicas: 7 },
  };
  assert.deepEqual(submitted.body.result.recovery, recovery);
  const view = await h.call(`/commands/${submitted.body.commandId}`);
  assert.equal(view.status, 200, JSON.stringify(view.body));
  assert.equal(view.body.status, 'PENDING_RECONCILIATION');
  assert.deepEqual(view.body.result.recovery, recovery);
});

test('S01 修复：受阻 process.cancel 预览在服务端拦截且不写虚假成功审计', async (t) => {
  const h = await setup(t);
  const context = { ...scope, userId: 'seed' };
  const commandCount = () =>
    (h.root.db.prepare('SELECT COUNT(*) AS n FROM console_commands').get() as { n: number }).n;
  const cancelledAuditCount = () =>
    (
      h.root.db
        .prepare(`SELECT COUNT(*) AS n FROM management_events WHERE type = 'process.cancelled'`)
        .get() as { n: number }
    ).n;
  const previewConsumedAt = (previewId: string) =>
    (
      h.root.db
        .prepare('SELECT consumed_at FROM change_previews WHERE preview_id = ?')
        .get(previewId) as { consumed_at: string | null }
    ).consumed_at;

  const terminal = h.root.runtime.startProcess({
    workflowId: 'scrape-analyze-persist',
    version: 2,
    businessKey: 'S01-CANCEL-TERMINAL',
    context,
    input: { orderId: 'S01-CANCEL-TERMINAL', sourceUrl: 'https://example.com/orders/terminal' },
  }).process;
  h.root.runtime.cancelProcess(terminal.id, context, 'terminal before preview');
  const terminalPreview = await h.call('/commands/preview', {
    method: 'POST',
    body: { action: 'process.cancel', targetType: 'process', targetId: terminal.id },
  });
  assert.equal(terminalPreview.status, 200, JSON.stringify(terminalPreview.body));
  assert.equal(terminalPreview.body.allowed, false);
  assert.equal(terminalPreview.body.blockers[0].code, 'PROCESS_ALREADY_FINALIZED');
  const commandsBeforeTerminal = commandCount();
  const auditsBeforeTerminal = cancelledAuditCount();
  const terminalSubmit = await h.call('/commands', {
    method: 'POST',
    body: {
      previewId: terminalPreview.body.previewId,
      idempotencyKey: 's01-terminal-cancel-1',
    },
  });
  assert.equal(terminalSubmit.status, 409, JSON.stringify(terminalSubmit.body));
  assert.equal(terminalSubmit.body.code, 'PREVIEW_BLOCKED');
  assert.equal(terminalSubmit.body.details.blockers[0].code, 'PROCESS_ALREADY_FINALIZED');
  assert.equal(commandCount(), commandsBeforeTerminal);
  assert.equal(cancelledAuditCount(), auditsBeforeTerminal);
  assert.equal(previewConsumedAt(terminalPreview.body.previewId), null);

  const running = h.root.runtime.startProcess({
    workflowId: 'scrape-analyze-persist',
    version: 2,
    businessKey: 'S01-CANCEL-CONCURRENT-SUBMIT',
    context,
    input: { orderId: 'S01-CANCEL-CONCURRENT-SUBMIT', sourceUrl: 'https://example.com/orders/race' },
  }).process;
  const racePreview = await h.call('/commands/preview', {
    method: 'POST',
    body: { action: 'process.cancel', targetType: 'process', targetId: running.id },
  });
  assert.equal(racePreview.status, 200, JSON.stringify(racePreview.body));
  assert.equal(racePreview.body.allowed, true);
  h.root.runtime.cancelProcess(running.id, context, 'concurrent cancel after preview');
  const commandsBeforeRace = commandCount();
  const auditsBeforeRace = cancelledAuditCount();
  const raceSubmit = await h.call('/commands', {
    method: 'POST',
    body: { previewId: racePreview.body.previewId, idempotencyKey: 's01-race-cancel-1' },
  });
  assert.equal(raceSubmit.status, 409, JSON.stringify(raceSubmit.body));
  assert.ok(
    raceSubmit.body.code === 'PREVIEW_STALE' || raceSubmit.body.code === 'PREVIEW_BLOCKED',
    JSON.stringify(raceSubmit.body),
  );
  assert.equal(commandCount(), commandsBeforeRace);
  assert.equal(cancelledAuditCount(), auditsBeforeRace);
  assert.equal(previewConsumedAt(racePreview.body.previewId), null);
});

test('S01 修复：transition 写入失败不改标审计错误且兜底审计与待核对落盘', async (t) => {
  let executions = 0;
  const adapter: DeploymentAdapter = {
    adapterId: 's01-ledger-cluster',
    listTargets: () => [
      { deploymentId: 'web', title: 'Web', replicas: 1, readyReplicas: 1, state: 'READY' },
    ],
    plan: () => ({ summary: {} }),
    execute: () => {
      executions += 1;
      return { status: 'SUCCEEDED', result: { ok: true } };
    },
  };
  const h = await setup(t, { consoleOptions: { deployments: [adapter] } });
  const preview = await h.call('/commands/preview', {
    method: 'POST',
    body: {
      action: 'deployment.restart',
      targetType: 'deployment',
      targetId: 'web',
    },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  h.root.db.exec(`
    CREATE TRIGGER s01_deny_final_transition
    BEFORE INSERT ON console_command_transitions
    WHEN NEW.status IN ('SUCCEEDED', 'FAILED', 'PENDING_RECONCILIATION')
    BEGIN
      SELECT RAISE(ABORT, 'transition unavailable');
    END;
  `);
  let submitted;
  try {
    submitted = await h.call('/commands', {
      method: 'POST',
      body: { previewId: preview.body.previewId, idempotencyKey: 's01-transition-fail' },
    });
  } finally {
    h.root.db.exec('DROP TRIGGER s01_deny_final_transition;');
  }
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  assert.equal(submitted.body.status, 'PENDING_RECONCILIATION');
  assert.equal(submitted.body.errorCode, 'LEDGER_WRITE_FAILED');
  assert.notEqual(submitted.body.errorCode, 'AUDIT_WRITE_FAILED');
  assert.equal(submitted.body.result.recovery.commandId, submitted.body.commandId);
  assert.equal(submitted.body.result.recovery.previewId, preview.body.previewId);
  assert.equal(submitted.body.result.recovery.adapterId, 's01-ledger-cluster');
  assert.equal(submitted.body.result.recovery.action, 'deployment.restart');
  assert.equal(submitted.body.result.recovery.targetType, 'deployment');
  assert.equal(submitted.body.result.recovery.targetId, 'web');
  assert.deepEqual(submitted.body.result.recovery.params, {});
  const stored = h.root.db
    .prepare('SELECT status, error_code, result_json FROM console_commands WHERE command_id = ?')
    .get(submitted.body.commandId) as {
    status: string;
    error_code: string;
    result_json: string;
  };
  assert.equal(stored.status, 'PENDING_RECONCILIATION');
  assert.equal(stored.error_code, 'LEDGER_WRITE_FAILED');
  assert.equal(
    (JSON.parse(stored.result_json) as { recovery: { adapterId: string } }).recovery.adapterId,
    's01-ledger-cluster',
  );
  const view = await h.call(`/commands/${submitted.body.commandId}`);
  assert.equal(view.status, 200, JSON.stringify(view.body));
  assert.equal(view.body.status, 'PENDING_RECONCILIATION');
  assert.equal(view.body.errorCode, 'LEDGER_WRITE_FAILED');
  assert.equal(view.body.result.recovery.previewId, preview.body.previewId);
  const audit = await h.call('/audit?type=command.outcome_unknown', {
    token: h.tokens.auditor,
  });
  assert.equal(audit.status, 200);
  const unknownAudits = (audit.body.items as Array<{ type: string; eventId: string }>).filter(
    (item) => item.type === 'command.outcome_unknown',
  );
  assert.equal(unknownAudits.length, 1);
  assert.equal(view.body.auditEventId, unknownAudits[0].eventId);
  assert.equal(executions, 1);
  const retry = await h.call('/commands', {
    method: 'POST',
    body: { previewId: preview.body.previewId, idempotencyKey: 's01-transition-fail' },
  });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.duplicate, true);
  assert.equal(retry.body.commandId, submitted.body.commandId);
  assert.equal(retry.body.status, 'PENDING_RECONCILIATION');
  assert.equal(executions, 1);
});

test('S01 修复：账本 UPDATE 失败返回 503 而非合成待核对，恢复写后读取超时恢复且不重放', async (t) => {
  let executions = 0;
  const adapter: DeploymentAdapter = {
    adapterId: 's01-ledger-update-cluster',
    listTargets: () => [
      { deploymentId: 'web', title: 'Web', replicas: 1, readyReplicas: 1, state: 'READY' },
    ],
    plan: () => ({ summary: {} }),
    execute: () => {
      executions += 1;
      return { status: 'SUCCEEDED', result: { ok: true } };
    },
  };
  const h = await setup(t, { consoleOptions: { deployments: [adapter] } });
  const preview = await h.call('/commands/preview', {
    method: 'POST',
    body: {
      action: 'deployment.restart',
      targetType: 'deployment',
      targetId: 'web',
    },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  h.root.db.exec(`
    CREATE TRIGGER s01_deny_ledger_status_update
    BEFORE UPDATE ON console_commands
    WHEN NEW.status <> OLD.status
    BEGIN
      SELECT RAISE(ABORT, 'ledger unavailable');
    END;
  `);
  let failed;
  try {
    failed = await h.call('/commands', {
      method: 'POST',
      body: { previewId: preview.body.previewId, idempotencyKey: 's01-ledger-update-fail' },
    });
  } finally {
    h.root.db.exec('DROP TRIGGER s01_deny_ledger_status_update;');
  }
  assert.equal(failed.status, 503, JSON.stringify(failed.body));
  assert.equal(failed.body.code, 'UNAVAILABLE');
  assert.equal(executions, 1);
  const row = h.root.db
    .prepare(
      `SELECT command_id, status, error_code FROM console_commands WHERE idempotency_key = ?`,
    )
    .get('s01-ledger-update-fail') as {
    command_id: string;
    status: string;
    error_code: string | null;
  };
  assert.equal(row.status, 'RUNNING');
  h.clockRef.current = new Date(Date.parse(T0) + 10_000);
  const detail = await h.call(`/commands/${row.command_id}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.status, 'PENDING_RECONCILIATION');
  assert.equal(detail.body.errorCode, 'ADAPTER_RESULT_UNKNOWN');
  assert.deepEqual(detail.body.result.recovery, {
    commandId: row.command_id,
    previewId: preview.body.previewId,
    adapterId: 's01-ledger-update-cluster',
    action: 'deployment.restart',
    targetType: 'deployment',
    targetId: 'web',
    params: {},
  });
  assert.ok(
    (detail.body.transitions as Array<{ status: string }>).some(
      (item) => item.status === 'PENDING_RECONCILIATION',
    ),
  );
  const audit = await h.call('/audit?type=command.outcome_unknown', {
    token: h.tokens.auditor,
  });
  assert.equal(audit.status, 200);
  assert.ok(
    (audit.body.items as Array<{ targetId: string }>).some((item) => item.targetId === 'web'),
  );
  assert.equal(executions, 1);
  const retry = await h.call('/commands', {
    method: 'POST',
    body: { previewId: preview.body.previewId, idempotencyKey: 's01-ledger-update-fail' },
  });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.duplicate, true);
  assert.equal(retry.body.commandId, row.command_id);
  assert.equal(retry.body.status, 'PENDING_RECONCILIATION');
  assert.equal(executions, 1);
});

function seedStaleDeploymentRow(
  root: { db: any },
  options: {
    commandId: string;
    previewId: string;
    action: string;
    targetId: string;
    key: string;
    updatedAt: string;
    adapterId: string;
    params?: Record<string, unknown>;
  },
): void {
  const digest = sha256Hex(
    stableJson({
      previewId: options.previewId,
      idempotencyKey: options.key,
      reason: null,
    }),
  );
  root.db
    .prepare(
      `INSERT INTO change_previews
        (preview_id, environment, tenant_id, app_id, actor, action, target_type,
         target_id, params_json, blockers_json, base_revision, expires_at, created_at,
         consumed_at, consumed_command_id)
       VALUES (?, 'local', ?, ?, 'admin-1', ?, 'deployment', ?, ?, NULL, 0,
               '2026-12-24T01:00:00.000Z', ?, ?, ?)`,
    )
    .run(
      options.previewId,
      scope.tenantId,
      scope.appId,
      options.action,
      options.targetId,
      stableJson({
        adapterId: options.adapterId,
        params: options.params ?? {},
        reason: null,
      }),
      options.updatedAt,
      options.updatedAt,
      options.commandId,
    );
  root.db
    .prepare(
      `INSERT INTO console_commands
        (command_id, environment, tenant_id, app_id, action, target_type, target_id, actor,
         idempotency_key, request_digest, preview_id, expected_revision, status, reason,
         result_json, error_code, audit_event_id, created_at, updated_at)
       VALUES (?, 'local', ?, ?, ?, 'deployment', ?, 'admin-1', ?, ?, ?, 0, 'RUNNING', NULL,
               NULL, NULL, NULL, ?, ?)`,
    )
    .run(
      options.commandId,
      scope.tenantId,
      scope.appId,
      options.action,
      options.targetId,
      options.key,
      digest,
      options.previewId,
      options.updatedAt,
      options.updatedAt,
    );
}

test('S01 收口：启动与读取扫描隔离陈旧恢复异常，后续重试可恢复且不拖垮服务', async (t) => {
  let executions = 0;
  const adapter: DeploymentAdapter = {
    adapterId: 's01-isolation-cluster',
    listTargets: () => [
      { deploymentId: 'web', title: 'Web', replicas: 1, readyReplicas: 1, state: 'READY' },
    ],
    plan: () => ({ summary: {} }),
    execute: () => {
      executions += 1;
      return { status: 'SUCCEEDED', result: { ok: true } };
    },
  };
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((item) => String(item)).join(' '));
  };
  t.after(() => {
    console.warn = originalWarn;
  });
  const previewId = 's01-isolated-stale-preview';
  const commandId = 's01-isolated-stale-cmd';
  const h = await setup(t, {
    consoleOptions: { deployments: [adapter] },
    beforeStart: (root) => {
      root.db.exec(`
        CREATE TRIGGER s01_deny_recovery_audit
        BEFORE INSERT ON management_events
        BEGIN
          SELECT RAISE(ABORT, 'audit unavailable /private/secret');
        END;
      `);
      seedStaleDeploymentRow(root, {
        commandId,
        previewId,
        action: 'deployment.restart',
        targetId: 'web',
        key: 's01-isolated-stale-key',
        updatedAt: new Date(Date.parse(T0) - 10_000).toISOString(),
        adapterId: 's01-isolation-cluster',
      });
    },
  });

  const startupRow = h.root.db
    .prepare('SELECT status, error_code FROM console_commands WHERE command_id = ?')
    .get(commandId) as { status: string; error_code: string | null };
  assert.equal(startupRow.status, 'RUNNING');
  assert.equal(executions, 0);
  assert.ok(warnings.length >= 1, 'startup recovery failure should be logged');
  assert.equal(
    warnings.some(
      (item) => item.includes('/private/secret') || item.includes('audit unavailable'),
    ),
    false,
  );

  h.clockRef.current = new Date(Date.parse(T0) + 10_000);
  const list = await h.call('/commands?limit=200');
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const listed = (list.body.items as Array<Record<string, any>>).find(
    (item) => item.commandId === commandId,
  );
  assert.ok(listed);
  assert.equal(listed.status, 'RUNNING');
  const detail = await h.call(`/commands/${commandId}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.status, 'RUNNING');
  assert.ok(warnings.length >= 2);
  assert.equal(
    warnings.some(
      (item) => item.includes('/private/secret') || item.includes('audit unavailable'),
    ),
    false,
  );

  h.root.db.exec('DROP TRIGGER s01_deny_recovery_audit;');
  const recoveredList = await h.call('/commands?limit=200');
  assert.equal(recoveredList.status, 200, JSON.stringify(recoveredList.body));
  const recovered = (recoveredList.body.items as Array<Record<string, any>>).find(
    (item) => item.commandId === commandId,
  );
  assert.ok(recovered);
  assert.equal(recovered.status, 'PENDING_RECONCILIATION');
  assert.equal(recovered.errorCode, 'ADAPTER_RESULT_UNKNOWN');
  assert.deepEqual(recovered.result.recovery, {
    commandId,
    previewId,
    adapterId: 's01-isolation-cluster',
    action: 'deployment.restart',
    targetType: 'deployment',
    targetId: 'web',
    params: {},
  });
  assert.ok(
    (recovered.transitions as Array<{ status: string }>).some(
      (item) => item.status === 'PENDING_RECONCILIATION',
    ),
  );
  const audit = await h.call('/audit?type=command.outcome_unknown', {
    token: h.tokens.auditor,
  });
  assert.equal(audit.status, 200);
  assert.equal(
    (audit.body.items as Array<{ targetId: string }>).filter(
      (item) => item.targetId === 'web',
    ).length,
    1,
  );
  assert.equal(executions, 0);

  const again = await h.call(`/commands/${commandId}`);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.status, 'PENDING_RECONCILIATION');
  const auditAgain = await h.call('/audit?type=command.outcome_unknown', {
    token: h.tokens.auditor,
  });
  assert.equal(
    (auditAgain.body.items as Array<{ targetId: string }>).filter(
      (item) => item.targetId === 'web',
    ).length,
    1,
  );
});

test('S01 收口：非法 deploymentTimeoutMs 归一化默认值且无 Timeout 告警', async (t) => {
  const invalidValues: unknown[] = [
    0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    1.5,
    2_147_483_648,
  ];
  const timeoutWarnings: string[] = [];
  const onWarning = (warning: Error & { name?: string }) => {
    const name = warning.name ?? '';
    if (name.startsWith('Timeout') || warning.message.includes('Timeout')) {
      timeoutWarnings.push(`${name}:${warning.message}`);
    }
  };
  process.on('warning', onWarning);
  t.after(() => {
    process.off('warning', onWarning);
  });

  for (let index = 0; index < invalidValues.length; index += 1) {
    const invalid = invalidValues[index];
    const label = String(invalid);
    let executions = 0;
    const adapter: DeploymentAdapter = {
      adapterId: 's01-timeout-normalize-cluster',
      listTargets: () => [
        { deploymentId: 'web', title: 'Web', replicas: 1, readyReplicas: 1, state: 'READY' },
      ],
      plan: () => ({ summary: {} }),
      execute: () => {
        executions += 1;
        return new Promise((resolve) =>
          setTimeout(() => resolve({ status: 'SUCCEEDED', result: { ok: true } }), 5),
        );
      },
    };
    const h = await setup(t, {
      consoleOptions: {
        deployments: [adapter],
        deploymentTimeoutMs: invalid as number,
      },
    });
    const preview = await h.call('/commands/preview', {
      method: 'POST',
      body: { action: 'deployment.restart', targetType: 'deployment', targetId: 'web' },
    });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    const submitted = await h.call('/commands', {
      method: 'POST',
      body: {
        previewId: preview.body.previewId,
        idempotencyKey: `s01-invalid-timeout-${index}`,
      },
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    assert.equal(
      submitted.body.status,
      'SUCCEEDED',
      `deploymentTimeoutMs=${label} should fall back to default: ${JSON.stringify(submitted.body)}`,
    );
    assert.equal(executions, 1);

    const staleCommandId = `stale-invalid-timeout-${index}`;
    const stalePreviewId = `stale-invalid-preview-${index}`;
    seedStaleDeploymentRow(h.root, {
      commandId: staleCommandId,
      previewId: stalePreviewId,
      action: 'deployment.restart',
      targetId: 'web',
      key: `stale-invalid-timeout-key-${index}`,
      updatedAt: T0,
      adapterId: 's01-timeout-normalize-cluster',
    });
    h.clockRef.current = new Date(Date.parse(T0) + 7_000);
    const list = await h.call('/commands?limit=200');
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const stale = (list.body.items as Array<Record<string, any>>).find(
      (item) => item.commandId === staleCommandId,
    );
    assert.ok(stale);
    assert.equal(
      stale.status,
      'PENDING_RECONCILIATION',
      `deploymentTimeoutMs=${label} should recover stale RUNNING after default threshold`,
    );
    assert.equal(executions, 1);
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(timeoutWarnings, []);
});
