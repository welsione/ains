import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const cleanScript = path.join(root, 'foundation/development/checks/clean.mjs');

function write(file: string, value: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
}

test('clean removes only known generated/build target directories and preserves data, artifacts, tests and delivery packages', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-clean-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const relative of [
    '.ains/generated/modules/a.ts',
    '.ains/manifests/modules.json',
    '.ains/cache/tmp.txt',
    'dist/web/index.html',
    'dist/server/main.js',
    'dist/worker/main.js',
    'dist/local-kit/vendor.txt',
    'vendor/ains/keep.txt',
    'data/demo.sqlite',
    'artifacts/screenshot.png',
    'tests/keep.test.ts',
    'checkpoints/progress.json',
  ]) {
    write(path.join(dir, relative), relative);
  }
  const result = spawnSync(process.execPath, [cleanScript], { cwd: dir, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  for (const removed of [
    '.ains',
    'dist/web',
    'dist/server',
    'dist/worker',
  ]) {
    assert.equal(fs.existsSync(path.join(dir, removed)), false, `${removed} should be removed`);
  }
  for (const kept of [
    'dist/local-kit/vendor.txt',
    'vendor/ains/keep.txt',
    'data/demo.sqlite',
    'artifacts/screenshot.png',
    'tests/keep.test.ts',
    'checkpoints/progress.json',
  ]) {
    assert.equal(fs.existsSync(path.join(dir, kept)), true, `${kept} must be preserved`);
  }
});

test('clean refuses symbolic-link targets and leaves linked content untouched', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-clean-link-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-clean-outside-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  write(path.join(outside, 'precious.txt'), 'do-not-delete');
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.symlinkSync(outside, path.join(dir, 'dist', 'web'), 'dir');
  const result = spawnSync(process.execPath, [cleanScript], { cwd: dir, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /symbolic link|Refuse to clean/);
  assert.equal(fs.readFileSync(path.join(outside, 'precious.txt'), 'utf8'), 'do-not-delete');
});
