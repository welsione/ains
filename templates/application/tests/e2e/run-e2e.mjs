import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');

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

function startProcess(command, args, env, logFile) {
  const fd = fs.openSync(logFile, 'a');
  const child = spawn(command, args, {
    cwd: root,
    env,
    stdio: ['ignore', fd, fd, 'ipc'],
  });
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
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

function waitForOwnServer(child, expected) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => finish(false), 20000);
    function finish(ok) {
      clearTimeout(timer);
      resolve(ok);
    }
    child.once('exit', () => finish(false));
    child.once('error', () => finish(false));
    child.once('message', (message) => finish(message?.type === 'ains-ready' && message.address === expected));
  });
}

function hasWorkerModules() {
  try {
    const manifestPath = path.join(root, '.ains/manifests/modules.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    return Array.isArray(manifest.modules) && manifest.modules.some((m) => Boolean(m.entries?.workers));
  } catch {
    return true;
  }
}

const port = process.env.E2E_PORT ? Number(process.env.E2E_PORT) : await freePort();
const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-e2e-'));
const serverLog = path.join(tmpdir, 'server.log');
const workerLog = path.join(tmpdir, 'worker.log');
const env = { ...process.env };
env.AINS_CONSOLE_ENABLED = 'false';
for (const name of ['DEMO_WORKER_DB', 'DEMO_URL', 'PLATFORM_URL', 'AI_NATIVE_SCAFFOLD_TEMPLATE']) {
  delete env[name];
}
env.E2E_PORT = String(port);
env.PORT = String(port);
env.HOST = '127.0.0.1';
delete env.AINS_APP_ROOT;
delete env.AINS_MODULE_MANIFEST;
env.DEMO_DB = path.join(tmpdir, 'demo.sqlite');
env.DEMO_DATA_DIR = path.join(tmpdir, 'data');
env.AINS_AUTH_SECRET = randomBytes(32).toString('hex');
env.PLATFORM_URL = `http://127.0.0.1:${port}`;
env.E2E_BASE_URL = `http://127.0.0.1:${port}`;

let server;
let worker;
try {
  server = startProcess(
    process.execPath,
    ['--import', 'tsx', 'apps/server/src/main.ts'],
    env,
    serverLog,
  );
  if (!(await waitForOwnServer(server, env.PLATFORM_URL))) {
    console.error('server did not become ready');
    console.error(fs.readFileSync(serverLog, 'utf8').slice(-2000));
    process.exitCode = 1;
  } else {
    if (hasWorkerModules()) {
      worker = startProcess(
        process.execPath,
        ['--import', 'tsx', 'apps/worker/src/main.ts'],
        env,
        workerLog,
      );
    }
    const result = spawnSync(process.execPath, ['tests/e2e/e2e-check.mjs'], {
      cwd: root,
      env,
      stdio: 'inherit',
    });
    if (result.status !== 0) {
      console.error('--- server log ---');
      console.error(fs.readFileSync(serverLog, 'utf8').slice(-2000));
      if (fs.existsSync(workerLog)) {
        console.error('--- worker log ---');
        console.error(fs.readFileSync(workerLog, 'utf8').slice(-4000));
      }
      process.exitCode = result.status ?? 1;
    }
  }
} finally {
  await stopProcess(worker);
  await stopProcess(server);
  fs.rmSync(tmpdir, { recursive: true, force: true });
}
