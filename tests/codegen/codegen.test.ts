import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ContractGenerationError,
  checkContracts,
  generateContracts,
} from '../../foundation/development/generators/contracts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const realCrawler = path.join(
  repoRoot,
  'examples/order-analysis/modules/orders/contracts/capabilities/crawler.fetch.v1.json',
);

function tempProject(t: test.TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-codegen-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeJson(root, 'modules/alpha/module.json', { id: 'alpha', requires: [] });
  return root;
}

function writeJson(root: string, relative: string, value: unknown): string {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  return file;
}

function writeText(root: string, relative: string, value: string): string {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
  return file;
}

function addFixtureContracts(root: string, reverseOrder = false): void {
  const crawler = JSON.parse(fs.readFileSync(realCrawler, 'utf8')) as Record<string, unknown>;
  const capabilities = [
    ['crawler.fetch.v1.json', crawler],
    ['crawler.fetch.v2.json', { ...crawler, version: 2 }],
  ];
  const schemas = [
    [
      'widget.v1.schema.json',
      {
        $schema: 'http://json-schema.org/draft-07/schema#',
        $id: 'https://codegen.local/schemas/widget.v1.json',
        title: 'WidgetV1',
        type: 'object',
        additionalProperties: false,
        required: ['id', 'kind'],
        properties: {
          id: { type: 'string', description: 'Widget id' },
          kind: { type: 'string', enum: ['A', 'B'] },
          tags: { type: 'array', items: { type: 'string' } },
        },
      },
    ],
    [
      'widget.v2.schema.json',
      {
        $schema: 'http://json-schema.org/draft-07/schema#',
        $id: 'https://codegen.local/schemas/widget.v2.json',
        title: 'WidgetV2',
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string' }, score: { type: 'integer' } },
      },
    ],
    [
      'wrapper.v1.schema.json',
      {
        $schema: 'http://json-schema.org/draft-07/schema#',
        $id: 'https://codegen.local/schemas/wrapper.v1.json',
        title: 'WrapperV1',
        type: 'object',
        required: ['widget'],
        properties: { widget: { $ref: 'https://codegen.local/schemas/widget.v1.json' } },
      },
    ],
  ];
  const capList = reverseOrder ? [...capabilities].reverse() : capabilities;
  const schemaList = reverseOrder ? [...schemas].reverse() : schemas;
  for (const [file, value] of capList) {
    writeJson(root, `modules/alpha/contracts/capabilities/${file}`, value);
  }
  for (const [file, value] of schemaList) {
    writeJson(root, `modules/alpha/contracts/schemas/${file}`, value);
  }
}

function generate(root: string) {
  return generateContracts({
    rootDir: root,
    moduleRoots: ['modules'],
    enabled: ['alpha'],
    outDir: '.ains/generated',
    manifestFile: '.ains/manifests/contracts.json',
  });
}

function check(root: string) {
  return checkContracts({
    rootDir: root,
    moduleRoots: ['modules'],
    enabled: ['alpha'],
    outDir: '.ains/generated',
    manifestFile: '.ains/manifests/contracts.json',
  });
}

function readOutputs(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const generated = path.join(root, '.ains/generated');
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[path.relative(generated, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf8');
    }
  };
  for (const sub of ['modules', 'foundation/contracts']) walk(path.join(generated, sub));
  return Object.fromEntries(Object.entries(out).sort((a, b) => a[0].localeCompare(b[0])));
}

test('codegen: versioned capabilities and schemas generate distinct types and deterministic indexes', (t) => {
  const root = tempProject(t);
  addFixtureContracts(root);
  const first = generate(root);
  assert.equal(first.changed, true);
  assert.equal(first.files.includes('modules/alpha/contracts/crawler/fetch/v1.ts'), true);
  assert.equal(first.files.includes('modules/alpha/contracts/crawler/fetch/v2.ts'), true);
  assert.equal(first.files.includes('modules/alpha/contracts/widget/v1.ts'), true);
  assert.equal(first.files.includes('modules/alpha/contracts/widget/v2.ts'), true);
  assert.equal(first.files.includes('modules/alpha/contracts/index.ts'), true);

  const v1 = fs.readFileSync(path.join(root, '.ains/generated/modules/alpha/contracts/crawler/fetch/v1.ts'), 'utf8');
  const v2 = fs.readFileSync(path.join(root, '.ains/generated/modules/alpha/contracts/crawler/fetch/v2.ts'), 'utf8');
  assert.ok(v1.includes('export interface CrawlerFetchV1Input'));
  assert.ok(v1.includes('export interface CrawlerFetchV1Output'));
  assert.ok(v2.includes('export interface CrawlerFetchV2Input'));
  assert.ok(v2.includes('export interface CrawlerFetchV2Output'));
  assert.equal(v1.includes('CrawlerFetchV2Input'), false);

  const wrapper = fs.readFileSync(path.join(root, '.ains/generated/modules/alpha/contracts/wrapper/v1.ts'), 'utf8');
  assert.ok(wrapper.includes("import type { WidgetV1 } from '../widget/v1.js';"));
  assert.ok(wrapper.includes('widget: WidgetV1;'));
  const widget = fs.readFileSync(path.join(root, '.ains/generated/modules/alpha/contracts/widget/v1.ts'), 'utf8');
  assert.ok(widget.includes('kind: "A" | "B";'));
  assert.ok(widget.includes('id: string;'));

  const index = fs.readFileSync(path.join(root, '.ains/generated/modules/alpha/contracts/index.ts'), 'utf8');
  assert.ok(index.includes("export type * from './crawler/fetch/v1.js';"));
  assert.ok(index.includes("export type * from './crawler/fetch/v2.js';"));
  assert.ok(index.indexOf('crawler/fetch/v1.js') < index.indexOf('crawler/fetch/v2.js'));

  const manifest = JSON.parse(fs.readFileSync(path.join(root, '.ains/manifests/contracts.json'), 'utf8'));
  assert.deepEqual(
    manifest.capabilities.map((item: { ref: string }) => item.ref),
    ['crawler.fetch@1', 'crawler.fetch@2'],
  );
  assert.ok(manifest.inputs.every((item: { file: string }) => !path.isAbsolute(item.file) && !item.file.includes('\\')));
  assert.ok(!JSON.stringify(manifest).includes(root));

  const unchanged = generate(root);
  assert.equal(unchanged.changed, false);

  const other = tempProject(t);
  addFixtureContracts(other, true);
  generate(other);
  assert.deepEqual(readOutputs(other), readOutputs(root));
  assert.equal(
    fs.readFileSync(path.join(other, '.ains/manifests/contracts.json'), 'utf8'),
    fs.readFileSync(path.join(root, '.ains/manifests/contracts.json'), 'utf8'),
  );
});

