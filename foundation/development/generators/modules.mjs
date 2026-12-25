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


const DEFAULT_PAGE_TYPES = [
  'page',
  'alert',
  'process-state-summary',
  'profile-event-panel',
  'flex',
  'wrapper',
  'panel',
  'form',
  'input-text',
  'input-url',
  'input-textarea',
  'submit',
  'crud',
  'text',
  'mapping',
  'button',
  'operation',
  'service',
];

const DEFAULT_PAGE_API_URLS = [
  '/api/processes',
  '/api/profile',
  '/api/profile/display-name',
  '/api/orders',
];

const FORBIDDEN_PAGE_TYPES = new Set([
  'html',
  'iframe',
  'script',
  'tpl',
  'raw',
  'raw-html',
  'style',
  'object',
  'embed',
  'svg',
  'link',
  'meta',
  'base',
  'web-component',
  'constructor',
  'prototype',
  '__proto__',
  'tostring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  'tolocalestring',
  '__definegetter__',
  '__definesetter__',
  '__lookupgetter__',
  '__lookupsetter__',
]);

const SENSITIVE_API_PREFIXES = [
  '/console',
  '/api/console',
  '/api/tasks',
  '/api/v2/changes',
  '/api/v2/worker-sessions',
  '/api/v2/reconciliation',
  '/api/v2/tasks',
  '/api/v2/instances',
  '/api/v2/audit-events',
  '/api/debug',
];

const FORBIDDEN_PAGE_KEYS = new Set([
  'script',
  'eval',
  'beforeeval',
  'runscript',
  'expression',
  'dangerouslysetinnerhtml',
  '__html',
  'innerhtml',
  'outerhtml',
  'srcdoc',
  '__proto__',
  'constructor',
  'prototype',
]);

const ALLOWED_ON_PREFIX_PAGE_KEYS = new Set([
  'onlyleaf',
  'onlychildren',
]);

function isForbiddenPageKey(key) {
  const lower = key.toLowerCase();
  if (FORBIDDEN_PAGE_KEYS.has(lower)) return true;
  if (lower.length >= 4 && lower.startsWith('on')) {
    return !ALLOWED_ON_PREFIX_PAGE_KEYS.has(lower);
  }
  return false;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function queryComponentError(raw, label) {
  const prefix = label ? `query ${label}` : 'query';
  if (/%25/i.test(raw)) return `${prefix} must not contain repeated URL encoding`;
  const candidates = [raw];
  let decoded = raw;
  for (let index = 0; index < 4; index += 1) {
    let next;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return `${prefix} must use valid URL encoding`;
    }
    if (next === decoded) break;
    decoded = next;
    candidates.push(decoded);
  }
  for (const candidate of candidates) {
    if (/[\u0000-\u001f\u007f\s]/.test(candidate)) {
      return `${prefix} contains whitespace or control characters`;
    }
    if (/[\\;<>"*]/.test(candidate)) {
      return `${prefix} contains invalid characters`;
    }
    if (candidate.includes('..')) {
      return `${prefix} contains path traversal`;
    }
    for (const segment of candidate.split('/')) {
      if (segment === '.' || segment === '..') {
        return `${prefix} contains path traversal`;
      }
    }
    const lower = candidate.toLowerCase();
    for (const sensitive of SENSITIVE_API_PREFIXES) {
      if (lower.includes(sensitive.toLowerCase())) {
        return `${prefix} must not target sensitive console or system routes`;
      }
    }
  }
  return null;
}

function querySafetyError(queryPart) {
  for (const pair of queryPart.split('&')) {
    if (pair === '') continue;
    const equals = pair.indexOf('=');
    const name = equals >= 0 ? pair.slice(0, equals) : pair;
    const value = equals >= 0 ? pair.slice(equals + 1) : '';
    const nameError = queryComponentError(name, 'parameter name');
    if (nameError) return nameError;
    const valueError = queryComponentError(value, 'parameter value');
    if (valueError) return valueError;
  }
  return queryComponentError(queryPart, '');
}

function substituteTemplatePlaceholders(value) {
  let invalid = false;
  const substituted = value.replace(/\$\{([^{}]*)\}/g, (_match, inner) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(inner)) {
      invalid = true;
      return '';
    }
    return 'x';
  });
  if (invalid) return { error: 'contains an invalid template expression' };
  if (substituted.includes('{') || substituted.includes('}')) {
    return { error: 'contains invalid template syntax' };
  }
  return { value: substituted };
}

