import fs from 'node:fs';
import path from 'node:path';

import { assertOutputRoot } from './project-config.mjs';

export const MODULE_MANIFEST_FILE = 'module.json';
export const ENTRY_KEYS = ['frontend', 'backend', 'workers'];
export const HOST_ENTRY = { web: 'frontend', server: 'backend', worker: 'workers' };
export const KNOWN_HOSTS = ['web', 'server', 'worker'];

export class ModuleConfigError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ModuleConfigError';
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details) {
  throw new ModuleConfigError(code, message, details);
}

function toPosix(value) {
  return value.split(path.sep).join('/');
}

function normalizeRelative(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    fail('MANIFEST_PATH_INVALID', `${label} must be a non-empty string`);
  }
  if (value.includes('\0') || value.includes('\\')) {
    fail('MANIFEST_PATH_INVALID', `${label} contains invalid characters: ${value}`);
  }
  const trimmed = value.startsWith('./') ? value.slice(2) : value;
  if (path.posix.isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed)) {
    fail('MANIFEST_ENTRY_ESCAPE', `${label} must be relative to the module root: ${value}`);
  }
  const segments = trimmed.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    fail('MANIFEST_ENTRY_ESCAPE', `${label} escapes the module root: ${value}`);
  }
  return segments.join('/');
}

