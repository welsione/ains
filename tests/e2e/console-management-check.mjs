import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const cwd = process.argv[2] ?? '.';
const server = net.createServer().listen(0, '127.0.0.1');
await once(server, 'listening');
const port = server.address().port;
server.close();
await once(server, 'close');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-console-management-'));
const viewToken = randomBytes(32).toString('base64url');
const adminToken = randomBytes(32).toString('base64url');
const identitiesFile = path.join(dir, 'identities.json');
fs.writeFileSync(identitiesFile, JSON.stringify({
  identities: [
    { id: 'admin-e2e', token: adminToken, roles: ['admin'], scope: { tenantId: 'demo-tenant', appId: 'demo-app' } },
  ],
}));
const child = spawn(process.execPath, ['--import', 'tsx', 'apps/server/src/main.ts'], {
  cwd,
  stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  env: {
    HOME: process.env.HOME, PATH: process.env.PATH, PORT: '0', HOST: '127.0.0.1',
    AINS_CONSOLE_ENABLED: 'true', AINS_CONSOLE_MODE: 'management', AINS_CONSOLE_PORT: String(port),
    AINS_CONSOLE_TOKEN: viewToken, AINS_CONSOLE_IDENTITIES_FILE: identitiesFile,
    DEMO_TENANT_ID: 'demo-tenant', DEMO_APP_ID: 'demo-app',
    DEMO_DATA_DIR: dir, DEMO_DB: path.join(dir, 'demo.sqlite'), AINS_SERVE_STATIC: 'false',
  },
});
let leaked = false, log = '';
for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk.toString(); });
let browser;
const exit = once(child, 'exit');
try {
  const address = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Console startup timeout')), 12000);
    child.on('message', message => {
      if (message.type === 'ains-console-ready') {
        clearTimeout(timer);
        resolve(message.address);
      }
    });
    exit.then(() => { clearTimeout(timer); reject(new Error('Host stopped')); });
  });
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
  page.on('request', req => {
    if (req.url().includes(viewToken) || req.url().includes(adminToken)) leaked = true;
  });
  page.setDefaultTimeout(8000);
  await page.goto(address);
  await page.fill('#token', viewToken);
  await page.click('form button');
  await page.locator('#title:text-is("总览")').waitFor();
  assert.equal(await page.locator('nav').getByText('管理操作', { exact: true }).count(), 0);
  await page.click('#logout');
  await page.fill('#token', adminToken);
  await page.click('form button');
  await page.locator('#title:text-is("总览")').waitFor();
  await page.locator('nav').getByText('管理操作', { exact: true }).click();
  await page.locator('#title:text-is("管理操作")').waitFor();
  await page.getByLabel('管理动作').selectOption('capability.pause');
  await page.getByLabel('目标对象').fill('agent.analyze@1');
  await page.getByLabel('操作原因').fill('ui pause');
  await page.getByRole('button', { name: '预览影响' }).click();
  await page.getByText('操作影响预览').waitFor();
  assert.match(await page.innerText('#view'), /可以提交/);
  await page.getByRole('button', { name: '确认提交' }).click();
  await page.getByText('命令结果').waitFor();
  await page.getByText(/状态 SUCCEEDED/).waitFor();
  await page.getByText('最近命令').waitFor();
  const text = await page.innerText('#view');
  assert.match(text, /capability\.pause/);
  assert.match(text, /ui pause/);
  assert.match(text, /最近命令/);
  assert.match(text, /审计记录/);
  assert.match(text, /policy\.changed/);
  await page.setViewportSize({ width: 375, height: 900 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'management page overflows on mobile');
  await page.setViewportSize({ width: 1440, height: 940 });
  await page.click('#logout');
  await page.fill('#token', viewToken);
  await page.click('form button');
  await page.locator('#title:text-is("总览")').waitFor();
  assert.equal(await page.locator('nav').getByText('管理操作', { exact: true }).count(), 0);
  assert.deepEqual(errors, []);
  assert.equal(leaked || log.includes(viewToken) || log.includes(adminToken), false);
  console.log('CONSOLE_MANAGEMENT_PASS');
} finally {
  await browser?.close();
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  const [code] = await exit;
  clearTimeout(timer);
  fs.rmSync(dir, { recursive: true, force: true });
  if (code !== 0) process.exitCode = 1;
}
