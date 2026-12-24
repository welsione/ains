import { startConsole } from '../../../vendor/ains/apps/server/src/console.js';
import { buildRootApp } from '../../../vendor/ains/apps/server/src/app.js';
import { modules as serverModules } from '../../../.ains/generated/registry/server.js';

async function main(): Promise<void> {
  const root = await buildRootApp({
    serveStatic: process.env.AINS_SERVE_STATIC !== 'false',
    logger: { level: 'warn' },
    dbPath: process.env.DEMO_DB,
    distDir: process.env.WEB_DIST_DIR ?? process.env.AINS_WEB_DIST_DIR,
    modules: serverModules,
  });
  const { app } = root;
  let management: Awaited<ReturnType<typeof startConsole>>;
  app.addHook('onClose', async () => { await management?.close(); });
  const port = Number(process.env.PORT ?? 8787);
  const host = process.env.HOST ?? '127.0.0.1';
  const address = await app.listen({ port, host });
  process.send?.({ type: 'ains-ready', address });
  management = await startConsole(root);
  if (management) {
    const shutdown = () => { void app.close(); };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    process.send?.({ type: 'ains-console-ready', address: management.address });
  }
  console.log(`\nAINS API: http://${host}:${port}`);
  console.log(`Web:      http://${host}:${port}\n`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
