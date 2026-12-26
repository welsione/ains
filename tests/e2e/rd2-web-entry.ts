import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const scaffoldCli = path.join(repoRoot, 'foundation/development/scaffold/bin/create-ains-app.mjs');
const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of [
    'AINS_VERIFY_CUSTOMER',
    'AINS_UI_LOCAL_URL',
    'DEMO_URL',
    'E2E_PORT',
    'DEMO_DB',
    'DEMO_DATA_DIR',
    'DEMO_WORKER_DB',
    'AINS_APP_ROOT',
    'AINS_MODULE_MANIFEST',
    'PORT',
    'HOST',
    'PLATFORM_URL',
  ]) {
    delete env[name];
  }
  return { ...env, ...extra };
}

function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = cleanEnv()) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return result;
}

function output(result: ReturnType<typeof run>): string {
  return `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
}

function write(root: string, relative: string, content: string): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('无法分配回环端口'));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

function waitForReady(child: ChildProcess, expected: string, logFile: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      finish(new Error(`本轮回环服务未就绪（${expected}）\n${fs.readFileSync(logFile, 'utf8').slice(-2000)}`));
    }, 20000);
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    child.once('exit', () => finish(new Error(`本轮回环服务提前退出\n${fs.readFileSync(logFile, 'utf8').slice(-2000)}`)));
    child.once('error', (error) => finish(error));
    child.on('message', (message: unknown) => {
      const payload = message as { type?: unknown; address?: unknown } | null;
      if (payload && payload.type === 'ains-ready' && payload.address === expected) {
        finish();
      }
    });
  });
}

async function startOwnServer(app: string, tempRoot: string) {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const serverDir = path.join(tempRoot, `server-${port}`);
  fs.mkdirSync(serverDir, { recursive: true });
  const logFile = path.join(serverDir, 'server.log');
  const fd = fs.openSync(logFile, 'a');
  const env = cleanEnv({
    AINS_CONSOLE_ENABLED: 'false',
    E2E_PORT: String(port),
    PORT: String(port),
    HOST: '127.0.0.1',
    DEMO_DB: path.join(serverDir, 'demo.sqlite'),
    DEMO_DATA_DIR: path.join(serverDir, 'data'),
    PLATFORM_URL: url,
    DEMO_URL: url,
  });
  const child = spawn(process.execPath, ['--import', 'tsx', 'apps/server/src/main.ts'], {
    cwd: app,
    env,
    stdio: ['ignore', fd, fd, 'ipc'],
  });
  fs.closeSync(fd);
  try {
    await waitForReady(child, url, logFile);
  } catch (error) {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    throw error;
  }
  const configResponse = await fetch(`${url}/config.js`);
  const configMatch = /window\.__AINS_CONFIG__\s*=\s*(\{[\s\S]*?\});/.exec(await configResponse.text());
  const authToken = configMatch ? JSON.parse(configMatch[1]).authToken : '';
  if (!authToken) {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    throw new Error('本轮回环服务未在 config.js 暴露鉴权令牌');
  }
  return {
    child,
    url,
    port,
    authHeaders: { authorization: `Bearer ${authToken}` } as Record<string, string>,
    stop: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }, 3000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        try { child.kill('SIGTERM'); } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    },
  };
}

async function requestJson(url: string, options: RequestInit = {}) {
  const response = await fetch(url, options);
  const body = await response.json();
  return { status: response.status, body };
}

test('RD2-B Web 入口导出约束与真实业务页面验收', { timeout: 420_000 }, async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-rd2-web-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const app = path.join(tempRoot, 'app');
  assert.ok(
    process.env.AINS_LOCAL_KIT || fs.existsSync(path.join(repoRoot, 'dist/local-kit/kit-manifest.json')),
    '设置 AINS_LOCAL_KIT 指向已重建的 dist/local-kit，或先构建本地运行包',
  );
  const created = run(
    process.execPath,
    [scaffoldCli, app, '--no-examples', '--no-install', '--title', 'RD2 Web Entry'],
    repoRoot,
  );
  assert.equal(created.status, 0, output(created));
  fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(app, 'node_modules'), 'dir');

  // 两个模块使用相同标题，验证同标题页面不会误操作；customer 带可选中文城市字段。
  for (const [id, title] of [
    ['customer', '客户管理'],
    ['contacts', '客户管理'],
  ] as const) {
    const moduleCreated = run(pnpm, ['create:module', id, '--title', title], app);
    assert.equal(moduleCreated.status, 0, output(moduleCreated));
  }

  const customerSchemaFile = path.join(
    app,
    'modules/customer/contracts/schemas/customer-input.v1.schema.json',
  );
  const customerSchema = JSON.parse(fs.readFileSync(customerSchemaFile, 'utf8'));
  customerSchema.properties.city = { type: 'string', title: '城市', maxLength: 64 };
  const customerSchemaText = `${JSON.stringify(customerSchema, null, 2)}\n`;
  fs.writeFileSync(customerSchemaFile, customerSchemaText);

  const customerFixture = `${JSON.stringify({ update: { city: '苏州' } }, null, 2)}\n`;
  write(app, 'modules/customer/tests/ui-fixtures.json', customerFixture);

  // A backend-only module has no frontend entry and must keep working without a Web contribution.
  write(
    app,
    'modules/audit/module.json',
    `${JSON.stringify({ id: 'audit', entries: { backend: './backend/public.ts' }, requires: [] }, null, 2)}\n`,
  );
  write(app, 'modules/audit/backend/public.ts', "export const auditMarker = 'audit';\n");
  const configFile = path.join(app, 'ains.config.json');
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  config.modules = [...config.modules, 'audit'];
  fs.writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`);

  const generated = run(pnpm, ['generate:contracts'], app);
  assert.equal(generated.status, 0, output(generated));
  const webRegistry = fs.readFileSync(
    path.join(app, '.ains/generated/registry/web.ts'),
    'utf8',
  );
  assert.match(webRegistry, /AssertWebContribution<typeof module\d+\.contribution>/);
  assert.match(webRegistry, /modules\/customer\/frontend\/public\.js/);
  assert.match(webRegistry, /modules\/contacts\/frontend\/public\.js/);
  assert.doesNotMatch(webRegistry, /modules\/audit\//);
  const serverRegistry = fs.readFileSync(
    path.join(app, '.ains/generated/registry/server.ts'),
    'utf8',
  );
  assert.match(serverRegistry, /modules\/audit\/backend\/public\.js/);

  const customerEntryFile = path.join(app, 'modules/customer/frontend/public.ts');
  const customerEntry = fs.readFileSync(customerEntryFile, 'utf8');
  assert.match(customerEntry, /export const contribution\s*=/);
  const verifyModuleOk = run(pnpm, ['verify:module', 'customer'], app);
  assert.equal(verifyModuleOk.status, 0, output(verifyModuleOk));

  // 1) Misspelled contribution export must fail both fast module verification and full verify.
  fs.writeFileSync(
    customerEntryFile,
    customerEntry.replace('export const contribution', 'export const contributions'),
  );
  const badModuleVerify = run(pnpm, ['verify:module', 'customer'], app);
  assert.notEqual(badModuleVerify.status, 0, output(badModuleVerify));
  assert.match(output(badModuleVerify), /contribution/);
  assert.match(output(badModuleVerify), /modules\/customer\/frontend\/public/);
  const badFullVerify = run(pnpm, ['verify'], app);
  assert.notEqual(badFullVerify.status, 0, output(badFullVerify));
  assert.match(output(badFullVerify), /modules\/customer\/frontend\/public/);
  fs.writeFileSync(customerEntryFile, customerEntry);

  // 2) Empty pages collection must be caught by the browser test:ui check.
  const emptyPagesEntry = customerEntry.replace(
    'export const contribution = recordsPage(model);',
    'export const contribution = { pages: [] };',
  );
  assert.notEqual(emptyPagesEntry, customerEntry);
  fs.writeFileSync(customerEntryFile, emptyPagesEntry);
  const emptyPagesUi = run(pnpm, ['test:ui'], app);
  assert.notEqual(emptyPagesUi.status, 0, output(emptyPagesUi));
  assert.match(output(emptyPagesUi), /的标准页面「客户管理」缺失/);
  assert.match(output(emptyPagesUi), /modules\/customer\/contracts\/schemas\/customer-input\.v1\.schema\.json/);
  fs.writeFileSync(customerEntryFile, customerEntry);

  // 3) A field dropped from the rendered model must be reported by the browser check.
  const missingFieldEntry = [
    "import { recordsPage } from '../../../vendor/ains/foundation/runtime/web/RecordsPage.js';",
    "import model from '../contracts/schemas/customer-input.v1.schema.json';",
    '',
    'const { city: _city, ...properties } = model.properties;',
    'export const contribution = recordsPage({ ...model, properties });',
    '',
  ].join('\n');
  fs.writeFileSync(customerEntryFile, missingFieldEntry);
  const missingFieldUi = run(pnpm, ['test:ui'], app);
  assert.notEqual(missingFieldUi.status, 0, output(missingFieldUi));
  assert.match(output(missingFieldUi), /缺少字段「城市」/);
  fs.writeFileSync(customerEntryFile, customerEntry);

  // 4) A complex field constraint without a matching fixture reports the fixture path.
  const constrainedSchema = JSON.parse(customerSchemaText);
  constrainedSchema.properties.city.pattern = '^[A-Z]{2}-[0-9]{2}$';
  fs.writeFileSync(customerSchemaFile, `${JSON.stringify(constrainedSchema, null, 2)}\n`);
  const complexFixtureUi = run(pnpm, ['test:ui'], app);
  assert.notEqual(complexFixtureUi.status, 0, output(complexFixtureUi));
  assert.match(output(complexFixtureUi), /modules\/customer\/tests\/ui-fixtures\.json/);
  fs.writeFileSync(customerSchemaFile, customerSchemaText);

  // 5) Restored app passes full verification including same-title multi-module browser CRUD.
  const restored = run(pnpm, ['verify'], app);
  assert.equal(restored.status, 0, output(restored));
  const restoredOutput = output(restored);
  assert.match(restoredOutput, /APP_UI_PASS/);
  assert.match(restoredOutput, /RECORD_UI_PASS .*"moduleId":"customer"/);
  assert.match(restoredOutput, /RECORD_UI_PASS .*"moduleId":"contacts"/);

  // 6) Pre-seeded same-name records on an isolated loopback service must be refused, never changed.
  const ownServer = await startOwnServer(app, tempRoot);
  try {
    const seeds = [
      {
        moduleId: 'customer',
        values: { name: '青山', status: '启用', city: '上海' },
      },
      {
        moduleId: 'customer',
        values: { name: '青山', status: '停用', city: '苏州' },
      },
      {
        moduleId: 'contacts',
        values: { name: '青山', status: '启用' },
      },
    ];
    const seeded = [];
    for (const seed of seeds) {
      const createdSeed = await requestJson(`${ownServer.url}/api/records/${seed.moduleId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...ownServer.authHeaders },
        body: JSON.stringify(seed.values),
      });
      assert.equal(createdSeed.status, 201, JSON.stringify(createdSeed.body));
      assert.equal(createdSeed.body.status, 0, JSON.stringify(createdSeed.body));
      seeded.push({
        moduleId: seed.moduleId,
        id: createdSeed.body.data.id as string,
        revision: createdSeed.body.data.revision as number,
        values: createdSeed.body.data.values as Record<string, unknown>,
      });
    }
    const negativeUi = run(
      process.execPath,
      ['tests/e2e/ui-check.mjs'],
      app,
      cleanEnv({
        AINS_CONSOLE_ENABLED: 'false',
        DEMO_URL: ownServer.url,
        AINS_UI_LOCAL_URL: ownServer.url,
        E2E_PORT: String(ownServer.port),
        UI_ARTIFACT_DIR: path.join(tempRoot, 'artifacts-negative'),
      }),
    );
    assert.notEqual(negativeUi.status, 0, output(negativeUi));
    assert.match(output(negativeUi), /目标记录集合非空/);
    assert.match(output(negativeUi), /拒绝写入/);
    for (const seed of seeded) {
      const current = await requestJson(
        `${ownServer.url}/api/records/${seed.moduleId}/${encodeURIComponent(seed.id)}`,
        { headers: ownServer.authHeaders },
      );
      assert.equal(current.status, 200, JSON.stringify(current.body));
      assert.equal(current.body.status, 0, JSON.stringify(current.body));
      assert.equal(current.body.data.id, seed.id);
      assert.equal(current.body.data.revision, seed.revision);
      assert.deepEqual(current.body.data.values, seed.values);
    }
    // Without the explicit local URL handoff, ui-check may only read and must skip generic writes.
    const unsafeUi = run(
      process.execPath,
      ['tests/e2e/ui-check.mjs'],
      app,
      cleanEnv({
        AINS_CONSOLE_ENABLED: 'false',
        DEMO_URL: ownServer.url,
        UI_ARTIFACT_DIR: path.join(tempRoot, 'artifacts-unsafe'),
      }),
    );
    assert.equal(unsafeUi.status, 0, output(unsafeUi));
    assert.match(output(unsafeUi), /RECORD_UI_SKIPPED_UNSAFE_TARGET/);
    assert.match(output(unsafeUi), /APP_UI_PASS/);
    for (const seed of seeded) {
      const current = await requestJson(
        `${ownServer.url}/api/records/${seed.moduleId}/${encodeURIComponent(seed.id)}`,
        { headers: ownServer.authHeaders },
      );
      assert.equal(current.status, 200, JSON.stringify(current.body));
      assert.equal(current.body.data.revision, seed.revision);
      assert.deepEqual(current.body.data.values, seed.values);
    }
    const customerList = await requestJson(`${ownServer.url}/api/records/customer`, {
      headers: ownServer.authHeaders,
    });
    assert.equal(customerList.status, 200);
    assert.equal(customerList.body.data.total, 2);
    const contactsList = await requestJson(`${ownServer.url}/api/records/contacts`, {
      headers: ownServer.authHeaders,
    });
    assert.equal(contactsList.status, 200);
    assert.equal(contactsList.body.data.total, 1);
  } finally {
    await ownServer.stop();
  }

  // 7) Disabled modules are no longer expected by the browser check.
  const disabledConfig = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  disabledConfig.modules = disabledConfig.modules.filter((id: string) => id !== 'contacts');
  fs.writeFileSync(configFile, `${JSON.stringify(disabledConfig, null, 2)}\n`);
  const disabledGenerated = run(pnpm, ['generate:contracts'], app);
  assert.equal(disabledGenerated.status, 0, output(disabledGenerated));
  const disabledUi = run(pnpm, ['test:ui'], app);
  assert.equal(disabledUi.status, 0, output(disabledUi));
  const recordLine = output(disabledUi)
    .split('\n')
    .find((line) => line.startsWith('RECORD_UI_PASS'));
  assert.ok(recordLine, output(disabledUi));
  assert.match(recordLine, /"moduleId":"customer"/);
  assert.doesNotMatch(recordLine, /"moduleId":"contacts"/);
});
