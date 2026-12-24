import fs from 'node:fs';
import path from 'node:path';

export interface AppPathsOptions {
  appRoot: string;
  env?: Record<string, string | undefined>;
}

export interface AppPaths {
  root: string;
  dataDir: string;
  dbPath: string;
  workerDbPath: string;
  generatedDir: string;
  manifestsDir: string;
  cacheDir: string;
  distDir: string;
  webDistDir: string;
  serverDistDir: string;
  workerDistDir: string;
  localKitDistDir: string;
  artifactsDir: string;
}

function resolveOptional(root: string, value: string | undefined): string | undefined {
  if (!value || !value.trim()) return undefined;
  return path.resolve(root, value);
}

export function resolveAppPaths(options: AppPathsOptions): AppPaths {
  const root = path.resolve(options.appRoot);
  const env = options.env ?? process.env;
  const dataDir = resolveOptional(root, env.DEMO_DATA_DIR) ?? path.join(root, 'data');
  const dbPath =
    resolveOptional(root, env.DEMO_DB) ?? path.join(root, 'data', 'demo.sqlite');
  const workerDbPath =
    resolveOptional(root, env.DEMO_WORKER_DB) ??
    path.join(dataDir, 'worker', 'worker.sqlite');
  const distDir = path.join(root, 'dist');
  const webDistDir =
    resolveOptional(root, env.WEB_DIST_DIR ?? env.AINS_WEB_DIST_DIR) ?? path.join(distDir, 'web');
  return {
    root,
    dataDir,
    dbPath,
    workerDbPath,
    generatedDir: path.join(root, '.ains', 'generated'),
    manifestsDir: path.join(root, '.ains', 'manifests'),
    cacheDir: path.join(root, '.ains', 'cache'),
    distDir,
    webDistDir,
    serverDistDir: path.join(distDir, 'server'),
    workerDistDir: path.join(distDir, 'worker'),
    localKitDistDir: path.join(distDir, 'local-kit'),
    artifactsDir: path.join(root, 'artifacts'),
  };
}

export function legacyDataConflictMessage(newDbPath: string, rootDir: string): string | null {
  if (fs.existsSync(newDbPath)) return null;
  const legacyDb = path.join(rootDir, 'templates', 'base', 'data', 'demo.sqlite');
  if (fs.existsSync(legacyDb)) {
    return (
      `检测到历史默认数据目录中的旧库 ${legacyDb}，但新的默认库 ${newDbPath} 不存在。` +
      `为避免静默创建空库，请显式设置 DEMO_DB（复用旧库或迁移到新路径）后再启动。`
    );
  }
  return null;
}
