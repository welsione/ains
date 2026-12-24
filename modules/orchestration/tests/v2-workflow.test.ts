import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpError } from '../../../foundation/runtime/core/errors.js';
import { ContractRegistry } from '../../../foundation/runtime/contracts/schema-registry.js';
import { openDatabaseConnection } from '../../../foundation/runtime/server/database.js';
import { CapabilityRegistry } from '../../governance/backend/public.js';
import {
  WorkflowRegistry,
  WorkflowRuntime,
  ensureOrchestrationSchema,
  loadWorkflowDefinitions,
  type WorkflowContext,
  type WorkflowDefinition,
} from '../backend/public.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const ordersContracts = path.join(
  repoRoot,
  'examples/order-analysis/modules/orders/contracts',
);
const schemaDirs = [
  path.join(repoRoot, 'foundation/runtime/contracts/schemas'),
  path.join(repoRoot, 'modules/orchestration/contracts/schemas'),
  path.join(repoRoot, 'modules/governance/contracts/schemas'),
  path.join(ordersContracts, 'schemas'),
  path.join(repoRoot, 'examples/order-analysis/modules/profile/contracts/schemas'),
].filter((dir) => fs.existsSync(dir));

const ctx: WorkflowContext = { tenantId: 'tenant-a', appId: 'app-a', userId: 'tester' };
const input = {
  orderId: 'ORD-V2-1',
  sourceUrl: 'https://example.com/orders/v2-1',
};

function makeHarness(options: {
  definitions?: WorkflowDefinition[];
  budgets?: Record<string, number>;
  defaultBudget?: number;
} = {}) {
  const contracts = new ContractRegistry(schemaDirs);
  const capabilities = new CapabilityRegistry(
    contracts,
    path.join(ordersContracts, 'capabilities'),
  );
  const definitions =
    options.definitions ??
    loadWorkflowDefinitions(contracts, capabilities, path.join(ordersContracts, 'workflows'));
  const registry = new WorkflowRegistry(contracts, definitions, capabilities);
  const db = openDatabaseConnection(':memory:');
  ensureOrchestrationSchema(db);
  let clock = new Date('2026-03-01T00:00:00.000Z');
  const runtime = new WorkflowRuntime({
    db,
    registry,
    contracts,
    capabilities,
    now: () => clock,
    modelTokenBudgets: options.budgets,
    defaultModelTokenBudget: options.defaultBudget ?? 2400,
  });
  return {
    contracts,
    capabilities,
    definitions,
    registry,
    db,
    runtime,
    advance(ms: number) {
      clock = new Date(clock.getTime() + ms);
    },
    close() {
      db.close();
    },
  };
}

function start(
  h: ReturnType<typeof makeHarness>,
  businessKey = 'ORD-V2-1/run-1',
  data: { orderId: string; sourceUrl: string } = input,
  version?: number,
  context: WorkflowContext = ctx,
) {
  return h.runtime.startProcess({
    workflowId: 'scrape-analyze-persist',
    version,
    businessKey,
    input: data,
    context,
  });
}

function poll(h: ReturnType<typeof makeHarness>, taskType: string, context = ctx) {
  return h.runtime.pollTask({ workerId: 'w-v2', taskTypes: [taskType], context });
}

const fetchOutput = { contentRef: 'object://demo-content/p/op/content.html' };
const analyzeOutput = {
  analysisRef: 'object://demo-analysis/p/op/analysis.json',
  summary: '内容分析完成',
  score: 88,
};
const persistOutput = {
  recordId: 'rec-v2-1',
  persistedAt: '2026-03-01T00:00:00.000Z',
};

