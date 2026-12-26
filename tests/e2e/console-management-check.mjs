import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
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
const auditorToken = randomBytes(32).toString('base64url');
const operatorToken = randomBytes(32).toString('base64url');
const authSecret = randomBytes(32).toString('hex');
function userAuthHeaders(sub, roles) {
  const claims = {
    sub,
    tenantId: 'demo-tenant',
    appId: 'demo-app',
    roles,
    iat: Math.floor(Date.now() / 1000),
  };
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const signingInput = `ains1.${payload}`;
  const signature = createHmac('sha256', authSecret).update(signingInput).digest('base64url');
  return { authorization: `Bearer ${signingInput}.${signature}` };
}
const identitiesFile = path.join(dir, 'identities.json');
fs.writeFileSync(identitiesFile, JSON.stringify({
  identities: [
    { id: 'admin-e2e', token: adminToken, roles: ['admin'], scope: { tenantId: 'demo-tenant', appId: 'demo-app' } },
    { id: 'auditor-e2e', token: auditorToken, roles: ['auditor'], scope: { tenantId: 'demo-tenant', appId: 'demo-app' } },
    { id: 'operator-e2e', token: operatorToken, roles: ['operator'], scope: { tenantId: 'demo-tenant', appId: 'demo-app' } },
  ],
}));
const child = spawn(process.execPath, ['--import', 'tsx', 'apps/server/src/main.ts'], {
  cwd,
  stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  env: {
    HOME: process.env.HOME, PATH: process.env.PATH, PORT: '0', HOST: '127.0.0.1',
    AINS_CONSOLE_ENABLED: 'true', AINS_CONSOLE_MODE: 'management', AINS_CONSOLE_PORT: String(port),
    AINS_CONSOLE_TOKEN: viewToken, AINS_CONSOLE_IDENTITIES_FILE: identitiesFile,
    AINS_AUTH_SECRET: authSecret,
    DEMO_TENANT_ID: 'demo-tenant', DEMO_APP_ID: 'demo-app',
    DEMO_DATA_DIR: dir, DEMO_DB: path.join(dir, 'demo.sqlite'), AINS_SERVE_STATIC: 'false',
  },
});
let leaked = false, log = '';
for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk.toString(); });
let browser;
const exit = once(child, 'exit');
const tokens = [viewToken, adminToken, auditorToken, operatorToken];
const uuidPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
try {
  let business = '';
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
  assert.ok(business, 'business address missing');
  const processIds = [];
  for (const businessKey of ['ORD-CANCEL-E2E', 'ORD-RETIRE-2', 'ORD-RETIRE-3']) {
    const created = await fetch(business + '/api/processes', {
      method: 'POST', headers: { 'content-type': 'application/json', ...userAuthHeaders('console-e2e', ['operator']) },
      body: JSON.stringify({ workflowId: 'scrape-analyze-persist', version: 2, businessKey,
        input: { orderId: businessKey, sourceUrl: 'https://example.invalid/' } }),
    });
    assert.equal(created.status, 201);
    const payload = await created.json();
    assert.ok(payload.data?.processId);
    processIds.push(payload.data.processId);
  }
  const processId = processIds[0];
  const executablePath = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE, chromium.executablePath(),
    process.env.HOME + '/Library/Caches/ms-playwright/chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    process.env.HOME + '/Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ].find(file => file && fs.existsSync(file));
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', req => {
    if (tokens.some(value => req.url().includes(value))) leaked = true;
  });
  page.setDefaultTimeout(12000);
  await page.goto(address);

  async function login(token) {
    await page.fill('#token', token);
    await page.keyboard.press('Enter');
    await page.locator('#title:text-is("总览")').waitFor();
    await page.getByText('运行指标').first().waitFor();
    await page.waitForTimeout(120);
  }
  async function logout() {
    await page.click('#logout');
    await page.locator('#login').waitFor();
  }
  async function mode() {
    return page.evaluate(() => ({
      pill: document.querySelector('#mode-pill')?.innerText ?? '',
      note: document.querySelector('#mode-note')?.innerText ?? '',
      nav: [...document.querySelectorAll('nav button')].map(button => button.innerText),
    }));
  }
  async function manualRefreshAndWait() {
    const refreshed = page.waitForResponse(response => response.url().includes('/api/v1/session') && response.ok());
    await page.evaluate(() => document.querySelector('#refresh').click());
    await refreshed;
    await page.waitForTimeout(100);
  }
  async function currentNavVisible() {
    return page.evaluate(() => {
      const nav = document.querySelector('nav');
      const current = nav?.querySelector('[aria-current="page"]');
      if (!nav || !current) return null;
      const navRect = nav.getBoundingClientRect();
      const currentRect = current.getBoundingClientRect();
      return {
        visible: currentRect.left >= navRect.left - 1 && currentRect.right <= navRect.right + 1,
        navLeft: Math.round(navRect.left), navRight: Math.round(navRect.right),
        currentLeft: Math.round(currentRect.left), currentRight: Math.round(currentRect.right),
      };
    });
  }

  // observer / viewer in management mode stays read-only
  await login(viewToken);
  let current = await mode();
  assert.equal(current.pill, '只读');
  assert.equal(current.note, '本机 · 只读查看');
  assert.equal(current.nav.includes('管理操作'), false);
  assert.equal(current.nav.includes('审计查看'), false);
  await logout();

  // admin: write mode indicator, keyboard navigation, focus preservation, main path
  await login(adminToken);
  current = await mode();
  assert.equal(current.pill, '管理模式');
  assert.equal(current.note, '本机 · 受控管理模式');
  assert.equal(current.pill.includes('只读'), false);
  assert.equal(current.nav.includes('管理操作'), true);
  await page.locator('nav').getByText('管理操作', { exact: true }).focus();
  const managementLoaded = Promise.all([
    page.waitForResponse(response => response.url().includes('/api/v1/commands') && response.ok()),
    page.waitForResponse(response => response.url().includes('/api/v1/audit') && response.ok()),
  ]);
  await page.keyboard.press('Enter');
  await page.locator('#title:text-is("管理操作")').waitFor();
  await page.getByLabel('管理动作').waitFor();
  await managementLoaded;
  await page.waitForTimeout(80);

  // Tab order from the page heading reaches the management form controls
  await page.locator('#title').focus();
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '管理动作');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '目标对象');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '操作原因');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), '预览影响');

  const textareaStyle = await page.evaluate(() => {
    const field = document.querySelector('[aria-label="操作原因"]');
    const style = getComputedStyle(field);
    return {
      fontFamily: style.fontFamily, fontSize: style.fontSize, padding: style.padding,
      borderRadius: style.borderRadius, resize: style.resize,
      borderWidth: style.borderTopWidth, borderStyle: style.borderTopStyle,
    };
  });
  assert.match(textareaStyle.fontFamily, /system-ui|PingFang/);
  assert.equal(textareaStyle.fontSize, '14px');
  assert.equal(textareaStyle.padding, '7px 10px');
  assert.equal(textareaStyle.borderRadius, '7px');
  assert.equal(textareaStyle.resize, 'vertical');
  assert.equal(textareaStyle.borderWidth, '1px');
  assert.equal(textareaStyle.borderStyle, 'solid');

  // INPUT focus + selection survive a full 10-second automatic refresh
  await page.getByLabel('管理动作').selectOption('capability.pause');
  await page.getByLabel('目标对象').fill('agent.analyze@1');
  await page.getByLabel('操作原因').fill('ui pause');
  await page.getByLabel('目标对象').focus();
  await page.getByLabel('目标对象').evaluate(field => field.setSelectionRange(2, 6));
  const inputAutoRefresh = page.waitForResponse(
    response => response.url().includes('/api/v1/session') && response.ok(),
    { timeout: 15000 },
  );
  await inputAutoRefresh;
  await page.waitForTimeout(150);
  let focused = await page.evaluate(() => {
    const active = document.activeElement;
    return { tag: active?.tagName, label: active?.getAttribute('aria-label'), value: active?.value,
      start: active?.selectionStart, end: active?.selectionEnd };
  });
  assert.deepEqual(focused, {
    tag: 'INPUT', label: '目标对象', value: 'agent.analyze@1', start: 2, end: 6,
  });

  // SELECT focus + value survive a refresh
  await page.getByLabel('管理动作').focus();
  await manualRefreshAndWait();
  focused = await page.evaluate(() => {
    const active = document.activeElement;
    return { tag: active?.tagName, label: active?.getAttribute('aria-label'), value: active?.value };
  });
  assert.deepEqual(focused, { tag: 'SELECT', label: '管理动作', value: 'capability.pause' });

  // TEXTAREA focus + draft + selection survive a full 10-second automatic refresh
  await page.getByLabel('操作原因').fill('自动刷新保留原因');
  await page.getByLabel('操作原因').focus();
  await page.getByLabel('操作原因').evaluate(field => field.setSelectionRange(2, 6));
  const autoRefresh = page.waitForResponse(
    response => response.url().includes('/api/v1/session') && response.ok(),
    { timeout: 15000 },
  );
  await autoRefresh;
  await page.waitForTimeout(150);
  focused = await page.evaluate(() => {
    const active = document.activeElement;
    return { tag: active?.tagName, label: active?.getAttribute('aria-label'), value: active?.value,
      start: active?.selectionStart, end: active?.selectionEnd };
  });
  assert.deepEqual(focused, {
    tag: 'TEXTAREA', label: '操作原因', value: '自动刷新保留原因', start: 2, end: 6,
  });

  // main path: preview and submit, localized result/command/audit with technical details collapsed
  await page.getByLabel('操作原因').fill('ui pause');
  await page.getByRole('button', { name: '预览影响' }).click();
  await page.getByText('操作影响预览').waitFor();
  assert.match(await page.innerText('#view'), /可以提交/);
  await page.waitForFunction(() => document.activeElement?.dataset?.focus === 'confirm');
  await page.getByRole('button', { name: '确认提交' }).click();
  await page.getByText('命令结果').waitFor();
  await page.getByText('最近命令').waitFor();
  await page.getByText('审计记录').waitFor();
  await page.waitForFunction(() => document.activeElement?.dataset?.focus === 'result');
  let text = await page.innerText('#view');
  assert.match(text, /暂停能力版本/);
  assert.match(text, /成功/);
  assert.match(text, /ui pause/);
  assert.match(text, /策略已变更/);
  assert.match(text, /最近命令/);
  assert.match(text, /审计记录/);
  assert.doesNotMatch(text, /SUCCEEDED/);
  assert.doesNotMatch(text, /capability\.pause/);
  assert.doesNotMatch(text, /policy\.changed/);
  assert.doesNotMatch(text, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  const firstTech = page.locator('#view details.tech-details').first();
  await firstTech.locator('summary').focus();
  await page.keyboard.press('Enter');
  assert.notEqual(await firstTech.getAttribute('open'), null);
  assert.match(await firstTech.innerText(), /capability\.pause/);
  assert.match(await firstTech.innerText(), /SUCCEEDED/);
  await page.keyboard.press('Escape');
  assert.equal(await firstTech.getAttribute('open'), null);
  assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'SUMMARY');

  // pending reconciliation + ledger failure codes are localized; raw codes stay in technical details
  await page.getByLabel('管理动作').selectOption('capability.resume');
  await page.getByLabel('目标对象').fill('agent.analyze@1');
  await page.getByLabel('操作原因').fill('ui pending ledger');
  await page.getByRole('button', { name: '预览影响' }).click();
  await page.getByText('操作影响预览').waitFor();
  assert.match(await page.innerText('#view'), /可以提交/);
  let pendingIntercepted = false;
  const pendingCommand = async route => {
    if (!pendingIntercepted && route.request().method() === 'POST') {
      pendingIntercepted = true;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          commandId: 'cmd-pending-ledger',
          status: 'PENDING_RECONCILIATION',
          duplicate: false,
          action: 'capability.resume',
          targetType: 'capability',
          targetId: 'agent.analyze@1',
          revision: null,
          result: { recovery: { commandId: 'cmd-pending-ledger' } },
          errorCode: 'LEDGER_WRITE_FAILED',
          auditEventId: null,
        }),
      });
      return;
    }
    await route.continue();
  };
  await page.route(/\/api\/v1\/commands$/, pendingCommand);
  await page.getByRole('button', { name: '确认提交' }).click();
  await page.getByText('命令结果').waitFor();
  await page.waitForFunction(() => document.activeElement?.dataset?.focus === 'result');
  text = await page.innerText('#view');
  assert.match(text, /待核对/);
  assert.match(text, /命令记录写入失败/);
  assert.doesNotMatch(text, /PENDING_RECONCILIATION|LEDGER_WRITE_FAILED/);
  const pendingPanel = page.locator('#view section.panel', { hasText: '命令结果' }).first();
  const pendingTech = pendingPanel.locator('details.tech-details').first();
  await pendingTech.locator('summary').click();
  assert.match(await pendingTech.innerText(), /PENDING_RECONCILIATION/);
  assert.match(await pendingTech.innerText(), /LEDGER_WRITE_FAILED/);
  await page.unroute(/\/api\/v1\/commands$/, pendingCommand);

  // blocked preview: concrete Chinese blocker, raw code only in technical details
  await page.getByLabel('管理动作').selectOption('capability.retire');
  await page.getByLabel('目标对象').fill('agent.analyze@1');
  await page.getByLabel('操作原因').fill('ui blocked retire');
  await page.getByRole('button', { name: '预览影响' }).click();
  await page.getByText('操作影响预览').waitFor();
  await page.getByText('存在阻塞项，无法提交。请先处理以下阻塞项，然后重新预览。').waitFor();
  const blockedConfirm = page.getByRole('button', { name: '确认提交' });
  assert.equal(await blockedConfirm.isDisabled(), true, 'blocked preview confirm must be disabled');
  await page.waitForFunction(() => document.activeElement?.dataset?.focus === 'preview-error');
  const blockedText = await page.innerText('#view');
  assert.match(blockedText, /无法提交/);
  assert.match(blockedText, /抓取 → Agent 分析 → 业务落库（能力绑定版）/);
  assert.match(blockedText, /分析内容并评分/);
  assert.match(blockedText, /ORD-CANCEL-E2E|ORD-RETIRE-2|ORD-RETIRE-3/);
  assert.doesNotMatch(blockedText, /scrape-analyze-persist@/);
  assert.doesNotMatch(blockedText, /WORKFLOW_REFERENCE/);
  assert.doesNotMatch(blockedText, /still binds/);
  assert.doesNotMatch(blockedText, /Workflow /);
  const blockerLines = await page.locator('#view .blocker-box li').allInnerTexts();
  assert.ok(blockerLines.length >= 2, JSON.stringify(blockerLines));
  assert.equal(new Set(blockerLines).size, blockerLines.length, 'blocker lines must be unique: ' + JSON.stringify(blockerLines));
  assert.ok(blockerLines.some(line => /业务单号/.test(line)), JSON.stringify(blockerLines));
  for (const line of blockerLines) {
    assert.doesNotMatch(line, /\banalyze\b/, 'blocker line exposes raw step key: ' + line);
    assert.doesNotMatch(line, /WORKFLOW_REFERENCE|still binds|scrape-analyze-persist@/, line);
  }
  const previewPanel = page.locator('#view section.panel', { hasText: '操作影响预览' }).first();
  assert.ok(await previewPanel.locator('[role="alert"]').count() >= 1);
  const previewTech = previewPanel.locator('details.tech-details').first();
  await previewTech.locator('summary').click();
  assert.match(await previewTech.innerText(), /WORKFLOW_REFERENCE/);
  assert.match(await previewTech.innerText(), /still binds/);
  assert.match(await previewTech.innerText(), /analyze/);

  // 375px narrow management page: no overflow, usable hit areas
  await page.setViewportSize({ width: 375, height: 812 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'management page overflows on mobile');
  const small = await page.evaluate(() => [...document.querySelectorAll('#workspace button, #workspace summary, #workspace select, #workspace input, #workspace textarea')]
    .filter(el => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    })
    .map(el => {
      const rect = el.getBoundingClientRect();
      return { tag: el.tagName, name: (el.getAttribute('aria-label') || el.innerText || '').trim().slice(0, 24),
        w: Math.round(rect.width), h: Math.round(rect.height) };
    })
    .filter(item => item.w < 24 || item.h < 24));
  assert.deepEqual(small, [], 'small interactive targets at 375px: ' + JSON.stringify(small));
  await page.waitForTimeout(100);
  const managementNav = await currentNavVisible();
  assert.ok(managementNav?.visible, 'management current nav not visible at 375: ' + JSON.stringify(managementNav));
  // Auto refresh must keep the window scroll position while keeping the active nav item visible.
  await page.evaluate(() => window.scrollTo(0, 800));
  const scrollBeforeRefresh = await page.evaluate(() => window.scrollY);
  assert.ok(scrollBeforeRefresh > 100, 'page should be scrollable at 375: ' + scrollBeforeRefresh);
  const autoNavRefresh = page.waitForResponse(
    response => response.url().includes('/api/v1/session') && response.ok(),
    { timeout: 15000 },
  );
  await autoNavRefresh;
  await page.waitForTimeout(150);
  const scrollAfterRefresh = await page.evaluate(() => window.scrollY);
  assert.equal(scrollAfterRefresh, scrollBeforeRefresh,
    `auto refresh moved window scroll from ${scrollBeforeRefresh} to ${scrollAfterRefresh}`);
  const navAfterRefresh = await currentNavVisible();
  assert.ok(navAfterRefresh?.visible, 'nav current not visible after auto refresh: ' + JSON.stringify(navAfterRefresh));
  await page.setViewportSize({ width: 1440, height: 900 });

  // PROCESS_ALREADY_FINALIZED blocker copy is localized and raw code stays in details
  let previewIntercepted = false;
  const finalizedPreview = async route => {
    if (!previewIntercepted && route.request().method() === 'POST') {
      previewIntercepted = true;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          previewId: 'preview-finalized', action: 'process.cancel', targetType: 'process', targetId: 'process-e2e',
          revision: 1, expiresAt: new Date(Date.now() + 60000).toISOString(), allowed: false,
          summary: { description: '取消运行中流程：process-e2e' },
          blockers: [{ code: 'PROCESS_ALREADY_FINALIZED', message: 'Process is COMPLETED and cannot be cancelled' }],
        }),
      });
      return;
    }
    await route.continue();
  };
  await page.route(/\/api\/v1\/commands\/preview$/, finalizedPreview);
  await page.getByLabel('管理动作').selectOption('process.cancel');
  await page.getByLabel('目标对象').fill('process-e2e');
  await page.getByRole('button', { name: '预览影响' }).click();
  await page.getByText('操作影响预览').waitFor();
  await page.waitForFunction(() => document.activeElement?.dataset?.focus === 'preview-error');
  text = await page.innerText('#view');
  assert.match(text, /流程已结束或已取消/);
  assert.doesNotMatch(text, /PROCESS_ALREADY_FINALIZED/);
  assert.doesNotMatch(text, /Process is COMPLETED/);
  await page.unroute(/\/api\/v1\/commands\/preview$/, finalizedPreview);

  // submit failure invalidates stale preview and guides to re-preview; recovery succeeds
  await page.getByLabel('管理动作').selectOption('capability.resume');
  await page.getByLabel('目标对象').fill('agent.analyze@1');
  await page.getByLabel('操作原因').fill('ui recover');
  await page.getByRole('button', { name: '预览影响' }).click();
  await page.getByText('操作影响预览').waitFor();
  assert.match(await page.innerText('#view'), /可以提交/);
  let intercepted = false;
  const rejectCommands = async route => {
    if (!intercepted && route.request().method() === 'POST') {
      intercepted = true;
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'POLICY_BLOCKED' }),
      });
      return;
    }
    await route.continue();
  };
  await page.route(/\/api\/v1\/commands$/, rejectCommands);
  await page.getByRole('button', { name: '确认提交' }).click();
  await page.locator('#view [role="alert"]').filter({ hasText: '重新预览' }).waitFor();
  await page.waitForFunction(() => document.activeElement?.dataset?.focus === 'error');
  text = await page.innerText('#view');
  assert.match(text, /策略阻止/);
  assert.match(text, /重新预览/);
  assert.doesNotMatch(text, /POLICY_BLOCKED/);
  assert.equal(await page.getByText('操作影响预览').count(), 0);
  assert.equal(await page.getByRole('button', { name: '确认提交' }).count(), 0);
  await page.unroute(/\/api\/v1\/commands$/, rejectCommands);
  await page.getByRole('button', { name: '预览影响' }).click();
  await page.getByText('操作影响预览').waitFor();
  await page.getByRole('button', { name: '确认提交' }).click();
  await page.getByText('命令结果').waitFor();
  assert.match(await page.innerText('#view'), /恢复能力版本/);
  assert.match(await page.innerText('#view'), /成功/);

  // process.cancel: readable business labels in result/commands/audit, raw UUID only in tech details
  await page.getByLabel('管理动作').selectOption('process.cancel');
  await page.getByLabel('目标对象').fill(processId);
  await page.getByLabel('操作原因').fill('ui cancel');
  await page.getByRole('button', { name: '预览影响' }).click();
  await page.getByText('操作影响预览').waitFor();
  const cancelPreviewText = await page.locator('#view section.panel', { hasText: '操作影响预览' }).first().innerText();
  assert.match(cancelPreviewText, /ORD-CANCEL-E2E/);
  assert.doesNotMatch(cancelPreviewText, uuidPattern);
  await page.waitForFunction(() => document.activeElement?.dataset?.focus === 'confirm');
  await page.getByRole('button', { name: '确认提交' }).click();
  await page.getByText('取消运行中流程：成功').waitFor();
  await page.waitForFunction(() => document.activeElement?.dataset?.focus === 'result');
  const resultPanel = page.locator('#view section.panel', { hasText: '命令结果' }).first();
  const commandsPanel = page.locator('#view section.panel', { hasText: '最近命令' }).first();
  const auditPanel = page.locator('#view section.panel', { hasText: '审计记录' }).first();
  for (const panelText of [await resultPanel.innerText(), await commandsPanel.innerText(), await auditPanel.innerText()]) {
    assert.doesNotMatch(panelText, uuidPattern);
    assert.match(panelText, /ORD-CANCEL-E2E/);
    assert.match(panelText, /取消运行中流程|流程已取消|流程实例/);
  }
  assert.doesNotMatch(await page.innerText('#view'), uuidPattern);
  const resultTech = resultPanel.locator('details.tech-details').first();
  await resultTech.locator('summary').focus();
  await page.keyboard.press('Enter');
  assert.notEqual(await resultTech.getAttribute('open'), null);
  const resultTechKey = await resultTech.getAttribute('data-tech-key');
  assert.ok(resultTechKey && resultTechKey.startsWith('result:'), 'result tech key: ' + resultTechKey);
  assert.ok((await resultTech.innerText()).includes(processId));
  const techRefresh = page.waitForResponse(
    response => response.url().includes('/api/v1/session') && response.ok(),
    { timeout: 15000 },
  );
  await techRefresh;
  await page.waitForTimeout(150);
  const techState = await page.evaluate(() => {
    const active = document.activeElement;
    const details = [...document.querySelectorAll('#view details.tech-details')];
    const open = details.filter(node => node.open);
    return {
      openKeys: open.map(node => node.dataset.techKey),
      activeTag: active?.tagName,
      activeKey: active?.closest?.('details.tech-details')?.dataset.techKey || null,
      rawText: open.map(node => node.innerText).join('\n'),
    };
  });
  assert.ok(techState.openKeys.includes(resultTechKey), JSON.stringify(techState));
  assert.equal(techState.activeTag, 'SUMMARY', JSON.stringify(techState));
  assert.equal(techState.activeKey, resultTechKey, JSON.stringify(techState));
  assert.notEqual(techState.activeTag, 'BODY');
  assert.ok(techState.rawText.includes(processId));
  await logout();

  // operator: write mode, only permitted actions, no audit panel
  await login(operatorToken);
  current = await mode();
  assert.equal(current.pill, '管理模式');
  assert.equal(current.note, '本机 · 受控管理模式');
  await page.locator('nav').getByText('管理操作', { exact: true }).click();
  await page.locator('#title:text-is("管理操作")').waitFor();
  await page.getByLabel('管理动作').waitFor();
  assert.equal(await page.locator('#view select option[value="capability.pause"]').count(), 1);
  assert.equal(await page.locator('#view select option[value="capability.retire"]').count(), 0);
  assert.equal(await page.getByText('审计记录').count(), 0);
  await logout();

  // auditor: read-only audit page with command ledger + audit log, no write controls
  await login(auditorToken);
  current = await mode();
  assert.equal(current.pill, '只读审计');
  assert.equal(current.note, '本机 · 只读审计');
  assert.equal(current.nav.includes('管理操作'), false);
  assert.equal(current.nav.includes('审计查看'), true);
  await page.locator('nav').getByText('审计查看', { exact: true }).click();
  await page.locator('#title:text-is("审计查看")').waitFor();
  await page.locator('#view').getByText('取消运行中流程').first().waitFor();
  await page.locator('#view').getByText('流程已取消').first().waitFor();
  text = await page.innerText('#view');
  assert.match(text, /只读审计/);
  assert.match(text, /可以查看命令记录与审计日志/);
  assert.match(text, /不能预览或提交管理操作/);
  assert.match(text, /暂停能力版本/);
  assert.match(text, /成功/);
  assert.match(text, /策略已变更|能力生命周期已变更/);
  assert.match(text, /ORD-CANCEL-E2E/);
  assert.match(text, /取消运行中流程/);
  assert.match(text, /流程已取消/);
  assert.doesNotMatch(text, /SUCCEEDED/);
  assert.doesNotMatch(text, /capability\.pause/);
  assert.doesNotMatch(text, /policy\.changed/);
  assert.doesNotMatch(text, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  assert.equal(await page.locator('#view select, #view textarea, #view input').count(), 0);
  assert.equal(await page.getByRole('button', { name: '预览影响' }).count(), 0);
  assert.equal(await page.getByRole('button', { name: '确认提交' }).count(), 0);
  const auditTech = page.locator('#view details.tech-details').last();
  await auditTech.locator('summary').click();
  assert.match(await auditTech.innerText(), /policy\.changed/);
  assert.ok((await auditTech.innerText()).includes(processId));
  await auditTech.locator('summary').click();
  await page.setViewportSize({ width: 375, height: 812 });
  await page.waitForTimeout(100);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'auditor page overflows on mobile');
  const auditorNav = await currentNavVisible();
  assert.ok(auditorNav?.visible, 'auditor current nav not visible at 375: ' + JSON.stringify(auditorNav));
  await page.setViewportSize({ width: 1440, height: 900 });
  await logout();

  // viewer remains read-only after switching identities
  await login(viewToken);
  current = await mode();
  assert.equal(current.pill, '只读');
  assert.equal(current.nav.includes('管理操作'), false);
  assert.equal(current.nav.includes('审计查看'), false);
  assert.deepEqual(errors, []);
  assert.equal(leaked || tokens.some(value => log.includes(value)), false);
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
