import fs from 'node:fs';
import path from 'node:path';
import { builtinModules } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts'];
const SKIP_DIRECTORIES = new Set([
  'node_modules',
  '.git',
  '.ains',
  'dist',
  'artifacts',
  'coverage',
  'fixtures',
  'vendor',
]);
const DEFAULT_SOURCE_ROOTS = ['foundation', 'modules', 'apps', 'examples', 'tests'];
const BUILTIN_SET = new Set(
  builtinModules.map((name) => name.replace(/^node:/, '')),
);

const WEB_BANNED = ['fastify', 'sqlite3', 'better-sqlite3', 'playwright-core', 'typescript'];
const SERVER_BANNED = ['react', 'react-dom', 'amis'];
const WORKER_BANNED = ['react', 'react-dom', 'amis', 'fastify'];
const CONTRACT_BANNED = ['react', 'react-dom', 'amis', 'fastify', 'sqlite3', 'better-sqlite3'];

const ALLOWED_TARGETS = {
  'runtime-core': ['runtime-core'],
  'runtime-contracts': ['runtime-core', 'runtime-contracts'],
  'runtime-server': ['runtime-core', 'runtime-contracts', 'runtime-server'],
  'runtime-web': ['runtime-core', 'runtime-contracts', 'runtime-web'],
  'runtime-worker': ['runtime-core', 'runtime-contracts', 'runtime-worker'],
  library: ['runtime-core', 'runtime-contracts', 'runtime-server', 'runtime-web', 'runtime-worker', 'library'],
  development: ['development', 'config', 'library'],
  config: ['config', 'development'],
  'host-web': [
    'runtime-core', 'runtime-contracts', 'runtime-web', 'library',
    'module-frontend', 'module-contracts', 'generated-registry', 'generated-leaf', 'host-web',
  ],
  'host-server': [
    'runtime-core', 'runtime-contracts', 'runtime-server', 'library',
    'module-backend', 'module-contracts', 'generated-registry', 'generated-leaf', 'host-server',
  ],
  'host-worker': [
    'runtime-core', 'runtime-contracts', 'runtime-server', 'runtime-worker', 'library',
    'module-workers', 'module-contracts', 'generated-registry', 'generated-leaf', 'host-worker',
  ],
  'module-frontend': [
    'runtime-core', 'runtime-contracts', 'runtime-web', 'library',
    'module-frontend', 'module-contracts', 'generated-leaf',
  ],
  'module-backend': [
    'runtime-core', 'runtime-contracts', 'runtime-server', 'library',
    'module-backend', 'module-contracts', 'module-database', 'generated-leaf',
  ],
  'module-database': [
    'runtime-core', 'runtime-contracts', 'runtime-server', 'library',
    'module-database', 'module-contracts',
  ],
  'module-workers': [
    'runtime-core', 'runtime-contracts', 'runtime-worker', 'library',
    'module-workers', 'module-contracts', 'generated-leaf',
  ],
  'module-contracts': ['runtime-core', 'runtime-contracts', 'module-contracts', 'generated-leaf'],
  'module-other': [
    'runtime-core', 'runtime-contracts', 'runtime-server', 'library',
    'module-backend', 'module-contracts', 'module-database', 'generated-leaf',
  ],
  'generated-registry': [
    'runtime-core', 'runtime-contracts', 'module-frontend', 'module-backend', 'module-workers',
  ],
  'generated-leaf': ['runtime-core', 'runtime-contracts', 'generated-leaf'],
  test: null,
  unknown: null,
};

const HOST_WEB = new Set(['host-web', 'runtime-web', 'module-frontend']);
const HOST_SERVER = new Set(['host-server', 'runtime-server', 'module-backend', 'module-database']);
const HOST_WORKER = new Set(['host-worker', 'runtime-worker', 'module-workers']);

function toPosix(value) {
  return value.split(path.sep).join('/');
}

