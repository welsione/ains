import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { buildRootApp } from '../../apps/server/src/app.js';
import { startConsole } from '../../apps/server/src/console.js';
import { modules } from '../../.ains/generated/registry/server.js';
import { openDatabaseConnection } from '../../foundation/runtime/server/database.js';
import { sha256Hex } from '../../foundation/runtime/contracts/digest.js';
import { stableJson } from '../../foundation/runtime/core/stable-json.js';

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
  options: { fileDb?: boolean; tmpDir?: string } = {},
) {
  const dir = options.tmpDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'ains-console-c7-'));
  if (!options.tmpDir) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const viewToken = token();
  const tokens = {
    viewer: viewToken,
    operator: token(),
    publisher: token(),
    auditor: token(),
    admin: token(),
    otherScope: token(),
    forged: token(),
  };
  const identitiesFile = path.join(dir, 'identities.json');
  fs.writeFileSync(
    identitiesFile,
    JSON.stringify(
      {
        identities: [
          { id: 'ops-1', token: tokens.operator, roles: ['operator'], scope },
          { id: 'pub-1', token: tokens.publisher, roles: ['publisher'], scope },
          { id: 'audit-1', token: tokens.auditor, roles: ['auditor'], scope },
          { id: 'admin-1', token: tokens.admin, roles: ['admin'], scope },
          {
            id: 'other-admin',
            token: tokens.otherScope,
            roles: ['admin'],
            scope: { tenantId: 'other-tenant', appId: 'other-app' },
          },
        ],
      },
      null,
      2,
    ),
  );
  const clockRef = { current: new Date(T0) };
  const root = await buildRootApp({
    modules,
    dbPath: options.fileDb ? path.join(dir, 'app.sqlite') : ':memory:',
    serveStatic: false,
    now: () => clockRef.current,
  });
  root.assets.rootDir = dir;
  t.after(async () => {
    await root.app.close();
  });
  const env = {
    AINS_CONSOLE_ENABLED: 'true',
    AINS_CONSOLE_MODE: 'management',
    AINS_CONSOLE_TOKEN: viewToken,
    AINS_CONSOLE_PORT: await freePort(),
    AINS_CONSOLE_IDENTITIES_FILE: identitiesFile,
    DEMO_TENANT_ID: scope.tenantId,
    DEMO_APP_ID: scope.appId,
  };
  let handle = await startConsole(root, env, {
    sampleIntervalMs: 5000,
    minRefreshIntervalMs: 10,
    now: () => clockRef.current,
  });
  assert.ok(handle, 'management console should start with identities and commands');
  const openHandles: Array<NonNullable<typeof handle>> = [handle];
  t.after(async () => {
    for (const item of openHandles) {
      await item.close().catch(() => {});
    }
  });
  async function restartConsole() {
    await handle!.close();
    const nextEnv = { ...env, AINS_CONSOLE_PORT: await freePort() };
    handle = await startConsole(root, nextEnv, {
      sampleIntervalMs: 5000,
      minRefreshIntervalMs: 10,
      now: () => clockRef.current,
    });
    assert.ok(handle);
    openHandles.push(handle);
    return handle;
  }
  async function call(
    route: string,
    options2: {
      method?: string;
      token?: string;
      body?: unknown;
      headers?: Record<string, string>;
      portHandle?: NonNullable<typeof handle>;
    } = {},
  ) {
    const target = options2.portHandle ?? handle!;
    const response = await fetch(target.address + 'api/v1' + route, {
      method: options2.method ?? 'GET',
      headers: {
        authorization: 'Bearer ' + (options2.token ?? tokens.operator),
        ...(options2.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(options2.headers ?? {}),
      },
      ...(options2.body === undefined ? {} : { body: JSON.stringify(options2.body) }),
    });
    const text = await response.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: response.status, body };
  }
  async function change(action: string, targetType: string, targetId: string, idempotencyKey: string, reason = 'console test') {
    const preview = await call('/commands/preview', {
      method: 'POST',
      body: { action, targetType, targetId, reason },
    });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    const submitted = await call('/commands', {
      method: 'POST',
      body: { previewId: preview.body.previewId, idempotencyKey, reason },
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    return { preview: preview.body, submitted: submitted.body };
  }
  return {
    dir,
    env,
    root,
    tokens,
    identitiesFile,
    clockRef,
    call,
    change,
    restartConsole,
    get handle() {
      return handle!;
    },
  };
}

test('C7 管理模式默认拒绝未配置身份或命令服务，viewer 令牌保持只读', async (t) => {
  const h = await setup(t);
  const noIdentity = await startConsole(h.root, {
    ...h.env,
    AINS_CONSOLE_PORT: await freePort(),
    AINS_CONSOLE_IDENTITIES_FILE: undefined,
  });
  assert.equal(noIdentity, undefined);
  const session = await h.call('/session', { token: h.tokens.viewer });
  assert.equal(session.status, 200);
  assert.equal(session.body.mode, 'management');
  assert.equal(session.body.canManage, false);
  assert.equal(session.body.canViewManagement, false);
  assert.deepEqual(session.body.principal.roles, ['observer']);
  assert.equal((await h.call('/snapshot', { token: h.tokens.viewer })).status, 200);
  const viewerPreview = await h.call('/commands/preview', {
    method: 'POST',
    token: h.tokens.viewer,
    body: { action: 'capability.pause', targetType: 'capability', targetId: 'agent.analyze@1' },
  });
  assert.equal(viewerPreview.status, 403);
  assert.equal(viewerPreview.body.code, 'FORBIDDEN');
  assert.equal((await h.call('/commands', { token: h.tokens.viewer })).status, 403);
  assert.equal((await h.call('/audit', { token: h.tokens.viewer })).status, 403);

  // Management routes are not mounted in readonly mode at all.
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-console-c7-ro-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const root = await buildRootApp({ modules, dbPath: ':memory:', serveStatic: false });
  root.assets.rootDir = rootDir;
  const readonly = await startConsole(
    root,
    {
      AINS_CONSOLE_ENABLED: 'true',
      AINS_CONSOLE_MODE: 'readonly',
      AINS_CONSOLE_TOKEN: h.tokens.viewer,
      AINS_CONSOLE_PORT: await freePort(),
    },
    { minRefreshIntervalMs: 10 },
  );
  assert.ok(readonly);
  t.after(() => readonly.close());
  const response = await fetch(readonly.address + 'api/v1/commands/preview', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + h.tokens.viewer,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ action: 'capability.pause', targetType: 'capability', targetId: 'agent.analyze@1' }),
  });
  assert.equal(response.status, 404);
  const readonlySession = await fetch(readonly.address + 'api/v1/session', {
    headers: { authorization: 'Bearer ' + h.tokens.viewer },
  });
  assert.equal(readonlySession.status, 200);
  const readonlyBody = await readonlySession.json();
  assert.equal(readonlyBody.canManage, false);
  assert.equal(readonlyBody.canViewManagement, false);
  await root.app.close();
});

