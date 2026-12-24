import fs from 'node:fs';
import path from 'node:path';
import { contractError } from '../core/errors.js';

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
  'tpl',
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

function containsForbiddenPageLogic(value: unknown, trail: string): void {
  if (typeof value === 'string') {
    if (/<script\b|\beval\s*\(|new\s+Function\b|javascript:/i.test(value)) {
      throw contractError(
        'PAGE_CONTRACT_VIOLATION',
        `Page ${trail} contains executable script content`,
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
      if (['script', 'eval', 'beforeEval', 'runScript', 'expression'].includes(key)) {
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
    const inspectApi = (api: unknown): void => {
      if (typeof api === 'string') {
        if (!allowedApiUrls.has(api)) {
          throw contractError(
            'PAGE_CONTRACT_VIOLATION',
            `Page ${trail} references non-allowlisted data source: ${api}`,
          );
        }
      } else if (api && typeof api === 'object') {
        const url = (api as { url?: unknown }).url;
        if (typeof url === 'string' && !allowedApiUrls.has(url)) {
          throw contractError(
            'PAGE_CONTRACT_VIOLATION',
            `Page ${trail} references non-allowlisted data source: ${url}`,
          );
        }
      }
    };
    if (Object.hasOwn(record, 'api')) inspectApi(record.api);
    for (const [key, child] of Object.entries(record)) {
      if (key === 'api') continue;
      if (typeof child === 'string' && key === 'url' && record.type === 'service') {
        inspectApi(child);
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