function isInside(rootDir, candidate) {
  const relative = path.relative(rootDir, candidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function collectSourceFiles(rootDir, sourceRoots) {
  const result = [];
  const roots = sourceRoots.length > 0
    ? sourceRoots
    : DEFAULT_SOURCE_ROOTS.filter((name) => fs.existsSync(path.join(rootDir, name)));
  for (const sourceRoot of roots) {
    const absolute = path.resolve(rootDir, sourceRoot);
    if (!fs.existsSync(absolute)) continue;
    const stack = [absolute];
    while (stack.length > 0) {
      const current = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          if (!SKIP_DIRECTORIES.has(entry.name)) stack.push(full);
          continue;
        }
        if (!entry.isFile()) continue;
        if (!SOURCE_EXTENSIONS.some((extension) => entry.name.endsWith(extension))) continue;
        if (entry.name.endsWith('.d.ts') || entry.name.endsWith('.d.mts') || entry.name.endsWith('.d.cts')) continue;
        result.push(full);
      }
    }
  }
  return Array.from(new Set(result)).sort();
}

function loadCompilerOptions(rootDir, tsconfigPath) {
  const candidate = tsconfigPath ? path.resolve(rootDir, tsconfigPath) : path.join(rootDir, 'tsconfig.json');
  let options = {
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.ESNext,
    jsx: ts.JsxEmit.ReactJSX,
  };
  if (fs.existsSync(candidate)) {
    const read = ts.readConfigFile(candidate, ts.sys.readFile);
    if (!read.error) {
      const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(candidate));
      options = {
        ...options,
        ...parsed.options,
        moduleResolution: parsed.options.moduleResolution ?? ts.ModuleResolutionKind.Bundler,
        allowImportingTsExtensions: true,
      };
    }
  }
  return options;
}