test('v2: platform assembles minimal inputs from explicit field bindings', (t) => {
  const h = makeHarness();
  t.after(() => h.close());

  const started = start(h);
  assert.equal(started.idempotent, false);
  assert.equal(started.process.workflowVersion, 2);
  assert.ok(started.process.resolved);
  assert.equal(started.process.resolved.capabilities.length, 3);
  assert.match(started.process.resolved.definitionDigest, /^[a-f0-9]{64}$/);

  const fetch = poll(h, 'crawler.fetch')!;
  assert.deepEqual(fetch.input, { sourceUrl: input.sourceUrl });
  assert.equal(fetch.capabilityKey, 'crawler.fetch');
  assert.equal(fetch.capabilityVersion, 1);
  assert.equal(fetch.operationId, `op_${started.process.id}_fetch`);
  assert.ok(!Object.hasOwn(fetch.input, 'orderId'));
  h.runtime.reportTask(
    fetch.id,
    {
      attempt: 1,
      status: 'SUCCEEDED',
      output: fetchOutput,
      execution: {
        implementationVersion: 'crawler-test',
        configVersion: 'config-1',
      },
    },
    ctx,
  );

  const analyze = poll(h, 'agent.analyze')!;
  assert.deepEqual(analyze.input, { contentRef: fetchOutput.contentRef });
  assert.ok(!Object.hasOwn(analyze.input, 'orderId'));
  assert.ok(!Object.hasOwn(analyze.input, 'sourceUrl'));
  assert.equal(analyze.operationId, `op_${started.process.id}_analyze`);
  const analyzeResult = h.runtime.reportTask(
    analyze.id,
    {
      attempt: 1,
      status: 'SUCCEEDED',
      output: analyzeOutput,
      execution: {
        implementationVersion: 'analyzer-test-2',
        configVersion: 'rules-2',
        modelVersion: 'model-2',
        promptVersion: 'prompt-2',
      },
      usage: { modelTokens: 70 },
    },
    ctx,
  );
  assert.equal(analyzeResult.task.execution?.implementationVersion, 'analyzer-test-2');
  assert.equal(analyzeResult.task.usage?.modelTokens, 70);

  const save = poll(h, 'business.persist')!;
  assert.deepEqual(save.input, {
    orderId: input.orderId,
    analysisRef: analyzeOutput.analysisRef,
    summary: analyzeOutput.summary,
    score: analyzeOutput.score,
  });
  assert.ok(!Object.hasOwn(save.input, 'contentRef'));
  assert.ok(!Object.hasOwn(save.input, 'sourceUrl'));
  assert.equal(save.operationId, `op_${started.process.id}_save`);

  const final = h.runtime.reportTask(
    save.id,
    {
      attempt: 1,
      status: 'SUCCEEDED',
      output: persistOutput,
      execution: {
        implementationVersion: 'persist-test',
        configVersion: 'db-1',
      },
    },
    ctx,
  );
  assert.equal(final.process.state, 'COMPLETED');
  assert.deepEqual(final.process.output, persistOutput);
  assert.deepEqual(
    h.runtime.getProcess(started.process.id, ctx).tasks.map((task) => task.capabilityKey),
    ['crawler.fetch', 'agent.analyze', 'business.persist'],
  );
  const resources = h.runtime.getResourceUsage(ctx);
  assert.equal(resources[0].used, 70);
  assert.equal(resources[0].reserved, 0);
});

test('v2: omitted version retry keeps original version after a newer workflow is published', (t) => {
  const h = makeHarness();
  t.after(() => h.close());

  const original = start(h);
  assert.equal(original.process.workflowVersion, 2);

  const latestDefinition = h.definitions.find(
    (definition) => definition.id === 'scrape-analyze-persist' && definition.version === 2,
  )!;
  const v3 = structuredClone(latestDefinition) as WorkflowDefinition;
  v3.version = 3;
  v3.title = 'v3 test';
  h.registry.register(v3);

  const replay = start(h);
  assert.equal(replay.idempotent, true);
  assert.equal(replay.process.id, original.process.id);
  assert.equal(replay.process.workflowVersion, 2);

  assert.throws(
    () => start(h, 'ORD-V2-1/run-1', input, 3),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 409 &&
      error.code === 'IDEMPOTENCY_VERSION_CONFLICT',
  );

  const fresh = start(h, 'ORD-V2-1/run-2');
  assert.equal(fresh.process.workflowVersion, 3);
  assert.notEqual(fresh.process.id, original.process.id);
});

