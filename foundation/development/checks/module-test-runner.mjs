import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadProjectConfig } from '../generators/project-config.mjs';

const moduleId = process.argv[2];
if (!moduleId || !/^[a-z][a-z0-9-]*$/.test(moduleId)) {
  console.error('用法: node foundation/development/checks/module-test-runner.mjs <module-id>');
  process.exit(1);
}
const rootDir = process.cwd();
const config = loadProjectConfig(rootDir);
const candidates = [
  ...config.moduleRoots.map((moduleRoot) => path.join(rootDir, moduleRoot, moduleId, 'tests')),
  path.join(rootDir, 'modules', moduleId, 'tests'),
  path.join(rootDir, 'examples', 'order-analysis', 'modules', moduleId, 'tests'),
];
const tests = [];
for (const dir of Array.from(new Set(candidates))) {
  if (!fs.existsSync(dir)) continue;
  for (const name of fs.readdirSync(dir, { recursive: true }).sort()) {
    if (name.endsWith('.test.ts') && !name.split(path.sep).some(part => ['node_modules', 'fixtures', 'dist', '.ains'].includes(part))) tests.push(path.join(dir, name));
  }
}
if (tests.length === 0) {
  console.error(`模块 ${moduleId} 缺少测试文件`);
  process.exit(1);
}
if (process.env.AINS_SKIP_GENERATE !== '1') {
  const generate = spawnSync(
    process.execPath,
    ['foundation/development/generators/contracts-cli.mjs', 'generate'],
    { cwd: rootDir, stdio: 'inherit' },
  );
  if (generate.status !== 0) process.exit(generate.status ?? 1);
}
const result = spawnSync(
  process.execPath,
  ['--import', 'tsx', '--test', ...tests],
  { cwd: rootDir, stdio: 'inherit' },
);
process.exit(result.status ?? 1);