test('C7 身份、角色权限、作用域与伪造凭据', async (t) => {
  const h = await setup(t);
  assert.equal((await h.call('/session', { token: h.tokens.forged })).status, 401);
  assert.equal((await h.call('/snapshot?token=' + h.tokens.viewer, { token: '' })).status, 401);
  const otherSession = await h.call('/session', { token: h.tokens.otherScope });
  assert.equal(otherSession.status, 403);
  assert.equal(otherSession.body.code, 'SCOPE_FORBIDDEN');
  const otherSnapshot = await h.call('/snapshot', { token: h.tokens.otherScope });
  assert.equal(otherSnapshot.status, 403);

  const operator = await h.call('/session', { token: h.tokens.operator });
  assert.equal(operator.body.canManage, true);
  assert.equal(operator.body.canViewManagement, true);
  assert.deepEqual(operator.body.principal.roles, ['operator']);
  assert.ok(operator.body.principal.permissions.includes('policy.pause'));
  assert.ok(!operator.body.principal.permissions.includes('audit.read'));

  const operatorAudit = await h.call('/audit');
  assert.equal(operatorAudit.status, 403);
  assert.equal(operatorAudit.body.code, 'FORBIDDEN');
  const publisherPause = await h.call('/commands/preview', {
    method: 'POST',
    token: h.tokens.publisher,
    body: { action: 'capability.pause', targetType: 'capability', targetId: 'agent.analyze@1' },
  });
  assert.equal(publisherPause.status, 403);
  const auditorPreview = await h.call('/commands/preview', {
    method: 'POST',
    token: h.tokens.auditor,
    body: { action: 'capability.pause', targetType: 'capability', targetId: 'agent.analyze@1' },
  });
  assert.equal(auditorPreview.status, 403);
  const auditorAudit = await h.call('/audit', { token: h.tokens.auditor });
  assert.equal(auditorAudit.status, 200);
  assert.ok(Array.isArray(auditorAudit.body.items));
  const auditorSession = await h.call('/session', { token: h.tokens.auditor });
  assert.equal(auditorSession.body.canManage, false);
  assert.equal(auditorSession.body.canViewManagement, true);
  assert.equal((await h.call('/commands', { token: h.tokens.auditor })).status, 200);
});

