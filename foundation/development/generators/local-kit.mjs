import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

function toPosix(value) {
  return value.split(path.sep).join('/');
}

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

const KIT_ENTRIES = [
  'modules/governance/frontend/public.ts',
  'modules/governance/backend/public.ts',
  'modules/governance/backend/catalog-cli.ts',
  'modules/orchestration/frontend/public.ts',
  'modules/orchestration/backend/public.ts',
  'apps/server/src/app.ts',
  'apps/server/src/console.ts',
  'foundation/runtime/core/index.ts',
  'foundation/runtime/contracts/index.ts',
  'foundation/runtime/server/index.ts',
  'foundation/runtime/web/index.ts',
  'foundation/runtime/worker/index.ts',
];

function compilePlatform(root, targetDir) {
  const options = {
    target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ['lib.es2023.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
    types: ['node', 'vite/client'],
    jsx: ts.JsxEmit.ReactJSX,
    strict: true,
    skipLibCheck: true,
    esModuleInterop: true,
    allowSyntheticDefaultImports: true,
    resolveJsonModule: true,
    rootDir: root,
    outDir: targetDir,
    declaration: true,
    noEmitOnError: true,
    sourceMap: false,
    removeComments: true,
    newLine: ts.NewLineKind.LineFeed,
  };
  const program = ts.createProgram(
    KIT_ENTRIES.map((entry) => path.join(root, entry)),
    options,
  );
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
    throw new Error(`Local kit compilation failed:\n${messages.join('\n')}`);
  }
}

function copyFile(root, targetDir, relative) {
  const source = path.join(root, relative);
  if (!fs.existsSync(source)) throw new Error(`Missing local-kit resource: ${relative}`);
  const destination = path.join(targetDir, relative);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(source, destination);
}

function copyGeneratedTypes(root, targetDir) {
  const typesRoot = path.join(targetDir, 'types');
  const copyTree = (sourceDir, targetSubdir) => {
    if (!fs.existsSync(sourceDir)) return;
    const stack = [sourceDir];
    while (stack.length > 0) {
      const current = stack.pop();
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
        const relative = path.relative(sourceDir, full).replace(/\.ts$/, '.d.ts');
        const destination = path.join(typesRoot, targetSubdir, relative);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(full, destination);
      }
    }
  };
  copyTree(path.join(root, '.ains/generated/foundation/contracts'), 'foundation/contracts');
  copyTree(path.join(root, '.ains/generated/modules/governance/contracts'), 'modules/governance/contracts');
  copyTree(path.join(root, '.ains/generated/modules/orchestration/contracts'), 'modules/orchestration/contracts');
}

function rewriteDeclarationImports(targetDir) {
  const generatedPrefix = path.join(targetDir, '.ains', 'generated');
  const typesDir = path.join(targetDir, 'types');
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue;
        walk(full);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.d.ts')) continue;
      const content = fs.readFileSync(full, 'utf8');
      const rewritten = content.replace(/(from\s+|import\s*\(\s*)(['"])([^'"]+)\2/g, (match, prefix, quote, specifier) => {
        if (!specifier.startsWith('.')) return match;
        const resolved = path.resolve(path.dirname(full), specifier);
        if (!resolved.startsWith(generatedPrefix + path.sep)) return match;
        const remainder = path.relative(generatedPrefix, resolved).replace(/\.js$/, '.d.ts');
        let next = path.relative(path.dirname(full), path.join(typesDir, remainder));
        if (!next.startsWith('.')) next = `./${next}`;
        return `${prefix}${quote}${toPosix(next)}${quote}`;
      });
      if (rewritten !== content) fs.writeFileSync(full, rewritten, 'utf8');
    }
  };
  walk(targetDir);
  fs.rmSync(path.join(targetDir, '.ains'), { recursive: true, force: true });
}

export function copyConsoleAssets(root, targetDir) {
  for (const name of ['index.html', 'console.css', 'console.js']) {
    copyFile(root, targetDir, 'foundation/console/frontend/' + name);
  }
}