function readJson(file, label) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    fail('MODULE_JSON_INVALID', `Invalid JSON in ${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function isUnder(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function assertRegularFile(moduleReal, relative, label) {
  const segments = relative.split('/');
  let cursor = moduleReal;
  for (let index = 0; index < segments.length; index += 1) {
    cursor = path.join(cursor, segments[index]);
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat) fail('MANIFEST_ENTRY_MISSING', `${label} does not exist: ${relative}`);
    if (stat.isSymbolicLink()) {
      fail('MANIFEST_ENTRY_ESCAPE', `${label} cannot be a symbolic link: ${relative}`);
    }
    if (index < segments.length - 1 && !stat.isDirectory()) {
      fail('MANIFEST_ENTRY_MISSING', `${label} path is not a directory chain: ${relative}`);
    }
    if (index === segments.length - 1 && !stat.isFile()) {
      fail('MANIFEST_ENTRY_ESCAPE', `${label} is not a regular file: ${relative}`);
    }
  }
  const real = fs.realpathSync(cursor);
  if (!isUnder(moduleReal, real)) {
    fail('MANIFEST_ENTRY_ESCAPE', `${label} escapes the module root: ${relative}`);
  }
  return real;
}

export function discoverModuleDirectories({ rootDir, moduleRoots }) {
  const root = path.resolve(rootDir);
  const modules = [];
  for (const raw of moduleRoots) {
    const dir = path.resolve(root, raw);
    if (!fs.existsSync(dir)) {
      fail('MODULE_ROOT_MISSING', `Module root does not exist: ${raw}`, { root: raw });
    }
    const stat = fs.statSync(dir);
    if (!stat.isDirectory()) {
      fail('MODULE_ROOT_INVALID', `Module root is not a directory: ${raw}`, { root: raw });
    }
    if (fs.existsSync(path.join(dir, MODULE_MANIFEST_FILE))) {
      modules.push(dir);
      continue;
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const child = path.join(dir, entry.name);
      if (fs.existsSync(path.join(child, MODULE_MANIFEST_FILE))) {
        modules.push(child);
      }
    }
  }
  return Array.from(new Set(modules)).sort();
}

function readModuleManifest(rootDir, moduleDir) {
  const real = fs.realpathSync(moduleDir);
  const manifestPath = path.join(real, MODULE_MANIFEST_FILE);
  const raw = readJson(manifestPath, path.relative(rootDir, manifestPath));
  if (!raw || typeof raw !== 'object') {
    fail('MODULE_MANIFEST_INVALID', `module.json must be an object: ${path.relative(rootDir, manifestPath)}`);
  }
  if (typeof raw.id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(raw.id)) {
    fail('MODULE_ID_INVALID', `Invalid module id in ${path.relative(rootDir, manifestPath)}: ${String(raw.id)}`);
  }
  const entries = {};
  if (raw.entries !== undefined) {
    if (!raw.entries || typeof raw.entries !== 'object' || Array.isArray(raw.entries)) {
      fail('MODULE_MANIFEST_INVALID', `entries must be an object: ${path.relative(rootDir, manifestPath)}`);
    }
    for (const [key, value] of Object.entries(raw.entries)) {
      if (!ENTRY_KEYS.includes(key)) {
        fail('MODULE_ENTRY_INVALID', `Unknown module entry "${key}" in ${path.relative(rootDir, manifestPath)}`);
      }
      const relative = normalizeRelative(value, `module ${raw.id} entries.${key}`);
      const realEntry = assertRegularFile(real, relative, `module ${raw.id} entries.${key}`);
      entries[key] = { relative, file: realEntry };
    }
  }
  const requires = [];
  if (raw.requires !== undefined) {
    if (!Array.isArray(raw.requires)) {
      fail('MODULE_MANIFEST_INVALID', `requires must be an array: ${path.relative(rootDir, manifestPath)}`);
    }
    for (const dep of raw.requires) {
      if (typeof dep !== 'string' || !/^[a-z][a-z0-9-]*$/.test(dep)) {
        fail('MODULE_REQUIRES_INVALID', `Invalid dependency "${String(dep)}" in ${path.relative(rootDir, manifestPath)}`);
      }
      if (requires.includes(dep)) {
        fail('MODULE_REQUIRES_INVALID', `Duplicate dependency "${dep}" in ${path.relative(rootDir, manifestPath)}`);
      }
      requires.push(dep);
    }
  }
  let hosts;
  if (raw.hosts !== undefined) {
    if (!Array.isArray(raw.hosts) || raw.hosts.length === 0) {
      fail('MODULE_HOSTS_INVALID', `hosts must be a non-empty array in ${path.relative(rootDir, manifestPath)}`);
    }
    hosts = [];
    for (const host of raw.hosts) {
      if (!KNOWN_HOSTS.includes(host)) {
        fail('MODULE_HOSTS_INVALID', `Unknown host "${String(host)}" in ${path.relative(rootDir, manifestPath)}`);
      }
      if (hosts.includes(host)) {
        fail('MODULE_HOSTS_INVALID', `Duplicate host "${host}" in ${path.relative(rootDir, manifestPath)}`);
      }
      hosts.push(host);
    }
    for (const key of Object.keys(entries)) {
      const host = Object.entries(HOST_ENTRY).find(([, entryKey]) => entryKey === key)?.[0];
      if (host && !hosts.includes(host)) {
        fail(
          'MODULE_HOST_INCOMPATIBLE',
          `Module ${raw.id} declares ${key} entry but hosts does not include ${host}`,
        );
      }
    }
  }
  return {
    id: raw.id,
    dir: real,
    relativeDir: toPosix(path.relative(rootDir, real)),
    manifestPath: toPosix(path.relative(rootDir, manifestPath)),
    entries,
    requires: requires.sort(),
    hosts,
  };
}

function listJsonFiles(directory, suffix) {
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
    .map((entry) => path.join(directory, entry.name))
    .sort();
}

function resourceRecord(kind, key, file, rootDir) {
  return { kind, key, file: toPosix(path.relative(rootDir, file)) };
}

export function discoverModuleResources(rootDir, moduleInfo, index = new Map()) {
  const resources = [];
  const addUnique = (kind, key, file, label) => {
    const indexKey = `${kind}\u0000${key}`;
    const existing = index.get(indexKey);
    const record = resourceRecord(kind, key, file, rootDir);
    if (existing) {
      fail(
        'DUPLICATE_RESOURCE',
        `Duplicate ${kind} resource ${key}: ${existing.file} and ${record.file}`,
        { kind, key, files: [existing.file, record.file] },
      );
    }
    index.set(indexKey, record);
    resources.push(record);
  };

  const pageDirs = [
    path.join(moduleInfo.dir, 'frontend', 'pages'),
    path.join(moduleInfo.dir, 'contracts', 'pages'),
  ];
  for (const dir of pageDirs) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir).sort()) {
      const match = name.match(/^(.+)\.page\.v(\d+)\.json$/);
      if (!match) continue;
      const file = path.join(dir, name);
      const raw = readJson(file, toPosix(path.relative(rootDir, file)));
      const pageId = typeof raw.pageId === 'string' ? raw.pageId : match[1];
      const version = Number.isInteger(raw.schemaVersion) ? raw.schemaVersion : Number(match[2]);
      addUnique('page', `${pageId}@${version}`, file, `page ${pageId}`);
    }
  }

  for (const file of listJsonFiles(path.join(moduleInfo.dir, 'contracts', 'capabilities'), '.json')) {
    const raw = readJson(file, toPosix(path.relative(rootDir, file)));
    if (typeof raw.key !== 'string' || !Number.isInteger(raw.version)) {
      fail('CAPABILITY_RESOURCE_INVALID', `Capability contract needs key and integer version: ${toPosix(path.relative(rootDir, file))}`);
    }
    addUnique('capability', `${raw.key}@${raw.version}`, file, `capability ${raw.key}`);
  }

  for (const file of listJsonFiles(path.join(moduleInfo.dir, 'contracts', 'workflows'), '.json')) {
    const raw = readJson(file, toPosix(path.relative(rootDir, file)));
    if (typeof raw.id !== 'string' || !Number.isInteger(raw.version)) {
      fail('WORKFLOW_RESOURCE_INVALID', `Workflow contract needs id and integer version: ${toPosix(path.relative(rootDir, file))}`);
    }
    addUnique('workflow', `${raw.id}@${raw.version}`, file, `workflow ${raw.id}`);
  }

  for (const dir of [
    path.join(moduleInfo.dir, 'frontend', 'extensions'),
    path.join(moduleInfo.dir, 'contracts', 'extensions'),
  ]) {
    for (const file of listJsonFiles(dir, '.extension.json')) {
      const raw = readJson(file, toPosix(path.relative(rootDir, file)));
      if (typeof raw.key !== 'string' || !raw.key) {
        fail('EXTENSION_RESOURCE_INVALID', `Extension manifest needs key: ${toPosix(path.relative(rootDir, file))}`);
      }
      addUnique('extension', raw.key, file, `extension ${raw.key}`);
    }
  }

  const routeFiles = [];
  const apiFile = path.join(moduleInfo.dir, 'contracts', 'api.json');
  if (fs.existsSync(apiFile)) routeFiles.push(apiFile);
  routeFiles.push(...listJsonFiles(path.join(moduleInfo.dir, 'contracts', 'api'), '.json'));
  for (const file of routeFiles) {
    const raw = readJson(file, toPosix(path.relative(rootDir, file)));
    const routes = Array.isArray(raw) ? raw : Array.isArray(raw?.routes) ? raw.routes : null;
    if (!routes) {
      fail('ROUTE_RESOURCE_INVALID', `Route contract needs routes array: ${toPosix(path.relative(rootDir, file))}`);
    }
    for (const route of routes) {
      const method = typeof route?.method === 'string' ? route.method.toUpperCase() : '';
      const routePath = typeof route?.path === 'string' ? route.path : '';
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method) || !routePath.startsWith('/')) {
        fail('ROUTE_RESOURCE_INVALID', `Invalid route declaration in ${toPosix(path.relative(rootDir, file))}`);
      }
      addUnique('route', `${method} ${routePath}`, file, `route ${method} ${routePath}`);
    }
  }

  for (const file of listJsonFiles(path.join(moduleInfo.dir, 'contracts', 'schemas'), '.schema.json')) {
    const raw = readJson(file, toPosix(path.relative(rootDir, file)));
    if (typeof raw.$id === 'string' && raw.$id) {
      addUnique('schema', raw.$id, file, `schema ${raw.$id}`);
    } else {
      addUnique('schema', path.basename(file), file, `schema ${path.basename(file)}`);
    }
  }
  return resources;
}

function findCycle(modules) {
  const byId = new Map(modules.map((module) => [module.id, module]));
  const state = new Map();
  const stack = [];
  const visit = (id) => {
    if (state.get(id) === 1) {
      const start = stack.indexOf(id);
      return [...stack.slice(start), id];
    }
    if (state.get(id) === 2) return null;
    state.set(id, 1);
    stack.push(id);
    for (const dep of byId.get(id)?.requires ?? []) {
      if (!byId.has(dep)) continue;
      const cycle = visit(dep);
      if (cycle) return cycle;
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };
  for (const module of modules) {
    const cycle = visit(module.id);
    if (cycle) return cycle;
  }
  return null;
}

function topologicalSort(modules) {
  const byId = new Map(modules.map((module) => [module.id, module]));
  const placed = new Set();
  const ordered = [];
  const remaining = new Set(modules.map((module) => module.id));
  while (remaining.size > 0) {
    const ready = Array.from(remaining)
      .filter((id) => byId.get(id).requires.every((dep) => placed.has(dep)))
      .sort();
    if (ready.length === 0) break;
    const id = ready[0];
    remaining.delete(id);
    placed.add(id);
    ordered.push(byId.get(id));
  }
  if (remaining.size > 0) {
    const cycle = findCycle(modules);
    fail(
      'MODULE_REQUIRES_CYCLE',
      `Module requires cycle: ${(cycle ?? Array.from(remaining)).join(' -> ')}`,
      { cycle },
    );
  }
  return ordered;
}

export function validateModuleSelection({ rootDir, moduleRoots, enabled, includeResources = true }) {
  const root = path.resolve(rootDir);
  const dirs = discoverModuleDirectories({ rootDir: root, moduleRoots });
  const loaded = dirs.map((dir) => readModuleManifest(root, dir));
  const byId = new Map();
  for (const module of loaded) {
    const existing = byId.get(module.id);
    if (existing) {
      fail(
        'DUPLICATE_MODULE_ID',
        `Duplicate module id ${module.id}: ${existing.manifestPath} and ${module.manifestPath}`,
        { id: module.id, files: [existing.manifestPath, module.manifestPath] },
      );
    }
    byId.set(module.id, module);
  }
  let selectedIds;
  if (enabled === undefined || enabled === null) {
    selectedIds = Array.from(byId.keys()).sort();
  } else {
    if (!Array.isArray(enabled)) {
      fail('MODULE_SELECTION_INVALID', 'enabled must be an array of module ids');
    }
    selectedIds = [];
    for (const id of enabled) {
      if (typeof id !== 'string' || !id) fail('MODULE_SELECTION_INVALID', `Invalid enabled module id: ${String(id)}`);
      if (selectedIds.includes(id)) fail('MODULE_SELECTION_INVALID', `Duplicate enabled module id: ${id}`);
      if (!byId.has(id)) fail('UNKNOWN_MODULE', `Enabled module is not discovered: ${id}`);
      selectedIds.push(id);
    }
  }
  const selectedSet = new Set(selectedIds);
  for (const id of selectedIds) {
    const module = byId.get(id);
    for (const dep of module.requires) {
      if (!byId.has(dep)) {
        fail('UNKNOWN_MODULE_DEPENDENCY', `Module ${id} requires unknown module ${dep}`);
      }
      if (!selectedSet.has(dep)) {
        fail('MISSING_MODULE_DEPENDENCY', `Module ${id} requires ${dep}, which is not enabled`);
      }
      if (dep === id) {
        fail('MODULE_REQUIRES_CYCLE', `Module ${id} cannot require itself`);
      }
    }
  }
  const selected = topologicalSort(selectedIds.map((id) => byId.get(id)));
  if (includeResources) {
    const resourceIndex = new Map();
    for (const module of selected) {
      module.resources = discoverModuleResources(root, module, resourceIndex);
    }
  }
  return { modules: selected, discovered: loaded };
}

function entryImportPath(entryFile, outDir) {
  let relative = toPosix(path.relative(outDir, entryFile));
  if (!relative.startsWith('.')) relative = `./${relative}`;
  return relative.replace(/\.(tsx?|mts|cts)$/, '.js');
}

export function renderModuleRegistries({
  rootDir,
  moduleRoots,
  enabled,
  outDir,
}) {
  const root = path.resolve(rootDir);
  const outputDir = path.resolve(root, outDir);
  const { modules: selected } = validateModuleSelection({ rootDir: root, moduleRoots, enabled });
  const outputs = {};
  const files = [];
  for (const host of KNOWN_HOSTS) {
    const entryKey = HOST_ENTRY[host];
    const lines = [
      '// AUTO-GENERATED by foundation/development/generators. DO NOT EDIT.',
      `// Host: ${host}`,
    ];
    const withEntry = selected.filter((module) => module.entries[entryKey]);
    withEntry.forEach((module, index) => {
      lines.push(
        `import * as module${index} from '${entryImportPath(module.entries[entryKey].file, outputDir)}';`,
      );
    });
    lines.push('');
    if (withEntry.length === 0) {
      lines.push(
        'export const modules: readonly { id: string; requires: readonly string[]; entry: Record<string, never> }[] = [];',
      );
      lines.push('');
      lines.push('export const moduleIds: string[] = [];');
    } else {
      lines.push('export const modules = [');
      withEntry.forEach((module, index) => {
        lines.push(
          `  { id: '${module.id}', requires: ${JSON.stringify(module.requires)}, entry: module${index} },`,
        );
      });
      lines.push('] as const;');
      lines.push('');
      lines.push('export const moduleIds: string[] = modules.map((module) => module.id);');
    }
    lines.push('');
    outputs[host] = lines.join('\n');
    files.push({ host, file: path.join(outputDir, `${host}.ts`), rel: toPosix(path.relative(root, path.join(outputDir, `${host}.ts`))), content: outputs[host] });
  }
  return { modules: selected, outputs, files };
}

