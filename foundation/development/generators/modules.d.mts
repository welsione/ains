export interface ModuleResource {
  kind: string;
  key: string;
  file: string;
}

export interface ModuleEntry {
  relative: string;
  file: string;
}

export interface ModulePageAllowlist {
  allowedApiUrls: string[];
  allowedTypes: string[];
}

export interface ModuleExtensionRequestRule {
  method: 'GET' | 'POST';
  path?: string;
  pathPrefix?: string;
  permission: string;
}

export interface ModuleExtensionRules {
  requestRules: ModuleExtensionRequestRule[];
}

export interface ModuleInfo {
  id: string;
  dir: string;
  relativeDir: string;
  manifestPath: string;
  entries: Record<string, ModuleEntry>;
  requires: string[];
  hosts?: string[];
  resources?: ModuleResource[];
  page: ModulePageAllowlist;
  extension: ModuleExtensionRules;
}

export class ModuleConfigError extends Error {
  code: string;
  details: Record<string, unknown>;
  constructor(code: string, message: string, details?: Record<string, unknown>);
}

export const MODULE_MANIFEST_FILE: string;
export const ENTRY_KEYS: string[];
export const HOST_ENTRY: Record<'web' | 'server' | 'worker', string>;
export const KNOWN_HOSTS: string[];

export function discoverModuleDirectories(options: {
  rootDir: string;
  moduleRoots: string[];
}): string[];

export function discoverModuleResources(
  rootDir: string,
  moduleInfo: ModuleInfo,
  index?: Map<string, ModuleResource>,
): ModuleResource[];

export function validateModuleSelection(options: {
  rootDir: string;
  moduleRoots: string[];
  enabled?: string[] | null;
  includeResources?: boolean;
}): { modules: ModuleInfo[]; discovered: ModuleInfo[] };

export function renderModuleRegistries(options: {
  rootDir: string;
  moduleRoots: string[];
  enabled?: string[] | null;
  outDir: string;
}): {
  modules: ModuleInfo[];
  outputs: Record<'web' | 'server' | 'worker', string>;
  files: Array<{ host: string; file: string; rel: string; content: string }>;
};

export function generateModuleRegistries(options: {
  rootDir: string;
  moduleRoots: string[];
  enabled?: string[] | null;
  outDir: string;
}): {
  modules: ModuleInfo[];
  writes: string[];
  outputs: Record<'web' | 'server' | 'worker', string>;
};

export function renderProjectManifest(options: {
  rootDir: string;
  moduleRoots: string[];
  enabled?: string[] | null;
  baseSchemaDirs?: string[];
}): {
  format: number;
  baseSchemaDirs: string[];
  modules: Array<{
    id: string;
    dir: string;
    entries: Record<string, string>;
    requires: string[];
    resources: ModuleResource[];
    page: ModulePageAllowlist;
    extension: ModuleExtensionRules;
  }>;
};
