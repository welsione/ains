import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildRootApp } from '../../apps/server/src/app.ts';
import { modules as serverModules } from '../../.ains/generated/registry/server.js';
import { buildServiceNodes, createHeartbeatStore } from '../../modules/governance/backend/public.ts';
import { PersistStore } from '../../examples/order-analysis/modules/orders/workers/public.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const fixtureDir = path.join(here, '../fixtures/legacy-r0');
const expected = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'expected.json'), 'utf8')) as {
  scope: { tenantId: string; appId: string; userId: string };
  processes: Array<{
    businessKey: string;
    processId: string;
    workflowId: string;
    workflowVersion: number;
    state: string;
    definitionDigest: string | null;
    capabilityPins: Array<{ stepId: string; ref: string; contractDigest: string }>;
    tasks: Array<{
      taskId: string;
      stepId: string;
      taskType: string;
      capabilityKey: string | null;
      capabilityVersion: number | null;
      operationId: string | null;
      attempt: number;
      state: string;
      workerId: string | null;
      reservedTokens: number;
    }>;
  }>;
  receipts: Array<{
    recordId: string;
    orderId: string;
    analysisRef: string;
    summary: string;
    score: number;
    persistedAt: string;
    operationId: string;
  }>;
  leasedTaskId: string;
  resourceUsage: Array<{ resource: string; used: number; reserved: number; budget: number }>;
};

function copyFixture(t: test.TestContext): { dbPath: string; workerDbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-legacy-fixture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'legacy-demo.sqlite');
  const workerDbPath = path.join(dir, 'worker.sqlite');
  fs.copyFileSync(path.join(fixtureDir, 'legacy-demo.sqlite'), dbPath);
  fs.copyFileSync(path.join(fixtureDir, 'worker.sqlite'), workerDbPath);
  return { dbPath, workerDbPath };
}

test('legacy R0 fixture: open, inspect, report/retry, restart and receipt reuse keep original identity', async (t) => {
  const { dbPath, workerDbPath } = copyFixture(t);
  const clock = () => new Date('2026-01-01T00:00:03.000Z');
  const demo = await buildRootApp({ rootDir: root, dbPath, serveStatic: false, now: clock , modules: serverModules });
  try {
    // Existing completed, queued and leased records retain keys, versions, attempts, operationIds and digests.
    for (const recorded of expected.processes) {
      const process = demo.runtime.getProcessRecord(recorded.processId, expected.scope);
      assert.equal(process.businessKey, recorded.businessKey);
      assert.equal(process.workflowId, recorded.workflowId);
      assert.equal(process.workflowVersion, recorded.workflowVersion);
      assert.equal(process.state, recorded.state);
      assert.equal(process.resolved?.definitionDigest, recorded.definitionDigest);
      assert.deepEqual(
        process.resolved?.capabilities.map((pin) => ({
          stepId: pin.stepId,
          ref: pin.ref,
          contractDigest: pin.contractDigest,
        })),
        recorded.capabilityPins,
      );
      const detail = demo.runtime.getProcess(recorded.processId, expected.scope);
      assert.deepEqual(
        detail.tasks.map((task) => ({
          taskId: task.id,
          stepId: task.stepId,
          taskType: task.taskType,
          capabilityKey: task.capabilityKey,
          capabilityVersion: task.capabilityVersion,
          operationId: task.operationId,
          attempt: task.attempt,
          state: task.state,
          workerId: task.workerId,
          reservedTokens: task.reservedTokens,
        })),
        recorded.tasks,
      );
    }
    assert.deepEqual(demo.runtime.getResourceUsage(expected.scope), expected.resourceUsage);

    // Worker-owned receipt database stays readable and reuses the original receipt.
    const store = new PersistStore(workerDbPath);
    try {
      for (const receipt of expected.receipts) {
        assert.deepEqual(
          store.getByRecordId(expected.scope.tenantId, expected.scope.appId, receipt.recordId),
          receipt,
        );
      }
    } finally {
      store.close();
    }

    // Capability-bound leases cannot be reported through the legacy route.
    const firstLeasedProcess = expected.processes.find((item) => item.state === 'RUNNING' && item.tasks[0]?.state === 'LEASED')!;
    const leasedTask = firstLeasedProcess.tasks[0];
    assert.throws(
      () =>
        demo.runtime.reportTask(
          expected.leasedTaskId,
          {
            attempt: leasedTask.attempt,
            status: 'SUCCEEDED',
            output: { contentRef: 'object://demo-content/legacy/op/content.html' },
          },
          expected.scope,
        ),
      (error: unknown) =>
        error instanceof Error &&
        (error as { status?: number }).status === 409 &&
        (error as { code?: string }).code === 'SESSION_BOUND_TASK',
    );
    const afterReport = demo.runtime.getProcess(firstLeasedProcess.processId, expected.scope);
    assert.equal(afterReport.process.state, 'RUNNING');
    assert.equal(afterReport.process.currentStep, 'fetch');
    assert.equal(afterReport.tasks.length, 1);
    assert.equal(afterReport.tasks[0]?.state, 'LEASED');
    assert.deepEqual(demo.runtime.getResourceUsage(expected.scope), expected.resourceUsage);

    // Service view still sees the legacy tasks through the injected read-only provider.
    const nodes = buildServiceNodes({
      capabilities: demo.capabilities,
      taskStats: demo.taskStats,
      heartbeatStore: createHeartbeatStore(demo.db),
      context: expected.scope,
    });
    assert.equal(nodes.summary.activeTasks, 2);

    // A new process on the same workflow keeps the exact historical definition/capability digests.
    const fresh = demo.runtime.startProcess({
      workflowId: 'scrape-analyze-persist',
      version: 2,
      businessKey: 'R4-DIGEST-CHECK',
      input: { orderId: 'R4-DIGEST-CHECK', sourceUrl: 'https://example.com/orders/digest' },
      context: expected.scope,
    });
    assert.equal(fresh.process.resolved?.definitionDigest, expected.processes[0].definitionDigest);
    assert.deepEqual(
      fresh.process.resolved?.capabilities.map((pin) => ({
        stepId: pin.stepId,
        ref: pin.ref,
        contractDigest: pin.contractDigest,
      })),
      expected.processes[0].capabilityPins,
    );
  } finally {
    await demo.app.close();
  }

  // Reopen the same database: the rejected report leaves the lease intact and the new process survives.
  const reopened = await buildRootApp({ rootDir: root, dbPath, serveStatic: false, now: clock , modules: serverModules });
  try {
    const firstLeasedProcess = expected.processes.find((item) => item.state === 'RUNNING' && item.tasks[0]?.state === 'LEASED')!;
    const detail = reopened.runtime.getProcess(firstLeasedProcess.processId, expected.scope);
    assert.equal(detail.process.currentStep, 'fetch');
    assert.equal(detail.tasks.find((task) => task.stepId === 'analyze'), undefined);
    assert.equal(detail.tasks[0]?.state, 'LEASED');
    const fresh = reopened.runtime.listProcesses(expected.scope).find((process) => process.businessKey === 'R4-DIGEST-CHECK');
    assert.ok(fresh);
    assert.equal(fresh.workflowVersion, 2);
  } finally {
    await reopened.app.close();
  }
});