function copyRuntimeResources(root, targetDir) {
  const foundationSchemas = path.join(root, 'foundation/runtime/contracts/schemas');
  for (const name of fs.readdirSync(foundationSchemas).sort()) {
    if (name.endsWith('.schema.json')) {
      copyFile(root, targetDir, `foundation/runtime/contracts/schemas/${name}`);
    }
  }
  copyFile(root, targetDir, 'foundation/runtime/web/styles.css');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, '.ains/manifests/modules.json'), 'utf8'));
  for (const module of manifest.modules) {
    if (!['governance', 'orchestration'].includes(module.id)) continue;
    const sourceManifest = JSON.parse(fs.readFileSync(path.join(root, module.dir, 'module.json'), 'utf8'));
    const entries = Object.fromEntries(
      Object.entries(sourceManifest.entries ?? {}).map(([key, value]) => [
        key,
        String(value).replace(/\.tsx?$/, '.js'),
      ]),
    );
    const vendorManifest = { ...sourceManifest, entries };
    const manifestTarget = path.join(targetDir, module.dir, 'module.json');
    fs.mkdirSync(path.dirname(manifestTarget), { recursive: true });
    fs.writeFileSync(manifestTarget, `${JSON.stringify(vendorManifest, null, 2)}\n`);
    for (const resource of module.resources ?? []) {
      if (['schema', 'extension', 'route', 'capability', 'workflow', 'page'].includes(resource.kind)) {
        copyFile(root, targetDir, resource.file);
      }
    }
  }
}

function copyTools(root, targetDir) {
  const toolsDir = path.join(targetDir, 'tools');
  fs.mkdirSync(toolsDir, { recursive: true });
  for (const name of ['build.mjs', 'contracts.mjs', 'modules.mjs', 'contracts-cli.mjs', 'project-config.mjs', 'module-cli.mjs']) {
    fs.copyFileSync(
      path.join(root, 'foundation/development/generators', name),
      path.join(toolsDir, name),
    );
  }
  for (const name of ['architecture.mjs', 'clean.mjs', 'typecheck.mjs']) {
    fs.copyFileSync(
      path.join(root, 'foundation/development/checks', name),
      path.join(toolsDir, name),
    );
  }
  const moduleRunner = fs.readFileSync(path.join(root, 'foundation/development/checks/module-test-runner.mjs'), 'utf8');
  fs.writeFileSync(path.join(toolsDir, 'module-test-runner.mjs'), moduleRunner
    .replace('../generators/project-config.mjs', './project-config.mjs')
    .replace('foundation/development/generators/contracts-cli.mjs', 'vendor/ains/tools/contracts-cli.mjs'));
  fs.copyFileSync(path.join(root, 'foundation/development/checks/test-runner.mjs'), path.join(toolsDir, 'test-runner.mjs'));
}

function writeKitManifest(targetDir) {
  const files = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && full !== path.join(targetDir, 'kit-manifest.json')) {
        const relative = toPosix(path.relative(targetDir, full));
        const content = fs.readFileSync(full);
        files[relative] = { bytes: content.length, sha256: sha256(content) };
      }
    }
  };
  walk(targetDir);
  const manifest = {
    format: 1,
    name: 'ains-local-kit',
    version: '0.1.0',
    platformVersion: '0.1.0',
    modules: ['governance', 'orchestration'],
    files,
  };
  fs.writeFileSync(
    path.join(targetDir, 'kit-manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return manifest;
}

export function buildLocalKit(rootDir) {
  const root = path.resolve(rootDir);
  const targetDir = path.join(root, 'dist', 'local-kit');
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });
  compilePlatform(root, targetDir);
  copyGeneratedTypes(root, targetDir);
  rewriteDeclarationImports(targetDir);
  copyRuntimeResources(root, targetDir);
  copyConsoleAssets(root, targetDir);
  copyTools(root, targetDir);
  const manifest = writeKitManifest(targetDir);
  return { files: Object.keys(manifest.files).length, targetDir };
}
