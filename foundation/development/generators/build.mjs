import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = process.cwd();
const scriptDir = path.dirname(fileURLToPath(import.meta.url));

function copyConsoleFrontendAssets(rootDir, targetDir) {
  const basePrefix = fs.existsSync(path.join(rootDir, 'foundation/console/frontend/index.html'))
    ? 'foundation/console/frontend'
    : 'vendor/ains/foundation/console/frontend';
  for (const name of ['index.html', 'console.css', 'console.js']) {
    const relative = `${basePrefix}/${name}`;
    const source = path.join(rootDir, relative);
    if (!fs.existsSync(source)) throw new Error(`Missing console asset: ${relative}`);
    const destination = path.join(targetDir, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
  }
}

function toPosix(value) {
  return value.split(path.sep).join('/');
}

function removeTarget(targetDir) {
  const relative = toPosix(path.relative(root, targetDir));
  if (!relative.startsWith('dist/')) {
    throw new Error(`Refuse to clean non-build target: ${targetDir}`);
  }
  if (fs.lstatSync(path.join(root, 'dist'), { throwIfNoEntry: false })?.isSymbolicLink()
      || fs.lstatSync(targetDir, { throwIfNoEntry: false })?.isSymbolicLink()
      || fs.existsSync(path.join(targetDir, 'app/data'))) {
    throw new Error('Refuse to replace linked output or persistent app/data in ' + targetDir);
  }
  fs.rmSync(targetDir, { recursive: true, force: true });
}

function installedVersion(pkg) {
  const packageFile = path.join(root, 'node_modules', pkg, 'package.json');
  if (!fs.existsSync(packageFile)) {
    throw new Error(`Missing installed dependency for artifact declaration: ${pkg}`);
  }
  return JSON.parse(fs.readFileSync(packageFile, 'utf8')).version;
}

function compileEntry(entryRel, outDir) {
  const options = {
    target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ['lib.es2023.d.ts'],
    types: ['node'],
    strict: true,
    skipLibCheck: true,
    esModuleInterop: true,
    allowSyntheticDefaultImports: true,
    resolveJsonModule: true,
    rootDir: root,
    outDir,
    noEmitOnError: true,
    declaration: false,
    sourceMap: false,
    removeComments: true,
    newLine: ts.NewLineKind.LineFeed,
  };
  const program = ts.createProgram([path.join(root, entryRel)], options);
  const emit = program.emit();
  const diagnostics = ts
    .getPreEmitDiagnostics(program)
    .concat(emit.diagnostics)
    .filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);
  if (diagnostics.length > 0) {
    const messages = diagnostics.map((diagnostic) => {
      const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');
      if (!diagnostic.file || diagnostic.start === undefined) return message;
      const position = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
      return `${path.relative(root, diagnostic.file.fileName)}:${position.line + 1}:${position.character + 1} ${message}`;
    });
    throw new Error(`Compilation failed for ${entryRel}:\n${messages.join('\n')}`);
  }
  if (emit.emitSkipped) throw new Error(`Emit skipped for ${entryRel}`);
}

function copyRuntimeResources(appDir) {
  const manifestFile = path.join(root, '.ains/manifests/modules.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const copy = (relative) => {
    const source = path.join(root, relative);
    if (!fs.existsSync(source)) {
      throw new Error(`Missing runtime resource: ${relative}`);
    }
    const destination = path.join(appDir, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
  };
  copy('.ains/manifests/modules.json');
  const foundationSchemaPrefix = fs.existsSync(path.join(root, 'foundation/runtime/contracts/schemas'))
    ? 'foundation/runtime/contracts/schemas'
    : 'vendor/ains/foundation/runtime/contracts/schemas';
  const foundationSchemas = path.join(root, foundationSchemaPrefix);
  for (const name of fs.readdirSync(foundationSchemas).sort()) {
    if (name.endsWith('.schema.json')) {
      copy(`${foundationSchemaPrefix}/${name}`);
    }
  }
  for (const module of manifest.modules) {
    for (const resource of module.resources ?? []) {
      if (['page', 'capability', 'workflow', 'schema'].includes(resource.kind)) {
        copy(resource.file);
      }
    }
  }
  const generatedManifest = path.join(appDir, 'generated', 'manifests', 'modules.json');
  fs.mkdirSync(path.dirname(generatedManifest), { recursive: true });
  fs.renameSync(path.join(appDir, '.ains/manifests/modules.json'), generatedManifest);
  fs.rmSync(path.join(appDir, '.ains'), { recursive: true, force: true });
}

function walkJs(dir, callback) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJs(full, callback);
    else if (entry.isFile() && entry.name.endsWith('.js')) callback(full);
  }
}

