import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkArchitecture,
  formatArchitectureIssues,
} from '../../foundation/development/checks/architecture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, 'fixtures');
const repoRoot = path.resolve(here, '../..');

function fixture(name: string): string {
  return path.join(fixtures, name);
}

function tempDir(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-arch-check-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(root: string, relative: string, content: string): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

test('architecture checker accepts valid boundaries including public module entries and runtime protocols', () => {
  const result = checkArchitecture({ rootDir: fixture('valid') });
  assert.equal(result.ok, true, formatArchitectureIssues(result));
  assert.ok(result.filesChecked >= 10);
});

test('architecture checker accepts the migrated foundation and module sources', () => {
  const result = checkArchitecture({ rootDir: repoRoot, sourceRoots: ['foundation', 'modules', 'examples', 'apps'] });
  assert.equal(result.ok, true, formatArchitectureIssues(result));
});

test('architecture checker rejects relative escape, alias cross-layer, private imports, re-exports, cycles and unauditable dynamic imports', () => {
  const escape = checkArchitecture({ rootDir: fixture('fail-path-escape') });
  assert.ok(
    escape.issues.some(
      (issue) =>
        issue.code === 'PATH_ESCAPE' &&
        issue.file === 'modules/alpha/backend/public.ts',
    ),
    formatArchitectureIssues(escape),
  );

  const alias = checkArchitecture({ rootDir: fixture('fail-alias-cross') });
  assert.ok(
    alias.issues.some(
      (issue) =>
        issue.code === 'CROSS_LAYER' &&
        issue.file === 'modules/alpha/frontend/public.ts' &&
        issue.target === 'apps/server/secret.ts',
    ),
    formatArchitectureIssues(alias),
  );

  const privateImport = checkArchitecture({ rootDir: fixture('fail-private-import') });
  assert.ok(
    privateImport.issues.some(
      (issue) =>
        issue.code === 'PRIVATE_IMPORT' &&
        issue.file === 'modules/alpha/backend/public.ts' &&
        issue.target === 'modules/beta/backend/internal.ts',
    ),
    formatArchitectureIssues(privateImport),
  );

  const reexport = checkArchitecture({ rootDir: fixture('fail-reexport') });
  assert.ok(
    reexport.issues.some(
      (issue) =>
        issue.code === 'CROSS_LAYER' &&
        issue.file === 'modules/alpha/frontend/public.ts' &&
        issue.kind === 're-export',
    ),
    formatArchitectureIssues(reexport),
  );

  const cycle = checkArchitecture({ rootDir: fixture('fail-cycle') });
  assert.ok(
    cycle.issues.some(
      (issue) =>
        issue.code === 'CIRCULAR_IMPORT' &&
        Array.isArray(issue.chain) &&
        issue.chain.some((file: string) => file.endsWith('modules/alpha/backend/a.ts')) &&
        issue.chain.some((file: string) => file.endsWith('modules/alpha/backend/b.ts')),
    ),
    formatArchitectureIssues(cycle),
  );

  const dynamicImport = checkArchitecture({ rootDir: fixture('fail-dynamic') });
  assert.ok(
    dynamicImport.issues.some(
      (issue) =>
        issue.code === 'UNAUDITABLE_DYNAMIC_IMPORT' &&
        issue.file === 'modules/alpha/backend/public.ts',
    ),
    formatArchitectureIssues(dynamicImport),
  );
});

test('architecture checker rejects backend-only packages in web, node builtins in contracts, reverse generated imports and development leakage', (t) => {
  const root = tempDir(t);
  write(root, 'modules/alpha/module.json', JSON.stringify({ id: 'alpha', entries: { frontend: './frontend/public.ts' } }));
  write(root, 'modules/alpha/frontend/public.ts', "import fs from 'node:fs';\nexport const read = fs;\n");
  write(root, 'modules/alpha/contracts/contract.ts', "import { join } from 'node:path';\nexport const value = join('a', 'b');\n");
  write(root, '.ains/generated/registry/web.ts', "export const modules = [];\n");
  write(root, 'modules/alpha/frontend/registry-user.ts', "import { modules } from '../../../.ains/generated/registry/web.ts';\nexport const count = modules.length;\n");
  write(root, 'foundation/runtime/core/leak.ts', "import { x } from '../../development/generators/tool.ts';\nexport const value = x;\n");
  write(root, 'foundation/development/generators/tool.ts', 'export const x = 1;\n');
  const result = checkArchitecture({ rootDir: root, sourceRoots: ['modules', 'foundation', '.ains'] });
  assert.ok(
    result.issues.some(
      (issue) => issue.code === 'CROSS_LAYER' && issue.file === 'modules/alpha/frontend/public.ts',
    ),
    formatArchitectureIssues(result),
  );
  assert.ok(
    result.issues.some(
      (issue) => issue.code === 'CROSS_LAYER' && issue.file === 'modules/alpha/contracts/contract.ts',
    ),
    formatArchitectureIssues(result),
  );
  assert.ok(
    result.issues.some(
      (issue) =>
        issue.code === 'CROSS_LAYER' &&
        issue.file === 'modules/alpha/frontend/registry-user.ts' &&
        issue.target === '.ains/generated/registry/web.ts',
    ),
    formatArchitectureIssues(result),
  );
  assert.ok(
    result.issues.some(
      (issue) => issue.code === 'CROSS_LAYER' && issue.file === 'foundation/runtime/core/leak.ts',
    ),
    formatArchitectureIssues(result),
  );
});
