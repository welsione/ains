import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..');
const cli = path.join(repoRoot, 'packages/create-ai-native-app/bin/create-ai-native-app.mjs');

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: options.cwd ?? repoRoot,
    encoding: 'utf8',
  });
}

function tempDir(t, prefix = 'create-ai-native-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('--help prints usage and exits 0', () => {
  const result = runCli(['--help']);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /create-ai-native-app/);
  assert.match(result.stdout, /--no-install/);
});

test('creates a runnable project from template with custom identity', (t) => {
  const root = tempDir(t);
  const target = path.join(root, 'acme-orders');
  const result = runCli([
    target,
    '--name',
    'acme-orders',
    '--title',
    'Acme Orders',
    '--no-install',
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /已创建 Acme Orders/);

  const pkg = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'acme-orders');
  assert.equal(pkg.scripts.demo, 'bash scripts/demo.sh');
  assert.equal(pkg.scripts['verify:core'].includes('scripts/e2e.sh'), true);

  const readme = fs.readFileSync(path.join(target, 'README.md'), 'utf8');
  assert.match(readme, /^# Acme Orders/);
  assert.match(fs.readFileSync(path.join(target, 'web/index.html'), 'utf8'), /<title>Acme Orders<\/title>/);
  assert.match(fs.readFileSync(path.join(target, 'web/src/App.tsx'), 'utf8'), /<strong>Acme Orders<\/strong>/);

  for (const required of [
    'contracts/pages/processes.page.v1.json',
    'contracts/workflows/scrape-analyze-persist.v1.json',
    'contracts/schemas/task-report.schema.json',
    'server/src/workflow.ts',
    'scripts/demo.sh',
    '.github/workflows/ci.yml',
    '.env.example',
  ]) {
    assert.equal(fs.existsSync(path.join(target, required)), true, `missing ${required}`);
  }
  assert.equal(fs.existsSync(path.join(target, 'node_modules')), false);
  assert.equal(fs.existsSync(path.join(target, 'artifacts')), false);
  assert.equal(fs.existsSync(path.join(target, 'data')), false);
});

test('defaults package name from target directory and sanitizes input', (t) => {
  const root = tempDir(t);
  const target = path.join(root, 'My App!');
  const result = runCli([target, '--no-install']);
  assert.equal(result.status, 0, result.stderr);
  const pkg = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'my-app');

  const target2 = path.join(root, 'second');
  const result2 = runCli([target2, '--name', 'Acme_Orders!', '--no-install']);
  assert.equal(result2.status, 0, result2.stderr);
  const pkg2 = JSON.parse(fs.readFileSync(path.join(target2, 'package.json'), 'utf8'));
  assert.equal(pkg2.name, 'acme-orders');
});

test('refuses non-empty target and does not overwrite it', (t) => {
  const root = tempDir(t);
  const target = path.join(root, 'existing');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'keep.txt'), 'do-not-delete');

  const result = runCli([target, '--no-install']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /非空|拒绝覆盖/);
  assert.equal(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'do-not-delete');
});
