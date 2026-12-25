import type { ComponentType } from 'react';
import { apiGet, apiPost } from './api.js';
import {
  apiPathSafetyError,
  normalizeExtensionRequestRuleDeclaration,
  type ExtensionRequestRuleDeclaration,
} from '../contracts/allowlists.js';

export type { ExtensionRequestRuleDeclaration } from '../contracts/allowlists.js';

export interface ExtensionManifest {
  key: string;
  version: string;
  hostApi: string;
  title: string;
  description: string;
  permissions?: string[];
}

export interface ExtensionHostApi {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
}

export interface ExtensionDefinition {
  manifest: ExtensionManifest;
  component: ComponentType<{ host: ExtensionHostApi }>;
}

export interface ExtensionRequestRule {
  method: 'GET' | 'POST';
  pattern: RegExp;
  permission: string;
}

export interface ExtensionHostApiOptions {
  requestRules?: readonly ExtensionRequestRuleDeclaration[];
}

export const HOST_API_VERSION = '1';

export const DEFAULT_REQUEST_RULES: ExtensionRequestRule[] = [
  {
    method: 'GET',
    pattern: /^\/api\/processes(?:\/[^/?#]+)?\/?(?:\?.*)?$/,
    permission: 'process:read',
  },
  {
    method: 'GET',
    pattern: /^\/api\/resources\/?(?:\?.*)?$/,
    permission: 'resources:read',
  },
  {
    method: 'GET',
    pattern: /^\/api\/catalog\/?(?:\?.*)?$/,
    permission: 'catalog:read',
  },
  {
    method: 'POST',
    pattern: /^\/api\/processes\/?(?:\?.*)?$/,
    permission: 'process:write',
  },
];

export class ExtensionValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ExtensionValidationError';
    this.code = code;
  }
}

export interface ExtensionRegistry {
  register(definition: ExtensionDefinition): void;
  getExtensions(): ExtensionDefinition[];
  getExtension(key: string): ExtensionDefinition | undefined;
}

export function assertExtensionManifest(manifest: ExtensionManifest): void {
  if (!/^[a-z][a-z0-9-]*$/.test(manifest.key)) {
    throw new ExtensionValidationError('INVALID_EXTENSION_KEY', `Invalid extension key: ${manifest.key}`);
  }
  if (manifest.hostApi !== HOST_API_VERSION) {
    throw new ExtensionValidationError(
      'HOST_API_VERSION_MISMATCH',
      `Extension ${manifest.key} needs hostApi ${manifest.hostApi}, host is ${HOST_API_VERSION}`,
    );
  }
  if (!manifest.version || !manifest.title || !manifest.description) {
    throw new ExtensionValidationError(
      'INCOMPLETE_EXTENSION_MANIFEST',
      `Extension ${manifest.key} manifest is incomplete`,
    );
  }
}

export function createExtensionRegistry(): ExtensionRegistry {
  const registry = new Map<string, ExtensionDefinition>();
  return {
    register(definition: ExtensionDefinition): void {
      assertExtensionManifest(definition.manifest);
      if (registry.has(definition.manifest.key)) {
        throw new ExtensionValidationError(
          'DUPLICATE_EXTENSION',
          `Extension ${definition.manifest.key} is already registered`,
        );
      }
      registry.set(definition.manifest.key, definition);
    },
    getExtensions(): ExtensionDefinition[] {
      return Array.from(registry.values());
    },
    getExtension(key: string): ExtensionDefinition | undefined {
      return registry.get(key);
    },
  };
}

const defaultRegistry = createExtensionRegistry();

export function registerExtension(definition: ExtensionDefinition): void {
  defaultRegistry.register(definition);
}

export function getExtensions(): ExtensionDefinition[] {
  return defaultRegistry.getExtensions();
}

