import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

function walkFiles(dir, suffix, output = []) {
  if (!fs.existsSync(dir)) return output;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, suffix, output);
    else if (entry.isFile() && entry.name.endsWith(suffix)) output.push(full);
  }
  return output;
}

export function loadRecordModel(appRoot, moduleId) {
  const found = walkFiles(path.join(appRoot, 'modules'), '.schema.json')
    .map((file) => {
      try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        return null;
      }
    })
    .find((schema) => schema?.['x-ains']?.id === moduleId && schema.properties);
  assert.ok(found, `未找到 ${moduleId} 记录模型`);
  return found;
}

function findChrome() {
  return [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    chromium.executablePath(),
    `${process.env.HOME}/Library/Caches/ms-playwright/chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`,
    `${process.env.HOME}/Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell`,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].find((candidate) => candidate && fs.existsSync(candidate));
}

export async function launchChrome() {
  const executablePath = findChrome();
  assert.ok(executablePath, '未找到 Chrome/Chromium 可执行文件');
  const browser = await chromium.launch({ executablePath, headless: true });
  return { browser, executablePath, version: browser.version() };
}

export async function fetchAuthHeaders(address) {
  const response = await fetch(`${address}/config.js`);
  assert.equal(response.status, 200, 'config.js 应可访问');
  const match = /window\.__AINS_CONFIG__\s*=\s*(\{[\s\S]*?\});/.exec(await response.text());
  assert.ok(match, 'config.js 应暴露 window.__AINS_CONFIG__');
  const token = JSON.parse(match[1]).authToken;
  assert.ok(token, 'config.js 应包含本地鉴权令牌');
  return { authorization: `Bearer ${token}` };
}

export async function startTempServer(appRoot, tempDir) {
  const child = fork(path.join(appRoot, 'apps/server/src/main.ts'), [], {
    cwd: appRoot,
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      HOME: process.env.HOME,
      PATH: process.env.PATH,
      PORT: '0',
      HOST: '127.0.0.1',
      DEMO_DB: path.join(tempDir, 'demo.sqlite'),
      DEMO_DATA_DIR: path.join(tempDir, 'data'),
      DEMO_WORKER_DB: path.join(tempDir, 'worker.sqlite'),
      AINS_CONSOLE_ENABLED: 'false',
      AINS_SERVE_STATIC: 'true',
    },
  });
  let log = '';
  const appendLog = chunk => { log = (log + chunk.toString()).slice(-2000); };
  child.stdout.on('data', appendLog);
  child.stderr.on('data', appendLog);
  const address = await new Promise((resolve, reject) => {
    let timer;
    function cleanup() {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('exit', onExit);
      child.off('error', onError);
    }
    function onMessage(message) {
      if (message?.type === 'ains-ready' && typeof message.address === 'string') {
        cleanup();
        if (/^http:\/\/127\.0\.0\.1:[1-9]\d*$/.test(message.address)) resolve(message.address);
        else reject(new Error('临时服务未绑定到预期的本地地址'));
      }
    }
    function onExit(code, signal) {
      cleanup();
      reject(new Error(`服务提前退出 code=${code} signal=${signal}\n${log.slice(-2000)}`));
    }
    function onError(error) {
      cleanup();
      reject(error);
    }
    timer = setTimeout(() => {
      cleanup();
      reject(new Error(`服务启动超时\n${log.slice(-2000)}`));
    }, 20000);
    child.on('message', onMessage);
    child.once('exit', onExit);
    child.once('error', onError);
  }).catch(async error => {
    await stopChild(child);
    throw error;
  });
  return { child, address };
}

export async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }
  let killTimer;
  let waitTimer;
  try {
    await Promise.race([
      exited,
      new Promise((resolve) => {
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          waitTimer = setTimeout(resolve, 1000);
        }, 3000);
      }),
    ]);
  } finally {
    clearTimeout(killTimer);
    clearTimeout(waitTimer);
  }
}

export function createRecorder(appRoot, { envVar, defaultSubdir }) {
  const artifactDir = path.resolve(
    process.env[envVar] ?? path.join(appRoot, 'artifacts', defaultSubdir),
  );
  fs.mkdirSync(artifactDir, { recursive: true });
  const startedAt = Date.now();
  const screenshots = [];
  const report = {
    status: 'running',
    appRoot,
    artifactDir,
    startedAt: new Date(startedAt).toISOString(),
    screenshots: [],
    checks: [],
    evidence: {},
  };
  function check(name, condition, detail = '') {
    report.checks.push({ name, ok: Boolean(condition), detail });
    assert.ok(condition, detail ? `${name}: ${detail}` : name);
  }
  async function shot(page, name) {
    const file = path.join(artifactDir, name + '.png');
    await page.screenshot({ path: file, fullPage: true });
    screenshots.push(file);
    report.screenshots = screenshots;
    return file;
  }
  function writeReport() {
    report.durationMs = Date.now() - startedAt;
    report.screenshots = screenshots;
    try {
      fs.writeFileSync(
        path.join(artifactDir, 'report.json'),
        JSON.stringify(report, null, 2) + '\n',
        'utf8',
      );
    } catch {
      // ignore report write failure
    }
  }
  return { artifactDir, report, check, shot, writeReport };
}