function apiPathSafetyError(value, options = {}) {
  if (typeof value !== 'string' || value.length === 0) return 'must be a non-empty string';
  if (value !== value.trim()) return 'must not contain surrounding whitespace';
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return 'must not contain whitespace or control characters';
  let working = value;
  if (options.allowMethodPrefix) {
    working = working.replace(/^(?:get|post|put|delete):/i, '');
  }
  if (options.allowTemplates) {
    const substituted = substituteTemplatePlaceholders(working);
    if (substituted.error) return substituted.error;
    working = substituted.value;
  } else if (working.includes('{') || working.includes('}')) {
    return 'contains invalid template syntax';
  }
  if (working.includes('\\')) return 'must not contain backslashes';
  if (working.startsWith('//') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(working)) {
    return 'must be a relative /api path without a scheme or host';
  }
  if (working.includes('*')) return 'must not contain wildcards';
  if (/%25/i.test(value) || /%25/i.test(working)) return 'must not contain repeated URL encoding';
  if (working.includes(';')) return 'must not contain semicolon path parameters';
  let pathPart = working;
  let queryPart = '';
  if (working.includes('#')) return 'must not contain a fragment';
  const queryIndex = working.indexOf('?');
  if (queryIndex >= 0) {
    if (!options.allowQuery) return 'must not contain a query or fragment';
    pathPart = working.slice(0, queryIndex);
    queryPart = working.slice(queryIndex + 1);
  }
  if (!pathPart.startsWith('/api/')) return 'must start with /api/';
  if (queryPart) {
    const queryError = querySafetyError(queryPart);
    if (queryError) return queryError;
  }
  const candidates = [pathPart];
  let decoded = pathPart;
  for (let index = 0; index < 4; index += 1) {
    let next;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return 'must use valid URL encoding';
    }
    if (next === decoded) break;
    decoded = next;
    candidates.push(decoded);
  }
  for (const candidate of candidates) {
    if (candidate.startsWith('//') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(candidate)) {
      return 'must be a relative /api path without a scheme or host';
    }
    if (!candidate.startsWith('/api/')) return 'must start with /api/';
    if (candidate.includes('\\') || candidate.includes('*')) return 'contains forbidden path characters';
    if (candidate.includes(';')) return 'must not contain semicolon path parameters';
    if (candidate.includes('//')) return 'must not contain empty path segments';
    const normalized = candidate.length > 1 && candidate.endsWith('/')
      ? candidate.slice(0, -1)
      : candidate;
    const segments = normalized.slice(1).split('/');
    if (segments.length < 2 || segments[0] !== 'api') return 'must include /api/<resource>';
    for (const segment of segments) {
      if (!segment || segment === '.' || segment === '..') return 'must not contain path traversal';
      if (/^:[A-Za-z_][A-Za-z0-9_]*$/.test(segment)) continue;
      if (segment.includes(':')) return 'contains invalid path characters';
      if (!/^[A-Za-z0-9._~@!&'()+,=%-]+$/.test(segment)) return 'contains invalid path characters';
    }
    const lower = normalized.toLowerCase();
    for (const prefix of SENSITIVE_API_PREFIXES) {
      const sensitive = prefix.toLowerCase();
      if (lower === sensitive || lower.startsWith(`${sensitive}/`)) {
        return 'must not target sensitive console or system routes';
      }
    }
  }
  return null;
}

function parsePageApiPath(value, options = {}) {
  const safetyError = apiPathSafetyError(value, {
    allowMethodPrefix: options.allowMethodPrefix ?? true,
    allowQuery: options.allowQuery ?? true,
    allowTemplates: options.allowTemplates ?? true,
  });
  if (safetyError) return { ok: false, error: safetyError };
  let working = value;
  if (options.allowMethodPrefix ?? true) {
    working = working.replace(/^(?:get|post|put|delete):/i, '');
  }
  const queryIndex = working.indexOf('?');
  const rawPath = queryIndex >= 0 ? working.slice(0, queryIndex) : working;
  const normalizedPath = rawPath.length > 1 && rawPath.endsWith('/')
    ? rawPath.slice(0, -1)
    : rawPath;
  const segments = normalizedPath.slice(1).split('/').map((segment) => {
    if (/^:[A-Za-z_][A-Za-z0-9_]*$/.test(segment)) return '*';
    if (!segment.includes('${')) return segment;
    return segment.replace(/\$\{[^{}]*\}/g, '*');
  });
  return { ok: true, path: normalizedPath, matchPath: `/${segments.join('/')}` };
}

function segmentPatternMatches(pattern, value) {
  if (pattern === value) return true;
  if (!pattern.includes('*')) return false;
  const regex = new RegExp(`^${pattern.split('*').map(escapeRegExp).join('[^/]+')}$`);
  return regex.test(value);
}

function pageApiReferenceError(value, allowedApiUrls) {
  const parsed = parsePageApiPath(value, {
    allowMethodPrefix: true,
    allowQuery: true,
    allowTemplates: true,
  });
  if (!parsed.ok) return parsed.error;
  const refSegments = parsed.matchPath.slice(1).split('/');
  for (const allowed of allowedApiUrls) {
    const parsedAllowed = parsePageApiPath(allowed, {
      allowMethodPrefix: false,
      allowQuery: false,
      allowTemplates: true,
    });
    if (!parsedAllowed.ok) continue;
    const allowedSegments = parsedAllowed.matchPath.slice(1).split('/');
    if (refSegments.length < allowedSegments.length) continue;
    let matched = true;
    for (let index = 0; index < allowedSegments.length; index += 1) {
      if (!segmentPatternMatches(allowedSegments[index], refSegments[index])) {
        matched = false;
        break;
      }
    }
    if (matched) return null;
  }
  return 'non-allowlisted data source';
}

function pageAllowlistPlaceholderError(pathValue) {
  if (!pathValue.includes('${')) return null;
  let sawStaticSegment = false;
  for (const segment of pathValue.slice('/api/'.length).split('/')) {
    if (segment.includes('${')) {
      if (!sawStaticSegment) {
        return 'must not use a root-level placeholder wildcard in allowed API URLs';
      }
    } else if (segment) {
      sawStaticSegment = true;
    }
  }
  return null;
}

function normalizePageApiDeclaration(value) {
  const error = apiPathSafetyError(value, {
    allowQuery: false,
    allowTemplates: true,
    allowMethodPrefix: false,
  });
  if (error) return { error };
  const normalized = value.length > 1 && value.endsWith('/') ? value.slice(0, -1) : value;
  const placeholderError = pageAllowlistPlaceholderError(normalized);
  if (placeholderError) return { error: placeholderError };
  return { value: normalized };
}

function normalizePageApiUrl(value, label, code) {
  const normalized = normalizePageApiDeclaration(value);
  if (normalized.error) fail(code, `${label} is unsafe (${normalized.error}): ${String(value)}`);
  return normalized.value;
}

function normalizePageComponentType(value, label, code) {
  if (FORBIDDEN_PAGE_TYPES.has(String(value).toLowerCase())) {
    fail(code, `${label} uses a forbidden dangerous component type: ${String(value)}`);
  }
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(value)) {
    fail(code, `${label} must be a lowercase kebab-case component type: ${String(value)}`);
  }
  return value;
}

