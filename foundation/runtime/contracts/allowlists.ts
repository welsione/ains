export const FORBIDDEN_PAGE_COMPONENT_TYPES = new Set([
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

export const SENSITIVE_API_PREFIXES = [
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

export interface ExtensionRequestRuleDeclaration {
  method: string;
  path?: string;
  pathPrefix?: string;
  permission: string;
}

export interface NormalizedExtensionRequestRule {
  method: 'GET' | 'POST';
  path?: string;
  pathPrefix?: string;
  permission: string;
}

export interface ApiPathSafetyOptions {
  allowQuery?: boolean;
  allowTemplates?: boolean;
  allowMethodPrefix?: boolean;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function queryComponentError(raw: string, label: string): string | null {
  const prefix = label ? `query ${label}` : 'query';
  if (/%25/i.test(raw)) {
    return `${prefix} must not contain repeated URL encoding`;
  }
  const candidates: string[] = [raw];
  let decoded = raw;
  for (let index = 0; index < 4; index += 1) {
    let next: string;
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

function querySafetyError(queryPart: string): string | null {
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

function substituteTemplatePlaceholders(value: string): { value: string } | { error: string } {
  let invalid = false;
  const substituted = value.replace(/\$\{([^{}]*)\}/g, (_match, inner: string) => {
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

export function apiPathSafetyError(
  value: unknown,
  options: ApiPathSafetyOptions = {},
): string | null {
  if (typeof value !== 'string' || value.length === 0) {
    return 'must be a non-empty string';
  }
  if (value !== value.trim()) {
    return 'must not contain surrounding whitespace';
  }
  if (/[\s\u0000-\u001f\u007f]/.test(value)) {
    return 'must not contain whitespace or control characters';
  }
  let working = value;
  if (options.allowMethodPrefix) {
    working = working.replace(/^(?:get|post|put|delete):/i, '');
  }
  if (options.allowTemplates) {
    const substituted = substituteTemplatePlaceholders(working);
    if ('error' in substituted) return substituted.error;
    working = substituted.value;
  } else if (working.includes('{') || working.includes('}')) {
    return 'contains invalid template syntax';
  }
  if (working.includes('\\')) {
    return 'must not contain backslashes';
  }
  if (working.startsWith('//') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(working)) {
    return 'must be a relative /api path without a scheme or host';
  }
  if (working.includes('*')) {
    return 'must not contain wildcards';
  }
  if (/%25/i.test(value) || /%25/i.test(working)) {
    return 'must not contain repeated URL encoding';
  }
  if (working.includes(';')) {
    return 'must not contain semicolon path parameters';
  }
  let pathPart = working;
  let queryPart = '';
  if (working.includes('#')) return 'must not contain a fragment';
  const queryIndex = working.indexOf('?');
  if (queryIndex >= 0) {
    if (!options.allowQuery) return 'must not contain a query or fragment';
    pathPart = working.slice(0, queryIndex);
    queryPart = working.slice(queryIndex + 1);
  }
  if (!pathPart.startsWith('/api/')) {
    return 'must start with /api/';
  }
  if (queryPart) {
    const queryError = querySafetyError(queryPart);
    if (queryError) return queryError;
  }
  const candidates: string[] = [pathPart];
  let decoded = pathPart;
  for (let index = 0; index < 4; index += 1) {
    let next: string;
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
    if (!candidate.startsWith('/api/')) {
      return 'must start with /api/';
    }
    if (candidate.includes('\\') || candidate.includes('*')) {
      return 'contains forbidden path characters';
    }
    if (candidate.includes(';')) {
      return 'must not contain semicolon path parameters';
    }
    if (candidate.includes('//')) {
      return 'must not contain empty path segments';
    }
    const normalized = candidate.length > 1 && candidate.endsWith('/')
      ? candidate.slice(0, -1)
      : candidate;
    const segments = normalized.slice(1).split('/');
    if (segments.length < 2 || segments[0] !== 'api') {
      return 'must include /api/<resource>';
    }
    for (const segment of segments) {
      if (!segment || segment === '.' || segment === '..') {
        return 'must not contain path traversal';
      }
      if (/^:[A-Za-z_][A-Za-z0-9_]*$/.test(segment)) continue;
      if (segment.includes(':')) {
        return 'contains invalid path characters';
      }
      if (!/^[A-Za-z0-9._~@!&'()+,=%-]+$/.test(segment)) {
        return 'contains invalid path characters';
      }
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

export function isSafeApiPath(value: unknown, options: ApiPathSafetyOptions = {}): value is string {
  return apiPathSafetyError(value, options) === null;
}

export function parsePageApiPath(
  value: unknown,
  options: { allowMethodPrefix?: boolean; allowQuery?: boolean; allowTemplates?: boolean } = {},
): { ok: true; path: string; matchPath: string } | { ok: false; error: string } {
  const safetyError = apiPathSafetyError(value, {
    allowMethodPrefix: options.allowMethodPrefix ?? true,
    allowQuery: options.allowQuery ?? true,
    allowTemplates: options.allowTemplates ?? true,
  });
  if (safetyError) return { ok: false, error: safetyError };
  let working = value as string;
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

function segmentPatternMatches(pattern: string, value: string): boolean {
  if (pattern === value) return true;
  if (!pattern.includes('*')) return false;
  const regex = new RegExp(
    `^${pattern.split('*').map(escapeRegExp).join('[^/]+')}$`,
  );
  return regex.test(value);
}

export function pageApiReferenceError(
  value: unknown,
  allowedApiUrls: ReadonlySet<string>,
): string | null {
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

function pageAllowlistPlaceholderError(pathValue: string): string | null {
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

export function normalizePageApiDeclaration(value: unknown): {
  value: string;
} | { error: string } {
  const error = apiPathSafetyError(value, {
    allowQuery: false,
    allowTemplates: true,
    allowMethodPrefix: false,
  });
  if (error) return { error };
  const original = value as string;
  const normalized = original.length > 1 && original.endsWith('/') ? original.slice(0, -1) : original;
  const placeholderError = pageAllowlistPlaceholderError(normalized);
  if (placeholderError) return { error: placeholderError };
  return { value: normalized };
}

export function pageComponentTypeSafetyError(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) {
    return 'must be a non-empty string';
  }
  if (FORBIDDEN_PAGE_COMPONENT_TYPES.has(value.toLowerCase())) {
    return 'is a forbidden dangerous component type';
  }
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(value)) {
    return 'must be a lowercase kebab-case identifier';
  }
  if (FORBIDDEN_PAGE_COMPONENT_TYPES.has(value)) {
    return 'is a forbidden dangerous component type';
  }
  return null;
}

export function permissionSafetyError(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) {
    return 'must be a non-empty string';
  }
  if (!/^[a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)+$/.test(value)) {
    return 'must be a namespaced permission such as records:read';
  }
  return null;
}

export function normalizeExtensionRequestRuleDeclaration(
  raw: unknown,
): NormalizedExtensionRequestRule {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('request rule must be an object');
  }
  const rule = raw as Record<string, unknown>;
  const method = typeof rule.method === 'string' ? rule.method.toUpperCase() : '';
  if (method !== 'GET' && method !== 'POST') {
    throw new Error(`unsupported request method: ${String(rule.method)} (only GET and POST are allowed)`);
  }
  const permissionError = permissionSafetyError(rule.permission);
  if (permissionError) {
    throw new Error(`invalid permission ${String(rule.permission)}: ${permissionError}`);
  }
  const hasPath = rule.path !== undefined;
  const hasPathPrefix = rule.pathPrefix !== undefined;
  if (hasPath === hasPathPrefix) {
    throw new Error('request rule must declare exactly one of path or pathPrefix');
  }
  if (hasPath && typeof rule.path !== 'string') {
    throw new Error('request rule path must be a string');
  }
  if (hasPathPrefix && typeof rule.pathPrefix !== 'string') {
    throw new Error('request rule pathPrefix must be a string');
  }
  const target = (hasPath ? rule.path : rule.pathPrefix) as string;
  const pathError = apiPathSafetyError(target);
  if (pathError) {
    throw new Error(
      `unsafe request rule ${hasPath ? 'path' : 'pathPrefix'} ${String(target)}: ${pathError}`,
    );
  }
  const normalized = target.length > 1 && target.endsWith('/') ? target.slice(0, -1) : target;
  const base = {
    method: method as 'GET' | 'POST',
    permission: rule.permission as string,
  };
  return hasPath
    ? { ...base, path: normalized }
    : { ...base, pathPrefix: normalized };
}
