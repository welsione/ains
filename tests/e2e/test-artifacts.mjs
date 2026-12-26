import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const buildScript = path.join(root, 'foundation/development/generators/build.mjs');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function startProcess(command, args, cwd, env, logFile) {
  const fd = fs.openSync(logFile, 'a');
  const child = spawn(command, args, { cwd, env, stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  return child;
}

function stopProcess(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, 3000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    try { child.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
  });
}

async function waitFor(label, predicate, timeoutMs = 20000, intervalMs = 120) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch { /* keep polling */ }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`timeout waiting for ${label}`);
}

function walkFiles(dir, options = {}) {
  const files = [];
  if (!fs.existsSync(dir)) return files;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (options.skipNodeModules && entry.name === 'node_modules') continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) files.push(full);
    }
  }
  return files.sort();
}

function findChromium() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    chromium.executablePath(),
    `${process.env.HOME}/Library/Caches/ms-playwright/chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`,
    `${process.env.HOME}/Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell`,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].filter(Boolean);
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error('No Chromium executable found for artifact browser verification');
  return found;
}

function runBuild(target) {
  const result = spawnSync(process.execPath, [buildScript, target], {
    cwd: root,
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(`build ${target} failed: ${result.stdout}\n${result.stderr}`);
  }
}

function installArtifact(dir) {
  const result = spawnSync(
    'pnpm',
    ['install', '--prod', '--ignore-workspace', '--prefer-offline'],
    { cwd: dir, encoding: 'utf8', env: process.env },
  );
  if (result.status !== 0) {
    throw new Error(`artifact install failed in ${dir}: ${result.stdout}\n${result.stderr}`);
  }
}

function createStaticServer(webDir) {
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.map': 'application/json',
  };
  const server = http.createServer((request, response) => {
    const urlPath = decodeURIComponent((request.url ?? '/').split('?')[0]);
    const relative = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const file = path.resolve(webDir, relative);
    if (!file.startsWith(path.resolve(webDir) + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('not found');
      return;
    }
    response.writeHead(200, { 'content-type': mime[path.extname(file)] ?? 'application/octet-stream' });
    fs.createReadStream(file).pipe(response);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

let cachedApiToken = '';
async function api(base, pathname, options = {}) {
  if (!cachedApiToken) {
    const configResponse = await fetch(base + '/config.js');
    assert.equal(configResponse.status, 200, 'config.js must be served');
    const match = /window\.__AINS_CONFIG__\s*=\s*(\{[\s\S]*?\});/.exec(await configResponse.text());
    assert.ok(match, 'config.js must expose window.__AINS_CONFIG__');
    cachedApiToken = JSON.parse(match[1]).authToken;
    assert.ok(cachedApiToken, 'config.js must include authToken');
  }
  const headers = {
    'content-type': 'application/json',
    authorization: `Bearer ${cachedApiToken}`,
    ...(options.headers ?? {}),
  };
  const response = await fetch(base + pathname, { ...options, headers });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
}

const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-artifacts-'));
let server;
let worker;
let apiServer;
let staticServer;
let browser;
let page;
const logs = {};

try {
  // Target directories are independent and building one target does not delete another.
  for (const target of ['web', 'server', 'worker']) {
    assert.equal(fs.existsSync(path.join(root, 'dist', target)), true, `missing dist/${target}`);
    fs.writeFileSync(path.join(root, 'dist', target, '.isolation-sentinel'), target);
  }
  runBuild('server');
  assert.equal(fs.existsSync(path.join(root, 'dist/web/.isolation-sentinel')), true);
  assert.equal(fs.existsSync(path.join(root, 'dist/worker/.isolation-sentinel')), true);
  assert.equal(fs.existsSync(path.join(root, 'dist/server/.isolation-sentinel')), false);
  fs.writeFileSync(path.join(root, 'dist/server/.isolation-sentinel'), 'server');
  runBuild('worker');
  assert.equal(fs.existsSync(path.join(root, 'dist/web/.isolation-sentinel')), true);
  assert.equal(fs.existsSync(path.join(root, 'dist/server/.isolation-sentinel')), true);
  assert.equal(fs.existsSync(path.join(root, 'dist/worker/.isolation-sentinel')), false);
  fs.writeFileSync(path.join(root, 'dist/worker/.isolation-sentinel'), 'worker');
  runBuild('web');
  assert.equal(fs.existsSync(path.join(root, 'dist/server/.isolation-sentinel')), true);
  assert.equal(fs.existsSync(path.join(root, 'dist/worker/.isolation-sentinel')), true);
  assert.equal(fs.existsSync(path.join(root, 'dist/web/.isolation-sentinel')), false);
  for (const target of ['web', 'server', 'worker']) {
    fs.rmSync(path.join(root, 'dist', target, '.isolation-sentinel'), { force: true });
  }

  // Web bundle does not carry server-only runtime packages or source TypeScript.
  const webFiles = walkFiles(path.join(root, 'dist/web'));
  assert.ok(webFiles.some((file) => file.endsWith('index.html')));
  assert.ok(webFiles.some((file) => file.endsWith('config.js')));
  assert.equal(webFiles.some((file) => file.endsWith('.ts')), false);
  for (const file of webFiles.filter((name) => name.endsWith('.js'))) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(text.includes('node:sqlite'), false, `${file} must not import node:sqlite`);
    assert.equal(text.includes('@fastify/static'), false, `${file} must not bundle @fastify/static`);
    assert.equal(text.includes('from "fastify"') || text.includes("from 'fastify'"), false);
  }

  const serverDir = path.join(tmpdir, 'server');
  const workerDir = path.join(tmpdir, 'worker');
  const webDir = path.join(tmpdir, 'web');
  fs.cpSync(path.join(root, 'dist/server'), serverDir, { recursive: true });
  fs.cpSync(path.join(root, 'dist/worker'), workerDir, { recursive: true });
  fs.cpSync(path.join(root, 'dist/web'), webDir, { recursive: true });
  assert.equal(fs.existsSync(path.join(serverDir, 'app/.ains')), false);
  assert.equal(fs.existsSync(path.join(workerDir, 'app/.ains')), false);
  for (const dir of [serverDir, workerDir]) {
    const files = walkFiles(dir);
    assert.equal(files.some((file) => file.endsWith('.ts')), false, `${dir} must not contain TypeScript source`);
    assert.equal(files.some((file) => path.basename(file) === 'main.js'), true);
  }
  const textFiles = [...walkFiles(serverDir), ...walkFiles(workerDir)].filter((file) =>
    /\.(?:js|json|md)$/.test(file),
  );
  for (const file of textFiles) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(text.includes(root), false, `${file} must not contain repository absolute path`);
    assert.equal(text.includes(root.replace('/Volumes/Data', '/private/Volumes/Data')), false);
    if (file.endsWith('.js') || path.basename(file) === 'package.json') {
      assert.equal(text.includes('tsx'), false, `${file} must not require tsx`);
    }
  }
  for (const file of walkFiles(path.join(serverDir, 'app')).filter((name) => name.endsWith('.json'))) {
    assert.equal(path.relative(path.join(serverDir, 'app'), file).startsWith('node_modules'), false);
  }
  assert.equal(fs.existsSync(path.join(serverDir, 'app/generated/registry/server.js')), true);
  assert.equal(fs.existsSync(path.join(workerDir, 'app/generated/registry/worker.js')), true);
  assert.equal(fs.existsSync(path.join(serverDir, 'app/foundation/runtime/contracts/schemas/task-report.schema.json')), true);
  assert.equal(fs.existsSync(path.join(serverDir, 'app/examples/order-analysis/modules/orders/contracts/capabilities/crawler.fetch.v1.json')), true);

  installArtifact(serverDir);
  installArtifact(workerDir);
  assert.equal(fs.existsSync(path.join(workerDir, 'app/foundation/console')), false);
  const probe = spawnSync(process.execPath, [path.join(here, 'console-check.mjs'), serverDir, 'artifact'],
    { cwd: root, stdio: 'inherit' });
  assert.equal(probe.status, 0, 'compiled console failed');

  const runtimeDir = path.join(tmpdir, 'runtime-data');
  fs.mkdirSync(runtimeDir, { recursive: true });
  const port = await freePort();
  const baseEnv = { ...process.env };
  baseEnv.AINS_CONSOLE_ENABLED = 'false';
  baseEnv.AINS_AUTH_SECRET = randomBytes(32).toString('hex');
  for (const name of [
    'AINS_APP_ROOT', 'AINS_MODULE_MANIFEST', 'DEMO_WORKER_DB', 'DEMO_DB', 'DEMO_DATA_DIR',
    'PLATFORM_URL', 'PORT', 'HOST', 'WEB_DIST_DIR', 'AINS_SERVE_STATIC', 'E2E_PORT',
  ]) delete baseEnv[name];
  for (const cwd of [serverDir, workerDir]) {
    const unsafe = spawnSync(process.execPath, ['main.js'], { cwd, env: baseEnv, encoding: 'utf8', timeout: 5000 });
    assert.equal(unsafe.status, 1);
    assert.match(unsafe.stderr, /DEMO_DATA_DIR/);
    assert.equal(fs.existsSync(path.join(cwd, 'app/data')), false);
  }
  const dbPath = path.join(runtimeDir, 'demo.sqlite');
  const dataDir = path.join(runtimeDir, 'data');
  const workerDbPath = path.join(runtimeDir, 'worker', 'worker.sqlite');
  logs.server = path.join(tmpdir, 'server.log');
  logs.worker = path.join(tmpdir, 'worker.log');
  logs.api = path.join(tmpdir, 'api.log');

  server = startProcess(
    process.execPath,
    ['main.js'],
    serverDir,
    {
      ...baseEnv,
      PORT: String(port),
      HOST: '127.0.0.1',
      DEMO_DB: dbPath,
      DEMO_DATA_DIR: dataDir,
      WEB_DIST_DIR: webDir,
    },
    logs.server,
  );
  const base = `http://127.0.0.1:${port}`;
  await waitFor('artifact server health', async () => {
    const response = await fetch(`${base}/api/health`);
    return response.ok;
  });
  const home = await fetch(`${base}/`);
  assert.equal(home.status, 200);
  assert.ok((await home.text()).includes('<div id="root"></div>'));
  const configResponse = await fetch(`${base}/config.js`);
  assert.equal(configResponse.status, 200);
  const pageProcesses = await api(base, '/api/pages/processes');
  assert.equal(pageProcesses.status, 200);
  assert.equal(pageProcesses.body.data.pageId, 'processes');
  const pageProfile = await api(base, '/api/pages/profile');
  assert.equal(pageProfile.status, 200);
  assert.equal(pageProfile.body.data.pageId, 'profile');

  worker = startProcess(
    process.execPath,
    ['main.js'],
    workerDir,
    {
      ...baseEnv,
      PLATFORM_URL: base,
      DEMO_DATA_DIR: dataDir,
      DEMO_WORKER_DB: workerDbPath,
    },
    logs.worker,
  );

  const started = await api(base, '/api/processes', {
    method: 'POST',
    body: JSON.stringify({
      workflowId: 'scrape-analyze-persist',
      version: 2,
      businessKey: 'ART-API-1',
      input: { orderId: 'ART-API-1', sourceUrl: 'https://example.com/orders/art-api-1' },
    }),
  });
  assert.equal(started.status, 201);
  const apiProcessId = started.body.data.processId;
  const completed = await waitFor('artifact API process completion', async () => {
    const detail = await api(base, `/api/processes/${apiProcessId}`);
    return detail.body.data?.process?.state === 'COMPLETED' ? detail.body.data : null;
  });
  assert.deepEqual(completed.tasks.map((task) => `${task.stepId}:${task.state}`), [
    'fetch:SUCCEEDED',
    'analyze:SUCCEEDED',
    'save:SUCCEEDED',
  ]);
  assert.deepEqual(completed.tasks.map((task) => Object.keys(task.input).sort()), [
    ['sourceUrl'],
    ['contentRef'],
    ['analysisRef', 'orderId', 'score', 'summary'],
  ]);
  assert.equal(completed.tasks[1].execution.modelVersion, 'deterministic-demo-v1');
  assert.equal(completed.tasks[1].usage.modelTokens, 80);
  assert.ok(completed.process.output.recordId);
  const workerDb = new DatabaseSync(workerDbPath, { readOnly: true });
  const rows = workerDb
    .prepare(
      `SELECT record_id, order_id, analysis_ref, persisted_at FROM business_records
       WHERE tenant_id = ? AND app_id = ? AND record_id = ?`,
    )
    .all('demo-tenant', 'demo-app', completed.process.output.recordId);
  workerDb.close();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].order_id, 'ART-API-1');
  assert.equal(rows[0].analysis_ref, completed.tasks[2].input.analysisRef);
  assert.equal(rows[0].persisted_at, completed.process.output.persistedAt);

  // Load the compiled Web assets and submit an order through the browser.
  browser = await chromium.launch({ executablePath: findChromium(), headless: true });
  page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: '订单分析', exact: true }).waitFor({ timeout: 15000 });
  await page.getByTestId('custom-state-summary').waitFor({ timeout: 15000 });
  await page.getByPlaceholder('例如 ORD-1001').fill('ART-UI-1');
  await page.getByPlaceholder('https://...').fill('https://example.com/orders/art-ui-1');
  await page.getByRole('button', { name: '开始分析' }).click();
  const uiProcess = await waitFor('browser-submitted process completion', async () => {
    const response = await api(base, '/api/processes');
    const found = response.body.data?.items?.find((item) => item.orderId === 'ART-UI-1');
    if (!found) return null;
    const detail = await api(base, `/api/processes/${found.processId}`);
    return detail.body.data?.process?.state === 'COMPLETED' ? detail.body.data : null;
  });
  await page.waitForFunction(
    () => document.querySelector('[data-testid="summary-total"]')?.textContent?.trim() === '2',
    undefined,
    { timeout: 10000 },
  );
  assert.ok(uiProcess.process.output.recordId);
  const uiDb = new DatabaseSync(workerDbPath, { readOnly: true });
  const uiRows = uiDb
    .prepare(
      `SELECT record_id, order_id FROM business_records
       WHERE tenant_id = ? AND app_id = ? AND record_id = ?`,
    )
    .all('demo-tenant', 'demo-app', uiProcess.process.output.recordId);
  uiDb.close();
  assert.equal(uiRows.length, 1);
  assert.equal(uiRows[0].order_id, 'ART-UI-1');
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
  await page.close();
  page = null;
  await browser.close();
  browser = null;

  await stopProcess(worker);
  worker = null;
  await stopProcess(server);
  server = null;

  // Separately served static Web points at an API-only server through config.js.
  const webStaticDir = path.join(tmpdir, 'web-static');
  fs.cpSync(webDir, webStaticDir, { recursive: true });
  const apiPort = await freePort();
  fs.writeFileSync(
    path.join(webStaticDir, 'config.js'),
    `window.__AINS_CONFIG__ = ${JSON.stringify({
      apiBaseUrl: `http://127.0.0.1:${apiPort}`,
      authToken: cachedApiToken,
    })};\n`,
  );
  const staticResult = await createStaticServer(webStaticDir);
  staticServer = staticResult.server;
  const staticPort = staticResult.port;
  apiServer = startProcess(
    process.execPath,
    ['main.js'],
    serverDir,
    {
      ...baseEnv,
      PORT: String(apiPort),
      HOST: '127.0.0.1',
      DEMO_DB: dbPath,
      DEMO_DATA_DIR: dataDir,
      AINS_SERVE_STATIC: 'false',
      AINS_CORS_ORIGINS: `http://127.0.0.1:${staticPort}`,
    },
    logs.api,
  );
  const apiBaseUrl = `http://127.0.0.1:${apiPort}`;
  await waitFor('separate API health', async () => {
    const response = await fetch(`${apiBaseUrl}/api/health`);
    return response.ok;
  });
  browser = await chromium.launch({ executablePath: findChromium(), headless: true });
  page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  const splitRequests = [];
  const splitErrors = [];
  page.on('pageerror', (error) => splitErrors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') splitErrors.push(message.text());
  });
  page.on('request', (request) => splitRequests.push(request.url()));
  await page.goto(`http://127.0.0.1:${staticPort}/`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: '订单分析', exact: true }).waitFor({ timeout: 15000 });
  await page.waitForFunction(
    () => document.querySelector('[data-testid="summary-total"]')?.textContent?.trim() === '2',
    undefined,
    { timeout: 15000 },
  );
  await page.getByRole('button', { name: '服务节点', exact: true }).click();
  await page.getByText('内容抓取服务', { exact: true }).first().waitFor({ timeout: 15000 });
  assert.ok(splitRequests.some((url) => url.startsWith(`${apiBaseUrl}/api/processes`)));
  assert.ok(splitRequests.some((url) => url.startsWith(`${apiBaseUrl}/api/service-nodes`)));
  assert.deepEqual(splitErrors, []);
  await page.close();
  page = null;
  await browser.close();
  browser = null;
  await stopProcess(apiServer);
  apiServer = null;
  await new Promise((resolve) => staticServer.close(resolve));
  staticServer = null;

  console.log('ARTIFACTS_PASS API_WORKER_WEB_SPLIT');
} catch (error) {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  for (const [name, file] of Object.entries(logs)) {
    if (fs.existsSync(file)) {
      console.error(`--- ${name} log ---`);
      console.error(fs.readFileSync(file, 'utf8').slice(-3000));
    }
  }
  process.exitCode = 1;
} finally {
  if (page) await page.close().catch(() => undefined);
  if (browser) await browser.close().catch(() => undefined);
  if (staticServer) await new Promise((resolve) => staticServer.close(resolve));
  await stopProcess(worker);
  await stopProcess(server);
  await stopProcess(apiServer);
  fs.rmSync(tmpdir, { recursive: true, force: true });
}