function normalizeExtensionRule(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('MODULE_EXTENSION_RULES_INVALID', `${label} must be an object`);
  }
  const method = typeof value.method === 'string' ? value.method.toUpperCase() : '';
  if (method !== 'GET' && method !== 'POST') {
    fail('MODULE_EXTENSION_RULES_INVALID', `${label} uses unsupported method: ${String(value.method)}`);
  }
  const permission = value.permission;
  if (typeof permission !== 'string' || !/^[a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)+$/.test(permission)) {
    fail('MODULE_EXTENSION_RULES_INVALID', `${label} has invalid permission: ${String(permission)}`);
  }
  const hasPath = value.path !== undefined;
  const hasPathPrefix = value.pathPrefix !== undefined;
  if (hasPath === hasPathPrefix) {
    fail('MODULE_EXTENSION_RULES_INVALID', `${label} must declare exactly one of path or pathPrefix`);
  }
  if (hasPath && typeof value.path !== 'string') {
    fail('MODULE_EXTENSION_RULES_INVALID', `${label} path must be a string`);
  }
  if (hasPathPrefix && typeof value.pathPrefix !== 'string') {
    fail('MODULE_EXTENSION_RULES_INVALID', `${label} pathPrefix must be a string`);
  }
  const target = hasPath ? value.path : value.pathPrefix;
  const pathError = apiPathSafetyError(target);
  if (pathError) {
    fail('MODULE_EXTENSION_RULES_INVALID', `${label} is unsafe (${pathError}): ${String(target)}`);
  }
  const normalized = target.length > 1 && target.endsWith('/') ? target.slice(0, -1) : target;
  return hasPath
    ? { method, path: normalized, permission }
    : { method, pathPrefix: normalized, permission };
}

