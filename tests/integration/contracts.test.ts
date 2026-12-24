import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { HttpError } from '../../foundation/runtime/core/errors.ts';
import { ContractRegistry } from '../../foundation/runtime/contracts/schema-registry.ts';
import {
  readPageSchema,
  validatePageDefinition,
} from '../../foundation/runtime/contracts/page-contract.ts';
import {
  CapabilityRegistry,
  buildCatalog,
} from '../../modules/governance/backend/public.ts';
import {
  WorkflowRegistry,
  loadWorkflowDefinitions,
} from '../../modules/orchestration/backend/public.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const ordersContracts = path.join(
  root,
  'examples/order-analysis/modules/orders/contracts',
);
const schemaDirs = [
  path.join(root, 'foundation/runtime/contracts/schemas'),
  path.join(root, 'modules/orchestration/contracts/schemas'),
  path.join(root, 'modules/governance/contracts/schemas'),
  path.join(ordersContracts, 'schemas'),
  path.join(root, 'examples/order-analysis/modules/profile/contracts/schemas'),
].filter((dir) => fs.existsSync(dir));
const pageDirs = [
  path.join(ordersContracts, 'pages'),
  path.join(root, 'examples/order-analysis/modules/orders/frontend/pages'),
  path.join(root, 'examples/order-analysis/modules/profile/frontend/pages'),
].filter((dir) => fs.existsSync(dir));

test('page contract: current page is valid and rejects scripts, arbitrary expressions and unknown sources', () => {
  const current = readPageSchema('processes', pageDirs);
  assert.equal(current.pageId, 'processes');

  const clone = () => structuredClone(current) as {
    pageId: string;
    schemaVersion: number;
    schema: { body: Array<Record<string, unknown>> };
  };

  const unknownType = clone();
  unknownType.schema.body.push({ type: 'unknown-widget' });
  assert.throws(
    () => validatePageDefinition(unknownType),
    (error: unknown) =>
      error instanceof HttpError && error.code === 'PAGE_CONTRACT_VIOLATION',
  );

  const expression = clone();
  expression.schema.body.push({ type: 'text', content: '${orderId.toUpperCase()}' });
  assert.throws(
    () => validatePageDefinition(expression),
    (error: unknown) =>
      error instanceof HttpError &&
      error.code === 'PAGE_CONTRACT_VIOLATION' &&
      /arbitrary expression/.test(error.message),
  );

  const script = clone();
  script.schema.body.push({ type: 'text', script: 'alert(1)' });
  assert.throws(
    () => validatePageDefinition(script),
    (error: unknown) =>
      error instanceof HttpError && error.code === 'PAGE_CONTRACT_VIOLATION',
  );

  const dataSource = clone();
  dataSource.schema.body.push({
    type: 'crud',
    api: '/api/admin/users',
  });
  assert.throws(
    () => validatePageDefinition(dataSource),
    (error: unknown) =>
      error instanceof HttpError &&
      error.code === 'PAGE_CONTRACT_VIOLATION' &&
      /non-allowlisted/.test(error.message),
  );
});

test('capability catalog is generated from authoritative contracts and bindings', () => {
  const contracts = new ContractRegistry(schemaDirs);
  const capabilities = new CapabilityRegistry(
    contracts,
    path.join(ordersContracts, 'capabilities'),
  );
  const workflows = new WorkflowRegistry(
    contracts,
    loadWorkflowDefinitions(contracts, capabilities, path.join(ordersContracts, 'workflows')),
    capabilities,
  );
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
  assert.deepEqual(agent.inputSchema.required, ['contentRef']);
  assert.deepEqual(agent.runtime, {
    implementationVersion: 'analyzer-1.0.0',
    configVersion: 'score-rules-v1',
    modelVersion: 'deterministic-demo-v1',
    promptVersion: 'summary-prompt-v1',
  });
  assert.equal(agent.effects.kind, 'EXTERNAL_WRITE');
  assert.ok(agent.errors.some((item) => item.code === 'ANALYSIS_TEMPORARY'));
  assert.deepEqual(agent.consumers, [
    { workflowRef: 'scrape-analyze-persist@2', stepId: 'analyze' },
  ]);
});

test('closed schema compatibility: optional fields must still be checked against old receivers', () => {
  const contracts = new ContractRegistry(schemaDirs);
  const oldSchema = contracts.getSchema('analyze-completed')!;
  const oldPayload = {
    orderId: 'ORD-1',
    contentRef: 'content-ref',
    analysisRef: 'analysis-ref',
    summary: 'ok',
    score: 88,
  };
  const withOptionalField = { ...oldPayload, modelVersion: 'demo-v1' };

  assert.equal(contracts.validate('analyze-completed', oldPayload).length, 0);
  assert.notEqual(contracts.validate('analyze-completed', withOptionalField).length, 0);

  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const nextSchema = structuredClone(oldSchema);
  delete nextSchema.$id;
  nextSchema.properties = {
    ...(nextSchema.properties as Record<string, unknown>),
    modelVersion: { type: 'string' },
  };
  const validateNext = ajv.compile(nextSchema);
  assert.equal(validateNext(oldPayload), true);
  assert.equal(validateNext(withOptionalField), true);
});