test('codegen: empty cache, source deletion cleans orphans and tampering is rejected without overwriting', (t) => {
  const root = tempProject(t);
  addFixtureContracts(root);
  generate(root);
  const beforeDelete = readOutputs(root);

  fs.rmSync(path.join(root, 'modules/alpha/contracts/capabilities/crawler.fetch.v2.json'));
  const afterDelete = generate(root);
  assert.equal(afterDelete.changed, true);
  assert.equal(fs.existsSync(path.join(root, '.ains/generated/modules/alpha/contracts/crawler/fetch/v2.ts')), false);
  const index = fs.readFileSync(path.join(root, '.ains/generated/modules/alpha/contracts/index.ts'), 'utf8');
  assert.equal(index.includes('crawler/fetch/v2.js'), false);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, '.ains/manifests/contracts.json'), 'utf8'));
  assert.deepEqual(manifest.capabilities.map((item: { ref: string }) => item.ref), ['crawler.fetch@1']);

  const generatedFile = path.join(root, '.ains/generated/modules/alpha/contracts/widget/v1.ts');
  const originalContent = fs.readFileSync(generatedFile, 'utf8');
  fs.writeFileSync(generatedFile, `${originalContent}// manual edit\n`);
  const tampered = check(root);
  assert.equal(tampered.ok, false);
  assert.ok(tampered.issues.some((issue) => issue.code === 'MODIFIED' && issue.file === 'modules/alpha/contracts/widget/v1.ts'));
  assert.ok(fs.readFileSync(generatedFile, 'utf8').endsWith('// manual edit\n'));

  const orphan = path.join(root, '.ains/generated/modules/alpha/contracts/orphan.ts');
  fs.writeFileSync(orphan, 'export type Orphan = string;\n');
  const withOrphan = check(root);
  assert.ok(withOrphan.issues.some((issue) => issue.code === 'ORPHAN' && issue.file === 'modules/alpha/contracts/orphan.ts'));
  fs.rmSync(orphan);

  generate(root);
  assert.equal(fs.readFileSync(generatedFile, 'utf8'), originalContent);
  const clean = check(root);
  assert.equal(clean.ok, true, JSON.stringify(clean.issues));

  fs.rmSync(path.join(root, '.ains'), { recursive: true, force: true });
  generate(root);
  const regenerated = readOutputs(root);
  assert.deepEqual(
    Object.keys(regenerated),
    Object.keys(beforeDelete).filter((file) => file !== 'modules/alpha/contracts/crawler/fetch/v2.ts'),
  );
});

test('codegen: failures report source locations and preserve previous generated output', (t) => {
  const root = tempProject(t);
  addFixtureContracts(root);
  generate(root);
  const stable = readOutputs(root);

  const broken = writeText(root, 'modules/alpha/contracts/capabilities/broken.v1.json', '{ not json');
  assert.throws(
    () => generate(root),
    (error: unknown) =>
      error instanceof ContractGenerationError &&
      error.code === 'INVALID_CONTRACT_JSON' &&
      error.message.includes('modules/alpha/contracts/capabilities/broken.v1.json'),
  );
  assert.deepEqual(readOutputs(root), stable);
  fs.rmSync(broken);

  writeText(
    root,
    'modules/alpha/contracts/capabilities/missing-key.v1.json',
    JSON.stringify({ version: 1, inputSchema: {}, outputSchema: {} }),
  );
  assert.throws(
    () => generate(root),
    (error: unknown) =>
      error instanceof ContractGenerationError &&
      error.code === 'CAPABILITY_CONTRACT_INVALID' &&
      error.message.includes('modules/alpha/contracts/capabilities/missing-key.v1.json') &&
      error.message.includes('key'),
  );
  assert.deepEqual(readOutputs(root), stable);
  fs.rmSync(path.join(root, 'modules/alpha/contracts/capabilities/missing-key.v1.json'));

  writeJson(root, 'modules/alpha/contracts/schemas/bad-ref.v1.schema.json', {
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: 'https://codegen.local/schemas/bad-ref.v1.json',
    title: 'BadRefV1',
    type: 'object',
    properties: { item: { $ref: 'https://codegen.local/schemas/missing.json' } },
  });
  assert.throws(
    () => generate(root),
    (error: unknown) =>
      error instanceof ContractGenerationError &&
      error.code === 'UNRESOLVED_SCHEMA_REF' &&
      error.message.includes('modules/alpha/contracts/schemas/bad-ref.v1.schema.json') &&
      error.message.includes('properties.item'),
  );
  assert.deepEqual(readOutputs(root), stable);
});