function normalizeModulePageDeclaration(raw, manifestRel) {
  if (raw.page === undefined) return { allowedApiUrls: [], allowedTypes: [] };
  if (!raw.page || typeof raw.page !== 'object' || Array.isArray(raw.page)) {
    fail('MODULE_PAGE_ALLOWLIST_INVALID', `${manifestRel}: page must be an object`);
  }
  const rawApis = raw.page.allowedApiUrls === undefined ? [] : raw.page.allowedApiUrls;
  if (!Array.isArray(rawApis)) {
    fail('MODULE_PAGE_ALLOWLIST_INVALID', `${manifestRel}: page.allowedApiUrls must be an array`);
  }
  const rawTypes = raw.page.allowedTypes === undefined ? [] : raw.page.allowedTypes;
  if (!Array.isArray(rawTypes)) {
    fail('MODULE_PAGE_ALLOWLIST_INVALID', `${manifestRel}: page.allowedTypes must be an array`);
  }
  const allowedApiUrls = Array.from(new Set(rawApis.map((api, index) =>
    normalizePageApiUrl(api, `${manifestRel}: page.allowedApiUrls[${index}]`, 'MODULE_PAGE_ALLOWLIST_INVALID'),
  ))).sort();
  const allowedTypes = Array.from(new Set(rawTypes.map((type, index) =>
    normalizePageComponentType(type, `${manifestRel}: page.allowedTypes[${index}]`, 'MODULE_PAGE_ALLOWLIST_INVALID'),
  ))).sort();
  return { allowedApiUrls, allowedTypes };
}

function normalizeModuleExtensionDeclaration(raw, manifestRel) {
  if (raw.extension === undefined) return { requestRules: [] };
  if (!raw.extension || typeof raw.extension !== 'object' || Array.isArray(raw.extension)) {
    fail('MODULE_EXTENSION_RULES_INVALID', `${manifestRel}: extension must be an object`);
  }
  const rawRules = raw.extension.requestRules === undefined ? [] : raw.extension.requestRules;
  if (!Array.isArray(rawRules)) {
    fail('MODULE_EXTENSION_RULES_INVALID', `${manifestRel}: extension.requestRules must be an array`);
  }
  return {
    requestRules: rawRules.map((rule, index) =>
      normalizeExtensionRule(rule, `${manifestRel}: extension.requestRules[${index}]`),
    ),
  };
}