function pruneGeneratedFolder(appDir) {
  const generated = path.join(appDir, '.ains', 'generated');
  if (fs.existsSync(generated)) {
    const registry = path.join(generated, 'registry');
    if (fs.existsSync(registry)) {
      const destination = path.join(appDir, 'generated', 'registry');
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.renameSync(registry, destination);
      for (const file of fs.readdirSync(destination)) {
        if (!file.endsWith('.js')) continue;
        const full = path.join(destination, file);
        const rewritten = fs
          .readFileSync(full, 'utf8')
          .replace(/\.\.\/\.\.\/\.\.\/(modules|examples|vendor)\//g, '../../$1/');
        fs.writeFileSync(full, rewritten, 'utf8');
      }
    }
  }
  fs.rmSync(path.join(appDir, '.ains'), { recursive: true, force: true });
  walkJs(appDir, (file) => {
    const content = fs.readFileSync(file, 'utf8');
    if (!content.includes('.ains/generated/')) return;
    fs.writeFileSync(file, content.replaceAll('.ains/generated/', 'generated/'), 'utf8');
  });
}

function writePackage(targetDir, name, dependencies) {
  const packageJson = {
    name,
    version: '0.1.0',
    private: true,
    type: 'module',
    scripts: { start: 'node main.js' },
    dependencies: Object.fromEntries(
      Object.keys(dependencies)
        .sort()
        .map((dependency) => [dependency, installedVersion(dependency)]),
    ),
  };
  fs.writeFileSync(
    path.join(targetDir, 'package.json'),
    `${JSON.stringify(packageJson, null, 2)}\n`,
  );
}

function writeLauncher(targetDir, entryRel) {
  const content = `import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), 'app');
const deployment = path.dirname(appRoot);
const excluded = path.basename(path.dirname(deployment)) === 'dist' ? path.dirname(deployment) : deployment;
const dataDir = process.env.DEMO_DATA_DIR;
if (!dataDir || !path.isAbsolute(dataDir)) {
  throw new Error('Set DEMO_DATA_DIR to an absolute persistent directory outside the deployment.');
}
process.env.DEMO_DB ??= path.join(dataDir, 'demo.sqlite');
for (const location of [dataDir, process.env.DEMO_DB, process.env.DEMO_WORKER_DB].filter(Boolean)) {
  const relative = path.relative(excluded, location);
  if (!path.isAbsolute(location) || !(relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))) {
    throw new Error('Use absolute data paths outside the deployment.');
  }
}
process.env.AINS_APP_ROOT ??= appRoot;
process.env.AINS_MODULE_MANIFEST ??= 'generated/manifests/modules.json';
await import(${JSON.stringify(`./app/${entryRel.replace(/\.ts$/, '.js')}`)});
`;
  fs.writeFileSync(path.join(targetDir, 'main.js'), content);
}

function writeReadme(targetDir, kind) {
  const common = `# AINS ${kind} artifact

编译产物运行目录，不依赖源码树、\`.ains\` 或 tsx。

## 启动

\`\`\`bash
pnpm install --prod --ignore-workspace
export DEMO_DATA_DIR="$HOME/ains-data/my-app"
node main.js
\`\`\`

## 配置

| 变量 | 默认 | 作用 |
|---|---|---|
| \`PORT\` | 8787 | API/静态页面监听端口 |
| \`HOST\` | 127.0.0.1 | 监听地址 |
| \`DEMO_DB\` | <DEMO_DATA_DIR>/demo.sqlite | 平台 SQLite 数据库路径 |
| \`DEMO_DATA_DIR\` | 必填 | 部署目录外的持久化绝对路径 |
${kind === 'worker' ? '| `DEMO_WORKER_DB` | <DEMO_DATA_DIR>/worker/worker.sqlite | Worker 回执 SQLite |\n| `PLATFORM_URL` | http://127.0.0.1:8787 | 平台 API 地址 |\n' : "| `WEB_DIST_DIR` | <appRoot>/dist/web | 静态 Web 根目录 |\n| `AINS_SERVE_STATIC` | true | 设为 false 时仅提供 API |\n"}
`;
  const consoleGuide = kind === 'server' ? [
    '## 本机只读控制台',
    '',
    '配置好 DEMO_DATA_DIR 后使用 AINS_CONSOLE_ENABLED=true node main.js 启动。',
    '打开 http://127.0.0.1:9090/_ains/ 并从日志提示的临时文件读取令牌。默认关闭。',
    '可用 AINS_CONSOLE_PORT 和 AINS_CONSOLE_PATH 修改端口与路径。仅限本机，禁止公网发布。',
    '',
  ].join('\n') : '';
  fs.writeFileSync(path.join(targetDir, 'README.md'), common + consoleGuide);
}

function buildServer() {
  const targetDir = path.join(root, 'dist', 'server');
  removeTarget(targetDir);
  const appDir = path.join(targetDir, 'app');
  fs.mkdirSync(appDir, { recursive: true });
  compileEntry('apps/server/src/main.ts', appDir);
  pruneGeneratedFolder(appDir);
  copyRuntimeResources(appDir);
  copyConsoleFrontendAssets(root, appDir);
  writePackage(targetDir, 'ains-server-artifact', {
    fastify: true,
    '@fastify/cors': true,
    '@fastify/static': true,
    ajv: true,
    'ajv-formats': true,
  });
  writeLauncher(targetDir, 'apps/server/src/main.ts');
  writeReadme(targetDir, 'server');
  return { target: 'server', files: countFiles(targetDir) };
}

function buildWorker() {
  const targetDir = path.join(root, 'dist', 'worker');
  removeTarget(targetDir);
  const appDir = path.join(targetDir, 'app');
  fs.mkdirSync(appDir, { recursive: true });
  compileEntry('apps/worker/src/main.ts', appDir);
  pruneGeneratedFolder(appDir);
  copyRuntimeResources(appDir);
  writePackage(targetDir, 'ains-worker-artifact', {
    ajv: true,
    'ajv-formats': true,
  });
  writeLauncher(targetDir, 'apps/worker/src/main.ts');
  writeReadme(targetDir, 'worker');
  return { target: 'worker', files: countFiles(targetDir) };
}

function buildWeb() {
  const result = spawnSync(
    process.execPath,
    [
      path.join(root, 'node_modules/vite/bin/vite.js'),
      'build',
      '--config',
      'apps/web/vite.config.ts',
    ],
    { cwd: root, stdio: 'inherit' },
  );
  if (result.status !== 0) throw new Error(`Web build failed with exit code ${result.status}`);
  const targetDir = path.join(root, 'dist', 'web');
  if (!fs.existsSync(path.join(targetDir, 'index.html'))) {
    throw new Error('Web build did not produce dist/web/index.html');
  }
  return { target: 'web', files: countFiles(targetDir) };
}

function countFiles(dir) {
  let count = 0;
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else count += 1;
    }
  };
  walk(dir);
  return count;
}

