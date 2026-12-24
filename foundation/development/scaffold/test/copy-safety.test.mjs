import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import test from 'node:test';

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../../..');
const cli = path.join(repoRoot, 'foundation/development/scaffold/bin/create-ains-app.mjs');

function tempDir(t, prefix = 'ains-copy-safety-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(root, relative, content) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function baseTemplate(root, { extraFiles = {}, manifestFiles = null, manifestOverride = null } = {}) {
  const files = {
    '.env.example': 'PORT=8787\n',
    'package.json': JSON.stringify(
      {
        name: 'template-default',
        description: 'AI 原生应用开发平台 Demo',
        scripts: { demo: 'bash scripts/demo.sh' },
      },
      null,
      2,
    ),
    'README.md': '# AI 原生应用开发平台 Demo\n\nTemplate notes.\n',
    'contracts/schemas/placeholder.schema.json': '{"type":"object"}\n',
    'server/src/workflow.ts': 'export const workflow = true;\n',
    'web/index.html': '<!doctype html><title>AI 原生应用开发平台 Demo</title>\n',
    'web/src/App.tsx': 'export function App() { return <strong data-app-title>订单分析台</strong>; }\n',
    'scripts/demo.sh': '#!/usr/bin/env bash\necho demo\n',
  };
  Object.assign(files, extraFiles);
  for (const [relative, content] of Object.entries(files)) {
    writeFile(root, relative, content);
  }
  const manifest = manifestOverride ?? {
    format: 1,
    name: 'copy-safety-fixture',
    files: manifestFiles ?? Object.keys(files).sort(),
    runtimePaths: ['node_modules', 'dist', 'data', 'artifacts', '.ains', '.git', 'coverage', 'logs'],
    identity: {
      packageDescription: '{{title}} — test application',
      files: [
        { path: 'README.md', kind: 'markdown-heading' },
        { path: 'web/index.html', kind: 'html-title' },
        {
          path: 'web/src/App.tsx',
          kind: 'jsx-element-text',
          tag: 'strong',
          attribute: 'data-app-title',
        },
      ],
    },
  };
  writeFile(root, 'template.manifest.json', JSON.stringify(manifest, null, 2));
  return root;
}

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

test('delivery includes module data source but rejects env, runtime directories, logs, databases, keys and outside links', (t) => {
  const holder = tempDir(t);
  const template = baseTemplate(path.join(holder, 'template'), {
    extraFiles: {
      'modules/demo/backend/data/reader.ts': 'export const reader = "keep-me";\n',
      '.env': 'PLACEHOLDER_SECRET=hidden\n',
      'server/.env.local': 'PLACEHOLDER_SECRET=local\n',
      'web/.env.production': 'PLACEHOLDER_SECRET=prod\n',
      'data/demo.sqlite': 'placeholder-database',
      'dist/bundle.js': 'placeholder-dist',
      'artifacts/ui.png': 'placeholder-artifact',
      'logs/app.log': 'placeholder-log',
      'server/temp.sqlite': 'placeholder-temp-db',
      'secrets/server.key': 'placeholder-key',
    },
    manifestFiles: undefined,
  });
  const outside = path.join(holder, 'outside-secret.txt');
  fs.writeFileSync(outside, 'must-not-be-copied');
  fs.mkdirSync(path.join(template, 'links'), { recursive: true });
  fs.symlinkSync(outside, path.join(template, 'links', 'outside.txt'));
  // The explicit manifest does not list forbidden files; even if present in the
  // source tree they must never be delivered.
  const manifestPath = path.join(template, 'template.manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.files = [
    '.env.example',
    'README.md',
    'contracts/schemas/placeholder.schema.json',
    'modules/demo/backend/data/reader.ts',
    'package.json',
    'scripts/demo.sh',
    'server/src/workflow.ts',
    'web/index.html',
    'web/src/App.tsx',
  ];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

  const target = path.join(holder, 'generated');
  const result = runCli([target, '--no-install'], {
    AI_NATIVE_SCAFFOLD_TEMPLATE: template,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(target, 'modules/demo/backend/data/reader.ts'), 'utf8'),
    'export const reader = "keep-me";\n');
  assert.equal(fs.existsSync(path.join(target, '.env.example')), true);
  for (const forbidden of [
    '.env',
    'server/.env.local',
    'web/.env.production',
    'data',
    'dist',
    'artifacts',
    'logs',
    'server/temp.sqlite',
    'secrets/server.key',
    'links',
    'links/outside.txt',
    'template.manifest.json',
  ]) {
    assert.equal(fs.existsSync(path.join(target, forbidden)), false, `must not deliver ${forbidden}`);
  }
  // Template source and its unrelated files stay untouched.
  assert.equal(fs.readFileSync(path.join(template, '.env'), 'utf8'), 'PLACEHOLDER_SECRET=hidden\n');
  assert.equal(fs.lstatSync(path.join(template, 'links/outside.txt')).isSymbolicLink(), true);
});

