import fs from 'node:fs';
import path from 'node:path';
import { contractError } from '../core/errors.js';
import {
  normalizePageApiDeclaration,
  pageApiReferenceError,
  pageComponentTypeSafetyError,
} from './allowlists.js';

export const ALLOWED_PAGE_TYPES = new Set([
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
]);

export const ALLOWED_API_URLS = new Set([
  '/api/processes',
  '/api/profile',
  '/api/profile/display-name',
  '/api/orders',
]);

export interface PageValidationOptions {
  allowedTypes?: Set<string>;
  allowedApiUrls?: Set<string>;
}

export function createPageValidationOptions(options: {
  allowedTypes?: Iterable<string>;
  allowedApiUrls?: Iterable<string>;
} = {}): PageValidationOptions {
  const allowedTypes = new Set(ALLOWED_PAGE_TYPES);
  for (const type of options.allowedTypes ?? []) {
    const error = pageComponentTypeSafetyError(type);
    if (error) {
      throw contractError(
        'PAGE_CONTRACT_VIOLATION',
        `Unsafe page component type in allowlist: ${String(type)} (${error})`,
      );
    }
    allowedTypes.add(type);
  }
  const allowedApiUrls = new Set(ALLOWED_API_URLS);
  for (const api of options.allowedApiUrls ?? []) {
    const normalized = normalizePageApiDeclaration(api);
    if ('error' in normalized) {
      throw contractError(
        'PAGE_CONTRACT_VIOLATION',
        `Unsafe page API URL in allowlist: ${String(api)} (${normalized.error})`,
      );
    }
    allowedApiUrls.add(normalized.value);
  }
  return { allowedTypes, allowedApiUrls };
}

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

function isForbiddenPageKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (FORBIDDEN_PAGE_KEYS.has(lower)) return true;
  if (lower.length >= 4 && lower.startsWith('on')) {
    return !ALLOWED_ON_PREFIX_PAGE_KEYS.has(lower);
  }
  return false;
}

