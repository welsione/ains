import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { isSafeLocalWriteTarget, runRecordChecks } from './record-check.mjs';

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
const localTestUrl = process.env.AINS_UI_LOCAL_URL;
const localWritesAllowed = isSafeLocalWriteTarget(baseUrl, localTestUrl, process.env.E2E_PORT);
const artifactDir = path.resolve(process.env.UI_ARTIFACT_DIR ?? 'artifacts');
fs.mkdirSync(artifactDir, { recursive: true });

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
    consoleErrors: consoleMessages.filter((message) => message.type === 'error'),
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
    consoleMessages.some((message) => message.type === 'error');
  if (failed) process.exitCode = 1;

  await runRecordChecks({ page, baseUrl, artifactDir, localTestUrl, expectedPort: process.env.E2E_PORT });
  if (process.env.AINS_VERIFY_CUSTOMER === '1') {
    if (!localWritesAllowed) {
      console.log('CUSTOMER_UI_SKIPPED_UNSAFE_TARGET');
    } else {
      await page.getByRole('button', { name: '客户管理', exact: true }).click();
      const panel = page.getByRole('region', { name: '客户管理' });
      const button = (name) => panel.getByRole('button', { name, exact: true });
      await button('新增').click();
      await panel.getByLabel('名称').fill('青山');
      await panel.getByLabel('状态').selectOption('启用');
      await panel.getByLabel('城市').fill('上海');
      await button('保存').click();
      await panel.getByRole('cell', { name: '上海' }).waitFor();
      await page.reload();
      await button('编辑').click();
      await panel.getByLabel('城市').fill('苏州');
      await button('保存').click();
      await panel.getByRole('cell', { name: '苏州' }).waitFor();
      await panel.getByLabel('搜索记录').fill('苏州');
      await button('查询').click();
      await button('删除').click();
      await button('确认删除').click();
      await panel.getByText('没有匹配记录').waitFor();
      if (pageErrors.length) throw new Error(pageErrors.join('\n'));
      console.log('CUSTOMER_UI_PASS');
    }
  }

  if (pageErrors.length) throw new Error(pageErrors.join('\n'));
  if (consoleMessages.some((message) => message.type === 'error')) {
    throw new Error(JSON.stringify({ pageErrors, consoleMessages }));
  }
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
