import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { HttpError } from '../../../foundation/runtime/core/errors.ts';
import { ContractRegistry } from '../../../foundation/runtime/contracts/schema-registry.ts';
import {
  WorkflowRegistry,
  loadWorkflowDefinitions,
} from '../../../modules/orchestration/backend/public.ts';
import {
  CapabilityRegistry,
  buildCatalog,
  searchCatalog,
} from '../backend/public.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const ordersDir = path.join(root, 'examples/order-analysis/modules/orders/contracts');

function schemaDirs(): string[] {
  return [
    path.join(root, 'foundation/runtime/contracts/schemas'),
    path.join(root, 'modules/orchestration/contracts/schemas'),
    path.join(root, 'modules/governance/contracts/schemas'),
    path.join(ordersDir, 'schemas'),
  ];
}

function loadCapabilities() {
  const contracts = new ContractRegistry(schemaDirs());
  const capabilities = new CapabilityRegistry(contracts, path.join(ordersDir, 'capabilities'));
  const workflows = new WorkflowRegistry(
    contracts,
    loadWorkflowDefinitions(contracts, capabilities, path.join(ordersDir, 'workflows')),
    capabilities,
  );
  return { contracts, capabilities, workflows };
}

test('capability registry validates authoritative contracts and rejects invalid/duplicate definitions', (t) => {
  const { capabilities } = loadCapabilities();
  assert.deepEqual(
    capabilities.list().map((contract) => `${contract.key}@${contract.version}`),
    ['agent.analyze@1', 'business.persist@1', 'crawler.fetch@1'],
  );
  const agent = capabilities.getByRef('agent.analyze@1');
  assert.equal(agent.owner, 'agent-service');
  assert.equal(capabilities.declaredError('crawler.fetch@1', 'SOURCE_UNAVAILABLE')?.retryable, true);
  assert.throws(
    () => capabilities.getByRef('missing.capability@1'),
    (error: unknown) => error instanceof HttpError && error.status === 422 && error.code === 'CAPABILITY_NOT_FOUND',
  );

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-governance-caps-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const original = JSON.parse(
    fs.readFileSync(path.join(ordersDir, 'capabilities', 'crawler.fetch.v1.json'), 'utf8'),
  );
  fs.writeFileSync(path.join(dir, 'crawler.fetch.v1.json'), JSON.stringify(original, null, 2));
  fs.writeFileSync(
    path.join(dir, 'crawler.fetch.duplicate.v1.json'),
    JSON.stringify({ ...original, title: 'duplicate' }, null, 2),
  );
  const contracts = new ContractRegistry(schemaDirs());
  assert.throws(
    () => new CapabilityRegistry(contracts, dir),
    (error: unknown) => error instanceof HttpError && error.code === 'CAPABILITY_DUPLICATE',
  );

  fs.rmSync(path.join(dir, 'crawler.fetch.duplicate.v1.json'));
  fs.writeFileSync(
    path.join(dir, 'crawler.fetch.v1.json'),
    JSON.stringify({ ...original, examples: { ...original.examples, input: {} } }, null, 2),
  );
  assert.throws(
    () => new CapabilityRegistry(contracts, dir),
    (error: unknown) => error instanceof HttpError && error.code === 'CAPABILITY_EXAMPLE_INVALID',
  );
});

test('capability catalog and field reverse index are built from contracts and workflows', () => {
  const { capabilities, workflows } = loadCapabilities();
  const catalog = buildCatalog(capabilities, workflows);
  assert.equal(catalog.capabilities.length, 3);
  assert.equal(catalog.workflows.length, 2);
  assert.equal(catalog.fieldUsages.length, 6);
  assert.deepEqual(
    catalog.fieldUsages.map((usage) => `${usage.source} -> ${usage.target}`),
    [
      'workflow-input@1.input.sourceUrl -> crawler.fetch@1.input.sourceUrl',
      'crawler.fetch@1.output.contentRef -> agent.analyze@1.input.contentRef',
      'workflow-input@1.input.orderId -> business.persist@1.input.orderId',
      'agent.analyze@1.output.analysisRef -> business.persist@1.input.analysisRef',
      'agent.analyze@1.output.summary -> business.persist@1.input.summary',
      'agent.analyze@1.output.score -> business.persist@1.input.score',
    ],
  );
  const agent = catalog.capabilities.find((item) => item.ref === 'agent.analyze@1')!;
  assert.equal(agent.effects.kind, 'EXTERNAL_WRITE');
  assert.ok(agent.errors.some((item) => item.code === 'ANALYSIS_TEMPORARY'));
  assert.deepEqual(agent.consumers, [
    { workflowRef: 'scrape-analyze-persist@2', stepId: 'analyze' },
  ]);
  assert.equal(agent.runtime.modelVersion, 'deterministic-demo-v1');

  const contentRef = searchCatalog(catalog, 'contentRef');
  assert.ok(
    contentRef.fieldUsages.some(
      (usage) =>
        usage.source === 'crawler.fetch@1.output.contentRef' &&
        usage.target === 'agent.analyze@1.input.contentRef' &&
        usage.expression === '$fetch.contentRef',
    ),
  );
  const orderId = searchCatalog(catalog, 'orderId');
  assert.ok(
    orderId.fieldUsages.some(
      (usage) =>
        usage.source === 'workflow-input@1.input.orderId' &&
        usage.target === 'business.persist@1.input.orderId',
    ),
  );
  assert.ok(!orderId.fieldUsages.some((usage) => usage.target.startsWith('agent.analyze@1.input.orderId')));
  assert.equal(searchCatalog(catalog, '').summary.fieldUsageCount, 6);
});
