import fs from 'node:fs';
import path from 'node:path';

export function loadProjectConfig(rootDir) {
  const root = path.resolve(rootDir);
  const configPath = path.join(root, 'ains.config.json');
  let raw = {};
  if (fs.existsSync(configPath)) {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  }
  for (const [key, expected] of [['generatedDir', '.ains/generated'], ['manifestDir', '.ains/manifests']]) {
    if (raw[key] !== undefined && raw[key] !== expected) throw new Error(key + ' must be ' + expected);
  }
  assertOutputRoot(root);
  const moduleRoots = Array.isArray(raw.moduleRoots) && raw.moduleRoots.length > 0
    ? raw.moduleRoots
    : ['modules', 'examples/order-analysis/modules'].filter((dir) => fs.existsSync(path.join(root, dir)));
  for (const relative of [...moduleRoots, ...(raw.baseSchemaDirs ?? [])]) {
    if (typeof relative !== 'string' || path.isAbsolute(relative) || relative.split(/[\\/]/).some(part => part === '..')) {
      throw new Error('Source directories must be project relative');
    }
    const location = path.resolve(root, relative);
    if (fs.existsSync(location)) {
      const actual = path.relative(fs.realpathSync(root), fs.realpathSync(location));
      if (!actual || actual.startsWith('..') || path.isAbsolute(actual)) throw new Error('Unsafe source directory: ' + relative);
    }
  }
  return {
    rootDir: root,
    appId: typeof raw.appId === 'string' ? raw.appId : 'ains-app',
    moduleRoots,
    enabled: Array.isArray(raw.modules) ? raw.modules : undefined,
    outDir: typeof raw.generatedDir === 'string' ? raw.generatedDir : '.ains/generated',
    manifestDir: typeof raw.manifestDir === 'string' ? raw.manifestDir : '.ains/manifests',
    baseSchemaDirs: Array.isArray(raw.baseSchemaDirs) ? raw.baseSchemaDirs : undefined,
  };
}

export function assertOutputRoot(root) {
  for (const part of ['.ains', '.ains/cache', '.ains/manifests', '.ains/generated', '.ains/generated/modules', '.ains/generated/foundation', '.ains/generated/foundation/contracts', '.ains/generated/registry']) {
    if (fs.lstatSync(path.join(root, part), { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('Refuse symbolic link in generated output: ' + part);
    }
  }
}