function resolveModulePage(module) {
  const allowedApiUrls = new Set((module.page?.allowedApiUrls ?? []).map((api) => {
    const normalized = normalizePageApiDeclaration(api);
    if (normalized.error) {
      fail('PAGE_CONTRACT_VIOLATION', `${module.manifestPath}: unsafe page API ${api} (${normalized.error})`);
    }
    return normalized.value;
  }));
  for (const resource of module.resources ?? []) {
    if (resource.kind !== 'route') continue;
    const match = /^[A-Z]+ (.+)$/.exec(resource.key);
    if (!match) continue;
    const routePath = match[1];
    if (!apiPathSafetyError(routePath)) {
      allowedApiUrls.add(routePath.length > 1 && routePath.endsWith('/') ? routePath.slice(0, -1) : routePath);
    }
    const dynamicIndex = routePath.indexOf('/:');
    if (dynamicIndex > 0) {
      const base = routePath.slice(0, dynamicIndex);
      if (base !== '/api' && !apiPathSafetyError(base)) {
        allowedApiUrls.add(base.length > 1 && base.endsWith('/') ? base.slice(0, -1) : base);
      }
    }
  }
  return {
    allowedApiUrls: Array.from(allowedApiUrls).sort(),
    allowedTypes: Array.from(new Set(module.page?.allowedTypes ?? [])).sort(),
  };
}

