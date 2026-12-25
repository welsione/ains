import fs from 'node:fs';
import path from 'node:path';
import { createPageValidationOptions, type PageValidationOptions } from './page-contract.js';
import {
  normalizeExtensionRequestRuleDeclaration,
  type ExtensionRequestRuleDeclaration,
  type NormalizedExtensionRequestRule,
} from './allowlists.js';

export interface GeneratedModuleResource {
  kind: string;
  key: string;
  file: string;
}

export interface GeneratedModulePageAllowlist {
  allowedApiUrls?: string[];
  allowedTypes?: string[];
}

export interface GeneratedModuleExtensionRules {
  requestRules?: ExtensionRequestRuleDeclaration[];
}

export interface GeneratedModuleEntry {
  id: string;
  dir: string;
  entries: Record<string, string>;
  requires: string[];
  resources: GeneratedModuleResource[];
  page?: GeneratedModulePageAllowlist;
  extension?: GeneratedModuleExtensionRules;
}

export interface GeneratedModuleManifest {
  format: number;
  baseSchemaDirs?: string[];
  modules: GeneratedModuleEntry[];
}

export interface GeneratedModulePageAssets {
  moduleId: string;
  pageDirs: string[];
  pageIds: string[];
  validationOptions: PageValidationOptions;
}

export interface GeneratedModuleAssets {
  rootDir: string;
  manifest: GeneratedModuleManifest;
  modules: GeneratedModuleEntry[];
  schemaDirs: string[];
  capabilityDirs: string[];
  workflowDirs: string[];
  pageDirs: string[];
  serviceDirs: string[];
  pageModules: GeneratedModulePageAssets[];
  pageValidationOptionsByPageId: Map<string, PageValidationOptions>;
  pageValidationOptionsForPage(pageId: string): PageValidationOptions | undefined;
  extensionRequestRules: NormalizedExtensionRequestRule[];
}

function existingDirectory(dir: string): string | null {
  return fs.existsSync(dir) && fs.statSync(dir).isDirectory() ? dir : null;
}

export function loadGeneratedModuleAssets(
  rootDir: string,
  options: { manifestFile?: string; baseSchemaDirs?: string[] } = {},
): GeneratedModuleAssets {
  const root = path.resolve(rootDir);
  const manifestFile = path.resolve(root, options.manifestFile ?? '.ains/manifests/modules.json');
  if (!fs.existsSync(manifestFile)) {
    throw new Error(
      `缺少模块生成清单 ${path.relative(root, manifestFile)}，请先运行 pnpm generate:contracts`,
    );
  }
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as GeneratedModuleManifest;
  const moduleDirs = manifest.modules.map((module) => path.join(root, module.dir));
  const configuredBase = options.baseSchemaDirs ??
    (manifest.baseSchemaDirs && manifest.baseSchemaDirs.length > 0
      ? manifest.baseSchemaDirs.map((dir) => path.resolve(root, dir))
      : [path.join(root, 'foundation', 'runtime', 'contracts', 'schemas')]);
  const baseSchemaDirs = configuredBase;
  const schemaDirs = [
    ...baseSchemaDirs,
    ...moduleDirs.map((dir) => path.join(dir, 'contracts', 'schemas')),
  ].filter((dir): dir is string => existingDirectory(dir) !== null);
  const capabilityDirs = moduleDirs
    .map((dir) => path.join(dir, 'contracts', 'capabilities'))
    .filter((dir): dir is string => existingDirectory(dir) !== null);
  const workflowDirs = moduleDirs
    .map((dir) => path.join(dir, 'contracts', 'workflows'))
    .filter((dir): dir is string => existingDirectory(dir) !== null);
  const pageValidationOptionsByPageId = new Map<string, PageValidationOptions>();
  const pageModules: GeneratedModulePageAssets[] = [];
  const pageDirs: string[] = [];
  for (const module of manifest.modules) {
    const moduleRoot = path.join(root, module.dir);
    const modulePageDirs = [
      path.join(moduleRoot, 'frontend', 'pages'),
      path.join(moduleRoot, 'contracts', 'pages'),
    ].filter((dir): dir is string => existingDirectory(dir) !== null);
    pageDirs.push(...modulePageDirs);
    const validationOptions = createPageValidationOptions({
      allowedTypes: module.page?.allowedTypes ?? [],
      allowedApiUrls: module.page?.allowedApiUrls ?? [],
    });
    const pageIds = new Set<string>();
    for (const dir of modulePageDirs) {
      for (const name of fs.readdirSync(dir)) {
        const match = name.match(/^(.+)\.page\.v(\d+)\.json$/);
        if (match) pageIds.add(match[1]);
      }
    }
    for (const pageId of pageIds) {
      const existing = pageValidationOptionsByPageId.get(pageId);
      if (existing && existing !== validationOptions) {
        throw new Error(`Duplicate page contract ownership: ${pageId}`);
      }
      pageValidationOptionsByPageId.set(pageId, validationOptions);
    }
    pageModules.push({
      moduleId: module.id,
      pageDirs: modulePageDirs,
      pageIds: Array.from(pageIds).sort(),
      validationOptions,
    });
  }
  const serviceDirs = moduleDirs
    .map((dir) => path.join(dir, 'contracts', 'services'))
    .filter((dir): dir is string => existingDirectory(dir) !== null);
  const extensionRequestRules = manifest.modules.flatMap((module) =>
    (module.extension?.requestRules ?? []).map((rule) =>
      normalizeExtensionRequestRuleDeclaration(rule),
    ),
  );
  return {
    rootDir: root,
    manifest,
    modules: manifest.modules,
    schemaDirs,
    capabilityDirs,
    workflowDirs,
    pageDirs,
    serviceDirs,
    pageModules,
    pageValidationOptionsByPageId,
    pageValidationOptionsForPage: (pageId: string) => pageValidationOptionsByPageId.get(pageId),
    extensionRequestRules,
  };
}
