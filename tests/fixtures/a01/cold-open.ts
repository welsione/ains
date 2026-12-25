import { buildRootApp } from '../../../apps/server/src/app.js';
import { modules } from '../../../.ains/generated/registry/server.js';

const dbPath = process.env.DB_PATH;
const environment = process.env.ENVIRONMENT;
if (!dbPath || !environment) throw new Error('DB_PATH and ENVIRONMENT are required');

const scope = { tenantId: 'a01-cold-tenant', appId: 'a01-cold-app', userId: 'a01-cold-user' };

try {
  const root = await buildRootApp({
    modules,
    dbPath,
    serveStatic: false,
    environment,
    workerIdentity: {
      mode: 'local',
      principals: [
        {
          principalId: 'a01-cold-worker',
          token: 'a01-cold-token',
          scopes: [scope],
          storageScope: 'local',
        },
      ],
    },
    now: () => new Date('2026-12-24T00:00:00.000Z'),
  });
  await root.app.close();
  process.stdout.write(`${JSON.stringify({ ok: true, environment })}\n`);
} catch (error) {
  const candidate = error as {
    code?: string;
    message?: string;
    errcode?: number;
    name?: string;
  };
  process.stdout.write(
    `${JSON.stringify({
      ok: false,
      environment,
      code: candidate?.code ?? null,
      errcode: candidate?.errcode ?? null,
      name: candidate?.name ?? null,
      message: candidate?.message ?? String(error),
    })}\n`,
  );
}
