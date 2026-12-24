import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const [, , cwd, kind] = process.argv;
assert.ok(cwd && ['source', 'artifact', 'example', 'blank'].includes(kind));
const server = net.createServer().listen(0, '127.0.0.1');
await once(server, 'listening');
const port = server.address().port;
server.close();
await once(server, 'close');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-console-check-'));
let token = kind === 'source' ? undefined : randomBytes(32).toString('base64url');
let tokenFile;
const child = spawn(process.execPath, kind === 'artifact' ? ['main.js'] : ['--import', 'tsx', 'apps/server/src/main.ts'], {
  cwd, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  env: {
    HOME: process.env.HOME, PATH: process.env.PATH, PORT: '0', HOST: '127.0.0.1',
    AINS_CONSOLE_ENABLED: 'true', AINS_CONSOLE_PORT: String(port), AINS_CONSOLE_TOKEN: token,
    DEMO_DATA_DIR: dir, DEMO_DB: path.join(dir, 'demo.sqlite'), AINS_SERVE_STATIC: 'false',
  },
});
let leaked = false, log = '';
for (const stream of [child.stdout, child.stderr]) {
  stream.on('data', chunk => { log += chunk.toString(); });
}
let business, browser;
const exit = once(child, 'exit');
try {
  const address = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Console startup timeout')), 12000);
    child.on('message', message => {
      if (message.type === 'ains-ready') business = message.address;
      if (message.type === 'ains-console-ready') {
        clearTimeout(timer);
        resolve(message.address);
      }
    });
    exit.then(() => { clearTimeout(timer); reject(new Error('Host stopped')); });
  });
  assert.equal(address, 'http://127.0.0.1:' + port + '/_ains/');
  assert.equal((await fetch(business + '/_ains/api/v1/snapshot')).status, 404);
  if (!token) {
    for (let i = 0; i < 100 && !tokenFile; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      tokenFile = log.match(/AINS Console 令牌文件 (.+)\n/)?.[1];
    }
    assert.ok(tokenFile);
    token = fs.readFileSync(tokenFile, 'utf8').trim();
  }
  const api = address + 'api/v1/snapshot';
  assert.equal((await fetch(api)).status, 401);
  const snapshot = await (await fetch(api, { headers: { authorization: 'Bearer ' + token } })).json();
  assert.equal(snapshot.processes.items.length, 0);
  if (kind === 'blank') {
    assert.deepEqual(snapshot.services, []);
    assert.deepEqual(snapshot.workflows, []);
    assert.ok(snapshot.modules.some(m => m.id === 'contacts'));
    assert.ok(!snapshot.modules.some(m => m.id === 'orders'));
  } else if (kind === 'example') {
    const module = snapshot.modules.find(m => m.id === 'customer');
    assert.ok(module.resources.some(r => r.kind === 'schema' && r.fields.includes('city')));
    assert.ok(module.resources.some(r => r.kind === 'route' && r.key.includes('customer')));
  } else {
    const created = await fetch(business + '/api/processes', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workflowId: 'scrape-analyze-persist', version: 2, businessKey: 'test-only',
        input: { orderId: 'test-only', sourceUrl: 'https://example.invalid/' } }),
    });
    assert.equal(created.status, 201);
    const poll = await fetch(business + '/api/tasks/poll', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workerId: 'worker-01', taskTypes: ['crawler.fetch', 'agent.analyze'] }),
    });
    assert.equal(poll.status, 200);
    assert.ok((await poll.json()).data.task);
    const waitStarted = Date.now();
    let onlineCount = 0;
    while (Date.now() - waitStarted < 8000) {
      const fresh = await (await fetch(api, { headers: { authorization: 'Bearer ' + token } })).json();
      onlineCount = fresh.services.filter(service => service.status === 'ONLINE').length;
      if (onlineCount === 2 && fresh.processes.items.length === 1) break;
      await new Promise(resolve => setTimeout(resolve, 120));
    }
    assert.equal(onlineCount, 2);
  }
  const executablePath = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE, chromium.executablePath(),
    process.env.HOME + '/Library/Caches/ms-playwright/chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    process.env.HOME + '/Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ].find(file => file && fs.existsSync(file));
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', req => { if (req.url().includes(token)) leaked = true; });
  page.setDefaultTimeout(6000);
  await page.goto(address.slice(0, -1));
  await page.fill('#token', token);
  await page.click('form button');
  await page.locator('#title:text-is("总览")').waitFor();
  await page.getByText('运行指标').first().waitFor();
  assert.match(await page.innerText('#view'), /更新时间/);
  await page.getByLabel('指标时间窗').selectOption('5m');
  await page.getByText(/窗口 5m/).waitFor();
  const screenshot = async name => {
    if (!['artifact', 'source'].includes(kind)) return;
    fs.mkdirSync('artifacts/console', { recursive: true });
    await page.screenshot({ path: 'artifacts/console/' + name + '.png', fullPage: true });
  };
  if (kind === 'source' || kind === 'artifact') {
    assert.equal(await page.locator('#view .ONLINE').count(), 2);
  }
  await screenshot('overview');
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  for (const width of [1440, 375]) {
    await page.setViewportSize({ width, height: 900 });
    for (const name of ['总览', '架构拓扑', '模块', '服务与实例', '能力', '工作流', '任务与执行']) {
      await page.locator('nav').getByText(name, { exact: true }).click();
      assert.equal(await page.innerText('#title'), name);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name);
      if (name === '模块' && kind === 'example') assert.match(await page.innerText('#view'), /city/);
      if (name === '架构拓扑' && width === 1440) await screenshot('topology');
    }
    if (kind === 'source' || kind === 'artifact') {
      await page.locator('td button').first().click();
      await page.getByText('事件时间线').waitFor();
      assert.match(await page.innerText('#view'), /crawler.fetch@1/);
      assert.match(await page.innerText('#view'), /历史流程定义/);
      assert.match(await page.innerText('#view'), /当前步骤/);
      if (width === 375) await screenshot('execution-mobile');
      await page.route('**/api/v1/snapshot', route => route.fulfill({ status: 503 }));
      await page.click('#refresh');
      await page.getByText(/刷新失败/).waitFor();
      assert.equal(await page.innerText('#title'), '执行详情');
      await page.unroute('**/api/v1/snapshot');
      await page.click('#refresh');
      await page.locator('#warning:empty').waitFor({ state: 'attached' });
    }
  }
  if (kind === 'source' || kind === 'artifact') {
    await page.locator('nav').getByText('任务与执行', { exact: true }).click();
    await page.locator('#title:text-is("任务与执行")').waitFor();
    await page.getByLabel('精确能力版本').fill('crawler.fetch@1');
    await page.getByRole('button', { name: '查询', exact: true }).click();
    await page.getByText('crawler.fetch@1').first().waitFor();
    await page.getByRole('button', { name: '清除筛选', exact: true }).click();
    await page.locator('nav').getByText('服务与实例', { exact: true }).click();
    await page.getByLabel('逻辑服务 ID').fill('crawler-service');
    await page.getByRole('button', { name: '查询', exact: true }).click();
    const serviceRow = page.locator('tr', { hasText: 'crawler-service' }).first();
    await serviceRow.getByRole('button', { name: 'crawler.fetch@1' }).click();
    await page.locator('#title:text-is("能力")').waitFor();
    assert.equal(await page.getByLabel('能力版本').inputValue(), 'crawler.fetch@1');
    await page.getByRole('button', { name: '查看任务', exact: true }).click();
    await page.locator('#title:text-is("任务与执行")').waitFor();
    assert.equal(await page.getByLabel('精确能力版本').inputValue(), 'crawler.fetch@1');
    await page.getByText('crawler.fetch@1').first().waitFor();
    await page.getByRole('button', { name: /返回能力/ }).click();
    await page.locator('#title:text-is("能力")').waitFor();
    assert.equal(await page.getByLabel('能力版本').inputValue(), 'crawler.fetch@1');
    await page.getByRole('button', { name: 'scrape-analyze-persist@2' }).first().click();
    await page.locator('#title:text-is("工作流")').waitFor();
    assert.equal(await page.getByLabel('工作流版本').inputValue(), 'scrape-analyze-persist@2');
    await page.getByRole('button', { name: /返回能力/ }).click();
    await page.locator('#title:text-is("能力")').waitFor();
    await page.getByRole('button', { name: /返回服务与实例/ }).click();
    await page.locator('#title:text-is("服务与实例")').waitFor();
    assert.equal(await page.getByLabel('逻辑服务 ID').inputValue(), 'crawler-service');
  }
  await page.route('**/api/v1/snapshot', route => route.fulfill({ status: 401 }));
  await page.click('#refresh');
  await page.getByText(/访问被拒绝/).waitFor();
  assert.equal(await page.textContent('#view'), '');
  await page.unroute('**/api/v1/snapshot');
  await page.fill('#token', token);
  await page.click('form button');
  await page.click('#logout');
  assert.equal(await page.inputValue('#token'), '');
  assert.equal(await page.textContent('#view'), '');
  assert.deepEqual(errors, []);
  assert.equal(leaked || log.includes(token), false);
  console.log('CONSOLE_PASS ' + kind);
} finally {
  await browser?.close();
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  const [code] = await exit;
  clearTimeout(timer);
  fs.rmSync(dir, { recursive: true, force: true });
  if (tokenFile) assert.equal(fs.existsSync(tokenFile), false);
  if (code !== 0) process.exitCode = 1;
}
