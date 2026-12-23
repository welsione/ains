import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '../../..');
const cli = path.join(repoRoot, 'packages/create-ai-native-app/bin/create-ai-native-app.mjs');
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-native-scaffold-smoke-'));
const target = path.join(tempRoot, 'scaffold-smoke');
const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', env: process.env });
  if (result.error) throw new Error(`${command} failed to start: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited with ${result.status}`);
  }
}

try {
  console.log(`[scaffold-smoke] generating ${target}`);
  run(process.execPath, [cli, target, '--name', 'scaffold-smoke', '--title', 'Scaffold Smoke', '--no-install'], repoRoot);

  const pkg = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'scaffold-smoke');
  assert.match(fs.readFileSync(path.join(target, 'README.md'), 'utf8'), /^# Scaffold Smoke/);

  console.log('[scaffold-smoke] installing generated app dependencies');
  run(pnpm, ['install', '--frozen-lockfile', '--prefer-offline'], target);

  console.log('[scaffold-smoke] verifying generated app core (no browser)');
  run(pnpm, ['verify:core'], target);

  console.log('✔ scaffold smoke passed: generated app installs, typechecks, tests, builds and passes API/Worker E2E');
} catch (error) {
  console.error('✖ scaffold smoke failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
