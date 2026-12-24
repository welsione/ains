import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = process.cwd();
const skipDirs = new Set(['node_modules', '.git', '.ains', 'dist', 'artifacts', 'fixtures', 'templates']);
const files = [];

function walk(dir, collector) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      walk(path.join(dir, entry.name), collector);
    } else if (entry.isFile() && entry.name.endsWith('.test.ts')) {
      collector.push(path.join(dir, entry.name));
    }
  }
}

walk(path.join(root, 'tests'), files);
walk(path.join(root, 'modules'), files);
walk(path.join(root, 'examples'), files);

if (files.length === 0) {
  console.error('No test files found');
  process.exit(1);
}
const sorted = Array.from(new Set(files)).sort();
console.log(`Running ${sorted.length} test files`);
const result = spawnSync(
  process.execPath,
  ['--import', 'tsx', '--test', ...sorted],
  { cwd: root, stdio: 'inherit' },
);
process.exit(result.status ?? 1);
