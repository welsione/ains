import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { checkContracts, renderContracts, replaceGenerated } from './contracts.mjs';
import {
  renderModuleRegistries,
  renderProjectManifest,
  validateModuleSelection,
} from './modules.mjs';
import { loadProjectConfig } from './project-config.mjs';

function generateAll(rootDir, config) {
  const common = { rootDir, moduleRoots: config.moduleRoots, enabled: config.enabled, baseSchemaDirs: config.baseSchemaDirs };
  const manifest = renderProjectManifest(common);
  const generated = renderContracts(common);
  const registries = renderModuleRegistries({ ...common, outDir: path.join(config.outDir, 'registry') });
  const files = {
    'manifests/modules.json': JSON.stringify(manifest, null, 2) + '\n',
    'manifests/contracts.json': generated.manifestContent,
  };
  for (const [name, text] of Object.entries(generated.outputs)) files['generated/' + name] = text;
  for (const item of registries.files) files['generated/registry/' + path.basename(item.file)] = item.content;
  const changed = checkAll(config).issues.length > 0;
  if (changed) {
    replaceGenerated(rootDir, files, ['generated/modules', 'generated/foundation/contracts', 'generated/registry', 'manifests/contracts.json', 'manifests/modules.json']);
  }
  console.log('Generated ' + Object.keys(generated.outputs).length + ' contract files, ' + registries.files.length + ' registries, ' + manifest.modules.length + ' modules' + (changed ? '.' : ' (unchanged).'));
}

function collectInputFiles(config) {
  const files = [];
  const excluded = new Set(['node_modules', '.git', '.ains', 'dist', 'artifacts', 'coverage', 'fixtures', 'templates']);
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    const stat = fs.statSync(dir);
    if (stat.isFile()) {
      files.push(dir);
      return;
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) {
        if (excluded.has(entry.name)) continue;
        walk(path.join(dir, entry.name));
      } else if (entry.isFile() && /\.(json|[cm]?[jt]sx?)$/.test(entry.name)) {
        files.push(path.join(dir, entry.name));
      }
    }
  };
  for (const moduleRoot of config.moduleRoots) walk(path.resolve(config.rootDir, moduleRoot));
  for (const dir of config.baseSchemaDirs ?? ['foundation/runtime/contracts/schemas']) walk(path.resolve(config.rootDir, dir));
  const configFile = path.join(config.rootDir, 'ains.config.json');
  if (fs.existsSync(configFile)) files.push(configFile);
  return files;
}

function fingerprint(config) {
  const hash = crypto.createHash('sha256');
  for (const file of collectInputFiles(config)) {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    hash.update(path.relative(config.rootDir, file));
    hash.update('\0');
    hash.update(fs.readFileSync(file));
    hash.update('\n');
  }
  return hash.digest('hex');
}

function checkAll(config) {
  const issues = [];
  validateModuleSelection({
    rootDir: config.rootDir,
    moduleRoots: config.moduleRoots,
    enabled: config.enabled,
    includeResources: true,
  });
  const contractResult = checkContracts({
    rootDir: config.rootDir,
    moduleRoots: config.moduleRoots,
    enabled: config.enabled,
    outDir: config.outDir,
    baseSchemaDirs: config.baseSchemaDirs,
  });
  issues.push(...contractResult.issues);
  const registryDir = path.resolve(config.rootDir, config.outDir, 'registry');
  const rendered = renderModuleRegistries({
    rootDir: config.rootDir,
    moduleRoots: config.moduleRoots,
    enabled: config.enabled,
    outDir: path.join(config.outDir, 'registry'),
  });
  const expected = Object.fromEntries(rendered.files.map((item) => [path.basename(item.file), item.content]));
  const actual = {};
  if (fs.existsSync(registryDir)) {
    for (const entry of fs.readdirSync(registryDir, { withFileTypes: true })) {
      if (entry.isFile()) actual[entry.name] = fs.readFileSync(path.join(registryDir, entry.name), 'utf8');
    }
  }
  for (const name of Object.keys(expected).sort()) {
    const file = path.join(config.outDir, 'registry', name).split(path.sep).join('/');
    if (!(name in actual)) issues.push({ code: 'REGISTRY_MISSING', file, message: `Missing generated registry: ${file}` });
    else if (actual[name] !== expected[name]) issues.push({ code: 'REGISTRY_MODIFIED', file, message: `Generated registry was modified manually: ${file}` });
  }
  for (const name of Object.keys(actual).sort()) {
    if (!(name in expected)) {
      const file = path.join(config.outDir, 'registry', name).split(path.sep).join('/');
      issues.push({ code: 'REGISTRY_ORPHAN', file, message: `Unexpected file in generated registry directory: ${file}` });
    }
  }
  const manifestFile = path.join(config.rootDir, config.manifestDir, 'modules.json');
  const manifest = renderProjectManifest({
    rootDir: config.rootDir,
    moduleRoots: config.moduleRoots,
    enabled: config.enabled,
    baseSchemaDirs: config.baseSchemaDirs,
  });
  const expectedManifest = `${JSON.stringify(manifest, null, 2)}\n`;
  if (!fs.existsSync(manifestFile)) {
    issues.push({
      code: 'MODULES_MANIFEST_MISSING',
      file: path.relative(config.rootDir, manifestFile),
      message: 'Module manifest is missing',
    });
  } else if (fs.readFileSync(manifestFile, 'utf8') !== expectedManifest) {
    issues.push({
      code: 'MODULES_MANIFEST_MODIFIED',
      file: path.relative(config.rootDir, manifestFile),
      message: 'Module manifest does not match module manifests/resources',
    });
  }
  return { issues, contractFiles: contractResult.expectedFiles.length };
}

function main() {
  const [command = 'generate'] = process.argv.slice(2);
  const rootDir = process.cwd();
  let config = loadProjectConfig(rootDir);
  if (command === 'check') {
    const result = checkAll(config);
    if (result.issues.length > 0) {
      for (const issue of result.issues) {
        console.error(`[${issue.code}] ${issue.message}`);
      }
      process.exitCode = 1;
      return;
    }
    console.log(`Generated artifacts are up to date (${result.contractFiles} contract files).`);
    return;
  }
  if (command === 'watch') {
    // Capture inputs before publishing output so an edit during startup triggers a refresh.
    let current = fingerprint(config);
    generateAll(rootDir, config);
    let timer = null;
    const refresh = () => {
      const next = fingerprint(config);
      if (next === current) return;
      current = next;
      clearTimeout(timer);
      timer = setTimeout(() => {
        try {
          config = loadProjectConfig(rootDir);
          generateAll(rootDir, config);
        } catch (error) {
          console.error(`[contracts] generation failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }, 120);
    };
    const watchers = [];
    try {
      const roots = [
        ...config.moduleRoots.map((dir) => path.resolve(config.rootDir, dir)),
        path.join(config.rootDir, 'foundation', 'runtime', 'contracts', 'schemas'),
      ].filter((dir) => fs.existsSync(dir));
      for (const root of roots) {
        const watcher = fs.watch(root, { recursive: true }, () => refresh());
        watchers.push(watcher);
      }
      const configFile = path.join(config.rootDir, 'ains.config.json');
      if (fs.existsSync(configFile)) {
        watchers.push(fs.watch(configFile, () => refresh()));
      }
    } catch {
      // Fallback to periodic fingerprint polling below.
    }
    setInterval(refresh, 300);
    console.log('[contracts] watching module manifests, contracts and pages...');
    return;
  }
  if (command !== 'generate') {
    throw new Error(`Unknown contracts command: ${command}`);
  }
  generateAll(rootDir, config);
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
