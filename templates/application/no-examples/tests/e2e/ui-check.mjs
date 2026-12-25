import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { runRecordChecks } from './record-check.mjs';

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

try {
  await page.goto(baseUrl);
  const navigation = page.getByRole('navigation');
  await navigation.getByRole('button', { name: '服务节点', exact: true }).click();
  await page.locator('main').getByRole('heading', { name: '服务节点', exact: true }).waitFor();
  await page.screenshot({ path: path.join(artifactDir, 'ui-app.png'), fullPage: true });
  if (pageErrors.length || consoleMessages.some(m => m.type === 'error')) {
    throw new Error(JSON.stringify({ pageErrors, consoleMessages }));
  }
  await runRecordChecks({ page, baseUrl, artifactDir, localTestUrl, expectedPort: process.env.E2E_PORT });
  if (pageErrors.length || consoleMessages.some(m => m.type === 'error')) {
    throw new Error(JSON.stringify({ pageErrors, consoleMessages }));
  }
  console.log('APP_UI_PASS');
} finally {
  await browser.close();
}