test('manifest entries escape the template root, hit forbidden names or unsafe links are rejected before writing', (t) => {
  const holder = tempDir(t);
  const outside = path.join(holder, 'outside.txt');
  fs.writeFileSync(outside, 'outside');
  for (const [label, extra, files] of [
    [
      'parent-escape',
      { '../escape.txt': 'escape' },
      ['README.md', '../escape.txt'],
    ],
    [
      'secret-file',
      { '.env': 'PLACEHOLDER_SECRET=hidden\n' },
      ['README.md', '.env'],
    ],
    [
      'runtime-file',
      { 'data/runtime.sqlite': 'placeholder' },
      ['README.md', 'data/runtime.sqlite'],
    ],
  ]) {
    const template = baseTemplate(path.join(holder, `template-${label}`), {
      extraFiles: extra,
      manifestFiles: files,
    });
    const target = path.join(holder, `out-${label}`);
    const result = runCli([target, '--no-install'], {
      AI_NATIVE_SCAFFOLD_TEMPLATE: template,
    });
    assert.notEqual(result.status, 0, `${label} must be rejected`);
    assert.match(result.stderr, /清单|禁止|越界|不安全|符号链接/);
    assert.equal(fs.existsSync(target), false, `${label} must not create target`);
  }

  const symlinkTemplate = baseTemplate(path.join(holder, 'template-symlink'), {
    manifestFiles: ['README.md', 'package.json', 'links/outside.txt', 'web/index.html', 'web/src/App.tsx'],
  });
  fs.mkdirSync(path.join(symlinkTemplate, 'links'), { recursive: true });
  fs.symlinkSync(outside, path.join(symlinkTemplate, 'links', 'outside.txt'));
  const symlinkTarget = path.join(holder, 'out-symlink');
  const symlinkResult = runCli([symlinkTarget, '--no-install'], {
    AI_NATIVE_SCAFFOLD_TEMPLATE: symlinkTemplate,
  });
  assert.notEqual(symlinkResult.status, 0);
  assert.match(symlinkResult.stderr, /符号链接|链接|不安全/);
  assert.equal(fs.existsSync(symlinkTarget), false);
});

test('display titles with spaces, quotes and special characters are encoded per file format', (t) => {
  const holder = tempDir(t);
  const template = baseTemplate(path.join(holder, 'template'));
  const target = path.join(holder, 'encoded app');
  const title = 'Acme "Orders" & <Labs> 中文';
  const result = runCli([target, '--no-install', '--name', 'Acme_Orders!', '--title', title], {
    AI_NATIVE_SCAFFOLD_TEMPLATE: template,
  });
  assert.equal(result.status, 0, result.stderr);
  const pkg = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'acme-orders');
  assert.equal(pkg.description, `${title} — test application`);
  assert.equal(
    fs.readFileSync(path.join(target, 'README.md'), 'utf8').split('\n')[0],
    `# ${title}`,
  );
  const html = fs.readFileSync(path.join(target, 'web/index.html'), 'utf8');
  assert.ok(
    html.includes(
      '<title>Acme &quot;Orders&quot; &amp; &lt;Labs&gt; 中文</title>',
    ),
    html,
  );
  assert.equal(html.includes('<Labs>'), false);
  const app = fs.readFileSync(path.join(target, 'web/src/App.tsx'), 'utf8');
  assert.ok(
    app.includes('<strong data-app-title>Acme &quot;Orders&quot; &amp; &lt;Labs&gt; 中文</strong>'),
    app,
  );
  assert.equal(app.includes('<Labs>'), false);
});

