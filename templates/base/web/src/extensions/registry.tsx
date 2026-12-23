import type { ComponentType } from 'react';
import { ProcessTimeline } from './ProcessTimeline';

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

export const HOST_API_VERSION = '1';

const registry = new Map<string, ExtensionDefinition>();

function assertManifest(manifest: ExtensionManifest): void {
  if (!/^[a-z][a-z0-9-]*$/.test(manifest.key)) {
    throw new Error(`Invalid extension key: ${manifest.key}`);
  }
  if (manifest.hostApi !== HOST_API_VERSION) {
    throw new Error(
      `Extension ${manifest.key} needs hostApi ${manifest.hostApi}, host is ${HOST_API_VERSION}`,
    );
  }
  if (!manifest.version || !manifest.title || !manifest.description) {
    throw new Error(`Extension ${manifest.key} manifest is incomplete`);
  }
}

export function registerExtension(definition: ExtensionDefinition): void {
  assertManifest(definition.manifest);
  if (registry.has(definition.manifest.key)) {
    throw new Error(`Extension ${definition.manifest.key} is already registered`);
  }
  registry.set(definition.manifest.key, definition);
}

export function getExtensions(): ExtensionDefinition[] {
  return Array.from(registry.values());
}

export function getExtension(key: string): ExtensionDefinition | undefined {
  return registry.get(key);
}

// Build-time registration. Mobile/desktop shells should bundle extensions instead of
// fetching executable JavaScript at runtime.
registerExtension({
  manifest: {
    key: 'process-timeline',
    version: '1.0.0',
    hostApi: HOST_API_VERSION,
    title: '流程时间线（React 扩展页）',
    description:
      '模板覆盖不了的交互：用自定义 React 组件读取平台 API，展示任务与审计时间线。',
    permissions: ['process:read'],
  },
  component: ProcessTimeline,
});