export function getExtension(key: string): ExtensionDefinition | undefined {
  return defaultRegistry.getExtension(key);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isKnownDefaultRule(rule: ExtensionRequestRule): boolean {
  if (!(rule.pattern instanceof RegExp)) return false;
  return DEFAULT_REQUEST_RULES.some(
    (candidate) =>
      candidate.method === rule.method &&
      candidate.permission === rule.permission &&
      candidate.pattern.source === rule.pattern.source &&
      candidate.pattern.flags === rule.pattern.flags,
  );
}

function compileDeclarationRule(raw: unknown, index: number): ExtensionRequestRule {
  try {
    const normalized = normalizeExtensionRequestRuleDeclaration(raw);
    const target = normalized.path ?? normalized.pathPrefix ?? '';
    const base = target.length > 1 && target.endsWith('/') ? target.slice(0, -1) : target;
    const escaped = escapeRegExp(base);
    const pattern = normalized.path
      ? new RegExp(`^${escaped}/?(?:\\?.*)?$`)
      : new RegExp(`^${escaped}(?:/[^?#]*)?(?:\\?[^#]*)?$`);
    return {
      method: normalized.method,
      pattern,
      permission: normalized.permission,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ExtensionValidationError(
      'INVALID_REQUEST_RULE',
      `扩展请求规则 #${index + 1} 无效: ${message}`,
    );
  }
}

function normalizeHostApiRules(
  optionsOrRules:
    | ExtensionHostApiOptions
    | readonly (ExtensionRequestRule | ExtensionRequestRuleDeclaration)[]
    | undefined,
): ExtensionRequestRule[] {
  if (optionsOrRules === undefined) {
    return DEFAULT_REQUEST_RULES.map((rule) => ({
      ...rule,
      pattern: new RegExp(rule.pattern.source, rule.pattern.flags),
    }));
  }
  if (Array.isArray(optionsOrRules)) {
    return optionsOrRules.map((rule, index) => {
      if (rule && typeof rule === 'object' && 'pattern' in rule) {
        const candidate = rule as ExtensionRequestRule;
        if (!isKnownDefaultRule(candidate)) {
          throw new ExtensionValidationError(
            'INVALID_REQUEST_RULE',
            `扩展请求规则 #${index + 1} 不允许注入自定义正则表达式`,
          );
        }
        return {
          method: candidate.method,
          permission: candidate.permission,
          pattern: new RegExp(candidate.pattern.source, candidate.pattern.flags),
        };
      }
      return compileDeclarationRule(rule, index);
    });
  }
  if (!optionsOrRules || typeof optionsOrRules !== 'object') {
    throw new ExtensionValidationError('INVALID_REQUEST_RULE', '扩展 HostAPI 选项必须是对象');
  }
  const options = optionsOrRules as ExtensionHostApiOptions;
  const declarations = options.requestRules ?? [];
  if (!Array.isArray(declarations)) {
    throw new ExtensionValidationError('INVALID_REQUEST_RULE', 'requestRules 必须是数组');
  }
  return [
    ...DEFAULT_REQUEST_RULES.map((rule) => ({
      ...rule,
      pattern: new RegExp(rule.pattern.source, rule.pattern.flags),
    })),
    ...declarations.map((rule, index) => compileDeclarationRule(rule, index)),
  ];
}

export function createHostApi(
  manifest: ExtensionManifest,
  optionsOrRules?: ExtensionHostApiOptions | readonly (ExtensionRequestRule | ExtensionRequestRuleDeclaration)[],
): ExtensionHostApi {
  const rules = normalizeHostApiRules(optionsOrRules);
  const permissions = new Set(manifest.permissions ?? []);
  const assertAllowed = (method: 'GET' | 'POST', path: string): void => {
    const safetyError = apiPathSafetyError(path, { allowQuery: true });
    if (safetyError) {
      throw new Error(`扩展 ${manifest.key} 请求路径被拒绝: ${path} (${safetyError})`);
    }
    const rule = rules.find(
      (candidate) => candidate.method === method && candidate.pattern.test(path),
    );
    if (!rule) {
      throw new Error(`扩展 ${manifest.key} 未声明可访问该接口的权限规则: ${method} ${path}`);
    }
    if (!permissions.has(rule.permission)) {
      throw new Error(`扩展 ${manifest.key} 缺少权限 ${rule.permission}`);
    }
  };
  return {
    get: <T,>(path: string): Promise<T> => {
      assertAllowed('GET', path);
      return apiGet<T>(path);
    },
    post: <T,>(path: string, body: unknown): Promise<T> => {
      assertAllowed('POST', path);
      return apiPost<T>(path, body);
    },
  };
}
