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
  type WorkflowContext,
  type WorkflowDefinition,
} from '../backend/public.js';
interface WorkflowInput {
  orderId: string;
  sourceUrl: string;
}
interface ScrapeCompleted {
  orderId: string;
  sourceUrl: string;
  contentRef: string;
  contentHash: string;
  bytes: number;
}
interface AnalyzeCompleted {
  orderId: string;
  contentRef: string;
  analysisRef: string;
  summary: string;
  score: number;
}
interface PersistResult {
  orderId: string;
  analysisRef: string;
  recordId: string;
  persistedAt: string;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const fixtureRoot = path.join(repoRoot, 'tests/fixtures/orchestration-workflow');
const schemaDirs = [
  path.join(repoRoot, 'foundation/runtime/contracts/schemas'),
  path.join(repoRoot, 'modules/orchestration/contracts/schemas'),
  path.join(repoRoot, 'modules/governance/contracts/schemas'),
  path.join(fixtureRoot, 'schemas'),
];
const capabilitiesDir = path.join(fixtureRoot, 'capabilities');

const ctx: WorkflowContext = { tenantId: 'tenant-a', appId: 'app-a', userId: 'tester' };

function workflow(
  overrides: Partial<WorkflowDefinition> = {},
  timeoutMs = 1000,
): WorkflowDefinition {
  return {
    id: 'test-flow',
    version: 1,
    title: 'test',
    inputSchema: 'workflow-input',
    steps: [
      {
        id: 'scrape',
        task: 'scrape',
        outputSchema: 'scrape-completed',
        next: 'analyze',
        timeoutMs,
        retry: { maxAttempts: 2, backoffMs: 100 },
      },
      {
        id: 'analyze',
        task: 'analyze',
        outputSchema: 'analyze-completed',
        next: 'persist',
        timeoutMs,
        retry: { maxAttempts: 2, backoffMs: 100 },
      },
      {
        id: 'persist',
        task: 'persist',
        outputSchema: 'persist-result',
        next: null,
        timeoutMs,
        retry: { maxAttempts: 1, backoffMs: 0 },
      },
    ],
    ...overrides,
  };
}

function makeHarness(definitions: WorkflowDefinition[] = [workflow()]) {
  const contracts = new ContractRegistry(schemaDirs);
  const capabilities = new CapabilityRegistry(contracts, capabilitiesDir);
  const registry = new WorkflowRegistry(contracts, definitions, capabilities);
  const db = openDatabaseConnection(':memory:');
  ensureOrchestrationSchema(db);
  let clock = new Date('2026-01-01T00:00:00.000Z');
  const runtime = new WorkflowRuntime({
    db,
    registry,
    contracts,
    capabilities,
    now: () => clock,
  });
  return {
    contracts,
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

const startInput: WorkflowInput = {
  orderId: 'ORD-1',
  sourceUrl: 'https://example.com/orders/1',
};

const scrapeOutput: ScrapeCompleted = {
  orderId: 'ORD-1',
  sourceUrl: 'https://example.com/orders/1',
  contentRef: 'object://demo-content/p/content.html',
  contentHash: 'a'.repeat(64),
  bytes: 123,
};

const analyzeOutput: AnalyzeCompleted = {
  orderId: 'ORD-1',
  contentRef: 'object://demo-content/p/content.html',
  analysisRef: 'object://demo-analysis/p/analysis.json',
  summary: 'ok',
  score: 88,
};

const persistOutput: PersistResult = {
  orderId: 'ORD-1',
  analysisRef: 'object://demo-analysis/p/analysis.json',
  recordId: 'rec-1',
  persistedAt: '2026-01-01T00:00:00.000Z',
};

function start(h: ReturnType<typeof makeHarness>, businessKey = 'biz-1') {
  return h.runtime.startProcess({
    workflowId: 'test-flow',
    businessKey,
    input: startInput,
    context: ctx,
  });
}

test('happy path: platform owns state and advances A -> B -> C', (t) => {
  const h = makeHarness();
  t.after(() => h.close());

  const started = start(h);
  assert.equal(started.idempotent, false);
  assert.equal(started.process.state, 'RUNNING');
  assert.equal(started.process.currentStep, 'scrape');

  const scrape = h.runtime.pollTask({
    workerId: 'w1',
    taskTypes: ['scrape', 'analyze', 'persist'],
    context: ctx,
  });
  assert.equal(scrape?.taskType, 'scrape');
  assert.deepEqual(scrape?.input, startInput);
  assert.equal(scrape?.attempt, 1);

  assert.equal(
    h.runtime.pollTask({
      workerId: 'w1',
      taskTypes: ['scrape'],
      context: ctx,
    }),
    null,
    'leased task must not be handed to another poll',
  );

  const afterScrape = h.runtime.reportTask(
    scrape!.id,
    { attempt: 1, status: 'SUCCEEDED', output: scrapeOutput },
    ctx,
  );
  assert.equal(afterScrape.process.state, 'RUNNING');
  assert.equal(afterScrape.process.currentStep, 'analyze');

  const analyze = h.runtime.pollTask({
    workerId: 'w1',
    taskTypes: ['analyze'],
    context: ctx,
  });
  assert.equal(analyze?.taskType, 'analyze');
  assert.deepEqual(analyze?.input, scrapeOutput, 'B receives A output as task input');

  h.runtime.reportTask(
    analyze!.id,
    { attempt: 1, status: 'SUCCEEDED', output: analyzeOutput },
    ctx,
  );

  const persist = h.runtime.pollTask({
    workerId: 'w1',
    taskTypes: ['persist'],
    context: ctx,
  });
  assert.equal(persist?.taskType, 'persist');
  assert.deepEqual(persist?.input, analyzeOutput, 'C receives B output as task input');

  const final = h.runtime.reportTask(
    persist!.id,
    { attempt: 1, status: 'SUCCEEDED', output: persistOutput },
    ctx,
  );
  assert.equal(final.process.state, 'COMPLETED');
  assert.equal(final.process.currentStep, null);
  assert.deepEqual(final.process.output, persistOutput);

  const detail = h.runtime.getProcess(started.process.id, ctx);
  assert.deepEqual(
    detail.tasks.map((task) => task.state),
    ['SUCCEEDED', 'SUCCEEDED', 'SUCCEEDED'],
  );
  assert.ok(detail.events.some((event) => event.type === 'process.completed'));
  assert.equal(detail.events.at(-1)?.type, 'process.completed');
});

test('idempotent start and tenant/app scoping', (t) => {
  const h = makeHarness();
  t.after(() => h.close());

  const first = start(h);
  const second = start(h);
  assert.equal(second.idempotent, true);
  assert.equal(second.process.id, first.process.id);
  assert.equal(h.runtime.listProcesses(ctx).length, 1);

  assert.throws(
    () =>
      h.runtime.startProcess({
        workflowId: 'test-flow',
        businessKey: 'biz-1',
        input: { orderId: 'ORD-2', sourceUrl: 'https://example.com/orders/2' },
        context: ctx,
      }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 409 &&
      error.code === 'IDEMPOTENCY_KEY_REUSED',
  );

  const otherTenant = { tenantId: 'tenant-b', appId: 'app-a' };
  const other = h.runtime.startProcess({
    workflowId: 'test-flow',
    businessKey: 'biz-1',
    input: startInput,
    context: otherTenant,
  });
  assert.notEqual(other.process.id, first.process.id);
  assert.equal(h.runtime.listProcesses(otherTenant).length, 1);
  assert.throws(
    () => h.runtime.getProcess(first.process.id, otherTenant),
    (error: unknown) => error instanceof HttpError && error.status === 404,
  );
});

test('retryable failure retries after backoff and then succeeds', (t) => {
  const h = makeHarness();
  t.after(() => h.close());
  const started = start(h);

  const first = h.runtime.pollTask({
    workerId: 'w1',
    taskTypes: ['scrape'],
    context: ctx,
  });
  assert.equal(first?.attempt, 1);

  h.runtime.reportTask(
    first!.id,
    {
      attempt: 1,
      status: 'FAILED',
      error: { code: 'FLAKY', message: 'transient', retryable: true },
    },
    ctx,
  );

  assert.equal(h.runtime.getProcessRecord(started.process.id, ctx).state, 'RUNNING');
  assert.equal(
    h.runtime.pollTask({
      workerId: 'w1',
      taskTypes: ['scrape'],
      context: ctx,
    }),
    null,
    'retry must respect backoff',
  );

  h.advance(100);
  const second = h.runtime.pollTask({
    workerId: 'w1',
    taskTypes: ['scrape'],
    context: ctx,
  });
  assert.equal(second?.attempt, 2);
  h.runtime.reportTask(
    second!.id,
    { attempt: 2, status: 'SUCCEEDED', output: scrapeOutput },
    ctx,
  );

  const detail = h.runtime.getProcess(started.process.id, ctx);
  const scrapeTasks = detail.tasks.filter((task) => task.stepId === 'scrape');
  assert.deepEqual(
    scrapeTasks.map((task) => [task.attempt, task.state]),
    [
      [1, 'FAILED'],
      [2, 'SUCCEEDED'],
    ],
  );
  assert.ok(detail.events.some((event) => event.type === 'task.retry_scheduled'));
});

test('non-retryable failure fails the process', (t) => {
  const h = makeHarness();
  t.after(() => h.close());
  const started = start(h);
  const task = h.runtime.pollTask({
    workerId: 'w1',
    taskTypes: ['scrape'],
    context: ctx,
  })!;
  const result = h.runtime.reportTask(
    task.id,
    {
      attempt: 1,
      status: 'FAILED',
      error: { code: 'REJECTED', message: 'bad input', retryable: false },
    },
    ctx,
  );
  assert.equal(result.process.state, 'FAILED');
  assert.equal(result.process.error?.code, 'REJECTED');
  assert.equal(
    h.runtime.pollTask({ workerId: 'w1', taskTypes: ['scrape'], context: ctx }),
    null,
  );
  const detail = h.runtime.getProcess(started.process.id, ctx);
  assert.equal(detail.events.at(-1)?.type, 'process.failed');
});

test('contract violation fails the task and process (422 at API boundary)', (t) => {
  const h = makeHarness();
  t.after(() => h.close());
  const started = start(h);
  const task = h.runtime.pollTask({
    workerId: 'w1',
    taskTypes: ['scrape'],
    context: ctx,
  })!;

  assert.throws(
    () =>
      h.runtime.reportTask(
        task.id,
        {
          attempt: 1,
          status: 'SUCCEEDED',
          output: { orderId: 'ORD-1' },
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
  assert.equal(detail.tasks[0]?.state, 'FAILED');
  assert.ok(detail.events.some((event) => event.type === 'task.failed'));
});

test('stale attempt and duplicate report handling', (t) => {
  const h = makeHarness();
  t.after(() => h.close());
  const started = start(h);
  const first = h.runtime.pollTask({
    workerId: 'w1',
    taskTypes: ['scrape'],
    context: ctx,
  })!;
  h.runtime.reportTask(
    first.id,
    {
      attempt: 1,
      status: 'FAILED',
      error: { code: 'FLAKY', message: 'transient', retryable: true },
    },
    ctx,
  );
  h.advance(100);
  const second = h.runtime.pollTask({
    workerId: 'w1',
    taskTypes: ['scrape'],
    context: ctx,
  })!;
  assert.equal(second.attempt, 2);

  assert.throws(
    () =>
      h.runtime.reportTask(
        second.id,
        { attempt: 1, status: 'SUCCEEDED', output: scrapeOutput },
        ctx,
      ),
    (error: unknown) =>
      error instanceof HttpError && error.code === 'STALE_ATTEMPT' && error.status === 409,
  );

  const ok = h.runtime.reportTask(
    second.id,
    { attempt: 2, status: 'SUCCEEDED', output: scrapeOutput },
    ctx,
  );
  assert.equal(ok.duplicate, false);

  const duplicate = h.runtime.reportTask(
    second.id,
    { attempt: 2, status: 'SUCCEEDED', output: scrapeOutput },
    ctx,
  );
  assert.equal(duplicate.duplicate, true);

  assert.throws(
    () =>
      h.runtime.reportTask(
        first.id,
        { attempt: 1, status: 'SUCCEEDED', output: scrapeOutput },
        ctx,
      ),
    (error: unknown) => error instanceof HttpError && error.status === 409,
  );

  const detail = h.runtime.getProcess(started.process.id, ctx);
  const taskSuccessEvents = detail.events.filter((event) => event.type === 'task.succeeded');
  assert.equal(taskSuccessEvents.length, 1, 'duplicate report must not duplicate events');
});

test('timeout is detected by the platform and schedules retry', (t) => {
  const h = makeHarness([workflow({}, 50)]);
  t.after(() => h.close());
  const started = start(h);
  const task = h.runtime.pollTask({
    workerId: 'w1',
    taskTypes: ['scrape'],
    context: ctx,
  })!;
  assert.equal(task.attempt, 1);

  h.advance(50);
  const detail = h.runtime.getProcess(started.process.id, ctx);
  assert.equal(detail.tasks[0]?.state, 'TIMED_OUT');
  assert.equal(detail.process.state, 'RUNNING');
  assert.ok(detail.events.some((event) => event.type === 'task.timed_out'));

  h.advance(100);
  const retry = h.runtime.pollTask({
    workerId: 'w1',
    taskTypes: ['scrape'],
    context: ctx,
  });
  assert.equal(retry?.attempt, 2);
});

test('timeout without retry budget fails the process', (t) => {
  const def = workflow({}, 50);
  def.steps[0].retry = { maxAttempts: 1, backoffMs: 0 };
  const h = makeHarness([def]);
  t.after(() => h.close());
  const started = start(h);
  h.runtime.pollTask({ workerId: 'w1', taskTypes: ['scrape'], context: ctx });
  h.advance(50);
  const detail = h.runtime.getProcess(started.process.id, ctx);
  assert.equal(detail.tasks[0]?.state, 'TIMED_OUT');
  assert.equal(detail.process.state, 'FAILED');
  assert.equal(detail.process.error?.code, 'TASK_TIMEOUT');
});

test('cancel stops queued and leased tasks', (t) => {
  const h = makeHarness();
  t.after(() => h.close());
  const started = start(h);
  const task = h.runtime.pollTask({
    workerId: 'w1',
    taskTypes: ['scrape'],
    context: ctx,
  })!;
  const cancelled = h.runtime.cancelProcess(started.process.id, ctx, 'user cancelled');
  assert.equal(cancelled.state, 'CANCELLED');
  assert.equal(
    h.runtime.pollTask({ workerId: 'w1', taskTypes: ['scrape'], context: ctx }),
    null,
  );
  assert.throws(
    () =>
      h.runtime.reportTask(
        task.id,
        { attempt: 1, status: 'SUCCEEDED', output: scrapeOutput },
        ctx,
      ),
    (error: unknown) => error instanceof HttpError && error.status === 409,
  );
});

test('workflow definition is pinned at start and version defaults to latest', (t) => {
  const v1 = workflow({ version: 1 }, 1000);
  const v2 = workflow({ version: 2 }, 2000);
  const h = makeHarness([v1, v2]);
  t.after(() => h.close());

  const pinned = h.runtime.startProcess({
    workflowId: 'test-flow',
    version: 1,
    businessKey: 'pinned',
    input: startInput,
    context: ctx,
  });
  const latest = h.runtime.startProcess({
    workflowId: 'test-flow',
    businessKey: 'latest',
    input: startInput,
    context: ctx,
  });

  assert.equal(pinned.process.workflowVersion, 1);
  assert.equal(pinned.process.definition.steps[0]?.timeoutMs, 1000);
  assert.equal(latest.process.workflowVersion, 2);
  assert.equal(latest.process.definition.steps[0]?.timeoutMs, 2000);
});
