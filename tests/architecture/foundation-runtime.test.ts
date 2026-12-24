import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  HttpError,
  Lifecycle,
  assertTenantContext,
  stableJson,
} from '../../foundation/runtime/core/index.ts';
import {
  ContractRegistry,
  parseCapabilityRef,
  readPageSchema,
  validatePageDefinition,
} from '../../foundation/runtime/contracts/index.ts';
import type { PolledTask } from '../../foundation/runtime/contracts/index.ts';
import {
  openDatabaseConnection,
  ensureColumn,
  resolveAppPaths,
  runInTransaction,
} from '../../foundation/runtime/server/index.ts';
import {
  DEFAULT_REQUEST_RULES,
  createExtensionRegistry,
  createHostApi,
} from '../../foundation/runtime/web/extensions.ts';
import {
  pollAndExecuteOnce,
  runWorkerLoop,
} from '../../foundation/runtime/worker/index.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

function tempDir(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-foundation-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(root: string, relative: string, content: unknown): string {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`,
  );
  return file;
}

test('core: stable JSON, tenant context validation and lifecycle cleanup order', async () => {
  assert.equal(stableJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
  assert.throws(
    () => assertTenantContext({ tenantId: ' ', appId: 'app' }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 400 &&
      error.code === 'TENANT_CONTEXT_REQUIRED',
  );
  const disposed: string[] = [];
  const lifecycle = new Lifecycle();
  lifecycle.onStop(() => {
    disposed.push('first');
  });
  lifecycle.onStop(async () => {
    disposed.push('second');
  });
  await lifecycle.stop();
  assert.deepEqual(disposed, ['second', 'first']);
  assert.equal(lifecycle.isStopped, true);
});

test('contracts: builtin protocol schemas load and validate independently of workflow bindings', () => {
  const contracts = new ContractRegistry();
  assert.equal(contracts.has('task-report'), true);
  assert.equal(contracts.has('capability-definition'), true);
  assert.equal(contracts.has('extension-manifest'), true);
  assert.equal(contracts.validate('task-report', { attempt: 1, status: 'SUCCEEDED', output: { ok: true } }).length, 0);
  assert.ok(contracts.validate('task-report', { attempt: 0, status: 'FAILED' }).length > 0);
  assert.throws(
    () => contracts.assertValid('task-report', { attempt: 1, status: 'FAILED' }, 'report'),
    (error: unknown) =>
      error instanceof HttpError && error.status === 422 && error.code === 'CONTRACT_VIOLATION',
  );

  assert.deepEqual(parseCapabilityRef('demo.ping@2'), { key: 'demo.ping', version: 2, ref: 'demo.ping@2' });
  assert.throws(
    () => parseCapabilityRef('bad-ref'),
    (error: unknown) => error instanceof HttpError && error.code === 'CAPABILITY_REF_INVALID',
  );
});

test('page contracts: allowlist, script rejection, version selection and duplicate detection', () => {
  const valid = {
    pageId: 'demo',
    schemaVersion: 1,
    schema: { type: 'page', body: [{ type: 'text', content: 'Hello ${orderId}' }] },
  };
  validatePageDefinition(valid);
  assert.throws(
    () => validatePageDefinition({ ...valid, schema: { type: 'page', body: [{ type: 'unknown-widget' }] } }),
    (error: unknown) => error instanceof HttpError && error.code === 'PAGE_CONTRACT_VIOLATION',
  );
  assert.throws(
    () => validatePageDefinition({ ...valid, schema: { type: 'page', body: [{ type: 'text', content: '${orderId.toUpperCase()}' }] } }),
    (error: unknown) => error instanceof HttpError && /arbitrary expression/.test(error.message),
  );
  assert.throws(
    () => validatePageDefinition({ ...valid, schema: { type: 'page', body: [{ type: 'text', script: 'alert(1)' }] } }),
    (error: unknown) => error instanceof HttpError && error.code === 'PAGE_CONTRACT_VIOLATION',
  );
  assert.throws(
    () => validatePageDefinition({ ...valid, schema: { type: 'page', body: [{ type: 'crud', api: '/api/admin/users' }] } }),
    (error: unknown) => error instanceof HttpError && /non-allowlisted/.test(error.message),
  );

  const dir = tempDir({ after: () => () => undefined } as unknown as test.TestContext);
  const pagesDir = path.join(dir, 'pages');
  write(pagesDir, 'demo.page.v1.json', { ...valid, schemaVersion: 1 });
  write(pagesDir, 'demo.page.v2.json', { ...valid, schemaVersion: 2 });
  const page = readPageSchema('demo', pagesDir);
  assert.equal(page.schemaVersion, 2);
  const secondDir = path.join(dir, 'pages2');
  write(secondDir, 'demo.page.v2.json', { ...valid, schemaVersion: 2 });
  assert.throws(
    () => readPageSchema('demo', [pagesDir, secondDir]),
    (error: unknown) => error instanceof HttpError && error.code === 'PAGE_CONTRACT_VIOLATION',
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('server runtime: connection, transaction rollback, schema upgrade helper and app path resolution', () => {
  const db = openDatabaseConnection(':memory:');
  db.exec('CREATE TABLE sample (id TEXT PRIMARY KEY)');
  runInTransaction(db, () => {
    db.prepare('INSERT INTO sample (id) VALUES (?)').run('committed');
  });
  assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sample').get() as { count: number }).count, 1);
  assert.throws(
    () =>
      runInTransaction(db, () => {
        db.prepare('INSERT INTO sample (id) VALUES (?)').run('rolled-back');
        throw new Error('rollback');
      }),
    /rollback/,
  );
  assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sample').get() as { count: number }).count, 1);
  ensureColumn(db, 'sample', 'note', 'TEXT');
  const columns = db.prepare('PRAGMA table_info(sample)').all() as Array<{ name: string }>;
  assert.ok(columns.some((column) => column.name === 'note'));
  ensureColumn(db, 'sample', 'note', 'TEXT');
  db.close();

  const root = path.resolve('/tmp/ains-app-root');
  const defaults = resolveAppPaths({ appRoot: root, env: {} });
  assert.equal(defaults.dataDir, path.join(root, 'data'));
  assert.equal(defaults.dbPath, path.join(root, 'data', 'demo.sqlite'));
  assert.equal(defaults.workerDbPath, path.join(root, 'data', 'worker', 'worker.sqlite'));
  assert.equal(defaults.webDistDir, path.join(root, 'dist', 'web'));
  assert.equal(defaults.generatedDir, path.join(root, '.ains', 'generated'));
  const configured = resolveAppPaths({
    appRoot: root,
    env: {
      DEMO_DATA_DIR: 'custom-data',
      DEMO_DB: 'custom/db.sqlite',
      DEMO_WORKER_DB: 'custom/worker.sqlite',
    },
  });
  assert.equal(configured.dataDir, path.join(root, 'custom-data'));
  assert.equal(configured.dbPath, path.join(root, 'custom', 'db.sqlite'));
  assert.equal(configured.workerDbPath, path.join(root, 'custom', 'worker.sqlite'));
  const dataOnly = resolveAppPaths({ appRoot: root, env: { DEMO_DATA_DIR: 'only-data' } });
  assert.equal(dataOnly.dbPath, path.join(root, 'data', 'demo.sqlite'));
  assert.equal(dataOnly.workerDbPath, path.join(root, 'only-data', 'worker', 'worker.sqlite'));
});

test('web runtime: extension manifest checks and permission-scoped host API', async () => {
  const registry = createExtensionRegistry();
  const component = (() => null) as never;
  registry.register({
    manifest: {
      key: 'demo-extension',
      version: '1.0.0',
      hostApi: '1',
      title: 'Demo',
      description: 'Demo extension',
      permissions: ['process:read'],
    },
    component,
  });
  assert.equal(registry.getExtensions().length, 1);
  assert.throws(
    () =>
      registry.register({
        manifest: {
          key: 'demo-extension',
          version: '1.0.0',
          hostApi: '1',
          title: 'Demo',
          description: 'Duplicate',
        },
        component,
      }),
    /already registered/,
  );
  assert.throws(
    () =>
      createExtensionRegistry().register({
        manifest: {
          key: 'Bad Key',
          version: '1.0.0',
          hostApi: '1',
          title: 'Bad',
          description: 'Bad',
        },
        component,
      }),
    /Invalid extension key/,
  );

  const host = createHostApi(
    {
      key: 'demo-extension',
      version: '1.0.0',
      hostApi: '1',
      title: 'Demo',
      description: 'Demo extension',
      permissions: ['process:read'],
    },
    DEFAULT_REQUEST_RULES,
  );
  assert.throws(() => host.get('/api/catalog'), /缺少权限 catalog:read/);
  assert.throws(() => host.post('/api/processes', {}), /缺少权限 process:write/);
  assert.throws(() => host.get('/api/not-allowed'), /未声明可访问该接口的权限规则/);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ status: 0, msg: 'ok', data: { ok: true } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
  try {
    const data = await host.get<{ ok: boolean }>('/api/processes');
    assert.equal(data.ok, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('worker runtime: poll, execute, report, lost report hook and stale report handling', async () => {
  const task: PolledTask = {
    id: 'task-1',
    processId: 'process-1',
    tenantId: 'tenant-a',
    appId: 'app-a',
    stepId: 'fetch',
    taskType: 'demo.ping',
    capabilityKey: 'demo.ping',
    capabilityVersion: 1,
    operationId: 'op-1',
    attempt: 1,
    input: { x: 'a' },
    deadlineAt: '2099-01-01T00:00:00.000Z',
    traceId: 'trace-1',
    workflowId: 'flow',
    workflowVersion: 1,
  };
  const calls: Array<{ url: string; body: unknown }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, body });
    if (url.endsWith('/api/tasks/poll')) {
      return new Response(JSON.stringify({ status: 0, msg: 'ok', data: { task } }), { status: 200 });
    }
    if (url.endsWith('/report')) {
      return new Response(JSON.stringify({ status: 0, msg: 'ok', data: {} }), { status: 200 });
    }
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  const executed: string[] = [];
  const hadTask = await pollAndExecuteOnce(
    { baseUrl: 'http://127.0.0.1:9', tenantId: 'tenant-a', appId: 'app-a', workerId: 'worker-1' },
    {
      taskTypes: ['demo.ping'],
      executeTask: (leased) => {
        executed.push(leased.id);
        return { output: { y: 'b' } };
      },
      fetchImpl,
      logger: { log() {}, warn() {} },
    },
  );
  assert.equal(hadTask, true);
  assert.deepEqual(executed, ['task-1']);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].body, { workerId: 'worker-1', taskTypes: ['demo.ping'] });
  assert.deepEqual(calls[1].body, { attempt: 1, status: 'SUCCEEDED', output: { y: 'b' } });

  // Lost reports can be simulated by a callback without hard-coding demo rules in runtime.
  const dropCalls: string[] = [];
  await pollAndExecuteOnce(
    { baseUrl: 'http://127.0.0.1:9', tenantId: 'tenant-a', appId: 'app-a', workerId: 'worker-1' },
    {
      taskTypes: ['demo.ping'],
      executeTask: () => ({ output: { y: 'b' } }),
      shouldDropReport: () => true,
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        dropCalls.push(String(input));
        return new Response(JSON.stringify({ status: 0, msg: 'ok', data: { task } }), { status: 200 });
      }) as typeof fetch,
      logger: { log() {}, warn() {} },
    },
  );
  assert.equal(dropCalls.length, 1);

  // A stale-report 409 is logged and swallowed, matching the platform lease semantics.
  const warnings: string[] = [];
  await pollAndExecuteOnce(
    { baseUrl: 'http://127.0.0.1:9', tenantId: 'tenant-a', appId: 'app-a', workerId: 'worker-1' },
    {
      taskTypes: ['demo.ping'],
      executeTask: () => ({ output: { y: 'b' } }),
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/tasks/poll')) {
          return new Response(JSON.stringify({ status: 0, msg: 'ok', data: { task } }), { status: 200 });
        }
        return new Response(JSON.stringify({ status: 409, msg: 'stale attempt' }), { status: 409 });
      }) as typeof fetch,
      logger: {
        log() {},
        warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
      },
    },
  );
  assert.ok(warnings.some((warning) => warning.includes('stale report ignored')));

  let onceCalls = 0;
  await runWorkerLoop({
    config: { baseUrl: 'http://127.0.0.1:9', tenantId: 'tenant-a', appId: 'app-a', workerId: 'worker-2' },
    taskTypes: ['demo.ping'],
    executeTask: () => ({ output: {} }),
    once: true,
    fetchImpl: (async () => {
      onceCalls += 1;
      return new Response(JSON.stringify({ status: 0, msg: 'ok', data: { task: null } }), { status: 200 });
    }) as typeof fetch,
    logger: { log() {}, warn() {} },
  });
  assert.equal(onceCalls, 1);
});