test('v2: publish rejects missing step and invalid field bindings with exact paths', (t) => {
  const base = makeHarness();
  const v2 = base.definitions.find(
    (definition) => definition.id === 'scrape-analyze-persist' && definition.version === 2,
  )!;
  base.close();

  const skipped = structuredClone(v2) as WorkflowDefinition;
  // Bypass analyze: fetch -> save. save still maps $analyze.* fields.
  skipped.steps[0].next = 'save';
  skipped.steps = [skipped.steps[0], skipped.steps[2]];
  const h = makeHarness({ definitions: [v2] });
  t.after(() => h.close());
  assert.throws(
    () => h.registry.register(skipped),
    (error: unknown) => {
      if (!(error instanceof HttpError) || error.status !== 422) return false;
      const details = error.details as {
        issues: Array<{ path: string; code: string }>;
      };
      const paths = details.issues.map((issue) => issue.path);
      return (
        error.code === 'WORKFLOW_DEFINITION_INVALID' &&
        paths.includes('save.input.analysisRef') &&
        paths.includes('save.input.summary') &&
        paths.includes('save.input.score')
      );
    },
  );

  const renamedSource = structuredClone(v2) as WorkflowDefinition;
  const analyzeStep = renamedSource.steps[1];
  assert.ok('input' in analyzeStep);
  analyzeStep.input.contentRef = '$fetch.missingField';
  assert.throws(
    () => h.registry.register(renamedSource),
    (error: unknown) => {
      if (!(error instanceof HttpError) || error.status !== 422) return false;
      const details = error.details as { issues: Array<{ path: string }> };
      return details.issues.some((issue) => issue.path === 'analyze.input.contentRef');
    },
  );

  const wrongOrder = structuredClone(v2) as WorkflowDefinition;
  const saveStep = wrongOrder.steps[2];
  assert.ok('input' in saveStep);
  saveStep.input.orderId = '$analyze.orderId';
  assert.throws(
    () => h.registry.register(wrongOrder),
    (error: unknown) => {
      if (!(error instanceof HttpError) || error.status !== 422) return false;
      const details = error.details as { issues: Array<{ path: string }> };
      return details.issues.some((issue) => issue.path === 'save.input.orderId');
    },
  );
});

test('v2: declared error retries under the same operationId and undeclared errors are rejected', (t) => {
  const h = makeHarness();
  t.after(() => h.close());
  const started = start(h);
  const first = poll(h, 'crawler.fetch')!;
  h.runtime.reportTask(
    first.id,
    {
      attempt: 1,
      status: 'FAILED',
      error: {
        code: 'SOURCE_UNAVAILABLE',
        message: 'temporary',
        retryable: true,
      },
      execution: { implementationVersion: 'crawler-test', configVersion: 'c1' },
    },
    ctx,
  );
  h.advance(100);
  const retry = poll(h, 'crawler.fetch')!;
  assert.equal(retry.attempt, 2);
  assert.notEqual(retry.id, first.id);
  assert.equal(retry.operationId, first.operationId);
  assert.deepEqual(retry.input, first.input);

  h.runtime.reportTask(
    retry.id,
    { attempt: 2, status: 'SUCCEEDED', output: fetchOutput },
    ctx,
  );
  const analyze = poll(h, 'agent.analyze')!;

  // Worker returns an error that is not declared by agent.analyze@1.
  h.runtime.reportTask(
    analyze.id,
    {
      attempt: 1,
      status: 'FAILED',
      error: { code: 'TOTALLY_UNKNOWN', message: 'bad', retryable: false },
    },
    ctx,
  );
  const detail = h.runtime.getProcess(started.process.id, ctx);
  assert.equal(detail.process.state, 'FAILED');
  assert.equal(detail.process.error?.code, 'CONTRACT_VIOLATION');
  assert.equal(
    detail.tasks.filter((task) => task.stepId === 'analyze').length,
    1,
    'contract violation must not be retried',
  );
});

test('v2: score above 100 fails output contract and never dispatches persist', (t) => {
  const h = makeHarness();
  t.after(() => h.close());
  const started = start(h);
  const fetch = poll(h, 'crawler.fetch')!;
  h.runtime.reportTask(
    fetch.id,
    { attempt: 1, status: 'SUCCEEDED', output: fetchOutput },
    ctx,
  );
  const analyze = poll(h, 'agent.analyze')!;
  assert.throws(
    () =>
      h.runtime.reportTask(
        analyze.id,
        {
          attempt: 1,
          status: 'SUCCEEDED',
          output: { ...analyzeOutput, score: 120 },
        },
        ctx,
      ),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 422 &&
      error.code === 'CONTRACT_VIOLATION',
  );
  const detail = h.runtime.getProcess(started.process.id, ctx);
  assert.equal(detail.process.state, 'FAILED');
  assert.equal(detail.process.error?.code, 'CONTRACT_VIOLATION');
  assert.equal(poll(h, 'business.persist'), null);
  assert.equal(detail.tasks.length, 2);
});

