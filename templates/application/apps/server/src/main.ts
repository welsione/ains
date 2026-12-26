import { startConsole } from '../../../vendor/ains/apps/server/src/console.js';
import { buildRootApp } from '../../../vendor/ains/apps/server/src/app.js';
import {
  createAuthTokenService,
  resolveAuthSecret,
} from '../../../vendor/ains/foundation/runtime/server/auth.js';
import { modules as serverModules } from '../../../.ains/generated/registry/server.js';

async function main(): Promise<void> {
  const authSecret = resolveAuthSecret();
  const auth = createAuthTokenService({ secret: authSecret });
  const configuredWebToken = process.env.AINS_WEB_AUTH_TOKEN?.trim();
  const parsedWebTtl = Number(process.env.AINS_WEB_TOKEN_TTL_SECONDS);
  const webTokenTtlSeconds =
    Number.isFinite(parsedWebTtl) && parsedWebTtl > 0
      ? Math.floor(parsedWebTtl)
      : 12 * 60 * 60;
  const webAuthToken =
    configuredWebToken ||
    (process.env.AINS_DISABLE_LOCAL_WEB_TOKEN === 'true'
      ? undefined
      : auth.issue({
          sub: process.env.AINS_WEB_USER_ID ?? 'local-user',
          tenantId: process.env.AINS_TENANT_ID ?? 'demo-tenant',
          appId: process.env.AINS_APP_ID ?? 'demo-app',
          roles: ['user'],
          exp: Math.floor(Date.now() / 1000) + webTokenTtlSeconds,
        }));
  const root = await buildRootApp({
    serveStatic: process.env.AINS_SERVE_STATIC !== 'false',
    logger: { level: 'warn' },
    dbPath: process.env.DEMO_DB,
    distDir: process.env.WEB_DIST_DIR ?? process.env.AINS_WEB_DIST_DIR,
    authSecret,
    webAuthToken,
    modules: serverModules,
  });
  const { app } = root;
  let management: Awaited<ReturnType<typeof startConsole>> | undefined;
  app.addHook('onClose', async () => { await management?.close(); });
  const port = Number(process.env.PORT ?? 8787);
  const host = process.env.HOST ?? '127.0.0.1';
  const address = await app.listen({ port, host });
  process.send?.({ type: 'ains-ready', address });
  management = await startConsole(root);
  if (management) {
    process.send?.({ type: 'ains-console-ready', address: management.address });
  }
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void root.close();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  console.log(`\nAINS API: http://${host}:${port}`);
  console.log(`Web:      http://${host}:${port}\n`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
