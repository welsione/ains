import fs from 'node:fs';
import path from 'node:path';

export interface GeneratedModuleResource {
  kind: string;
  key: string;
  file: string;
}

export interface GeneratedModuleEntry {
  id: string;
  dir: string;
  entries: Record<string, string>;
  requires: string[];
  resources: GeneratedModuleResource[];
}

export interface GeneratedModuleManifest {
  format: number;
  baseSchemaDirs?: string[];
  modules: GeneratedModuleEntry[];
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
  const pageDirs = moduleDirs
    .flatMap((dir) => [
      path.join(dir, 'frontend', 'pages'),
      path.join(dir, 'contracts', 'pages'),
    ])
    .filter((dir): dir is string => existingDirectory(dir) !== null);
  const serviceDirs = moduleDirs
    .map((dir) => path.join(dir, 'contracts', 'services'))
    .filter((dir): dir is string => existingDirectory(dir) !== null);
  return {
    rootDir: root,
    manifest,
    modules: manifest.modules,
    schemaDirs,
    capabilityDirs,
    workflowDirs,
    pageDirs,
    serviceDirs,
  };
}