function moduleInfoForFile(rootDir, file, cache) {
  let cursor = path.dirname(file);
  while (isInside(rootDir, cursor) || cursor === rootDir) {
    if (cache.has(cursor)) return cache.get(cursor);
    const manifestPath = path.join(cursor, 'module.json');
    if (fs.existsSync(manifestPath)) {
      let id = path.basename(cursor);
      try {
        const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        if (typeof raw.id === 'string') id = raw.id;
      } catch {
        // Invalid manifests are reported by module manifest validation.
      }
      const info = {
        id,
        dir: cursor,
        relativeDir: toPosix(path.relative(rootDir, cursor)),
      };
      cache.set(cursor, info);
      return info;
    }
    if (cursor === rootDir) break;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  cache.set(cursor, null);
  return null;
}

function classifyFile(rootDir, file, moduleCache) {
  const relative = toPosix(path.relative(rootDir, file));
  const moduleInfo = moduleInfoForFile(rootDir, file, moduleCache);
  if (moduleInfo) {
    const inside = toPosix(path.relative(moduleInfo.dir, file));
    let kind = 'module-other';
    if (inside.startsWith('contracts/')) kind = 'module-contracts';
    else if (inside.startsWith('frontend/')) kind = 'module-frontend';
    else if (inside.startsWith('backend/')) kind = 'module-backend';
    else if (inside.startsWith('workers/')) kind = 'module-workers';
    else if (inside.startsWith('database/')) kind = 'module-database';
    else if (inside.startsWith('tests/')) kind = 'module-test';
    return {
      kind,
      moduleId: moduleInfo.id,
      moduleDir: moduleInfo.relativeDir,
      rel: relative,
      insideModule: inside,
    };
  }
  if (relative.startsWith('foundation/console/backend/')) return { kind: 'runtime-server', rel: relative };
  if (relative.startsWith('foundation/console/contracts/')) return { kind: 'runtime-contracts', rel: relative };
  if (/^(?:foundation\/runtime\/core)\//.test(relative)) return { kind: 'runtime-core', rel: relative };
  if (/^(?:foundation\/runtime\/contracts)\//.test(relative)) return { kind: 'runtime-contracts', rel: relative };
  if (/^(?:foundation\/runtime\/server)\//.test(relative)) return { kind: 'runtime-server', rel: relative };
  if (/^(?:foundation\/runtime\/web)\//.test(relative)) return { kind: 'runtime-web', rel: relative };
  if (/^(?:foundation\/runtime\/worker)\//.test(relative)) return { kind: 'runtime-worker', rel: relative };
  if (/^foundation\/development\//.test(relative)) return { kind: 'development', rel: relative };
  if (/^foundation\/config\//.test(relative)) return { kind: 'config', rel: relative };
  if (/^foundation\/libraries\//.test(relative)) return { kind: 'library', rel: relative };
  if (/^apps\/web\//.test(relative)) {
    return { kind: /\.config\.[cm]?ts$/.test(relative) ? 'config' : 'host-web', rel: relative };
  }
  if (/^apps\/server\//.test(relative)) return { kind: 'host-server', rel: relative };
  if (/^apps\/worker\//.test(relative)) return { kind: 'host-worker', rel: relative };
  if (/^tests\//.test(relative)) return { kind: 'test', rel: relative };
  if (/^\.ains\/generated\/registry\//.test(relative)) return { kind: 'generated-registry', rel: relative };
  if (/^\.ains\/generated\/modules\//.test(relative)) return { kind: 'generated-leaf', rel: relative };
  return { kind: 'unknown', rel: relative };
}

function externalPackageName(specifier) {
  if (specifier.startsWith('@')) {
    const segments = specifier.split('/');
    return segments.slice(0, 2).join('/');
  }
  return specifier.split('/')[0];
}

function isNodeBuiltin(specifier) {
  if (specifier.startsWith('node:')) return true;
  return BUILTIN_SET.has(specifier);
}

function strippedPackage(specifier) {
  return specifier.replace(/^node:/, '');
}

function isTestKind(kind) {
  return kind === 'test' || kind === 'module-test';
}

function bannedFor(role) {
  if (HOST_WEB.has(role.kind)) return [...WEB_BANNED, ...(role.kind === 'module-frontend' ? [] : [])];
  if (HOST_SERVER.has(role.kind)) return SERVER_BANNED;
  if (HOST_WORKER.has(role.kind)) return WORKER_BANNED;
  if (role.kind === 'runtime-contracts' || role.kind === 'module-contracts') return CONTRACT_BANNED;
  if (role.kind === 'runtime-core') return ['react', 'react-dom', 'amis', 'fastify', 'sqlite3', 'better-sqlite3'];
  return [];
}

function externalViolation(sourceRole, specifier) {
  if (isTestKind(sourceRole.kind) || sourceRole.kind === 'development' || sourceRole.kind === 'config') {
    return null;
  }
  const stripped = strippedPackage(specifier);
  if (isNodeBuiltin(specifier)) {
    if (HOST_WEB.has(sourceRole.kind)) {
      return `web layer cannot import Node builtin "${specifier}"`;
    }
    if (sourceRole.kind === 'runtime-core' || sourceRole.kind === 'module-contracts' || sourceRole.kind === 'generated-leaf') {
      return `${sourceRole.kind} cannot import Node builtin "${specifier}"`;
    }
    return null;
  }
  const packageName = externalPackageName(specifier);
  const banned = bannedFor(sourceRole);
  if (banned.includes(packageName) || banned.some((name) => name.endsWith('/') && packageName.startsWith(name))) {
    return `${sourceRole.kind} cannot import "${packageName}"`;
  }
  if (packageName === '@fastify/cors' || packageName === '@fastify/static' || packageName.startsWith('@fastify/')) {
    if (HOST_WEB.has(sourceRole.kind) || HOST_WORKER.has(sourceRole.kind) || sourceRole.kind === 'runtime-contracts' || sourceRole.kind === 'module-contracts' || sourceRole.kind === 'runtime-core') {
      return `${sourceRole.kind} cannot import Fastify package "${packageName}"`;
    }
  }
  return null;
}

function publicEntryMatches(targetRole, expectedEnvironment) {
  const publicFile = `${targetRole.moduleDir}/${expectedEnvironment}/public.ts`;
  return targetRole.rel === publicFile;
}

function privateImportViolation(sourceRole, targetRole) {
  if (isTestKind(sourceRole.kind) || isTestKind(targetRole.kind) || sourceRole.kind === 'unknown' || targetRole.kind === 'unknown') {
    return null;
  }
  if (!targetRole.moduleId) return null;
  if (sourceRole.kind === 'generated-registry') return null;
  if (sourceRole.moduleId === targetRole.moduleId) return null;
  if (targetRole.kind === 'module-contracts') return null;
  if (sourceRole.kind === 'module-frontend' && targetRole.kind === 'module-frontend' && publicEntryMatches(targetRole, 'frontend')) {
    return null;
  }
  if ((sourceRole.kind === 'module-backend' || sourceRole.kind === 'module-database') && targetRole.kind === 'module-backend' && publicEntryMatches(targetRole, 'backend')) {
    return null;
  }
  if (sourceRole.kind === 'module-workers' && targetRole.kind === 'module-workers' && publicEntryMatches(targetRole, 'workers')) {
    return null;
  }
  if (sourceRole.kind === 'host-web' && targetRole.kind === 'module-frontend' && publicEntryMatches(targetRole, 'frontend')) {
    return null;
  }
  if (sourceRole.kind === 'host-server' && targetRole.kind === 'module-backend' && publicEntryMatches(targetRole, 'backend')) {
    return null;
  }
  if (sourceRole.kind === 'host-worker' && targetRole.kind === 'module-workers' && publicEntryMatches(targetRole, 'workers')) {
    return null;
  }
  return `private import from module ${sourceRole.moduleId ?? 'host'} into module ${targetRole.moduleId} is not allowed: ${targetRole.rel}`;
}

function layerViolation(sourceRole, targetRole) {
  if (isTestKind(sourceRole.kind) || targetRole.kind === 'unknown' || sourceRole.kind === 'unknown') return null;
  if (isTestKind(targetRole.kind)) return null;
  if (targetRole.kind === 'generated-registry' && sourceRole.kind !== 'generated-registry' && !['host-web', 'host-server', 'host-worker', 'config', 'test'].includes(sourceRole.kind)) {
    return `generated registry cannot be imported by ${sourceRole.kind}`;
  }
  if (sourceRole.kind === 'runtime-core' && targetRole.kind !== 'runtime-core') {
    return `runtime-core cannot depend on ${targetRole.kind}`;
  }
  if (sourceRole.kind === 'runtime-contracts' && !['runtime-core', 'runtime-contracts'].includes(targetRole.kind)) {
    return `runtime-contracts cannot depend on ${targetRole.kind}`;
  }
  if (sourceRole.kind === 'development' && !['development', 'config', 'library'].includes(targetRole.kind)) {
    return `development tooling cannot depend on ${targetRole.kind}`;
  }
  if (targetRole.kind === 'development' && !['development', 'config', 'library'].includes(sourceRole.kind)) {
    return `${sourceRole.kind} cannot depend on development tooling`;
  }
  if (sourceRole.kind === 'runtime-server' && !['runtime-core', 'runtime-contracts', 'runtime-server'].includes(targetRole.kind)) {
    return `runtime-server cannot depend on ${targetRole.kind}`;
  }
  if (sourceRole.kind === 'runtime-web' && !['runtime-core', 'runtime-contracts', 'runtime-web'].includes(targetRole.kind)) {
    return `runtime-web cannot depend on ${targetRole.kind}`;
  }
  if (sourceRole.kind === 'runtime-worker' && !['runtime-core', 'runtime-contracts', 'runtime-worker'].includes(targetRole.kind)) {
    return `runtime-worker cannot depend on ${targetRole.kind}`;
  }
  if (sourceRole.kind === 'library' && !['runtime-core', 'runtime-contracts', 'runtime-server', 'runtime-web', 'runtime-worker', 'library'].includes(targetRole.kind)) {
    return `foundation library cannot depend on ${targetRole.kind}`;
  }
  if (sourceRole.kind.startsWith('module-') && targetRole.kind.startsWith('module-')) {
    if (targetRole.kind === 'module-contracts') return null;
    const sameModule = sourceRole.moduleId === targetRole.moduleId;
    if (sameModule) {
      const allowedSame = {
        'module-frontend': ['module-frontend'],
        'module-backend': ['module-backend', 'module-database'],
        'module-database': ['module-database'],
        'module-workers': ['module-workers'],
        'module-contracts': ['module-contracts'],
        'module-other': ['module-backend', 'module-database'],
      }[sourceRole.kind] ?? [];
      if (!allowedSame.includes(targetRole.kind)) {
        return `${sourceRole.kind} cannot depend on ${targetRole.kind} in the same module`;
      }
      return null;
    }
    if (sourceRole.kind === 'module-frontend' && targetRole.kind === 'module-frontend') return null;
    if ((sourceRole.kind === 'module-backend' || sourceRole.kind === 'module-database') && targetRole.kind === 'module-backend') return null;
    if (sourceRole.kind === 'module-workers' && targetRole.kind === 'module-workers') return null;
    if (sourceRole.kind === 'module-contracts' && targetRole.kind === 'module-contracts') return null;
    return `${sourceRole.kind} cannot depend on ${targetRole.kind}`;
  }
  if (sourceRole.kind === 'module-contracts' && targetRole.kind !== 'module-contracts' && !['runtime-core', 'runtime-contracts', 'generated-leaf'].includes(targetRole.kind)) {
    return `module contracts cannot depend on ${targetRole.kind}`;
  }
  if (sourceRole.kind === 'generated-leaf' && !['runtime-core', 'runtime-contracts', 'generated-leaf'].includes(targetRole.kind)) {
    return `generated contract leaf cannot depend on ${targetRole.kind}`;
  }
  if (sourceRole.kind === 'generated-registry') {
    if (!['module-frontend', 'module-backend', 'module-workers', 'runtime-core', 'runtime-contracts'].includes(targetRole.kind)) {
      return `generated registry cannot depend on ${targetRole.kind}`;
    }
    return null;
  }
  if (sourceRole.kind.startsWith('host-')) {
    if (targetRole.kind.startsWith('module-') && targetRole.kind !== 'module-contracts') {
      const hostEnvironment = sourceRole.kind === 'host-web' ? 'frontend' : sourceRole.kind === 'host-server' ? 'backend' : 'workers';
      const expectedKind = sourceRole.kind === 'host-web' ? 'module-frontend' : sourceRole.kind === 'host-server' ? 'module-backend' : 'module-workers';
      if (targetRole.kind !== expectedKind || !publicEntryMatches(targetRole, hostEnvironment)) {
        return `host ${sourceRole.kind} cannot depend on ${targetRole.kind}`;
      }
      return null;
    }
    if (targetRole.kind === 'generated-registry') {
      const hostName = sourceRole.kind.replace('host-', '');
      if (!targetRole.rel.endsWith(`/${hostName}.ts`) && !targetRole.rel.endsWith(`/${hostName}.js`)) {
        return `host ${sourceRole.kind} cannot import registry for another host: ${targetRole.rel}`;
      }
    }
  }
  const allowed = ALLOWED_TARGETS[sourceRole.kind];
  if (allowed && !allowed.includes(targetRole.kind)) {
    // Cross-module public entries were already handled above.
    if (sourceRole.kind.startsWith('module-') && targetRole.kind.startsWith('module-') && targetRole.kind === 'module-contracts') return null;
    return `${sourceRole.kind} cannot depend on ${targetRole.kind}`;
  }
  return null;
}

function extractSpecifiers(file, content) {
  const scriptKind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, scriptKind);
  const specifiers = [];
  const add = (specifier, kind, typeOnly = false) => {
    specifiers.push({ specifier, kind, typeOnly });
  };
  const stringOf = (node) =>
    node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null;
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      const value = stringOf(node.moduleSpecifier);
      if (value !== null) {
        const clause = node.importClause;
        const typeOnly = Boolean(clause?.isTypeOnly);
        add(value, 'import', typeOnly);
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const value = stringOf(node.moduleSpecifier);
      if (value !== null) add(value, 're-export', Boolean(node.isTypeOnly));
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const value = stringOf(node.moduleReference.expression);
      if (value !== null) add(value, 'import-equals');
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      const value = stringOf(node.argument.literal);
      if (value !== null) add(value, 'import-type', true);
    } else if (ts.isCallExpression(node)) {
      const expression = node.expression;
      const isDynamic = expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(expression) && expression.text === 'require';
      if (isDynamic || isRequire) {
        const first = node.arguments[0];
        const value = stringOf(first);
        if (value !== null) {
          add(value, isDynamic ? 'dynamic-import' : 'require');
        } else {
          specifiers.push({ specifier: null, kind: isDynamic ? 'dynamic-import' : 'require', unauditable: true });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specifiers;
}

function findCycles(graph) {
  const cycles = [];
  const seenKeys = new Set();
  const state = new Map();
  const stack = [];
  const visit = (node) => {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      if (!graph.has(next)) continue;
      if (state.get(next) === 1) {
        const index = stack.indexOf(next);
        const cycle = [...stack.slice(index), next];
        const key = [...new Set(cycle)].sort().join('|');
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          cycles.push(cycle);
        }
      } else if (!state.has(next)) {
        visit(next);
      }
    }
    stack.pop();
    state.set(node, 2);
  };
  for (const node of Array.from(graph.keys()).sort()) {
    if (!state.has(node)) visit(node);
  }
  return cycles;
}

export function checkArchitecture(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const sourceRoots = options.sourceRoots ?? [];
  const compilerOptions = loadCompilerOptions(rootDir, options.tsconfig);
  const files = collectSourceFiles(rootDir, sourceRoots);
  const fileSet = new Set(files);
  const moduleCache = new Map();
  const roles = new Map();
  for (const file of files) {
    roles.set(file, classifyFile(rootDir, file, moduleCache));
  }
  const issues = [];
  const graph = new Map();
  const addIssue = (code, message, details = {}) => {
    issues.push({ code, message, ...details });
  };

  for (const file of files) {
    const sourceRole = roles.get(file);
    let content;
    try {
      content = fs.readFileSync(file, 'utf8');
    } catch (error) {
      addIssue('READ_ERROR', `Cannot read ${sourceRole.rel}: ${error instanceof Error ? error.message : String(error)}`, { file: sourceRole.rel });
      continue;
    }
    const specifiers = extractSpecifiers(file, content);
    for (const entry of specifiers) {
      if (entry.unauditable) {
        addIssue(
          'UNAUDITABLE_DYNAMIC_IMPORT',
          `${sourceRole.rel} uses an unauditable ${entry.kind}() path; only string literals are allowed`,
          { file: sourceRole.rel, kind: entry.kind },
        );
        continue;
      }
      const specifier = entry.specifier;
      const isRelative = specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/');
      if (isRelative) {
        const lexical = path.resolve(path.dirname(file), specifier);
        if (!isInside(rootDir, lexical) && lexical !== rootDir) {
          addIssue(
            'PATH_ESCAPE',
            `${sourceRole.rel} imports outside the project root via "${specifier}"`,
            { file: sourceRole.rel, specifier, target: lexical },
          );
          continue;
        }
      }
      const resolution = ts.resolveModuleName(specifier, file, compilerOptions, ts.sys);
      const resolved = resolution.resolvedModule?.resolvedFileName;
      if (!resolved) {
        if (isRelative) {
          const lexical = path.resolve(path.dirname(file), specifier);
          const assetStat = fs.lstatSync(lexical, { throwIfNoEntry: false });
          if (assetStat?.isFile() && isInside(rootDir, lexical)) {
            continue;
          }
          addIssue(
            'UNRESOLVED_IMPORT',
            `${sourceRole.rel} has an unresolved relative import "${specifier}"`,
            { file: sourceRole.rel, specifier },
          );
          continue;
        }
        const extViolation = externalViolation(sourceRole, specifier);
        if (extViolation) {
          addIssue('CROSS_LAYER', `${sourceRole.rel}: ${extViolation}`, { file: sourceRole.rel, specifier });
        }
        continue;
      }
      if (toPosix(resolved).includes('/node_modules/')) {
        const extViolation = externalViolation(sourceRole, specifier);
        if (extViolation) {
          addIssue('CROSS_LAYER', `${sourceRole.rel}: ${extViolation}`, { file: sourceRole.rel, specifier, target: resolved });
        }
        continue;
      }
      const targetPath = path.resolve(resolved);
      if (!isInside(rootDir, targetPath)) {
        addIssue(
          'PATH_ESCAPE',
          `${sourceRole.rel} resolves outside the project root via "${specifier}"`,
          { file: sourceRole.rel, specifier, target: toPosix(path.relative(rootDir, targetPath)) },
        );
        continue;
      }
      const targetRole = roles.get(targetPath) ?? classifyFile(rootDir, targetPath, moduleCache);
      const extViolation = externalViolation(sourceRole, specifier);
      if (extViolation) {
        addIssue('CROSS_LAYER', `${sourceRole.rel}: ${extViolation}`, { file: sourceRole.rel, specifier });
      }
      const privateViolation = privateImportViolation(sourceRole, targetRole);
      if (privateViolation) {
        addIssue('PRIVATE_IMPORT', `${sourceRole.rel}: ${privateViolation}`, {
          file: sourceRole.rel,
          specifier,
          target: targetRole.rel,
        });
      }
      const targetLayerViolation = layerViolation(sourceRole, targetRole);
      if (targetLayerViolation) {
        addIssue('CROSS_LAYER', `${sourceRole.rel} -> ${targetRole.rel}: ${targetLayerViolation}`, {
          file: sourceRole.rel,
          specifier,
          target: targetRole.rel,
          kind: entry.kind,
        });
      }
      if (fileSet.has(targetPath) && !isTestKind(sourceRole.kind)) {
        const edges = graph.get(file) ?? [];
        if (!edges.includes(targetPath)) edges.push(targetPath);
        graph.set(file, edges);
      }
    }
  }

  for (const cycle of findCycles(graph)) {
    const labels = cycle.map((file) => toPosix(path.relative(rootDir, file)));
    addIssue(
      'CIRCULAR_IMPORT',
      `Circular import chain: ${labels.join(' -> ')}`,
      { chain: labels, files: labels },
    );
  }

  return {
    ok: issues.length === 0,
    issues,
    filesChecked: files.length,
    rootDir,
  };
}

export function formatArchitectureIssues(result) {
  return result.issues
    .map((issue) => `[${issue.code}] ${issue.message}${issue.target ? ` (target: ${issue.target})` : ''}`)
    .join('\n');
}

export function assertArchitecture(options = {}) {
  const result = checkArchitecture(options);
  if (!result.ok) {
    const error = new Error(`Architecture check failed:\n${formatArchitectureIssues(result)}`);
    error.result = result;
    throw error;
  }
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const sourceRoots = process.argv.slice(2);
  try {
    const result = assertArchitecture({
      rootDir: process.cwd(),
      ...(sourceRoots.length > 0 ? { sourceRoots } : {}),
    });
    console.log(`Architecture check passed (${result.filesChecked} files)`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
