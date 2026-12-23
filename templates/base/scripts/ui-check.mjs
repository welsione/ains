import fs from 'node:fs';
import path from 'node:path';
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
const artifactDir = path.resolve('artifacts');
fs.mkdirSync(artifactDir, { recursive: true });

const browser = await chromium.launch({ executablePath, headless: true });
const page = await browser.newPage({ viewport: { width: 1366, height: 960 } });
const consoleMessages = [];
const pageErrors = [];
const apiResponses = [];
const requests = [];

page.on('console', (message) => {
  consoleMessages.push({ type: message.type(), text: message.text() });
});
page.on('pageerror', (error) => pageErrors.push(String(error)));
page.on('response', (response) => {
  if (response.url().includes('/api/')) {
    apiResponses.push(`${response.status()} ${response.request().method()} ${response.url()}`);
  }
});
page.on('request', (request) => {
  if (request.url().includes('/api/')) {
    requests.push(`${request.method()} ${request.url()}`);
  }
});

let failure = null;
try {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.getByText('流程工作台', { exact: false }).first().waitFor({ timeout: 15000 });
  await page.getByPlaceholder('例如 ORD-1001、retry-1002、agent-fail-1003').waitFor({
    timeout: 15000,
  });
  const customSummary = page.getByTestId('custom-state-summary');
  await customSummary.waitFor({ timeout: 15000 });
  const customRenderer = await customSummary.getAttribute('data-renderer');
  await page.getByTestId('summary-total').waitFor({ timeout: 15000 });
  const initialTotal = Number((await page.getByTestId('summary-total').innerText()).trim());
  if (!Number.isFinite(initialTotal)) throw new Error('summary-total is not numeric');
  await page.screenshot({ path: path.join(artifactDir, 'ui-template-initial.png'), fullPage: true });

  const orderInput = page.getByPlaceholder('例如 ORD-1001、retry-1002、agent-fail-1003');
  await orderInput.fill('UI-ORD-1');
  const urlInput = page.getByPlaceholder('https://...');
  await urlInput.fill('https://example.com/orders/ui-1');
  console.log('inputs', await orderInput.inputValue(), await urlInput.inputValue());
  await page.getByRole('button', { name: '启动流程' }).click();
  await page.getByText('UI-ORD-1', { exact: false }).first().waitFor({ timeout: 15000 });
  await page.waitForFunction(
    (expected) =>
      document.querySelector('[data-testid="summary-total"]')?.textContent?.trim() ===
      String(expected),
    initialTotal + 1,
    { timeout: 10000 },
  );
  await page.waitForTimeout(1400);
  await page.screenshot({ path: path.join(artifactDir, 'ui-after-submit.png'), fullPage: true });
  const submitText = await page.locator('body').innerText();
  const customText = await customSummary.innerText();
  const customTotal = (await page.getByTestId('summary-total').innerText()).trim();

  // Log forms/list DOM details to diagnose.
  console.log(
    JSON.stringify(
      {
        submitTextHasOrd: submitText.includes('UI-ORD-1'),
        customComponentVisible: await customSummary.isVisible(),
        customRenderer,
        customTitle: customText.split('\n')[0],
        customTotalBefore: initialTotal,
        customTotal,
        requests,
        apiResponses,
        pageErrors,
        consoleErrors: consoleMessages.filter((m) => m.type === 'error'),
        consoleWarnings: consoleMessages.filter((m) => m.type === 'warning').slice(0, 10),
        visibleErrors: submitText
          .split('\n')
          .filter((line) => /错误|失败|error|required|不能为空/i.test(line))
          .slice(0, 12),
      },
      null,
      2,
    ),
  );

  await page.getByRole('button', { name: /流程时间线/ }).click();
  await page.waitForTimeout(1600);
  await page.screenshot({ path: path.join(artifactDir, 'ui-extension-timeline.png'), fullPage: true });
  const extensionText = await page.locator('body').innerText();
  console.log(
    JSON.stringify(
      {
        extensionHasTimeline: extensionText.includes('审计时间线'),
        extensionHasProcess: extensionText.includes('UI-ORD-1'),
        extensionHasCompleted: extensionText.includes('COMPLETED'),
      },
      null,
      2,
    ),
  );
  if (
    !submitText.includes('UI-ORD-1') ||
    customRenderer !== 'process-state-summary' ||
    customTotal !== String(initialTotal + 1) ||
    !customText.includes('自定义组件 · 实时状态汇总') ||
    !extensionText.includes('审计时间线') ||
    !extensionText.includes('UI-ORD-1')
  ) {
    process.exitCode = 1;
  }
  if (pageErrors.length > 0 || consoleMessages.some((message) => message.type === 'error')) {
    process.exitCode = 1;
  }
} catch (error) {
  failure = error instanceof Error ? error.stack ?? error.message : String(error);
  await page.screenshot({ path: path.join(artifactDir, 'ui-failure.png'), fullPage: true }).catch(() => {});
  console.log(
    JSON.stringify(
      {
        failure,
        requests,
        apiResponses,
        pageErrors,
        consoleErrors: consoleMessages.filter((m) => m.type === 'error'),
        allConsole: consoleMessages.slice(0, 30),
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
