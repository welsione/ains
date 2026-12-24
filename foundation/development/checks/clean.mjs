import fs from 'node:fs';
import path from 'node:path';

const root = fs.realpathSync(process.cwd());
const targets = [
  '.ains/generated',
  '.ains/manifests',
  '.ains/cache',
  'dist/web',
  'dist/server',
  'dist/worker',
];

function assertInside(file) {
  const resolved = path.resolve(root, file);
  const relative = path.relative(root, resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Refuse to clean path outside project root: ${file}`);
  }
  if (fs.lstatSync(path.dirname(resolved), { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('Refuse to clean through a symbolic link: ' + file);
  }
  if (file.startsWith('dist/') && fs.existsSync(path.join(resolved, 'app/data'))) {
    throw new Error('Refuse to remove persistent app/data in ' + file);
  }
  const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isSymbolicLink()) {
    throw new Error(`Refuse to clean symbolic link: ${file}`);
  }
  return resolved;
}

let removed = 0;
for (const full of targets.map(assertInside)) {
  if (!full) continue;
  fs.rmSync(full, { recursive: true, force: true });
  removed += 1;
}
const ainsDir = path.join(root, '.ains');
if (fs.existsSync(ainsDir) && fs.readdirSync(ainsDir).length === 0) fs.rmdirSync(ainsDir);
const distDir = path.join(root, 'dist');
if (fs.existsSync(distDir) && fs.readdirSync(distDir).length === 0) fs.rmdirSync(distDir);
console.log(`Cleaned ${removed} generated/build target(s); data, artifacts, tests, delivery packages and checkpoints were not touched.`);