function validateGeneratedPage(raw, allowedTypes, allowedApiUrls, file) {
  const violation = (message) => fail('PAGE_CONTRACT_VIOLATION', `${file}: ${message}`);
  if (!raw || typeof raw !== 'object') violation('Page contract must be an object');
  if (
    typeof raw.pageId !== 'string' ||
    !/^[a-z0-9-]+$/.test(raw.pageId) ||
    !Number.isInteger(raw.schemaVersion) ||
    !raw.schema ||
    raw.schema.type !== 'page' ||
    !Array.isArray(raw.schema.body)
  ) {
    violation('Invalid page contract envelope');
  }
  const containsForbidden = (value, trail) => {
    if (typeof value === 'string') {
      if (/<script\b|\beval\s*\(|new\s+Function\b|javascript:/i.test(value)) {
        violation(`Page ${trail} contains executable script content`);
      }
      if (/<[^>]*[\s/]on\w+\s*=/i.test(value)) {
        violation(`Page ${trail} contains an inline event handler attribute`);
      }
      for (const match of value.matchAll(/\$\{([^}]*)\}/g)) {
        if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(match[1].trim())) {
          violation(`Page ${trail} contains an arbitrary expression: ${match[0]}`);
        }
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => containsForbidden(item, `${trail}[${index}]`));
      return;
    }
    if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        if (isForbiddenPageKey(key)) {
          violation(`Page ${trail}.${key} is not an allowed configuration key`);
        }
        containsForbidden(child, `${trail}.${key}`);
      }
    }
  };
  const inspectResourceValue = (api, trail) => {
    if (typeof api === 'string') {
      const error = pageApiReferenceError(api, allowedApiUrls);
      if (error) {
        const message = error === 'non-allowlisted data source'
          ? `Page ${trail} references non-allowlisted data source: ${api}`
          : `Page ${trail} references invalid or unsafe data source: ${api} (${error})`;
        violation(message);
      }
      return;
    }
    if (Array.isArray(api)) {
      api.forEach((item, index) => inspectResourceValue(item, `${trail}[${index}]`));
      return;
    }
    if (api && typeof api === 'object' && Object.hasOwn(api, 'url')) {
      inspectResourceValue(api.url, `${trail}.url`);
    }
  };
  const isResourceKey = (key) => {
    const lower = key.toLowerCase();
    return /api$/i.test(key) || lower === 'url' || lower === 'source';
  };
  const walk = (node, trail) => {
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${trail}[${index}]`));
      return;
    }
    if (!node || typeof node !== 'object') return;
    if (typeof node.type === 'string' && !allowedTypes.has(node.type)) {
      violation(`Page ${trail} uses unregistered component type: ${node.type}`);
    }
    for (const [key, child] of Object.entries(node)) {
      if (isResourceKey(key)) inspectResourceValue(child, `${trail}.${key}`);
      walk(child, `${trail}.${key}`);
    }
  };
  walk(raw.schema.body, 'schema.body');
  containsForbidden(raw.schema, 'schema');
}

function validateModulePages(modules) {
  for (const module of modules) {
    const allowedTypes = new Set(DEFAULT_PAGE_TYPES);
    const allowedApiUrls = new Set(DEFAULT_PAGE_API_URLS);
    for (const type of module.page?.allowedTypes ?? []) {
      if (FORBIDDEN_PAGE_TYPES.has(type.toLowerCase())) {
        fail('PAGE_CONTRACT_VIOLATION', `${module.manifestPath}: unsafe page type ${type}`);
      }
      allowedTypes.add(type);
    }
    for (const api of module.page?.allowedApiUrls ?? []) {
      const normalized = normalizePageApiDeclaration(api);
      if (normalized.error) {
        fail('PAGE_CONTRACT_VIOLATION', `${module.manifestPath}: unsafe page API ${api} (${normalized.error})`);
      }
      allowedApiUrls.add(normalized.value);
    }
    for (const relative of ['frontend/pages', 'contracts/pages']) {
      const dir = path.join(module.dir, relative);
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir).sort()) {
        const match = name.match(/^(.+)\.page\.v(\d+)\.json$/);
        if (!match) continue;
        const file = path.join(dir, name);
        const raw = readJson(file, toPosix(path.relative(module.dir, file)));
        validateGeneratedPage(raw, allowedTypes, allowedApiUrls, toPosix(path.relative(module.dir, file)));
      }
    }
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
  const manifestRel = toPosix(path.relative(rootDir, manifestPath));
  const raw = readJson(manifestPath, manifestRel);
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
  const page = normalizeModulePageDeclaration(raw, manifestRel);
  const extension = normalizeModuleExtensionDeclaration(raw, manifestRel);
  return {
    id: raw.id,
    dir: real,
    relativeDir: toPosix(path.relative(rootDir, real)),
    manifestPath: manifestRel,
    entries,
    requires: requires.sort(),
    hosts,
    page,
    extension,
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
    for (const module of selected) {
      module.page = resolveModulePage(module);
    }
    validateModulePages(selected);
  }
  return { modules: selected, discovered: loaded };
}

function entryImportPath(entryFile, outDir) {
  let relative = toPosix(path.relative(outDir, entryFile));
  if (!relative.startsWith('.')) relative = `./${relative}`;
  return relative.replace(/\.(tsx?|mts|cts)$/, '.js');
}

function resolveWebContributionType(rootDir, outDir) {
  const candidates = [
    'foundation/runtime/web/contributions.ts',
    'foundation/runtime/web/contributions.d.ts',
    'vendor/ains/foundation/runtime/web/contributions.ts',
    'vendor/ains/foundation/runtime/web/contributions.d.ts',
  ];
  for (const relative of candidates) {
    const file = path.join(rootDir, relative);
    if (!fs.existsSync(file)) continue;
    if (file.endsWith('.d.ts')) {
      let specifier = toPosix(path.relative(outDir, file)).replace(/\.d\.ts$/, '.js');
      if (!specifier.startsWith('.')) specifier = `./${specifier}`;
      return specifier;
    }
    return entryImportPath(file, outDir);
  }
  return null;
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
    const webContributionType = host === 'web' && withEntry.length > 0
      ? resolveWebContributionType(root, outputDir)
      : null;
    if (webContributionType) {
      lines.push(`import type { FrontendContribution } from '${webContributionType}';`);
    }
    withEntry.forEach((module, index) => {
      lines.push(
        `import * as module${index} from '${entryImportPath(module.entries[entryKey].file, outputDir)}';`,
      );
    });
    lines.push('');
    if (host === 'web' && withEntry.length > 0) {
      if (!webContributionType) {
        lines.push('type FrontendContribution = { pages?: readonly unknown[]; extensions?: readonly unknown[]; amisRenderers?: readonly unknown[] };');
      }
      lines.push('type AssertWebContribution<T extends FrontendContribution> = T;');
      withEntry.forEach((module, index) => {
        lines.push(`// Web entry "${module.id}" (${module.entries[entryKey].relative}): must export \`contribution\`.`);
        lines.push(`type WebContribution${index} = AssertWebContribution<typeof module${index}.contribution>;`);
      });
      lines.push('');
    }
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
          `  { id: '${module.id}', requires: ${JSON.stringify(module.requires)}, entry: module${index}, page: ${JSON.stringify(module.page)}, extension: ${JSON.stringify(module.extension)} },`,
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
      page: module.page ?? { allowedApiUrls: [], allowedTypes: [] },
      extension: module.extension ?? { requestRules: [] },
    })),
  };
}
