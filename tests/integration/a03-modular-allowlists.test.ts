import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildRootApp } from '../../apps/server/src/app.js';
import { modules as repoModules } from '../../.ains/generated/registry/server.js';
import {
  ALLOWED_API_URLS,
  ALLOWED_PAGE_TYPES,
  createPageValidationOptions,
  readPageSchema,
  validatePageDefinition,
} from '../../foundation/runtime/contracts/page-contract.js';
import { createHostApi } from '../../foundation/runtime/web/extensions.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const contractsCli = path.join(repoRoot, 'foundation/development/generators/contracts-cli.mjs');

function tempDir(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

function copyPlatformModules(root: string): void {
  for (const relative of [
    'foundation/runtime/contracts/schemas',
    'modules/governance',
    'modules/orchestration',
  ]) {
    fs.cpSync(path.join(repoRoot, relative), path.join(root, relative), { recursive: true });
  }
}

function run(command: string, args: string[], cwd: string) {
  return spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

function createOrderModule(root: string, overrides: {
  page?: unknown;
  extension?: unknown;
  pageBody?: unknown;
} = {}): void {
  write(root, 'modules/order/module.json', {
    id: 'order',
    entries: {
      backend: './backend/public.ts',
      frontend: './frontend/public.ts',
    },
    requires: [],
    page: overrides.page ?? {
      allowedTypes: ['table2'],
      allowedApiUrls: ['/api/records/order'],
    },
    extension: overrides.extension ?? {
      requestRules: [
        { method: 'GET', path: '/api/records/order', permission: 'records:read' },
        { method: 'POST', path: '/api/records/order', permission: 'records:write' },
      ],
    },
  });
  write(root, 'modules/order/backend/public.ts', 'export {};\n');
  write(root, 'modules/order/frontend/public.ts', 'export {};\n');
  write(root, 'modules/order/contracts/api.json', {
    routes: [
      { method: 'GET', path: '/api/records/order' },
      { method: 'GET', path: '/api/records/order/:id' },
      { method: 'POST', path: '/api/records/order' },
      { method: 'POST', path: '/api/records/order/:id/update' },
      { method: 'POST', path: '/api/records/order/:id/delete' },
    ],
  });
  write(root, 'modules/order/frontend/pages/order.page.v1.json', {
    pageId: 'order',
    schemaVersion: 1,
    schema: {
      type: 'page',
      title: '订单管理',
      body: overrides.pageBody ?? [
        { type: 'table2', api: { method: 'get', url: '/api/records/order' } },
        { type: 'crud', api: '/api/records/order' },
      ],
    },
  });
}

function createOrderProject(t: TestContext, overrides: Parameters<typeof createOrderModule>[1] = {}) {
  const root = tempDir(t, 'ains-a03-page-');
  copyPlatformModules(root);
  write(root, 'ains.config.json', {
    appId: 'a03-app',
    moduleRoots: ['modules'],
    modules: ['governance', 'orchestration', 'order'],
  });
  createOrderModule(root, overrides);
  return root;
}

function createOtherModule(root: string, pageBody: unknown[] = []): void {
  write(root, 'modules/other/module.json', {
    id: 'other',
    entries: {
      backend: './backend/public.ts',
      frontend: './frontend/public.ts',
    },
    requires: [],
  });
  write(root, 'modules/other/backend/public.ts', 'export {};\n');
  write(root, 'modules/other/frontend/public.ts', 'export {};\n');
  write(root, 'modules/other/frontend/pages/other.page.v1.json', {
    pageId: 'other',
    schemaVersion: 1,
    schema: { type: 'page', title: '其他模块', body: pageBody },
  });
}

function createOrderWithOtherProject(t: TestContext, otherBody: unknown[] = []) {
  const root = tempDir(t, 'ains-a03-isolation-');
  copyPlatformModules(root);
  write(root, 'ains.config.json', {
    appId: 'a03-app',
    moduleRoots: ['modules'],
    modules: ['governance', 'orchestration', 'order', 'other'],
  });
  createOrderModule(root);
  createOtherModule(root, otherBody);
  return root;
}

function assertPageViolation(fn: () => void, message?: string): void {
  assert.throws(
    fn,
    (error: unknown) =>
      error instanceof Error &&
      (error as { code?: string }).code === 'PAGE_CONTRACT_VIOLATION',
    message,
  );
}

function orderSafeOptions() {
  return {
    allowedTypes: new Set([...ALLOWED_PAGE_TYPES, 'table2']),
    allowedApiUrls: new Set([...ALLOWED_API_URLS, '/api/records/order']),
  };
}

test('A03/A7 模块页面白名单：order 页面通过路由校验，危险 API/组件与非法清单被拒绝', async (t) => {
  const root = createOrderProject(t);
  const generated = run(process.execPath, [contractsCli, 'generate'], root);
  assert.equal(generated.status, 0, generated.stderr || generated.stdout);

  const rootApp = await buildRootApp({
    rootDir: root,
    modules: repoModules.filter((module) => ['governance', 'orchestration'].includes(module.id)),
    dbPath: ':memory:',
    serveStatic: false,
    sweepIntervalMs: false,
  });
  t.after(async () => {
    await rootApp.app.close().catch(() => {});
  });
  const response = await rootApp.app.inject({ method: 'GET', url: '/api/pages/order' });
  assert.equal(response.statusCode, 200, response.body);
  assert.match(response.body, /table2/);

  const manifest = JSON.parse(fs.readFileSync(path.join(root, '.ains/manifests/modules.json'), 'utf8'));
  const order = manifest.modules.find((module: { id: string }) => module.id === 'order');
  assert.deepEqual(order.page.allowedTypes, ['table2']);
  assert.ok(order.page.allowedApiUrls.includes('/api/records/order'));
  assert.ok(!order.page.allowedApiUrls.includes('/api/v2/changes'));
  assert.deepEqual(order.extension.requestRules, [
    { method: 'GET', path: '/api/records/order', permission: 'records:read' },
    { method: 'POST', path: '/api/records/order', permission: 'records:write' },
  ]);

  const orderPage = JSON.parse(
    fs.readFileSync(path.join(root, 'modules/order/frontend/pages/order.page.v1.json'), 'utf8'),
  );
  const safeOptions = {
    allowedTypes: new Set([...ALLOWED_PAGE_TYPES, 'table2']),
    allowedApiUrls: new Set([...ALLOWED_API_URLS, '/api/records/order']),
  };
  validatePageDefinition(orderPage, safeOptions);

  for (const api of [
    '/api/secret',
    '/api/v2/changes',
    '/api/console/commands',
    'https://evil.test/x',
    '/api/records/order/../v2/changes',
  ]) {
    const page = {
      ...orderPage,
      schema: { type: 'page', body: [{ type: 'crud', api }] },
    };
    assert.throws(
      () => validatePageDefinition(page, safeOptions),
      (error: unknown) =>
        error instanceof Error &&
        (error as { code?: string }).code === 'PAGE_CONTRACT_VIOLATION',
      api,
    );
  }

  for (const type of ['iframe', 'html', 'script']) {
    const page = {
      ...orderPage,
      schema: { type: 'page', body: [{ type }] },
    };
    assert.throws(
      () => validatePageDefinition(page, {
        ...safeOptions,
        allowedTypes: new Set([...ALLOWED_PAGE_TYPES, type]),
      }),
      (error: unknown) =>
        error instanceof Error &&
        (error as { code?: string }).code === 'PAGE_CONTRACT_VIOLATION',
      type,
    );
  }

  for (const unsafeApi of [
    '/api/v2/changes',
    '/api/console/commands',
    'https://evil.test/x',
    '/api/records/order/../v2/changes',
    '/api/records/*',
  ]) {
    const page = {
      ...orderPage,
      schema: { type: 'page', body: [{ type: 'crud', api: unsafeApi }] },
    };
    assert.throws(
      () => validatePageDefinition(page, {
        ...safeOptions,
        allowedApiUrls: new Set([...ALLOWED_API_URLS, unsafeApi]),
      }),
      (error: unknown) =>
        error instanceof Error &&
        (error as { code?: string }).code === 'PAGE_CONTRACT_VIOLATION',
      unsafeApi,
    );
  }

  for (const unsafeType of ['iframe', 'html', 'script', 'tpl', 'bad type']) {
    const page = {
      ...orderPage,
      schema: { type: 'page', body: [{ type: unsafeType }] },
    };
    assert.throws(
      () => validatePageDefinition(page, {
        ...safeOptions,
        allowedTypes: new Set([...ALLOWED_PAGE_TYPES, unsafeType]),
      }),
      (error: unknown) =>
        error instanceof Error &&
        (error as { code?: string }).code === 'PAGE_CONTRACT_VIOLATION',
      unsafeType,
    );
  }

  for (const declaration of [
    { page: { allowedApiUrls: ['/api/v2/changes'] } },
    { page: { allowedApiUrls: ['https://evil.test/x'] } },
    { page: { allowedApiUrls: ['/api/records/order/../v2/changes'] } },
    { page: { allowedApiUrls: ['/api/records/*'] } },
    { page: { allowedTypes: ['iframe'] } },
    { page: { allowedTypes: ['bad type'] } },
    { extension: { requestRules: [{ method: 'GET', path: '/api/console/commands', permission: 'records:read' }] } },
    { extension: { requestRules: [{ method: 'DELETE', path: '/api/records/order', permission: 'records:write' }] } },
  ]) {
    const badRoot = tempDir(t, 'ains-a03-bad-manifest-');
    write(badRoot, 'ains.config.json', {
      appId: 'a03-bad',
      moduleRoots: ['modules'],
      modules: ['order'],
    });
    createOrderModule(badRoot, declaration);
    const result = run(process.execPath, [contractsCli, 'generate'], badRoot);
    assert.notEqual(result.status, 0, `${JSON.stringify(declaration)} should be rejected`);
  }
});

test('A03/A8 扩展 HostAPI：模块规则可用，缺少权限/方法/未声明/穿越/敏感路由与非法规则注入均拒绝', async () => {
  const permissions = ['records:read'];
  const manifest = {
    key: 'order-extension',
    version: '1.0.0',
    hostApi: '1',
    title: 'Order',
    description: 'Order extension',
    permissions,
  };
  const requestRules = [
    { method: 'GET', path: '/api/records/order', permission: 'records:read' },
    { method: 'GET', pathPrefix: '/api/records/order', permission: 'records:read' },
    { method: 'POST', path: '/api/records/order', permission: 'records:write' },
  ];
  const host = createHostApi(manifest, { requestRules });

  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${String(input)}`);
    return new Response(JSON.stringify({ status: 0, msg: 'ok', data: { ok: true } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    const result = await host.get<{ ok: boolean }>('/api/records/order');
    assert.equal(result.ok, true);
    const detail = await host.get<{ ok: boolean }>('/api/records/order/1');
    assert.equal(detail.ok, true);
    assert.deepEqual(calls, ['GET /api/records/order', 'GET /api/records/order/1']);

    assert.throws(() => host.post('/api/records/order', {}), /缺少权限 records:write/);
    assert.throws(() => host.get('/api/secret'), /未声明可访问该接口/);
    assert.throws(() => host.get('/api/records/order/../v2/changes'), /拒绝|未声明/);
    assert.throws(() => host.get('/api/v2/changes'), /拒绝|未声明/);
    assert.throws(() => host.get('/api/console/commands'), /拒绝|未声明/);
    assert.throws(() => host.get('https://evil.test/x'), /拒绝|未声明/);
    assert.throws(() => host.get('/api/records/order/%2e%2e/api/v2/changes'), /拒绝|未声明/);
    assert.equal('delete' in host, false);
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }

  const noRead = createHostApi({ ...manifest, permissions: [] }, { requestRules });
  assert.throws(() => noRead.get('/api/records/order'), /缺少权限 records:read/);

  const invalidRules = [
    { method: 'GET', path: 'https://evil.test/x', permission: 'records:read' },
    { method: 'GET', path: '//evil.test/x', permission: 'records:read' },
    { method: 'GET', path: 'javascript:alert(1)', permission: 'records:read' },
    { method: 'GET', path: '/api/records/order/../v2/changes', permission: 'records:read' },
    { method: 'GET', path: '/api/records/*', permission: 'records:read' },
    { method: 'GET', path: '/api/v2/changes', permission: 'records:read' },
    { method: 'GET', path: '/api/console/commands', permission: 'records:read' },
    { method: 'GET', path: '/api/v2/worker-sessions', permission: 'records:read' },
    { method: 'GET', path: '/api/v2/reconciliation', permission: 'records:read' },
    { method: 'DELETE', path: '/api/records/order', permission: 'records:write' },
    { method: 'GET', pathPrefix: 'https://evil.test/api', permission: 'records:read' },
    { method: 'GET', path: '/api/records/order', permission: 'bad permission!' },
  ];
  for (const rule of invalidRules) {
    assert.throws(
      () => createHostApi(manifest, { requestRules: [rule] }),
      (error: unknown) => error instanceof Error,
      JSON.stringify(rule),
    );
  }
});

test('A03 隔离生成项目：重建 local-kit，--no-examples 项目创建 order 后页面/扩展规则开箱可用', (t) => {
  const generateRepo = run(process.execPath, [contractsCli, 'generate'], repoRoot);
  assert.equal(generateRepo.status, 0, generateRepo.stderr || generateRepo.stdout);
  const buildKit = run(
    process.execPath,
    [path.join(repoRoot, 'foundation/development/generators/build.mjs'), 'local-kit'],
    repoRoot,
  );
  assert.equal(buildKit.status, 0, buildKit.stderr || buildKit.stdout);

  const tempRoot = tempDir(t, 'ains-a03-scaffold-');
  const target = path.join(tempRoot, 'isolated-app');
  const cli = path.join(repoRoot, 'foundation/development/scaffold/bin/create-ains-app.mjs');
  const created = run(process.execPath, [cli, target, '--no-install', '--no-examples', '--title', 'A03 Isolated'], repoRoot);
  assert.equal(created.status, 0, created.stderr || created.stdout);
  fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(target, 'node_modules'), 'dir');

  const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const moduleCreated = run(pnpm, ['create:module', 'order', '--title', '订单管理'], target);
  assert.equal(moduleCreated.status, 0, moduleCreated.stderr || moduleCreated.stdout);

  const moduleManifest = JSON.parse(
    fs.readFileSync(path.join(target, 'modules/order/module.json'), 'utf8'),
  );
  assert.ok(moduleManifest.page.allowedApiUrls.includes('/api/records/order'));
  assert.ok(moduleManifest.page.allowedTypes.includes('table2'));
  assert.ok(
    moduleManifest.extension.requestRules.some(
      (rule: { method: string; pathPrefix?: string; permission: string }) =>
        rule.method === 'GET' &&
        rule.pathPrefix === '/api/records/order' &&
        rule.permission === 'records:read',
    ),
  );
  const pageFile = path.join(target, 'modules/order/frontend/pages/order.page.v1.json');
  assert.equal(fs.existsSync(pageFile), true);
  assert.match(fs.readFileSync(pageFile, 'utf8'), /table2/);

  for (const script of ['generate:contracts', 'check:contracts', 'typecheck']) {
    const result = run(pnpm, [script], target);
    assert.equal(result.status, 0, `${script}\n${result.stderr}\n${result.stdout}`);
  }

  write(target, '.a03-runtime-check.mjs', `
import assert from 'node:assert/strict';
import { buildRootApp } from './vendor/ains/apps/server/src/app.js';
import { modules as serverModules } from './.ains/generated/registry/server.ts';
import { modules as webModules } from './.ains/generated/registry/web.ts';
import { createHostApi } from './vendor/ains/foundation/runtime/web/extensions.js';

const root = await buildRootApp({
  rootDir: process.cwd(),
  modules: serverModules,
  dbPath: ':memory:',
  serveStatic: false,
  sweepIntervalMs: false,
});
try {
  const headers = root.auth.authHeaders({
    sub: 'a03-user',
    tenantId: 'demo-tenant',
    appId: 'demo-app',
    roles: ['user'],
  });
  const page = await root.app.inject({ method: 'GET', url: '/api/pages/order' });
  assert.equal(page.statusCode, 200, page.body);
  assert.match(page.body, /table2/);
  const list = await root.app.inject({ method: 'GET', url: '/api/records/order', headers });
  assert.equal(list.statusCode, 200, list.body);
  const order = webModules.find((module) => module.id === 'order');
  assert.ok(order?.extension?.requestRules?.some((rule) => rule.method === 'GET' && rule.permission === 'records:read'));
  const host = createHostApi(
    {
      key: 'order-probe',
      version: '1.0.0',
      hostApi: '1',
      title: 'Order probe',
      description: 'A03 probe',
      permissions: ['records:read'],
    },
    { requestRules: order.extension.requestRules },
  );
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ status: 0, msg: 'ok', data: { items: [], total: 0 } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  try {
    const data = await host.get('/api/records/order');
    assert.deepEqual(data, { items: [], total: 0 });
    assert.throws(() => host.get('/api/v2/reconciliation'));
    assert.throws(() => host.get('/api/v2/instances'));
    assert.throws(() => host.get('/api/v2/worker-sessions'));
    assert.throws(() => host.get('/api/records/order-admin'));
  } finally {
    globalThis.fetch = originalFetch;
  }
} finally {
  await root.app.close();
}
console.log('A03_ISOLATED_APP_OK');
`);

  const runtimeCheck = run('node', ['--import', 'tsx', '.a03-runtime-check.mjs'], target);
  assert.equal(runtimeCheck.status, 0, runtimeCheck.stderr || runtimeCheck.stdout);
  assert.match(runtimeCheck.stdout, /A03_ISOLATED_APP_OK/);
});


test('A03/B1 敏感系统路由在生成期与运行期统一拦截，自动推导过滤且阻断双编码/分号/反斜杠', async (t) => {
  const sensitive = [
    '/api/tasks',
    '/api/v2/tasks',
    '/api/v2/tasks/x/report',
    '/api/v2/instances',
    '/api/v2/audit-events',
    '/api/debug',
    '/api/v2/changes',
    '/api/v2/worker-sessions',
    '/api/v2/reconciliation',
    '/api/console/commands',
    '/console',
    '/api/records/order/%252e%252e/v2/changes',
    '/api/v2/changes;foo',
    '/api/v2/changes%3Bfoo',
    '/api/v2/changes:foo',
    '/api/records\\order',
    '/api\\records\\order',
  ];
  const manifest = {
    key: 'b1-extension',
    version: '1.0.0',
    hostApi: '1',
    title: 'B1',
    description: 'B1',
    permissions: ['records:read'],
  };
  for (const api of sensitive) {
    assertPageViolation(
      () => createPageValidationOptions({ allowedApiUrls: [api] }),
      `page allowlist should reject ${api}`,
    );
    assert.throws(
      () => createHostApi(manifest, {
        requestRules: [{ method: 'GET', path: api, permission: 'records:read' }],
      }),
      (error: unknown) => error instanceof Error,
      `extension rule should reject ${api}`,
    );
  }

  for (const api of [
    '/api/v2/worker-sessions',
    '/api/v2/reconciliation',
    '/api/v2/instances',
    '/api/v2/audit-events',
    '/api/records/order/%252e%252e/v2/changes',
    '/api/v2/changes;foo',
    '/api/v2/changes:foo',
    '/api/records\\order',
  ]) {
    const badRoot = tempDir(t, 'ains-a03-b1-');
    write(badRoot, 'ains.config.json', { appId: 'b1', moduleRoots: ['modules'], modules: ['order'] });
    createOrderModule(badRoot, { page: { allowedApiUrls: [api] } });
    const result = run(process.execPath, [contractsCli, 'generate'], badRoot);
    assert.notEqual(result.status, 0, `generator should reject ${api}`);
  }

  const root = createOrderProject(t);
  const apiFile = path.join(root, 'modules/order/contracts/api.json');
  const apiContract = JSON.parse(fs.readFileSync(apiFile, 'utf8'));
  apiContract.routes.push({ method: 'GET', path: '/api/tasks/custom-extra' });
  apiContract.routes.push({ method: 'GET', path: '/api/debug/custom-extra' });
  fs.writeFileSync(apiFile, `${JSON.stringify(apiContract, null, 2)}\n`);
  const generated = run(process.execPath, [contractsCli, 'generate'], root);
  assert.equal(generated.status, 0, generated.stderr || generated.stdout);
  const moduleManifest = JSON.parse(
    fs.readFileSync(path.join(root, '.ains/manifests/modules.json'), 'utf8'),
  );
  const order = moduleManifest.modules.find((module: { id: string }) => module.id === 'order');
  assert.ok(!order.page.allowedApiUrls.includes('/api/tasks/custom-extra'));
  assert.ok(!order.page.allowedApiUrls.includes('/api/debug/custom-extra'));
  const orchestration = moduleManifest.modules.find(
    (module: { id: string }) => module.id === 'orchestration',
  );
  for (const api of [
    '/api/tasks',
    '/api/v2/tasks',
    '/api/v2/tasks/x/report',
    '/api/v2/instances',
    '/api/v2/audit-events',
    '/api/v2/worker-sessions',
    '/api/v2/reconciliation',
    '/api/debug',
  ]) {
    assert.ok(!orchestration.page.allowedApiUrls.includes(api), `derived allowlist leaked ${api}`);
  }

  const orderPageFile = path.join(root, 'modules/order/frontend/pages/order.page.v1.json');
  const orderPage = JSON.parse(fs.readFileSync(orderPageFile, 'utf8'));
  orderPage.schema.body.push({ type: 'crud', api: '/api/v2/reconciliation' });
  fs.writeFileSync(orderPageFile, `${JSON.stringify(orderPage, null, 2)}\n`);
  const rootApp = await buildRootApp({
    rootDir: root,
    modules: repoModules.filter((module) => ['governance', 'orchestration'].includes(module.id)),
    dbPath: ':memory:',
    serveStatic: false,
    sweepIntervalMs: false,
  });
  t.after(async () => {
    await rootApp.app.close().catch(() => {});
  });
  const response = await rootApp.app.inject({ method: 'GET', url: '/api/pages/order' });
  assert.equal(response.statusCode, 422, response.body);
  assert.equal(response.json().code, 'PAGE_CONTRACT_VIOLATION');
});

test('A03/B2 页面白名单严格按模块隔离，跨模块组件/API 在生成期与运行期均拒绝', async (t) => {
  for (const crossBody of [
    [{ type: 'table2', api: '/api/records/order' }],
    [{ type: 'table2' }],
    [{ type: 'crud', api: '/api/records/order' }],
  ]) {
    const badRoot = createOrderWithOtherProject(t, crossBody);
    const result = run(process.execPath, [contractsCli, 'generate'], badRoot);
    assert.notEqual(result.status, 0, `cross-module page should be rejected: ${JSON.stringify(crossBody)}`);
  }

  const root = createOrderWithOtherProject(t, []);
  const generated = run(process.execPath, [contractsCli, 'generate'], root);
  assert.equal(generated.status, 0, generated.stderr || generated.stdout);
  const otherPageFile = path.join(root, 'modules/other/frontend/pages/other.page.v1.json');
  write(root, 'modules/other/frontend/pages/other.page.v1.json', {
    pageId: 'other',
    schemaVersion: 1,
    schema: {
      type: 'page',
      title: '其他模块',
      body: [{ type: 'table2', api: '/api/records/order' }],
    },
  });
  assert.equal(fs.existsSync(otherPageFile), true);
  const rootApp = await buildRootApp({
    rootDir: root,
    modules: repoModules.filter((module) => ['governance', 'orchestration'].includes(module.id)),
    dbPath: ':memory:',
    serveStatic: false,
    sweepIntervalMs: false,
  });
  t.after(async () => {
    await rootApp.app.close().catch(() => {});
  });
  const otherResponse = await rootApp.app.inject({ method: 'GET', url: '/api/pages/other' });
  assert.equal(otherResponse.statusCode, 422, otherResponse.body);
  assert.equal(otherResponse.json().code, 'PAGE_CONTRACT_VIOLATION');
  const orderResponse = await rootApp.app.inject({ method: 'GET', url: '/api/pages/order' });
  assert.equal(orderResponse.statusCode, 200, orderResponse.body);
});

test('A03/B3 web-component 与原型危险标识符在生成期与运行期均拒绝', async (t) => {
  const dangerousTypes = [
    'web-component',
    'constructor',
    'prototype',
    '__proto__',
    'toString',
    'valueOf',
  ];
  for (const type of dangerousTypes) {
    assertPageViolation(
      () => createPageValidationOptions({ allowedTypes: [type] }),
      `runtime allowlist should reject ${type}`,
    );
    assertPageViolation(
      () => validatePageDefinition(
        {
          pageId: 'danger',
          schemaVersion: 1,
          schema: { type: 'page', body: [{ type }] },
        },
        {
          allowedTypes: new Set([...ALLOWED_PAGE_TYPES, type]),
          allowedApiUrls: new Set(ALLOWED_API_URLS),
        },
      ),
      `page using ${type} should be rejected`,
    );
    const badRoot = tempDir(t, 'ains-a03-b3-');
    write(badRoot, 'ains.config.json', { appId: 'b3', moduleRoots: ['modules'], modules: ['order'] });
    createOrderModule(badRoot, { page: { allowedTypes: [type] } });
    const result = run(process.execPath, [contractsCli, 'generate'], badRoot);
    assert.notEqual(result.status, 0, `generator should reject ${type}`);
  }
});

test('A03/B4/B5 页面白名单属性旁路与组件内危险属性/XSS 向量在生成期与运行期均拒绝', async (t) => {
  const safe = orderSafeOptions();
  const basePage = (body: unknown[]) => ({
    pageId: 'security',
    schemaVersion: 1,
    schema: { type: 'page', body },
  });

  for (const field of [
    'saveApi',
    'deleteApi',
    'initApi',
    'quickSaveApi',
    'quickSaveItemApi',
    'fetchApi',
    'submitApi',
    'actionApi',
    'downloadApi',
    'source',
    'url',
  ]) {
    for (const value of ['/api/v2/changes', 'https://evil.test/x', { url: '/api/v2/changes' }]) {
      assertPageViolation(
        () => validatePageDefinition(basePage([{ type: 'table2', api: '/api/records/order', [field]: value }]), safe),
        `${field} should be checked`,
      );
    }
  }

  const dangerousProps: Array<Record<string, unknown>> = [
    { onClick: 'alert(1)' },
    { onclick: 'alert(1)' },
    { onerror: 'alert(1)' },
    { onload: 'alert(1)' },
    { dangerouslySetInnerHTML: { __html: '<img src=x onerror=alert(1)>' } },
    { __html: '<img src=x onerror=alert(1)>' },
    { innerHTML: '<img src=x onerror=alert(1)>' },
    { outerHTML: '<img src=x onerror=alert(1)>' },
    { srcDoc: '<p>x</p>' },
    { tooltip: '<img src=x onerror=alert(1)>' },
  ];
  for (const props of dangerousProps) {
    assertPageViolation(
      () => validatePageDefinition(basePage([{ type: 'table2', api: '/api/records/order', ...props }]), safe),
      JSON.stringify(props),
    );
  }
  validatePageDefinition(
    basePage([{ type: 'table2', api: '/api/records/order', onlyLeaf: true, label: '合法' }]),
    safe,
  );

  for (const pageBody of [
    [{ type: 'table2', api: '/api/records/order', saveApi: '/api/v2/changes' }],
    [{ type: 'table2', api: '/api/records/order', deleteApi: '/api/v2/changes' }],
    [{ type: 'table2', api: '/api/records/order', initApi: 'https://evil.test/x' }],
    [{ type: 'table2', api: '/api/records/order', onClick: 'alert(1)' }],
    [{ type: 'table2', api: '/api/records/order', dangerouslySetInnerHTML: { __html: '<img src=x onerror=alert(1)>' } }],
  ]) {
    const badRoot = tempDir(t, 'ains-a03-b45-');
    write(badRoot, 'ains.config.json', { appId: 'b45', moduleRoots: ['modules'], modules: ['order'] });
    createOrderModule(badRoot, { pageBody });
    const result = run(process.execPath, [contractsCli, 'generate'], badRoot);
    assert.notEqual(result.status, 0, `generator should reject ${JSON.stringify(pageBody)}`);
  }
});

test('A03/M1 拒绝过宽根前缀 pathPrefix 并与生成器保持归一化一致', async (t) => {
  const manifest = {
    key: 'm1-extension',
    version: '1.0.0',
    hostApi: '1',
    title: 'M1',
    description: 'M1',
    permissions: ['records:read'],
  };
  for (const pathPrefix of ['/api', '/api/', '/api//']) {
    assert.throws(
      () => createHostApi(manifest, {
        requestRules: [{ method: 'GET', pathPrefix, permission: 'records:read' }],
      }),
      (error: unknown) => error instanceof Error,
      `runtime should reject ${pathPrefix}`,
    );
    assertPageViolation(
      () => createPageValidationOptions({ allowedApiUrls: [pathPrefix] }),
      `page allowlist should reject ${pathPrefix}`,
    );
    const badRoot = tempDir(t, 'ains-a03-m1-');
    write(badRoot, 'ains.config.json', { appId: 'm1', moduleRoots: ['modules'], modules: ['order'] });
    createOrderModule(badRoot, {
      extension: {
        requestRules: [{ method: 'GET', pathPrefix, permission: 'records:read' }],
      },
    });
    const result = run(process.execPath, [contractsCli, 'generate'], badRoot);
    assert.notEqual(result.status, 0, `generator should reject ${pathPrefix}`);
  }

  const host = createHostApi(manifest, {
    requestRules: [{ method: 'GET', pathPrefix: '/api/records/order/', permission: 'records:read' }],
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ status: 0, msg: 'ok', data: { ok: true } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  try {
    const data = await host.get<{ ok: boolean }>('/api/records/order/1');
    assert.equal(data.ok, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('A03/M2 支持 AMIS 方法前缀、严格段边界子路径、query 与简单参数占位符', async (t) => {
  const safe = orderSafeOptions();
  const basePage = (body: unknown[]) => ({
    pageId: 'm2',
    schemaVersion: 1,
    schema: { type: 'page', body },
  });
  const validApis = [
    'post:/api/records/order',
    'PUT:/api/records/order/${id}',
    'delete:/api/records/order/${id}/delete',
    'get:/api/records/order/123?page=1&size=20',
    '/api/records/order/123',
    '/api/records/order?page=1',
    { method: 'put', url: '/api/records/order/${id}' },
    { method: 'post', url: 'post:/api/records/order/${id}/update' },
  ];
  for (const api of validApis) {
    validatePageDefinition(
      basePage([{ type: 'table2', api, saveApi: 'post:/api/records/order/${id}' }]),
      safe,
    );
  }

  for (const badApi of [
    '/api/records/order-admin',
    '/api/records/order_secret',
    '/api/records/orders',
    '/api/records/orderx/1',
    '/api/records/order/${id.toUpperCase()}',
    'put:/api/records/order/${id.toUpperCase()}/update',
    '/api/secret',
  ]) {
    assertPageViolation(
      () => validatePageDefinition(basePage([{ type: 'table2', api: badApi }]), safe),
      badApi,
    );
  }

  const root = tempDir(t, 'ains-a03-m2-');
  copyPlatformModules(root);
  write(root, 'ains.config.json', { appId: 'm2', moduleRoots: ['modules'], modules: ['order'] });
  createOrderModule(root, {
    page: {
      allowedApiUrls: ['/api/records/order', '/api/records/order/${id}'],
      allowedTypes: ['table2'],
    },
    pageBody: [
      { type: 'table2', api: 'post:/api/records/order', saveApi: 'post:/api/records/order/${id}' },
      { type: 'table2', api: 'PUT:/api/records/order/${id}' },
      { type: 'table2', api: 'delete:/api/records/order/${id}/delete' },
      { type: 'table2', api: '/api/records/order/123?page=1' },
      { type: 'table2', api: { method: 'put', url: '/api/records/order/${id}' } },
    ],
  });
  const generated = run(process.execPath, [contractsCli, 'generate'], root);
  assert.equal(generated.status, 0, generated.stderr || generated.stdout);
  const rootApp = await buildRootApp({
    rootDir: root,
    modules: repoModules.filter((module) => ['governance', 'orchestration'].includes(module.id)),
    dbPath: ':memory:',
    serveStatic: false,
    sweepIntervalMs: false,
  });
  t.after(async () => {
    await rootApp.app.close().catch(() => {});
  });
  const response = await rootApp.app.inject({ method: 'GET', url: '/api/pages/order' });
  assert.equal(response.statusCode, 200, response.body);
  assert.match(response.body, /\/api\/records\/order\/\$\{id\}/);
});

test('A03/M2-R2 query 与占位符夹带穿越/敏感路由在生成期、运行期与 HostAPI 全部拒绝', async (t) => {
  const safe = orderSafeOptions();
  const basePage = (api: unknown, extra: Record<string, unknown> = {}) => ({
    pageId: 'm2-query',
    schemaVersion: 1,
    schema: { type: 'page', body: [{ type: 'table2', api, ...extra }] },
  });
  const hostileApis = [
    '/api/records/order/123?x=../v2/changes',
    '/api/records/order/${id}?x=../v2/changes',
    '/api/records/order/123?x=../../v2/changes',
    '/api/records/order/123?redirect=/api/v2/changes',
    '/api/records/order/123?x=%2e%2e%2fv2',
    '/api/records/order/123?x=%5c..',
    '/api/records/order?x=${id}/../v2',
  ];
  const normal = '/api/records/order/123?page=1&pageSize=20&q=abc';
  validatePageDefinition(basePage(normal), safe);
  const pageRoot = tempDir(t, 'ains-a03-m2-query-pages-');
  write(pageRoot, 'm2-query.page.v1.json', basePage(normal));
  assert.equal(readPageSchema('m2-query', pageRoot, safe).pageId, 'm2-query');

  for (const api of hostileApis) {
    assertPageViolation(
      () => validatePageDefinition(basePage(api), safe),
      `runtime should reject ${api}`,
    );
    write(pageRoot, 'm2-query.page.v1.json', basePage(api));
    assert.throws(
      () => readPageSchema('m2-query', pageRoot, safe),
      (error: unknown) => error instanceof Error,
      `readPageSchema should reject ${api}`,
    );
    assertPageViolation(
      () => validatePageDefinition(basePage(normal, { saveApi: api }), safe),
      `runtime should reject saveApi ${api}`,
    );
    const root = tempDir(t, 'ains-a03-m2-query-gen-');
    write(root, 'ains.config.json', { appId: 'm2-query', moduleRoots: ['modules'], modules: ['order'] });
    createOrderModule(root, { pageBody: [{ type: 'table2', api }] });
    const result = run(process.execPath, [contractsCli, 'generate'], root);
    assert.notEqual(result.status, 0, `generator should reject ${api}`);
  }

  const manifest = {
    key: 'm2-query-host',
    version: '1.0.0',
    hostApi: '1',
    title: 'M2 query host',
    description: 'M2 query host',
    permissions: ['records:read'],
  };
  const host = createHostApi(manifest, {
    requestRules: [{ method: 'GET', pathPrefix: '/api/records/order', permission: 'records:read' }],
  });
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(JSON.stringify({ status: 0, msg: 'ok', data: { ok: true } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    for (const api of hostileApis) {
      assert.throws(() => host.get(api), /拒绝|未声明/, `HostAPI should reject ${api}`);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(calls, 0);
});

test('A03/B5-R2 全小写未枚举 on* 事件键在生成期与运行期均拒绝且合法 on 前缀键保留', async (t) => {
  const safe = orderSafeOptions();
  const basePage = (props: Record<string, unknown>) => ({
    pageId: 'b5-r2',
    schemaVersion: 1,
    schema: { type: 'page', body: [{ type: 'table2', api: '/api/records/order', ...props }] },
  });
  validatePageDefinition(basePage({ onlyLeaf: true, onlyChildren: true, label: '合法' }), safe);
  for (const key of [
    'onmousewheel',
    'oncustom',
    'onauxclick',
    'onbeforeinput',
    'onClick',
    'onclick',
    'onMouseWheel',
    'onpointerdown',
    'onwheel',
  ]) {
    assertPageViolation(
      () => validatePageDefinition(basePage({ [key]: 'alert(1)' }), safe),
      `${key} should be rejected at runtime`,
    );
  }
  for (const key of ['onmousewheel', 'oncustom', 'onauxclick', 'onbeforeinput']) {
    const root = tempDir(t, 'ains-a03-b5-r2-');
    write(root, 'ains.config.json', { appId: 'b5-r2', moduleRoots: ['modules'], modules: ['order'] });
    createOrderModule(root, {
      pageBody: [{ type: 'table2', api: '/api/records/order', [key]: 'alert(1)' }],
    });
    const result = run(process.execPath, [contractsCli, 'generate'], root);
    assert.notEqual(result.status, 0, `generator should reject ${key}`);
  }
});

test('A03/M3-R2 页面白名单禁止根级占位符通配且保留具体资源后的占位符', async (t) => {
  const safe = orderSafeOptions();
  const basePage = {
    pageId: 'm3-r2',
    schemaVersion: 1,
    schema: { type: 'page', body: [{ type: 'table2', api: '/api/records/order' }] },
  };
  for (const bad of ['/api/${x}', '/api/${a}/${b}', '/api/${id}', 'get:/api/${x}', '/api/${x}/records']) {
    assertPageViolation(
      () => createPageValidationOptions({ allowedApiUrls: [bad] }),
      `createPageValidationOptions should reject ${bad}`,
    );
    assertPageViolation(
      () => validatePageDefinition(basePage, {
        allowedTypes: new Set([...ALLOWED_PAGE_TYPES, 'table2']),
        allowedApiUrls: new Set([...ALLOWED_API_URLS, bad]),
      }),
      `validatePageDefinition options should reject ${bad}`,
    );
    const root = tempDir(t, 'ains-a03-m3-r2-');
    write(root, 'ains.config.json', { appId: 'm3-r2', moduleRoots: ['modules'], modules: ['order'] });
    createOrderModule(root, { page: { allowedApiUrls: [bad], allowedTypes: ['table2'] } });
    const result = run(process.execPath, [contractsCli, 'generate'], root);
    assert.notEqual(result.status, 0, `generator should reject allowlist ${bad}`);
  }
  for (const good of ['/api/records/order', '/api/records/order/${id}', '/api/records/${id}']) {
    createPageValidationOptions({ allowedApiUrls: [good] });
  }
  const goodRoot = tempDir(t, 'ains-a03-m3-good-');
  write(goodRoot, 'ains.config.json', { appId: 'm3-good', moduleRoots: ['modules'], modules: ['order'] });
  createOrderModule(goodRoot, {
    page: { allowedApiUrls: ['/api/records/order', '/api/records/order/${id}'], allowedTypes: ['table2'] },
  });
  const generated = run(process.execPath, [contractsCli, 'generate'], goodRoot);
  assert.equal(generated.status, 0, generated.stderr || generated.stdout);
});
