import { createHmac, randomBytes } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = String(process.env.PORT ?? '8787');
const host = process.env.HOST ?? '127.0.0.1';
const platformUrl = 'http://' + host + ':' + port;

execFileSync(process.execPath, [path.join(rootDir, 'foundation/development/generators/contracts-cli.mjs'), 'generate'], {
  cwd: rootDir,
  stdio: 'inherit',
});

const authSecret = (process.env.AINS_AUTH_SECRET ?? '').trim() || randomBytes(32).toString('hex');
const tenantId = (process.env.AINS_TENANT_ID ?? process.env.DEMO_TENANT_ID ?? 'demo-tenant').trim();
const appId = (process.env.AINS_APP_ID ?? process.env.DEMO_APP_ID ?? 'demo-app').trim();
const principalId = (process.env.WORKER_PRINCIPAL ?? 'local-worker').trim() || 'local-worker';
const releaseId = process.env.AINS_RELEASE_ID ?? 'local-build';

function mintScopedToken(secret, claims) {
  const nowSec = Math.floor(Date.now() / 1000);
  const fullClaims = {
    iat: nowSec,
    exp: nowSec + 24 * 60 * 60,
    ...claims,
  };
  const payload = Buffer.from(JSON.stringify(fullClaims), 'utf8').toString('base64url');
  const signingInput = 'ains1.' + payload;
  const signature = createHmac('sha256', secret).update(signingInput).digest('base64url');
  return signingInput + '.' + signature;
}

const workerToken =
  (process.env.AINS_WORKER_TOKEN ?? process.env.WORKER_TOKEN ?? '').trim() ||
  mintScopedToken(authSecret, {
    sub: principalId,
    principalId,
    tenantId,
    appId,
    roles: ['worker'],
    releases: [releaseId],
  });

const baseEnv = {
  ...process.env,
  PORT: port,
  HOST: host,
  PLATFORM_URL: platformUrl,
};
const serverEnv = {
  ...baseEnv,
  AINS_AUTH_SECRET: authSecret,
};
const workerEnv = {
  ...baseEnv,
  AINS_WORKER_TOKEN: workerToken,
};
delete workerEnv.AINS_AUTH_SECRET;
const webEnv = {
  ...baseEnv,
};
delete webEnv.AINS_AUTH_SECRET;
delete webEnv.AINS_WORKER_TOKEN;

function hasWorkers() {
  const manifestPath = path.join(rootDir, '.ains/manifests/modules.json');
  if (!fs.existsSync(manifestPath)) return true;
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    return Array.isArray(manifest.modules) && manifest.modules.some((m) => m?.entries?.workers);
  } catch {
    return true;
  }
}

const specs = [
  {
    name: 'contracts',
    cmd: process.execPath,
    args: [path.join(rootDir, 'foundation/development/generators/contracts-cli.mjs'), 'watch'],
    env: webEnv,
  },
  {
    name: 'server',
    cmd: process.execPath,
    args: ['--import', 'tsx', path.join(rootDir, 'apps/server/src/main.ts')],
    env: serverEnv,
  },
  ...(hasWorkers()
    ? [
        {
          name: 'worker',
          cmd: process.execPath,
          args: ['--import', 'tsx', path.join(rootDir, 'apps/worker/src/main.ts')],
          env: workerEnv,
        },
      ]
    : []),
  {
    name: 'web',
    cmd: process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
    args: ['exec', 'vite', '--config', 'apps/web/vite.config.ts'],
    env: webEnv,
  },
];

const children = [];
let exiting = false;

function shutdown(code = 0) {
  if (exiting) return;
  exiting = true;
  for (const child of children) {
    if (!child.killed) {
      try {
        child.kill('SIGTERM');
      } catch {}
    }
  }
  setTimeout(() => process.exit(code), 300).unref();
}

for (const spec of specs) {
  const child = spawn(spec.cmd, spec.args, {
    cwd: rootDir,
    env: spec.env,
    stdio: 'inherit',
  });
  children.push(child);
  child.on('exit', (code, signal) => {
    if (exiting) return;
    const exitCode = typeof code === 'number' ? code : signal ? 1 : 0;
    if (exitCode !== 0) {
      console.error('[dev] ' + spec.name + ' exited with code ' + exitCode);
    }
    shutdown(exitCode);
  });
}

process.once('SIGINT', () => shutdown(0));
process.once('SIGTERM', () => shutdown(0));
