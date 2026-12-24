import type { ComponentType } from 'react';
import { apiGet, apiPost } from './api.js';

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

export function createHostApi(
  manifest: ExtensionManifest,
  rules: ExtensionRequestRule[] = DEFAULT_REQUEST_RULES,
): ExtensionHostApi {
  const permissions = new Set(manifest.permissions ?? []);
  const assertAllowed = (method: 'GET' | 'POST', path: string): void => {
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
