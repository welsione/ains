import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac } from 'node:crypto';
import { chromium } from 'playwright-core';

const executablePath = [
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  chromium.executablePath(),
  `${process.env.HOME}/Library/Caches/ms-playwright/chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`,
  `${process.env.HOME}/Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell`,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].find((candidate) => candidate && fs.existsSync(candidate));

if (!executablePath) {
  throw new Error(
    'No Chromium executable found. Run "pnpm exec playwright-core install chromium" or set PLAYWRIGHT_CHROMIUM_EXECUTABLE.',
  );
}

const baseUrl = process.env.DEMO_URL ?? 'http://127.0.0.1:8787';
const authSecret = (process.env.AINS_AUTH_SECRET ?? '').trim();
const artifactDir = path.resolve(process.env.UI_ARTIFACT_DIR ?? 'artifacts');
fs.mkdirSync(artifactDir, { recursive: true });

function authHeaders(sub, roles, extra = {}) {
  if (!authSecret) throw new Error('AINS_AUTH_SECRET is required for UI API checks');
  const claims = {
    sub,
    ...extra,
    tenantId: 'demo-tenant',
    appId: 'demo-app',
    roles,
    iat: Math.floor(Date.now() / 1000),
  };
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const signingInput = `ains1.${payload}`;
  const signature = createHmac('sha256', authSecret).update(signingInput).digest('base64url');
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${signingInput}.${signature}`,
  };
}

function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
}

function executionDigest(contract) {
  const selected = {
    key: contract.key,
    version: contract.version,
    permissions: contract.permissions,
    effects: contract.effects,
    resources: contract.resources ?? null,
    inputSchema: contract.inputSchema,
    outputSchema: contract.outputSchema,
    errors: contract.errors,
  };
  return createHash('sha256').update(stableJson(selected)).digest('hex');
}


const browser = await chromium.launch({ executablePath, headless: true });
const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
const consoleMessages = [];
const pageErrors = [];
const requests = [];

page.on('console', (message) => {
  consoleMessages.push({ type: message.type(), text: message.text() });
});
page.on('pageerror', (error) => pageErrors.push(String(error)));
page.on('request', (request) => {
  if (request.url().includes('/api/')) requests.push(`${request.method()} ${request.url()}`);
});

let failure = null;
try {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: '订单分析', exact: true }).waitFor({ timeout: 15000 });
  const customSummary = page.getByTestId('custom-state-summary');
  await customSummary.waitFor({ timeout: 15000 });
  const customRenderer = await customSummary.getAttribute('data-renderer');
  const customVisibleOnTemplate = await customSummary.isVisible();
  await page.getByTestId('summary-total').waitFor({ timeout: 15000 });
  const initialTotal = Number((await page.getByTestId('summary-total').innerText()).trim());
  if (!Number.isFinite(initialTotal)) throw new Error('summary-total is not numeric');

  const orderInput = page.getByPlaceholder('例如 ORD-1001');
  const urlInput = page.getByPlaceholder('https://...');
  await orderInput.fill('UI-ORD-1');
  await urlInput.fill('https://example.com/orders/ui-1');
  await page.screenshot({ path: path.join(artifactDir, 'ui-template-initial.png'), fullPage: true });
  await page.getByRole('button', { name: '开始分析' }).click();
  await page.getByText('UI-ORD-1', { exact: false }).first().waitFor({ timeout: 15000 });
  await page.waitForFunction(
    (expected) =>
      document.querySelector('[data-testid="summary-total"]')?.textContent?.trim() ===
      String(expected),
    initialTotal + 1,
    { timeout: 10000 },
  );
  await page.getByText('已完成', { exact: true }).first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(artifactDir, 'ui-after-submit.png'), fullPage: true });
  const mainText = await page.locator('main').innerText();
  const customTotal = (await page.getByTestId('summary-total').innerText()).trim();

  // Customer profile page: sync API + event subscriber + order snapshot, no process created.
  await page.getByRole('button', { name: '客户资料', exact: true }).click();
  const profilePanel = page.getByTestId('profile-event-panel');
  await profilePanel.waitFor({ timeout: 15000 });
  const profilePanelVisibleOnTemplate = await profilePanel.isVisible();
  await page.getByTestId('profile-name-input').fill('UI用户-index-fail');
  await page.getByTestId('profile-address-input').fill('UI地址1');
  await page.getByRole('button', { name: '保存资料', exact: true }).click();
  await page.getByText('资料已保存，搜索目录暂未更新').waitFor({ timeout: 10000 });
  await page.screenshot({ path: path.join(artifactDir, 'ui-sync-business.png'), fullPage: true });
  await page.getByRole('button', { name: '重新同步', exact: true }).click();
  await page.getByText('资料已保存，搜索目录已同步').waitFor({ timeout: 10000 });
  const projectionAfterRetry = (await page.getByTestId('profile-projection').innerText()).trim();
  await page.getByTestId('order-snapshot-id').fill('ORD-UI-SYNC-1');
  await page.getByRole('button', { name: '保存地址快照', exact: true }).click();
  await page.getByTestId('order-snapshot-address').waitFor({ timeout: 10000 });
  const orderSnapshotBefore = (await page.getByTestId('order-snapshot-address').innerText()).trim();
  await page.getByTestId('profile-name-input').fill('UI用户');
  await page.getByTestId('profile-address-input').fill('UI地址2');
  await page.getByRole('button', { name: '保存资料', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('[data-testid="profile-version"]')?.textContent?.includes('第 2 次更新'),
    undefined,
    { timeout: 10000 },
  );
  const orderSnapshotAfter = (await page.getByTestId('order-snapshot-address').innerText()).trim();
  await page.screenshot({ path: path.join(artifactDir, 'ui-profile.png'), fullPage: true });

  // Task detail page: human outcome first, technical evidence behind details.
  await page.getByRole('button', { name: '任务详情', exact: true }).click();
  await page.getByTestId('timeline-page').waitFor({ timeout: 15000 });
  await page.getByText('分析已完成，结果已保存。').waitFor({ timeout: 15000 });
  const mainDetailText = await page.getByTestId('timeline-page').innerText();
  await page.screenshot({ path: path.join(artifactDir, 'ui-extension-timeline.png'), fullPage: true });
  await page.getByText('技术详情（版本、输入输出与处理记录）').click();
  await page.getByTestId('version-pins').waitFor({ timeout: 10000 });
  await page.getByTestId('process-receipt').waitFor({ timeout: 10000 });
  const technicalText = await page.getByTestId('timeline-page').innerText();
  await page.screenshot({ path: path.join(artifactDir, 'ui-extension-timeline-tech.png'), fullPage: true });

  // Developer tools: readable capability overview and field flow.
  await page.getByRole('button', { name: '开发工具', exact: true }).click();
  await page.getByTestId('catalog-page').waitFor({ timeout: 15000 });
  await page.getByTestId('catalog-field-usages').waitFor({ timeout: 15000 });
  await page.getByText('字段流向', { exact: true }).waitFor({ timeout: 15000 });
  const catalogTextBefore = await page.getByTestId('catalog-page').innerText();
  await page.screenshot({ path: path.join(artifactDir, 'ui-capability-catalog.png'), fullPage: true });
  await page.getByTestId('catalog-search').fill('orderId');
  await page.waitForFunction(
    () => {
      const node = document.querySelector('[data-testid="catalog-field-usages"]');
      return Boolean(node?.textContent?.includes('business.persist@1.input.orderId'));
    },
    undefined,
    { timeout: 10000 },
  );
  const filteredUsages = (await page.getByTestId('catalog-field-usages').innerText()).trim();

  // Service nodes management: capabilities and live worker status.
  await page.getByRole('button', { name: '服务节点', exact: true }).click();
  await page.getByTestId('service-nodes-page').waitFor({ timeout: 15000 });
  await page.getByText('内容抓取服务', { exact: true }).first().waitFor({ timeout: 15000 });
  const servicePageText = await page.getByTestId('service-nodes-page').innerText();
  await page.screenshot({ path: path.join(artifactDir, 'ui-service-nodes.png'), fullPage: true });

  // Workflow management: versions, involved services and instance status.
  await page.getByRole('button', { name: '流程管理', exact: true }).click();
  await page.getByTestId('workflow-manager-page').waitFor({ timeout: 15000 });
  await page.getByText('抓取 → Agent 分析 → 业务落库（能力绑定版）', { exact: false }).first().waitFor({ timeout: 15000 });
  const workflowPageText = await page.getByTestId('workflow-manager-page').innerText();
  await page.screenshot({ path: path.join(artifactDir, 'ui-workflow-manager.png'), fullPage: true });


  // ---- V1.2 management UI acceptance (A19/A20) ----
  const adminSetup = authHeaders('admin-setup', ['operator']);
  const adminOther = authHeaders('admin-other', ['operator']);
  const workerSetup = authHeaders('local-worker', ['worker'], { principalId: 'local-worker' });
  const jsonApi = async (pathname, method = 'GET', body, headers = adminSetup) => {
    const response = await fetch(baseUrl + pathname, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    let parsed = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = {};
    }
    return { status: response.status, body: parsed };
  };
  const changeViaApi = async (action, targetType, targetId, headers, requestId, reason) => {
    const preview = await jsonApi('/api/v2/changes/preview', 'POST', { action, targetType, targetId, reason }, headers);
    if (preview.status !== 200) throw new Error(`preview ${action} ${targetId} failed: ${JSON.stringify(preview.body)}`);
    const applied = await jsonApi('/api/v2/changes', 'POST', {
      previewId: preview.body.data.previewId,
      requestId,
      reason,
    }, headers);
    if (applied.status !== 200) throw new Error(`apply ${action} ${targetId} failed: ${JSON.stringify(applied.body)}`);
    return applied.body.data;
  };
  const capDirPath = path.resolve(process.cwd(), 'examples/order-analysis/modules/orders/contracts/capabilities');
  const bindingContracts = ['crawler.fetch.v1.json', 'agent.analyze.v1.json', 'business.persist.v1.json'].map((file) =>
    JSON.parse(fs.readFileSync(path.join(capDirPath, file), 'utf8')),
  );
  const setupBindings = bindingContracts.map((contract) => ({
    ref: `${contract.key}@${contract.version}`,
    digestFormat: 'execution-v2',
    contractDigest: executionDigest(contract),
  }));
  let realInstance = null;
  for (let attempt = 0; attempt < 50 && !realInstance; attempt += 1) {
    const listed = await jsonApi('/api/v2/instances', 'GET');
    if (listed.status === 200) {
      realInstance =
        listed.body.data.items.find((item) => item.instanceId !== 'ui-hold' && item.state === 'ONLINE') ??
        listed.body.data.items.find((item) => item.instanceId !== 'ui-hold') ??
        null;
    }
    if (!realInstance) await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (!realInstance) throw new Error('no demo worker instance found for UI acceptance setup');
  await changeViaApi('drain', 'instance', realInstance.instanceId, adminSetup, 'ui-setup-drain-real', 'UI 验收准备：暂时排空演示实例');
  const registeredHold = await jsonApi('/api/v2/worker-sessions', 'POST', {
    instanceId: 'ui-hold',
    bootId: 'ui-boot',
    releaseId: 'local-build',
    maxConcurrency: 1,
    bindings: setupBindings,
  }, workerSetup);
  if (registeredHold.status !== 200) {
    throw new Error(`temp UI session register failed: ${JSON.stringify(registeredHold.body)}`);
  }
  const holdSessionId = registeredHold.body.data.sessionId;
  let holdSeq = 0;
  const beatHold = async () => {
    holdSeq += 1;
    return jsonApi(`/api/v2/worker-sessions/${holdSessionId}/heartbeat`, 'PUT', {
      generation: 1,
      seq: holdSeq,
      freeSlots: 1,
      bindings: setupBindings.map((binding) => ({ ref: binding.ref, readiness: 'READY' })),
    }, workerSetup);
  };
  const initialHoldBeat = await beatHold();
  if (initialHoldBeat.status !== 200) {
    throw new Error(`temp UI session heartbeat failed: ${JSON.stringify(initialHoldBeat.body)}`);
  }
  const holdTimer = setInterval(() => {
    void beatHold().catch(() => {});
  }, 4000);
  holdTimer.unref?.();
  const startedBlocked = await jsonApi('/api/processes', 'POST', {
    workflowId: 'scrape-analyze-persist',
    version: 2,
    businessKey: 'ORDER-UI-BLOCKED',
    input: { orderId: 'ORDER-UI-BLOCKED', sourceUrl: 'https://example.com/orders/ui-blocked' },
  }, authHeaders('ui-setup', ['user']));
  if (startedBlocked.status !== 201) {
    throw new Error(`start blocked order failed: ${JSON.stringify(startedBlocked.body)}`);
  }
  const blockedProcessId = startedBlocked.body.data.processId;
  const fetchLease = await jsonApi(`/api/v2/worker-sessions/${holdSessionId}/poll`, 'POST', {
    requestId: 'ui-setup-fetch',
    freeSlots: 1,
    refs: ['crawler.fetch@1'],
  }, workerSetup);
  const fetchLeaseTask = fetchLease.body?.data?.task;
  if (!fetchLeaseTask) throw new Error(`temp UI session could not lease fetch: ${JSON.stringify(fetchLease.body)}`);
  const crawlerContract = bindingContracts.find((contract) => contract.key === 'crawler.fetch');
  const setupFetchReport = await jsonApi(`/api/v2/tasks/${fetchLeaseTask.id}/report`, 'POST', {
    sessionId: holdSessionId,
    leaseToken: fetchLeaseTask.leaseToken,
    attempt: fetchLeaseTask.attempt,
    status: 'SUCCEEDED',
    output: { contentRef: 'object://demo-content/ui/setup.html' },
    execution: crawlerContract.runtime,
  }, workerSetup);
  if (setupFetchReport.status !== 200) {
    throw new Error(`temp UI fetch report failed: ${JSON.stringify(setupFetchReport.body)}`);
  }

  const waitOpsText = (testId, needle, timeout = 15000) =>
    page.waitForFunction(
      ({ testId: id, needle: text }) => {
        const node = document.querySelector(`[data-testid="${id}"]`);
        return Boolean(node && (node.textContent ?? '').includes(text));
      },
      { testId, needle },
      { timeout },
    );

  // A20: start from the developer catalog, follow the capability into operations.
  await page.getByRole('button', { name: '开发工具', exact: true }).click();
  await page.getByTestId('catalog-page').waitFor({ timeout: 15000 });
  await page.getByTestId('catalog-open-operations').click();
  await page.getByTestId('operations-page').waitFor({ timeout: 15000 });
  await waitOpsText('ops-observed-at', '数据观测时间');
  await waitOpsText('ops-observed-at', '在线');
  await page.getByTestId('ops-capability-agent.analyze@1').waitFor({ timeout: 15000 });
  await waitOpsText('ops-consumers', '抓取');

  // A19: read-only role cannot operate; refresh failure keeps last observation time.
  const readonlyBlockedWide =
    (await page.getByTestId('ops-token-input').isVisible()) &&
    (await page.getByTestId('ops-pause-capability').isDisabled()) &&
    (await page.getByTestId('ops-readonly').isVisible());
  const observedBeforeFailure = (await page.getByTestId('ops-observed-at').innerText()).trim();
  await page.route('**/api/v2/services*', (route) => route.abort());
  await page.getByTestId('ops-refresh').click();
  await page.getByTestId('ops-error').waitFor({ timeout: 15000 });
  const observedDuringFailure = (await page.getByTestId('ops-observed-at').innerText()).trim();
  const failureText = await page.getByTestId('ops-error').innerText();
  const refreshFailureHandled =
    observedDuringFailure === observedBeforeFailure &&
    failureText.includes('刷新失败') &&
    failureText.includes('仍显示');
  await page.unroute('**/api/v2/services*');
  await page.getByTestId('ops-refresh').click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="ops-error"]'), undefined, { timeout: 15000 });

  const adminDemoToken = authHeaders('admin-demo', ['operator']).authorization.slice('Bearer '.length);
  await page.getByTestId('ops-token-input').fill(adminDemoToken);
  await page.getByTestId('ops-token-apply').click();
  await page.getByTestId('ops-auth-status').waitFor({ timeout: 15000 });
  await page.getByTestId('ops-pause-capability').click();
  await page.getByTestId('ops-preview').waitFor({ timeout: 15000 });
  const previewBeforeConflict = await page.getByTestId('ops-preview').innerText();
  await changeViaApi('pause', 'capability', 'crawler.fetch@1', adminOther, 'ui-other-pause', '并发管理员变更');
  await page.getByTestId('ops-confirm').click();
  await page.getByTestId('ops-change-error').waitFor({ timeout: 15000 });
  const conflictText = await page.getByTestId('ops-change-error').innerText();
  const previewStaleHandled =
    conflictText.includes('PREVIEW_STALE') && !(await page.getByTestId('ops-preview').isVisible().catch(() => false));

  await page.getByTestId('ops-pause-capability').click();
  await page.getByTestId('ops-preview').waitFor({ timeout: 15000 });
  const pausePreviewText = await page.getByTestId('ops-preview').innerText();
  await page.getByTestId('ops-reason').fill('浏览器验收：暂停分析');
  await page.getByTestId('ops-confirm').click();
  await waitOpsText('ops-result', '暂停能力版本已生效');
  await waitOpsText('ops-eligibility', '暂时不能接单');
  await waitOpsText('ops-blocked-orders', 'ORDER-UI-BLOCKED');
  await waitOpsText('ops-audit', '浏览器验收：暂停分析');
  const blockedOrderVisible = (await page.getByTestId('ops-blocked-orders').innerText()).includes('ORDER-UI-BLOCKED');
  const pauseAuditVisible = (await page.getByTestId('ops-audit').innerText()).includes('管理策略变更') &&
    (await page.getByTestId('ops-audit').innerText()).includes('admin-demo');
  const wideNoOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth + 1 && document.body.scrollWidth <= window.innerWidth + 1,
  );
  await page.screenshot({ path: path.join(artifactDir, 'v12-wide.png'), fullPage: true });

  // Resume with a duplicate click: exactly one audit record and one effective change.
  await page.getByTestId('ops-resume-capability').click();
  await page.getByTestId('ops-preview').waitFor({ timeout: 15000 });
  await page.getByTestId('ops-reason').fill('浏览器验收：恢复分析');
  await page.evaluate(() => {
    const button = document.querySelector('[data-testid="ops-confirm"]');
    if (button instanceof HTMLElement) {
      button.click();
      button.click();
    }
  });
  await waitOpsText('ops-result', '恢复能力版本已生效');
  await waitOpsText('ops-eligibility', '可以接单');
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll('[data-testid="ops-audit-item"]')).some((node) =>
        (node.textContent ?? '').includes('浏览器验收：恢复分析'),
      ),
    undefined,
    { timeout: 15000 },
  );
  const resumeAuditCount = (await page.getByTestId('ops-audit-item').allInnerTexts()).filter((text) =>
    text.includes('浏览器验收：恢复分析'),
  ).length;

  // Drain/undrain preview and confirmation on the multi-service temp instance.
  await page.getByTestId('ops-drain-ui-hold').click();
  await page.getByTestId('ops-preview').waitFor({ timeout: 15000 });
  const drainPreviewText = await page.getByTestId('ops-preview').innerText();
  const drainPreviewListsServices = ['crawler-service', 'agent-service', 'business-service'].every((id) =>
    drainPreviewText.includes(id),
  );
  await page.getByTestId('ops-reason').fill('浏览器验收：排空');
  await page.getByTestId('ops-confirm').click();
  await waitOpsText('ops-result', '排空实例已生效');
  await page.getByTestId('ops-undrain-ui-hold').click();
  await page.getByTestId('ops-preview').waitFor({ timeout: 15000 });
  await page.getByTestId('ops-confirm').click();
  await waitOpsText('ops-result', '取消排空已生效');

  // Real recovery: the previously blocked order completes after resume.
  const analyzeContract = bindingContracts.find((contract) => contract.key === 'agent.analyze');
  const persistContract = bindingContracts.find((contract) => contract.key === 'business.persist');
  await beatHold();
  const analyzeLease = await jsonApi(`/api/v2/worker-sessions/${holdSessionId}/poll`, 'POST', {
    requestId: 'ui-recover-analyze',
    freeSlots: 1,
    refs: ['agent.analyze@1'],
  }, workerSetup);
  const analyzeLeaseTask = analyzeLease.body?.data?.task;
  if (!analyzeLeaseTask) throw new Error(`recovery analyze lease failed: ${JSON.stringify(analyzeLease.body)}`);
  const recoverAnalyzeReport = await jsonApi(`/api/v2/tasks/${analyzeLeaseTask.id}/report`, 'POST', {
    sessionId: holdSessionId,
    leaseToken: analyzeLeaseTask.leaseToken,
    attempt: analyzeLeaseTask.attempt,
    status: 'SUCCEEDED',
    output: { analysisRef: 'object://demo-analysis/ui/recovery.json', summary: '恢复后完成', score: 88 },
    execution: analyzeContract.runtime,
    usage: { modelTokens: 80 },
  }, workerSetup);
  if (recoverAnalyzeReport.status !== 200) {
    throw new Error(`recovery analyze report failed: ${JSON.stringify(recoverAnalyzeReport.body)}`);
  }
  const saveLease = await jsonApi(`/api/v2/worker-sessions/${holdSessionId}/poll`, 'POST', {
    requestId: 'ui-recover-save',
    freeSlots: 1,
    refs: ['business.persist@1'],
  }, workerSetup);
  const saveLeaseTask = saveLease.body?.data?.task;
  if (!saveLeaseTask) throw new Error(`recovery save lease failed: ${JSON.stringify(saveLease.body)}`);
  const recoverSaveReport = await jsonApi(`/api/v2/tasks/${saveLeaseTask.id}/report`, 'POST', {
    sessionId: holdSessionId,
    leaseToken: saveLeaseTask.leaseToken,
    attempt: saveLeaseTask.attempt,
    status: 'SUCCEEDED',
    output: { recordId: 'rec-ui-recovery', persistedAt: new Date().toISOString() },
    execution: persistContract.runtime,
  }, workerSetup);
  if (recoverSaveReport.status !== 200) {
    throw new Error(`recovery save report failed: ${JSON.stringify(recoverSaveReport.body)}`);
  }
  const recoveredDetail = await jsonApi(`/api/processes/${blockedProcessId}`, 'GET', undefined, authHeaders('admin-setup', ['operator']));
  const recovered = recoveredDetail.body?.data?.process?.state === 'COMPLETED';

  // Narrow layout: key actions still usable and no horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${baseUrl}/#page:governance:operations`, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('operations-page').waitFor({ timeout: 15000 });
  await waitOpsText('ops-observed-at', '数据观测时间');
  if (await page.getByTestId('ops-token-input').isVisible().catch(() => false)) {
    await page.getByTestId('ops-token-input').fill(adminDemoToken);
    await page.getByTestId('ops-token-apply').click();
    await page.getByTestId('ops-auth-status').waitFor({ timeout: 15000 });
  }
  await waitOpsText('ops-capability-detail', '分析内容并评分');
  const narrowNoOverflowInitial = await page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth + 1 && document.body.scrollWidth <= window.innerWidth + 1,
  );
  await page.getByTestId('ops-pause-capability').click();
  await page.getByTestId('ops-preview').waitFor({ timeout: 15000 });
  const narrowNoOverflowPreview = await page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth + 1 && document.body.scrollWidth <= window.innerWidth + 1,
  );
  await page.getByTestId('ops-reason').fill('窄屏验收：暂停');
  await page.getByTestId('ops-confirm').click();
  await waitOpsText('ops-result', '暂停能力版本已生效');
  await waitOpsText('ops-eligibility', '暂时不能接单');
  await page.getByTestId('ops-resume-capability').click();
  await page.getByTestId('ops-preview').waitFor({ timeout: 15000 });
  await page.getByTestId('ops-reason').fill('窄屏验收：恢复');
  await page.getByTestId('ops-confirm').click();
  await waitOpsText('ops-result', '恢复能力版本已生效');
  await waitOpsText('ops-eligibility', '可以接单');
  const narrowNoOverflowFinal = await page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth + 1 && document.body.scrollWidth <= window.innerWidth + 1,
  );
  await page.screenshot({ path: path.join(artifactDir, 'v12-narrow.png'), fullPage: true });

  clearInterval(holdTimer);
  await changeViaApi('undrain', 'instance', realInstance.instanceId, adminSetup, 'ui-cleanup-undrain-real', 'UI 验收结束恢复演示实例').catch(() => {});
  await changeViaApi('resume', 'capability', 'crawler.fetch@1', adminSetup, 'ui-cleanup-resume-crawler', 'UI 验收结束恢复抓取能力').catch(() => {});
  const v12Checks = {
    readonlyBlocked: readonlyBlockedWide,
    refreshFailureKeepsObservation: refreshFailureHandled,
    previewStaleHandled,
    previewBeforeConflict: previewBeforeConflict.includes('影响范围'),
    pausePreviewShowsAfter: pausePreviewText.includes('停止新领取'),
    blockedOrderVisible,
    pauseAuditVisible,
    resumedWithSingleAudit: resumeAuditCount === 1,
    drainPreviewListsServices,
    recovered,
    wideNoOverflow,
    narrowNoOverflow: narrowNoOverflowInitial && narrowNoOverflowPreview && narrowNoOverflowFinal,
  };

  const checks = {
    mainHumanTitle: mainText.includes('订单分析') && mainText.includes('新建分析') && mainText.includes('最近分析'),
    noMachineStatusOnMain: !/\b(RUNNING|COMPLETED|FAILED|CANCELLED)\b/.test(mainText),
    noMachineIdsOnMain: !mainText.includes('processId') && !mainText.includes('workflowVersion'),
    customComponentVisible: customVisibleOnTemplate,
    customRenderer,
    customTotalBefore: initialTotal,
    customTotal,
    profilePanelVisible: profilePanelVisibleOnTemplate,
    profileFailureVisible: profilePanelVisibleOnTemplate,
    profileProjectionAfterRetry: projectionAfterRetry,
    orderSnapshotUnchanged:
      orderSnapshotBefore === orderSnapshotAfter && orderSnapshotAfter.includes('UI地址1'),
    detailHumanOutcome:
      mainDetailText.includes('分析已完成，结果已保存。') &&
      mainDetailText.includes('抓取内容') &&
      mainDetailText.includes('分析内容') &&
      mainDetailText.includes('保存结果'),
    detailMainHidesMachineValues:
      !mainDetailText.includes('operationId') && !mainDetailText.includes('deterministic-demo-v1'),
    detailTechnicalSnapshot:
      technicalText.includes('crawler.fetch@1') &&
      technicalText.includes('agent.analyze@1') &&
      technicalText.includes('business.persist@1') &&
      technicalText.includes('deterministic-demo-v1') &&
      technicalText.includes('recordId'),
    catalogReadable:
      catalogTextBefore.includes('开发工具') &&
      catalogTextBefore.includes('字段流向') &&
      catalogTextBefore.includes('抓取网页内容'),
    catalogFieldUsageVisible:
      catalogTextBefore.includes('crawler.fetch@1.output.contentRef') &&
      catalogTextBefore.includes('agent.analyze@1.input.contentRef') &&
      catalogTextBefore.includes('$input.orderId'),
    catalogFilteredToOrderId:
      filteredUsages.includes('business.persist@1.input.orderId') &&
      !filteredUsages.includes('crawler.fetch@1.output.contentRef'),
    serviceNodesShowCapabilities:
      servicePageText.includes('内容抓取服务') &&
      servicePageText.includes('智能分析服务') &&
      servicePageText.includes('业务归档服务') &&
      servicePageText.includes('抓取网页内容') &&
      servicePageText.includes('分析内容并评分') &&
      servicePageText.includes('保存业务分析记录'),
    serviceNodesShowStatus:
      servicePageText.includes('运行中') && servicePageText.includes('可调度'),
    workflowManagerShowsServicesAndStatus:
      workflowPageText.includes('内容抓取服务') &&
      workflowPageText.includes('智能分析服务') &&
      workflowPageText.includes('业务归档服务') &&
      workflowPageText.includes('当前启用') &&
      workflowPageText.includes('历史兼容') &&
      workflowPageText.includes('实例状态') &&
      workflowPageText.includes('已完成 1'),
    pageErrors,
    consoleErrors: consoleMessages.filter(
      (message) => message.type === 'error' && !message.text.startsWith('Failed to load resource:'),
    ),
    expectedNetworkErrors: consoleMessages.filter(
      (message) => message.type === 'error' && message.text.startsWith('Failed to load resource:'),
    ),
    v12: v12Checks,
  };
  console.log(JSON.stringify(checks, null, 2));

  const failed =
    !checks.mainHumanTitle ||
    !checks.noMachineStatusOnMain ||
    !checks.noMachineIdsOnMain ||
    !checks.customComponentVisible ||
    checks.customRenderer !== 'process-state-summary' ||
    checks.customTotal !== String(initialTotal + 1) ||
    !checks.profilePanelVisible ||
    !checks.profileProjectionAfterRetry.includes('UI用户-index-fail') ||
    !checks.orderSnapshotUnchanged ||
    !checks.detailHumanOutcome ||
    !checks.detailMainHidesMachineValues ||
    !checks.detailTechnicalSnapshot ||
    !checks.catalogReadable ||
    !checks.catalogFieldUsageVisible ||
    !checks.catalogFilteredToOrderId ||
    !checks.serviceNodesShowCapabilities ||
    !checks.serviceNodesShowStatus ||
    !checks.workflowManagerShowsServicesAndStatus ||
    pageErrors.length > 0 ||
    consoleMessages.some(
      (message) => message.type === 'error' && !message.text.startsWith('Failed to load resource:'),
    ) ||
    !Object.values(checks.v12).every((value) => value === true);
  if (failed) process.exitCode = 1;
  if (!failed) console.log('V12_UI_PASS A19 A20');
} catch (error) {
  failure = error instanceof Error ? error.stack ?? error.message : String(error);
  await page.screenshot({ path: path.join(artifactDir, 'ui-failure.png'), fullPage: true }).catch(() => {});
  console.log(
    JSON.stringify(
      {
        failure,
        requests,
        pageErrors,
        consoleErrors: consoleMessages.filter((message) => message.type === 'error'),
        allConsole: consoleMessages.slice(0, 40),
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
}
if (failure) {
  console.error('UI CHECK FAILED:', failure);
  process.exitCode = 1;
}
