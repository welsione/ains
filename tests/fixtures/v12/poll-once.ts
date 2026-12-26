import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ContractRegistry } from '../../../foundation/runtime/contracts/schema-registry.ts';
import { openDatabaseConnection } from '../../../foundation/runtime/server/database.ts';
import { CapabilityRegistry } from '../../../modules/governance/backend/public.ts';
import { ensureOrchestrationSchema } from '../../../modules/orchestration/backend/public.ts';
import { WorkerSessionService } from '../../../modules/orchestration/backend/sessions.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const env = process.env;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const dbPath = env.DB_PATH as string;
  const capsDir = env.CAPS_DIR as string;
  const schemasDir = env.SCHEMAS_DIR as string;
  const sessionId = env.SESSION_ID as string;
  const requestId = env.REQUEST_ID as string;
  const principalId = env.PRINCIPAL_ID as string;
  const tenantId = env.TENANT as string;
  const appId = env.APP as string;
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
  const db = openDatabaseConnection(dbPath, { timeoutMs: 5000 });
  ensureOrchestrationSchema(db);
  const service = new WorkerSessionService({
    db,
    contracts,
    capabilities,
    environment: 'test',
    now: () => new Date(nowIso),
  });
  fs.writeFileSync(readyFile, 'ready');
  while (!fs.existsSync(goFile)) await sleep(2);
  let output: unknown;
  try {
    const result = service.poll(
      {
        principal: {
          principalId,
          token: '',
          scopes: [{ tenantId, appId }],
        },
        context: { tenantId, appId, userId: principalId, roles: ['worker'] },
      },
      sessionId,
      { requestId, freeSlots: 1 },
    );
    output = {
      ok: true,
      taskId: result.task?.id ?? null,
      leaseTokenPresent: Boolean(result.task?.leaseToken),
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