export function generateModuleRegistries({
  rootDir,
  moduleRoots,
  enabled,
  outDir,
}) {
  const root = path.resolve(rootDir);
  const outputDir = path.resolve(root, outDir);
  const rendered = renderModuleRegistries({ rootDir: root, moduleRoots, enabled, outDir });
  fs.mkdirSync(outputDir, { recursive: true });
  const staged = [];
  try {
    for (const item of rendered.files) {
      const tmp = `${item.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, item.content, 'utf8');
      staged.push({ ...item, tmp });
    }
    for (const item of staged) {
      fs.renameSync(item.tmp, item.file);
    }
  } catch (error) {
    for (const item of staged) {
      fs.rmSync(item.tmp, { force: true });
    }
    throw error;
  }
  return {
    modules: rendered.modules,
    writes: rendered.files.map((item) => item.rel),
    outputs: rendered.outputs,
  };
}

export function renderProjectManifest({ rootDir, moduleRoots, enabled, baseSchemaDirs }) {
  const root = path.resolve(rootDir);
  const { modules } = validateModuleSelection({ rootDir: root, moduleRoots, enabled, includeResources: true });
  const configuredBase =
    Array.isArray(baseSchemaDirs) && baseSchemaDirs.length > 0
      ? baseSchemaDirs
      : ['foundation/runtime/contracts/schemas'];
  const resolvedBaseSchemaDirs = configuredBase
    .map((dir) => path.resolve(root, dir))
    .filter((dir) => fs.existsSync(dir))
    .map((dir) => toPosix(path.relative(root, dir)));
  return {
    format: 1,
    baseSchemaDirs: resolvedBaseSchemaDirs,
    modules: modules.map((module) => ({
      id: module.id,
      dir: module.relativeDir,
      entries: Object.fromEntries(
        Object.entries(module.entries).map(([key, value]) => [key, value.relative]),
      ),
      requires: module.requires,
      resources: module.resources ?? [],
    })),
  };
}
