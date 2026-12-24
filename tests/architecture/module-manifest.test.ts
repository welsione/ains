import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ModuleConfigError,
  discoverModuleDirectories,
  generateModuleRegistries,
  validateModuleSelection,
} from '../../foundation/development/generators/modules.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, 'fixtures');

function fixture(name: string): string {
  return path.join(fixtures, name);
}

function tempDir(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-modules-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFixture(root: string, relative: string, content: unknown): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`,
  );
}

test('module manifests: validation, stable topological order and resource discovery', () => {
  const root = fixture('valid');
  assert.deepEqual(
    discoverModuleDirectories({ rootDir: root, moduleRoots: ['modules'] }).map((dir) =>
      path.basename(dir),
    ),
    ['alpha', 'beta'],
  );
  const { modules } = validateModuleSelection({
    rootDir: root,
    moduleRoots: ['modules'],
    enabled: ['alpha', 'beta'],
  });
  // alpha requires beta, so beta is placed first regardless of the enabled order.
  assert.deepEqual(modules.map((module) => module.id), ['beta', 'alpha']);
  const alpha = modules.find((module) => module.id === 'alpha')!;
  assert.deepEqual(
    (alpha.resources ?? []).map((resource: { kind: string; key: string }) => `${resource.kind}:${resource.key}`).sort(),
    [
      'capability:alpha.do@1',
      'extension:timeline',
      'page:home@1',
      'route:GET /api/alpha',
      'schema:https://fixture.local/schemas/alpha.json',
      'workflow:alpha-flow@1',
    ],
  );
  const beta = modules.find((module) => module.id === 'beta')!;
  assert.ok((beta.resources ?? []).some((resource: { kind: string; key: string }) => resource.kind === 'page' && resource.key === 'beta@1'));
  assert.ok(beta.entries.workers);

  const onlyBeta = validateModuleSelection({
    rootDir: root,
    moduleRoots: ['modules'],
    enabled: ['beta'],
  });
  assert.deepEqual(onlyBeta.modules.map((module) => module.id), ['beta']);
});

test('static registries are generated per host and adding a module needs only manifest plus selection', (t) => {
  const root = tempDir(t);
  fs.cpSync(fixture('valid'), root, { recursive: true });
  const outDir = path.join(root, '.ains', 'generated', 'registry');
  const first = generateModuleRegistries({
    rootDir: root,
    moduleRoots: ['modules'],
    enabled: ['alpha', 'beta'],
    outDir: path.relative(root, outDir),
  });
  assert.deepEqual(first.writes, [
    '.ains/generated/registry/web.ts',
    '.ains/generated/registry/server.ts',
    '.ains/generated/registry/worker.ts',
  ]);
  const web = first.outputs.web;
  assert.ok(web.indexOf("id: 'beta'") < web.indexOf("id: 'alpha'"));
  assert.ok(web.includes("modules/alpha/frontend/public.js"));
  assert.ok(web.includes("modules/beta/frontend/public.js"));
  assert.ok(!web.includes('modules/alpha/backend/public.js'));
  assert.ok(first.outputs.server.includes('modules/alpha/backend/public.js'));
  assert.ok(first.outputs.server.includes('modules/beta/backend/public.js'));
  assert.ok(first.outputs.worker.includes('modules/beta/workers/public.js'));
  assert.ok(!first.outputs.worker.includes('modules/alpha/'));
  for (const relative of first.writes) {
    assert.equal(fs.existsSync(path.join(root, relative)), true);
  }

  // Add a new module using only its manifest and entries; no host file or generator edit.
  writeFixture(root, 'modules/gamma/module.json', {
    id: 'gamma',
    entries: {
      frontend: './frontend/public.ts',
      backend: './backend/public.ts',
      workers: './workers/public.ts',
    },
    requires: ['beta'],
  });
  writeFixture(root, 'modules/gamma/frontend/public.ts', "export const gammaView = 'gamma';\n");
  writeFixture(root, 'modules/gamma/backend/public.ts', "export const gammaBackend = 'gamma';\n");
  writeFixture(root, 'modules/gamma/workers/public.ts', "export const gammaWorker = 'gamma';\n");

  const second = generateModuleRegistries({
    rootDir: root,
    moduleRoots: ['modules'],
    enabled: ['gamma', 'beta', 'alpha'],
    outDir: path.relative(root, outDir),
  });
  for (const host of ['web', 'server', 'worker'] as const) {
    assert.ok(second.outputs[host].includes("id: 'gamma'"), `${host} should include gamma`);
    assert.ok(second.outputs[host].includes('modules/gamma/'), `${host} should import gamma entry`);
  }
  assert.deepEqual(second.modules.map((module) => module.id), ['beta', 'alpha', 'gamma']);

  assert.throws(
    () =>
      validateModuleSelection({
        rootDir: root,
        moduleRoots: ['modules'],
        enabled: ['alpha'],
      }),
    (error: unknown) =>
      error instanceof ModuleConfigError &&
      error.code === 'MISSING_MODULE_DEPENDENCY' &&
      error.message.includes('beta'),
  );
});

test('manifest failures: duplicate id, entry escape, requires cycle, host mismatch, unknown dependency', (t) => {
  assert.throws(
    () =>
      validateModuleSelection({
        rootDir: fixture('fail-duplicate-id'),
        moduleRoots: ['modules'],
        enabled: undefined,
      }),
    (error: unknown) =>
      error instanceof ModuleConfigError &&
      error.code === 'DUPLICATE_MODULE_ID' &&
      error.message.includes('modules/alpha/module.json') &&
      error.message.includes('modules/beta/module.json'),
  );

  assert.throws(
    () =>
      validateModuleSelection({
        rootDir: fixture('fail-entry-escape'),
        moduleRoots: ['modules'],
        enabled: ['alpha'],
      }),
    (error: unknown) =>
      error instanceof ModuleConfigError && error.code === 'MANIFEST_ENTRY_ESCAPE',
  );

  assert.throws(
    () =>
      validateModuleSelection({
        rootDir: fixture('fail-module-cycle'),
        moduleRoots: ['modules'],
        enabled: ['alpha', 'beta'],
      }),
    (error: unknown) =>
      error instanceof ModuleConfigError &&
      error.code === 'MODULE_REQUIRES_CYCLE' &&
      error.message.includes('alpha') &&
      error.message.includes('beta'),
  );

  const root = tempDir(t);
  writeFixture(root, 'modules/alpha/module.json', {
    id: 'alpha',
    hosts: ['web'],
    entries: { backend: './backend/public.ts' },
  });
  writeFixture(root, 'modules/alpha/backend/public.ts', 'export const value = 1;\n');
  assert.throws(
    () => validateModuleSelection({ rootDir: root, moduleRoots: ['modules'], enabled: ['alpha'] }),
    (error: unknown) =>
      error instanceof ModuleConfigError && error.code === 'MODULE_HOST_INCOMPATIBLE',
  );

  const missingRoot = tempDir(t);
  writeFixture(missingRoot, 'modules/alpha/module.json', {
    id: 'alpha',
    requires: ['ghost'],
  });
  assert.throws(
    () =>
      validateModuleSelection({
        rootDir: missingRoot,
        moduleRoots: ['modules'],
        enabled: ['alpha'],
      }),
    (error: unknown) =>
      error instanceof ModuleConfigError && error.code === 'UNKNOWN_MODULE_DEPENDENCY',
  );

  assert.throws(
    () =>
      validateModuleSelection({
        rootDir: fixture('valid'),
        moduleRoots: ['modules'],
        enabled: ['ghost'],
      }),
    (error: unknown) => error instanceof ModuleConfigError && error.code === 'UNKNOWN_MODULE',
  );
});

test('duplicate resource detection reports both source files for routes, pages, capabilities, workflows, extensions and schemas', (t) => {
  const routeRoot = fixture('fail-duplicate-route');
  assert.throws(
    () =>
      validateModuleSelection({
        rootDir: routeRoot,
        moduleRoots: ['modules'],
        enabled: ['alpha', 'beta'],
      }),
    (error: unknown) => {
      if (!(error instanceof ModuleConfigError)) return false;
      if (error.code !== 'DUPLICATE_RESOURCE') return false;
      const details = error.details as { kind: string; files: string[] };
      return (
        details.kind === 'route' &&
        error.message.includes('modules/alpha/contracts/api.json') &&
        error.message.includes('modules/beta/contracts/api.json')
      );
    },
  );

  const cases: Array<{
    label: string;
    files: Array<[string, unknown]>;
  }> = [
    {
      label: 'page',
      files: [
        ['modules/a/frontend/pages/shared.page.v1.json', { pageId: 'shared', schemaVersion: 1, schema: { type: 'page', body: [] } }],
        ['modules/b/frontend/pages/shared.page.v1.json', { pageId: 'shared', schemaVersion: 1, schema: { type: 'page', body: [] } }],
      ],
    },
    {
      label: 'capability',
      files: [
        ['modules/a/contracts/capabilities/shared.v1.json', { key: 'shared.cap', version: 1 }],
        ['modules/b/contracts/capabilities/shared.v1.json', { key: 'shared.cap', version: 1 }],
      ],
    },
    {
      label: 'workflow',
      files: [
        ['modules/a/contracts/workflows/shared.v1.json', { id: 'shared-flow', version: 1 }],
        ['modules/b/contracts/workflows/shared.v1.json', { id: 'shared-flow', version: 1 }],
      ],
    },
    {
      label: 'extension',
      files: [
        ['modules/a/frontend/extensions/shared.extension.json', { key: 'shared-ext', version: '1.0.0', hostApi: '1', title: 'A', description: 'A' }],
        ['modules/b/frontend/extensions/shared.extension.json', { key: 'shared-ext', version: '1.0.0', hostApi: '1', title: 'B', description: 'B' }],
      ],
    },
    {
      label: 'schema',
      files: [
        ['modules/a/contracts/schemas/shared.schema.json', { $id: 'https://fixture.local/schemas/shared.json', type: 'object' }],
        ['modules/b/contracts/schemas/shared.schema.json', { $id: 'https://fixture.local/schemas/shared.json', type: 'object' }],
      ],
    },
  ];
  for (const testCase of cases) {
    const root = tempDir(t);
    writeFixture(root, 'modules/a/module.json', { id: 'a' });
    writeFixture(root, 'modules/b/module.json', { id: 'b' });
    for (const [relative, content] of testCase.files) {
      writeFixture(root, relative, content);
    }
    assert.throws(
      () =>
        validateModuleSelection({
          rootDir: root,
          moduleRoots: ['modules'],
          enabled: ['a', 'b'],
        }),
      (error: unknown) =>
        error instanceof ModuleConfigError &&
        error.code === 'DUPLICATE_RESOURCE' &&
        error.message.includes('modules/a/') &&
        error.message.includes('modules/b/') &&
        error.message.includes(testCase.label),
      `expected duplicate ${testCase.label}`,
    );
  }
});
