import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const root = process.cwd();
const configDir = fs.existsSync(path.join(root, 'tsconfig.web.json'))
  ? root
  : path.join(root, 'foundation', 'config');

const requireFromRoot = createRequire(path.join(root, 'package.json'));
const tscBin = requireFromRoot.resolve('typescript/bin/tsc');

const hasExamples = fs.existsSync(path.join(root, 'examples/order-analysis/modules'));
const testConfig =
  !hasExamples && fs.existsSync(path.join(configDir, 'tsconfig.test.public.json'))
    ? 'tsconfig.test.public.json'
    : 'tsconfig.test.json';

const configByTarget = {
  web: 'tsconfig.web.json',
  server: 'tsconfig.server.json',
  worker: 'tsconfig.worker.json',
  test: testConfig,
};

const requested = process.argv[2];
const configs = requested
  ? [configByTarget[requested] ?? requested]
  : [
      'tsconfig.web.json',
      'tsconfig.server.json',
      'tsconfig.worker.json',
      testConfig,
    ];

function runConfig(name) {
  const configPath = path.join(configDir, name);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [tscBin, '-p', configPath], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', (error) => {
      resolve({ name, status: 1, stdout, stderr: `${stderr}\n${error.message}`.trim() });
    });
    child.once('exit', (code) => {
      resolve({ name, status: code ?? 1, stdout, stderr });
    });
  });
}

const results = await Promise.all(configs.map(runConfig));
let failed = false;
for (const result of results) {
  if (result.status !== 0) {
    failed = true;
    console.error(`[typecheck] ${result.name} failed (exit ${result.status})`);
    if (result.stdout.trim()) console.error(result.stdout.trim());
    if (result.stderr.trim()) console.error(result.stderr.trim());
  }
}
if (failed) {
  process.exitCode = 1;
}