const requested = process.argv[2] ?? 'all';
for (const folder of ['dist', 'dist/web', 'dist/server', 'dist/worker', 'dist/local-kit']) {
  if (fs.lstatSync(path.join(root, folder), { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('Refuse to build through a symbolic link: ' + folder);
  }
}
const hasLocalKitBuilder = fs.existsSync(path.join(scriptDir, 'local-kit.mjs'));
const builders = {
  web: buildWeb,
  server: buildServer,
  worker: buildWorker,
  ...(hasLocalKitBuilder
    ? {
        'local-kit': async () => {
          const { buildLocalKit } = await import('./local-kit.mjs');
          const result = buildLocalKit(root);
          return { target: 'local-kit', files: result.files };
        },
      }
    : {}),
};
if (requested === 'all') {
  const targets = hasLocalKitBuilder ? ['web', 'server', 'worker', 'local-kit'] : ['web', 'server', 'worker'];
  for (const name of targets) {
    const summary = await builders[name]();
    console.log(`Built dist/${summary.target} (${summary.files} files)`);
  }
} else if (builders[requested]) {
  const summary = await builders[requested]();
  console.log(`Built dist/${summary.target} (${summary.files} files)`);
} else {
  console.error(`Unknown build target: ${requested}`);
  process.exitCode = 1;
}