test('v2: model token quotas are isolated by tenant/app and cancel releases reservations', async (t) => {
  const h = makeHarness({
    defaultBudget: 200,
    budgets: { 'tenant-b:app-a': 500 },
  });
  t.after(() => h.close());

  async function runThroughAnalyze(
    businessKey: string,
    context: WorkflowContext,
    orderId: string,
  ): Promise<string> {
    const started = start(h, businessKey, { ...input, orderId }, undefined, context);
    const fetch = poll(h, 'crawler.fetch', context)!;
    h.runtime.reportTask(
      fetch.id,
      { attempt: 1, status: 'SUCCEEDED', output: fetchOutput },
      context,
    );
    return started.process.id;
  }

  // 1) first flow reserves 120, reports 70 actual -> used 70.
  const firstId = await runThroughAnalyze('quota-1', ctx, 'ORD-Q1');
  const firstAnalyze = poll(h, 'agent.analyze')!;
  h.runtime.reportTask(
    firstAnalyze.id,
    {
      attempt: 1,
      status: 'SUCCEEDED',
      output: analyzeOutput,
      usage: { modelTokens: 70 },
    },
    ctx,
  );
  assert.deepEqual(h.runtime.getResourceUsage(ctx)[0], {
    resource: 'modelTokens',
    used: 70,
    reserved: 0,
    budget: 200,
  });

  // 2) second flow fits after reserving 120 (70 + 120 <= 200).
  const secondId = await runThroughAnalyze('quota-2', ctx, 'ORD-Q2');
  const secondAnalyze = poll(h, 'agent.analyze')!;
  h.runtime.reportTask(
    secondAnalyze.id,
    {
      attempt: 1,
      status: 'SUCCEEDED',
      output: analyzeOutput,
      usage: { modelTokens: 70 },
    },
    ctx,
  );
  assert.equal(h.runtime.getProcessRecord(firstId, ctx).state, 'RUNNING');
  assert.equal(h.runtime.getProcessRecord(secondId, ctx).state, 'RUNNING');
  assert.equal(h.runtime.getResourceUsage(ctx)[0].used, 140);

  // 3) third flow: fetch succeeds, but next analyze cannot reserve 120 (140 + 120 > 200).
  const thirdId = await runThroughAnalyze('quota-3', ctx, 'ORD-Q3');
  const third = h.runtime.getProcessRecord(thirdId, ctx);
  assert.equal(third.state, 'FAILED');
  assert.equal(third.error?.code, 'RESOURCE_QUOTA_EXCEEDED');
  assert.equal(poll(h, 'agent.analyze'), null);

  // 4) another tenant/app has its own budget and is unaffected.
  const otherCtx = { tenantId: 'tenant-b', appId: 'app-a', userId: 'other' };
  const otherId = await runThroughAnalyze('quota-1', otherCtx, 'ORD-OTHER');
  const otherAnalyze = poll(h, 'agent.analyze', otherCtx)!;
  h.runtime.reportTask(
    otherAnalyze.id,
    {
      attempt: 1,
      status: 'SUCCEEDED',
      output: analyzeOutput,
      usage: { modelTokens: 80 },
    },
    otherCtx,
  );
  assert.equal(h.runtime.getProcessRecord(otherId, otherCtx).state, 'RUNNING');
  assert.equal(h.runtime.getResourceUsage(otherCtx)[0].used, 80);
});

test('v2: cancellation returns a queued model-token reservation', (t) => {
  const h = makeHarness({ defaultBudget: 200 });
  t.after(() => h.close());
  const started = start(h);
  const fetch = poll(h, 'crawler.fetch')!;
  h.runtime.reportTask(
    fetch.id,
    { attempt: 1, status: 'SUCCEEDED', output: fetchOutput },
    ctx,
  );
  assert.equal(h.runtime.getResourceUsage(ctx)[0].reserved, 120);
  h.runtime.cancelProcess(started.process.id, ctx);
  assert.deepEqual(h.runtime.getResourceUsage(ctx)[0], {
    resource: 'modelTokens',
    used: 0,
    reserved: 0,
    budget: 200,
  });
});