test('C7 预览、确认、审计、命令账本、幂等与冲突', async (t) => {
  const h = await setup(t);
  const process = h.root.runtime.startProcess({
    workflowId: 'scrape-analyze-persist',
    version: 2,
    businessKey: 'ORDER-CONSOLE-CANCEL',
    context: { ...scope, userId: 'seed' },
    input: { orderId: 'ORDER-CONSOLE-CANCEL', sourceUrl: 'https://example.com/orders/cancel' },
  }).process;
  const preview = await h.call('/commands/preview', {
    method: 'POST',
    body: {
      action: 'capability.pause',
      targetType: 'capability',
      targetId: 'agent.analyze@1',
      reason: 'model maintenance',
    },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.action, 'capability.pause');
  assert.equal(preview.body.allowed, true);
  assert.equal(preview.body.blockers.length, 0);
  assert.ok(preview.body.summary.impact.affected.capabilities.includes('agent.analyze@1'));

  const submitted = await h.call('/commands', {
    method: 'POST',
    body: {
      previewId: preview.body.previewId,
      idempotencyKey: 'cmd-pause-1',
      reason: 'model maintenance',
    },
  });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  assert.equal(submitted.body.status, 'SUCCEEDED');
  assert.equal(submitted.body.duplicate, false);
  assert.equal(submitted.body.action, 'capability.pause');
  const commandId = submitted.body.commandId as string;
  assert.ok(commandId);
  const capability = h.root.management
    .listCapabilities(scope)
    .find((item) => item.ref === 'agent.analyze@1');
  assert.equal(capability?.paused, true);

  const command = await h.call(`/commands/${commandId}`);
  assert.equal(command.status, 200, JSON.stringify(command.body));
  assert.equal(command.body.status, 'SUCCEEDED');
  assert.equal(command.body.actor, 'ops-1');
  assert.equal(command.body.reason, 'model maintenance');
  assert.deepEqual(
    command.body.transitions.map((item: { status: string }) => item.status),
    ['ACCEPTED', 'RUNNING', 'SUCCEEDED'],
  );
  const audit = await h.call('/audit?targetId=agent.analyze%401', { token: h.tokens.auditor });
  assert.equal(audit.status, 200);
  const changed = audit.body.items.find(
    (item: { type: string; actor: string }) =>
      item.type === 'policy.changed' && item.actor === 'ops-1',
  );
  assert.ok(changed);
  assert.equal(changed.reason, 'model maintenance');
  assert.equal(changed.before.paused, false);
  assert.equal(changed.after.paused, true);

  // Same idempotency key and same payload returns the original command, no extra audit.
  const auditCount = (await h.call('/audit', { token: h.tokens.auditor })).body.items.length;
  const duplicate = await h.call('/commands', {
    method: 'POST',
    body: {
      previewId: preview.body.previewId,
      idempotencyKey: 'cmd-pause-1',
      reason: 'model maintenance',
    },
  });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.duplicate, true);
  assert.equal(duplicate.body.commandId, commandId);
  assert.equal(
    (await h.call('/audit', { token: h.tokens.auditor })).body.items.length,
    auditCount,
  );
  const conflict = await h.call('/commands', {
    method: 'POST',
    body: {
      previewId: preview.body.previewId,
      idempotencyKey: 'cmd-pause-1',
      reason: 'different reason',
    },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'IDEMPOTENCY_CONFLICT');

  // Reusing an already-consumed preview under a new key is stale.
  const reused = await h.call('/commands', {
    method: 'POST',
    body: { previewId: preview.body.previewId, idempotencyKey: 'cmd-pause-2' },
  });
  assert.equal(reused.status, 409);
  assert.equal(reused.body.code, 'PREVIEW_STALE');

  // Another change bumps the revision; an earlier preview for a second change is stale.
  const stalePreview = await h.call('/commands/preview', {
    method: 'POST',
    body: { action: 'capability.resume', targetType: 'capability', targetId: 'agent.analyze@1' },
  });
  assert.equal(stalePreview.status, 200);
  await h.change('capability.pause', 'capability', 'business.persist@1', 'cmd-other-1');
  const staleSubmit = await h.call('/commands', {
    method: 'POST',
    body: { previewId: stalePreview.body.previewId, idempotencyKey: 'cmd-resume-stale' },
  });
  assert.equal(staleSubmit.status, 409);
  assert.equal(staleSubmit.body.code, 'PREVIEW_STALE');

  // Publisher can deprecate, operator cannot.
  const opDeprecate = await h.call('/commands/preview', {
    method: 'POST',
    body: { action: 'capability.deprecate', targetType: 'capability', targetId: 'business.persist@1' },
  });
  assert.equal(opDeprecate.status, 403);
  const pubDeprecate = await h.call('/commands/preview', {
    method: 'POST',
    token: h.tokens.publisher,
    body: { action: 'capability.deprecate', targetType: 'capability', targetId: 'agent.analyze@1' },
  });
  assert.equal(pubDeprecate.status, 200);
  const pubSubmit = await h.call('/commands', {
    method: 'POST',
    token: h.tokens.publisher,
    body: { previewId: pubDeprecate.body.previewId, idempotencyKey: 'cmd-deprecate-1' },
  });
  assert.equal(pubSubmit.status, 200);
  assert.equal(pubSubmit.body.status, 'SUCCEEDED');
  const detail = h.root.management
    .listCapabilities(scope)
    .find((item) => item.ref === 'agent.analyze@1');
  assert.equal(detail?.lifecycle, 'DEPRECATED');

  // Operator can cancel a running process through the command ledger.
  const cancel = await h.change('process.cancel', 'process', process.id, 'cmd-cancel-1', 'operator cancel');
  assert.equal(cancel.preview.summary.processId, process.id);
  assert.equal(cancel.submitted.status, 'SUCCEEDED');
  assert.equal(cancel.submitted.result.state, 'CANCELLED');
  assert.equal(
    h.root.runtime.getProcessRecord(process.id, { ...scope, userId: 'seed' }).state,
    'CANCELLED',
  );
  const cancelRepeat = await h.call('/commands', {
    method: 'POST',
    body: { previewId: cancel.preview.previewId, idempotencyKey: 'cmd-cancel-1', reason: 'operator cancel' },
  });
  assert.equal(cancelRepeat.body.duplicate, true);

  // Audit write failure rolls back the dangerous action and the command record.
  const commandCountBefore = (await h.call('/commands')).body.items.length;
  h.root.db.exec(`
    CREATE TRIGGER console_test_audit_failure
    BEFORE INSERT ON management_events
    WHEN NEW.type = 'policy.changed'
    BEGIN
      SELECT RAISE(ABORT, 'audit unavailable');
    END;
  `);
  try {
    const failurePreview = await h.call('/commands/preview', {
      method: 'POST',
      body: { action: 'capability.pause', targetType: 'capability', targetId: 'crawler.fetch@1' },
    });
    assert.equal(failurePreview.status, 200);
    const failed = await h.call('/commands', {
      method: 'POST',
      body: { previewId: failurePreview.body.previewId, idempotencyKey: 'cmd-audit-fail' },
    });
    assert.equal(failed.status, 503);
    assert.equal(failed.body.code, 'UNAVAILABLE');
  } finally {
    h.root.db.exec('DROP TRIGGER console_test_audit_failure;');
  }
  const crawler = h.root.management
    .listCapabilities(scope)
    .find((item) => item.ref === 'crawler.fetch@1');
  assert.equal(crawler?.paused, false);
  assert.equal((await h.call('/commands')).body.items.length, commandCountBefore);

  // Command ledger isolation: other-scope identities are rejected before reading.
  const cross = await h.call(`/commands/${commandId}`, { token: h.tokens.otherScope });
  assert.equal(cross.status, 403);
  assert.equal(cross.body.code, 'SCOPE_FORBIDDEN');
});

test('C7 命令账本在控制台重启后保留且不会重复执行', async (t) => {
  const h = await setup(t, { fileDb: true });
  const preview = await h.call('/commands/preview', {
    method: 'POST',
    body: {
      action: 'capability.pause',
      targetType: 'capability',
      targetId: 'agent.analyze@1',
      reason: 'restart ledger',
    },
  });
  const submitted = await h.call('/commands', {
    method: 'POST',
    body: { previewId: preview.body.previewId, idempotencyKey: 'restart-cmd-1', reason: 'restart ledger' },
  });
  assert.equal(submitted.status, 200);
  const commandId = submitted.body.commandId as string;
  await h.restartConsole();
  const recalled = await h.call(`/commands/${commandId}`);
  assert.equal(recalled.status, 200, JSON.stringify(recalled.body));
  assert.equal(recalled.body.status, 'SUCCEEDED');
  assert.equal(recalled.body.reason, 'restart ledger');
  const repeat = await h.call('/commands', {
    method: 'POST',
    body: { previewId: preview.body.previewId, idempotencyKey: 'restart-cmd-1', reason: 'restart ledger' },
  });
  assert.equal(repeat.status, 200);
  assert.equal(repeat.body.duplicate, true);
  assert.equal(repeat.body.commandId, commandId);
});

test('S01 策略预览原子单次消费且并发换键不重放', async (t) => {
  const h = await setup(t);
  const preview = await h.call('/commands/preview', {
    method: 'POST',
    body: {
      action: 'capability.pause',
      targetType: 'capability',
      targetId: 'agent.analyze@1',
      reason: 'concurrent policy preview',
    },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.allowed, true);
  const results = await Promise.all([
    h.call('/commands', {
      method: 'POST',
      body: { previewId: preview.body.previewId, idempotencyKey: 's01-policy-a' },
    }),
    h.call('/commands', {
      method: 'POST',
      body: { previewId: preview.body.previewId, idempotencyKey: 's01-policy-b' },
    }),
  ]);
  assert.deepEqual(results.map((item) => item.status).sort(), [200, 409]);
  assert.equal(results.find((item) => item.status === 409)?.body.code, 'PREVIEW_STALE');
  const commands = await h.call('/commands?limit=200');
  const matched = (commands.body.items as Array<{ previewId: string; commandId: string }>).filter(
    (item) => item.previewId === preview.body.previewId,
  );
  assert.equal(matched.length, 1);
  assert.equal(matched[0].commandId, results.find((item) => item.status === 200)?.body.commandId);
  const capability = h.root.management
    .listCapabilities(scope)
    .find((item) => item.ref === 'agent.analyze@1');
  assert.equal(capability?.paused, true);
  const audit = await h.call('/audit?limit=200&type=policy.changed', {
    token: h.tokens.auditor,
  });
  assert.equal(
    (audit.body.items as Array<{ targetId: string }>).filter(
      (item) => item.targetId === 'agent.analyze@1',
    ).length,
    1,
  );
});

test('S01 process.cancel 预览原子单次消费且同键重试返回原命令', async (t) => {
  const h = await setup(t);
  const process = h.root.runtime.startProcess({
    workflowId: 'scrape-analyze-persist',
    version: 2,
    businessKey: 'S01-CANCEL-SINGLE',
    context: { ...scope, userId: 'seed' },
    input: { orderId: 'S01-CANCEL-SINGLE', sourceUrl: 'https://example.com/orders/cancel' },
  }).process;
  const preview = await h.call('/commands/preview', {
    method: 'POST',
    body: { action: 'process.cancel', targetType: 'process', targetId: process.id },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.allowed, true);
  assert.match(preview.body.targetLabel, /S01-CANCEL-SINGLE/);
  assert.ok(!preview.body.targetLabel.includes(process.id));
  const first = await h.call('/commands', {
    method: 'POST',
    body: { previewId: preview.body.previewId, idempotencyKey: 's01-cancel-1' },
  });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.status, 'SUCCEEDED');
  assert.match(first.body.targetLabel, /S01-CANCEL-SINGLE/);
  assert.ok(!first.body.targetLabel.includes(process.id));
  const retry = await h.call('/commands', {
    method: 'POST',
    body: { previewId: preview.body.previewId, idempotencyKey: 's01-cancel-1' },
  });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.duplicate, true);
  assert.equal(retry.body.commandId, first.body.commandId);
  const reused = await h.call('/commands', {
    method: 'POST',
    body: { previewId: preview.body.previewId, idempotencyKey: 's01-cancel-2' },
  });
  assert.equal(reused.status, 409, JSON.stringify(reused.body));
  assert.equal(reused.body.code, 'PREVIEW_STALE');
  const commands = await h.call('/commands?limit=200');
  const cancelledCommand = commands.body.items.find((item: { previewId: string }) => item.previewId === preview.body.previewId);
  assert.ok(cancelledCommand);
  assert.match(cancelledCommand.targetLabel, /S01-CANCEL-SINGLE/);
  assert.ok(!cancelledCommand.targetLabel.includes(process.id));
  const audit = await h.call('/audit?limit=200&type=process.cancelled', { token: h.tokens.auditor });
  const cancelledAudit = audit.body.items.find((item: { targetId: string }) => item.targetId === process.id);
  assert.ok(cancelledAudit);
  assert.match(cancelledAudit.targetLabel, /S01-CANCEL-SINGLE/);
  assert.ok(!cancelledAudit.targetLabel.includes(process.id));

  const second = h.root.runtime.startProcess({
    workflowId: 'scrape-analyze-persist',
    version: 2,
    businessKey: 'S01-CANCEL-CONCURRENT',
    context: { ...scope, userId: 'seed' },
    input: { orderId: 'S01-CANCEL-CONCURRENT', sourceUrl: 'https://example.com/orders/cancel' },
  }).process;
  const concurrentPreview = await h.call('/commands/preview', {
    method: 'POST',
    body: { action: 'process.cancel', targetType: 'process', targetId: second.id },
  });
  assert.equal(concurrentPreview.status, 200);
  const results = await Promise.all([
    h.call('/commands', { method: 'POST', body: { previewId: concurrentPreview.body.previewId, idempotencyKey: 's01-concurrent-a' } }),
    h.call('/commands', { method: 'POST', body: { previewId: concurrentPreview.body.previewId, idempotencyKey: 's01-concurrent-b' } }),
  ]);
  assert.deepEqual(results.map((item) => item.status).sort(), [200, 409]);
  assert.equal(results.find((item) => item.status === 409)?.body.code, 'PREVIEW_STALE');
  const concurrentCommands = await h.call('/commands?limit=200');
  assert.equal(
    concurrentCommands.body.items.filter((item: { previewId: string }) => item.previewId === concurrentPreview.body.previewId).length,
    1,
  );
});

test('S01 既有数据库升级保留历史重复命令并阻止旧预览跨键重放', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-console-c7-legacy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openDatabaseConnection(path.join(dir, 'app.sqlite'));
  db.exec(`
    CREATE TABLE change_previews (
      preview_id TEXT PRIMARY KEY,
      environment TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      params_json TEXT NOT NULL,
      base_revision INTEGER NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE console_commands (
      command_id TEXT PRIMARY KEY,
      environment TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      preview_id TEXT NOT NULL,
      expected_revision INTEGER NOT NULL,
      status TEXT NOT NULL,
      reason TEXT,
      result_json TEXT,
      error_code TEXT,
      audit_event_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (environment, tenant_id, app_id, actor, idempotency_key)
    );
  `);
  const previewId = 'legacy-preview-1';
  const createdAt = T0;
  const digest = (key: string) => sha256Hex(stableJson({ previewId, idempotencyKey: key, reason: null }));
  db.prepare(
    `INSERT INTO change_previews
      (preview_id, environment, tenant_id, app_id, actor, action, target_type,
       target_id, params_json, base_revision, expires_at, created_at)
     VALUES (?, 'local', ?, ?, 'ops-1', 'pause', 'capability', 'agent.analyze@1',
             '{"params":{},"reason":null}', 0, '2026-12-24T01:00:00.000Z', ?)`,
  ).run(previewId, scope.tenantId, scope.appId, createdAt);
  const insertCommand = db.prepare(
    `INSERT INTO console_commands
      (command_id, environment, tenant_id, app_id, action, target_type, target_id, actor,
       idempotency_key, request_digest, preview_id, expected_revision, status, reason,
       result_json, error_code, audit_event_id, created_at, updated_at)
     VALUES (?, 'local', ?, ?, 'capability.pause', 'capability', 'agent.analyze@1', 'ops-1',
             ?, ?, ?, 0, 'SUCCEEDED', NULL, '{"revision":1}', NULL, ?, ?, ?)`,
  );
  insertCommand.run(
    'legacy-cmd-1', scope.tenantId, scope.appId, 'legacy-key-1', digest('legacy-key-1'), previewId,
    'evt-legacy-1', '2026-12-24T00:00:01.000Z', '2026-12-24T00:00:01.000Z',
  );
  insertCommand.run(
    'legacy-cmd-2', scope.tenantId, scope.appId, 'legacy-key-2', digest('legacy-key-2'), previewId,
    'evt-legacy-2', '2026-12-24T00:00:02.000Z', '2026-12-24T00:00:02.000Z',
  );
  db.close();

  const h = await setup(t, { fileDb: true, tmpDir: dir });
  const columns = (h.root.db.prepare('PRAGMA table_info(change_previews)').all() as Array<{ name: string }>)
    .map((item) => item.name);
  assert.ok(columns.includes('blockers_json'));
  assert.ok(columns.includes('consumed_at'));
  assert.ok(columns.includes('consumed_command_id'));
  const rows = h.root.db.prepare('SELECT command_id FROM console_commands ORDER BY command_id').all() as Array<{ command_id: string }>;
  assert.deepEqual(rows.map((row) => row.command_id), ['legacy-cmd-1', 'legacy-cmd-2']);
  const consumed = h.root.db.prepare(
    'SELECT consumed_at, consumed_command_id FROM change_previews WHERE preview_id = ?',
  ).get(previewId) as { consumed_at: string; consumed_command_id: string };
  assert.equal(consumed.consumed_at, '2026-12-24T00:00:01.000Z');
  assert.equal(consumed.consumed_command_id, 'legacy-cmd-1');

  const retry = await h.call('/commands', {
    method: 'POST',
    body: { previewId, idempotencyKey: 'legacy-key-1' },
  });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.duplicate, true);
  assert.equal(retry.body.commandId, 'legacy-cmd-1');
  const retrySecond = await h.call('/commands', {
    method: 'POST',
    body: { previewId, idempotencyKey: 'legacy-key-2' },
  });
  assert.equal(retrySecond.status, 200, JSON.stringify(retrySecond.body));
  assert.equal(retrySecond.body.duplicate, true);
  assert.equal(retrySecond.body.commandId, 'legacy-cmd-2');
  const replay = await h.call('/commands', {
    method: 'POST',
    body: { previewId, idempotencyKey: 'legacy-key-new' },
  });
  assert.equal(replay.status, 409, JSON.stringify(replay.body));
  assert.equal(replay.body.code, 'PREVIEW_STALE');
  const count = h.root.db.prepare('SELECT COUNT(*) AS n FROM console_commands').get() as { n: number };
  assert.equal(count.n, 2);
});
