import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ContractRegistry } from '../../../foundation/runtime/contracts/schema-registry.ts';
import { openDatabaseConnection } from '../../../foundation/runtime/server/database.ts';
import { CapabilityRegistry } from '../../../modules/governance/backend/public.ts';
import {
  WorkflowRegistry,
  WorkflowRuntime,
  ensureOrchestrationSchema,
} from '../../../modules/orchestration/backend/public.ts';
import type { TaskReportV2 } from '../../../.ains/generated/modules/orchestration/contracts/task-report/v2.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const env = process.env;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const dbPath = env.DB_PATH as string;
  const capsDir = env.CAPS_DIR as string;
  const schemasDir = env.SCHEMAS_DIR as string;
  const taskId = env.TASK_ID as string;
  const reportFile = env.REPORT_FILE as string;
  const nowIso = env.NOW as string;
  const readyFile = env.READY_FILE as string;
  const goFile = env.GO_FILE as string;
  const outputFile = env.OUTPUT_FILE as string;

  const contracts = new ContractRegistry([
    path.join(root, 'foundation/runtime/contracts/schemas'),
    path.join(root, 'modules/orchestration/contracts/schemas'),
    path.join(root, 'modules/governance/contracts/schemas'),
    schemasDir,
  ]);
  const capabilities = new CapabilityRegistry(contracts, capsDir);
  const registry = new WorkflowRegistry(contracts);
  const db = openDatabaseConnection(dbPath, { timeoutMs: 5000 });
  ensureOrchestrationSchema(db);
  const runtime = new WorkflowRuntime({
    db,
    registry,
    contracts,
    capabilities,
    environment: 'test',
    now: () => new Date(nowIso),
    defaultModelTokenBudget: 100_000,
  });
  const report = JSON.parse(fs.readFileSync(reportFile, 'utf8')) as TaskReportV2;
  fs.writeFileSync(readyFile, 'ready');
  while (!fs.existsSync(goFile)) await sleep(2);
  let output: unknown;
  try {
    const result = runtime.reportTaskV2(taskId, report, {
      tenantId: 't1',
      appId: 'a1',
      userId: 'worker-a',
    });
    output = {
      ok: true,
      duplicate: result.duplicate,
      taskState: result.task.state,
      processState: result.process.state,
      processStep: result.process.currentStep,
    };
  } catch (error) {
    output = {
      ok: false,
      status: (error as { status?: number }).status ?? null,
      code: (error as { code?: string }).code ?? null,
      msg: error instanceof Error ? error.message : String(error),
    };
  }
  fs.writeFileSync(outputFile, JSON.stringify(output));
  db.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