function containsForbiddenPageLogic(value: unknown, trail: string): void {
  if (typeof value === 'string') {
    if (/<script\b|\beval\s*\(|new\s+Function\b|javascript:/i.test(value)) {
      throw contractError(
        'PAGE_CONTRACT_VIOLATION',
        `Page ${trail} contains executable script content`,
      );
    }
    if (/<[^>]*[\s/]on\w+\s*=/i.test(value)) {
      throw contractError(
        'PAGE_CONTRACT_VIOLATION',
        `Page ${trail} contains an inline event handler attribute`,
      );
    }
    const expressions = value.matchAll(/\$\{([^}]*)\}/g);
    for (const match of expressions) {
      if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(match[1].trim())) {
        throw contractError(
          'PAGE_CONTRACT_VIOLATION',
          `Page ${trail} contains an arbitrary expression: ${match[0]}`,
        );
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => containsForbiddenPageLogic(item, `${trail}[${index}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (isForbiddenPageKey(key)) {
        throw contractError(
          'PAGE_CONTRACT_VIOLATION',
          `Page ${trail}.${key} is not an allowed configuration key`,
        );
      }
      containsForbiddenPageLogic(child, `${trail}.${key}`);
    }
  }
}

export function validatePageDefinition(raw: unknown, options: PageValidationOptions = {}): void {
  if (!raw || typeof raw !== 'object') {
    throw contractError('PAGE_CONTRACT_VIOLATION', 'Page contract must be an object');
  }
  const allowedTypes = options.allowedTypes ?? ALLOWED_PAGE_TYPES;
  const allowedApiUrls = options.allowedApiUrls ?? ALLOWED_API_URLS;
  for (const type of allowedTypes) {
    const error = pageComponentTypeSafetyError(type);
    if (error) {
      throw contractError(
        'PAGE_CONTRACT_VIOLATION',
        `Unsafe page component type in allowlist: ${String(type)} (${error})`,
      );
    }
  }
  for (const api of allowedApiUrls) {
    const normalized = normalizePageApiDeclaration(api);
    if ('error' in normalized) {
      throw contractError(
        'PAGE_CONTRACT_VIOLATION',
        `Unsafe page API URL in allowlist: ${String(api)} (${normalized.error})`,
      );
    }
  }
  const page = raw as {
    pageId?: unknown;
    schemaVersion?: unknown;
    schema?: { type?: unknown; body?: unknown };
  };
  if (
    typeof page.pageId !== 'string' ||
    !/^[a-z0-9-]+$/.test(page.pageId) ||
    !Number.isInteger(page.schemaVersion) ||
    !page.schema ||
    page.schema.type !== 'page' ||
    !Array.isArray(page.schema.body)
  ) {
    throw contractError('PAGE_CONTRACT_VIOLATION', 'Invalid page contract envelope');
  }

  const inspectResourceValue = (api: unknown, trail: string): void => {
    if (typeof api === 'string') {
      const error = pageApiReferenceError(api, allowedApiUrls);
      if (error) {
        const message = error === 'non-allowlisted data source'
          ? `Page ${trail} references non-allowlisted data source: ${api}`
          : `Page ${trail} references invalid or unsafe data source: ${api} (${error})`;
        throw contractError('PAGE_CONTRACT_VIOLATION', message);
      }
      return;
    }
    if (Array.isArray(api)) {
      api.forEach((item, index) => inspectResourceValue(item, `${trail}[${index}]`));
      return;
    }
    if (api && typeof api === 'object') {
      const record = api as Record<string, unknown>;
      if (Object.hasOwn(record, 'url')) {
        inspectResourceValue(record.url, `${trail}.url`);
      }
    }
  };
  const isResourceKey = (key: string): boolean => {
    const lower = key.toLowerCase();
    return /api$/i.test(key) || lower === 'url' || lower === 'source';
  };
  const walk = (node: unknown, trail: string): void => {
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${trail}[${index}]`));
      return;
    }
    if (!node || typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    if (typeof record.type === 'string' && !allowedTypes.has(record.type)) {
      throw contractError(
        'PAGE_CONTRACT_VIOLATION',
        `Page ${trail} uses unregistered component type: ${record.type}`,
      );
    }
    for (const [key, child] of Object.entries(record)) {
      if (isResourceKey(key)) {
        inspectResourceValue(child, `${trail}.${key}`);
      }
      walk(child, `${trail}.${key}`);
    }
  };

  walk(page.schema.body, 'schema.body');
  containsForbiddenPageLogic(page.schema, 'schema');
}

export interface PageContract {
  pageId: string;
  schemaVersion: number;
  schema: unknown;
}

export function listPageCandidates(pageId: string, pagesDirs: string | string[]): Array<{
  file: string;
  version: number;
}> {
  const dirs = typeof pagesDirs === 'string' ? [pagesDirs] : pagesDirs;
  const candidates: Array<{ file: string; version: number }> = [];
  for (const dir of dirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      const match = name.match(/^(.+)\.page\.v(\d+)\.json$/);
      if (match && match[1] === pageId) {
        candidates.push({ file: path.join(dir, name), version: Number(match[2]) });
      }
    }
  }
  return candidates.sort((a, b) => b.version - a.version || a.file.localeCompare(b.file));
}

export function readPageSchema(
  pageId: string,
  pagesDirs: string | string[],
  options: PageValidationOptions = {},
): PageContract {
  const candidates = listPageCandidates(pageId, pagesDirs);
  if (candidates.length === 0) {
    throw contractError('PAGE_NOT_FOUND', `Page contract not found: ${pageId}`);
  }
  const topVersion = candidates[0].version;
  const sameVersion = candidates.filter((candidate) => candidate.version === topVersion);
  if (sameVersion.length > 1) {
    throw contractError(
      'PAGE_CONTRACT_VIOLATION',
      `Duplicate page contract ${pageId} v${topVersion}: ${sameVersion
        .map((candidate) => candidate.file)
        .join(', ')}`,
    );
  }
  const raw = JSON.parse(fs.readFileSync(candidates[0].file, 'utf8')) as PageContract;
  validatePageDefinition(raw, options);
  return raw;
}