test('local kit delivery validates manifest format, whitelist paths and file digests', (t) => {
  const holder = tempDir(t);
  const template = baseTemplate(path.join(holder, 'template'), {
    manifestOverride: {
      format: 1,
      name: 'kit-fixture',
      files: ['.env.example', 'package.json', 'README.md', 'web/index.html', 'web/src/App.tsx'],
      identity: {
        packageDescription: '{{title}} app',
        files: [
          { path: 'README.md', kind: 'markdown-heading' },
          { path: 'web/index.html', kind: 'html-title' },
          { path: 'web/src/App.tsx', kind: 'jsx-element-text', tag: 'strong' },
        ],
      },
      delivery: { localKit: true },
    },
  });
  const kit = path.join(holder, 'kit');
  const kitFile = path.join(kit, 'runtime', 'hello.js');
  fs.mkdirSync(path.dirname(kitFile), { recursive: true });
  fs.writeFileSync(kitFile, 'export const hello = 1;\n');
  const digest = createHash('sha256').update(fs.readFileSync(kitFile)).digest('hex');
  const manifest = {
    format: 1,
    name: 'ains-local-kit',
    version: '0.1.0',
    files: { 'runtime/hello.js': { bytes: fs.statSync(kitFile).size, sha256: digest } },
  };
  fs.writeFileSync(path.join(kit, 'kit-manifest.json'), JSON.stringify(manifest));
  const target = path.join(holder, '空间 应用');
  const ok = runCli([target, '--no-install'], {
    AI_NATIVE_SCAFFOLD_TEMPLATE: template,
    AINS_LOCAL_KIT: kit,
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(fs.existsSync(path.join(target, 'vendor/ains/runtime/hello.js')), true);
  assert.equal(fs.existsSync(path.join(target, 'vendor/ains/kit-manifest.json')), true);

  const tamperedKit = path.join(holder, 'kit-tampered');
  fs.cpSync(kit, tamperedKit, { recursive: true });
  fs.writeFileSync(path.join(tamperedKit, 'runtime/hello.js'), 'export const hello = 2;\n');
  const tamperedTarget = path.join(holder, 'tampered-out');
  const tampered = runCli([tamperedTarget, '--no-install'], {
    AI_NATIVE_SCAFFOLD_TEMPLATE: template,
    AINS_LOCAL_KIT: tamperedKit,
  });
  assert.notEqual(tampered.status, 0);
  assert.match(tampered.stderr, /摘要不匹配/);
  assert.equal(fs.existsSync(tamperedTarget), false);

  const badFormatKit = path.join(holder, 'kit-bad-format');
  fs.cpSync(kit, badFormatKit, { recursive: true });
  fs.writeFileSync(path.join(badFormatKit, 'kit-manifest.json'), JSON.stringify({ ...manifest, format: 2 }));
  const badTarget = path.join(holder, 'bad-out');
  const bad = runCli([badTarget, '--no-install'], {
    AI_NATIVE_SCAFFOLD_TEMPLATE: template,
    AINS_LOCAL_KIT: badFormatKit,
  });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /不兼容/);
  assert.equal(fs.existsSync(badTarget), false);
});

test('example delivery includes declared sources only, excluding secrets, runtime data and caches', async t => {
  const { copyExampleModules } = await import('../src/modules.mjs');
  const root = tempDir(t);
  const source = 'examples/order-analysis/modules';
  const prefix = source + '/profile';
  const declared = JSON.parse(fs.readFileSync(path.join(repoRoot, 'foundation/development/scaffold/src/example-files.json'), 'utf8'));
  for (const file of declared.profile) writeFile(root, prefix + '/' + file, 'synthetic');
  const excluded = ['.env.local', 'backend/demo.pem', 'backend/demo.log', 'backend/data/test.sqlite', '.ains/cache/stale.txt'];
  for (const file of excluded) writeFile(root, prefix + '/' + file, 'synthetic');
  const dest = path.join(root, 'generated-app');
  copyExampleModules({ platformRoot: root, exampleModulesRoot: source, names: ['profile'], projectRoot: dest });
  for (const file of excluded) assert.equal(fs.existsSync(path.join(dest, 'modules/profile', file)), false);
  assert.ok(fs.existsSync(path.join(dest, 'modules/profile/backend/public.ts')));
});
