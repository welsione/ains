import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRootApp } from '../vendor/ains/apps/server/src/app.js';
import { modules } from '../.ains/generated/registry/server.js';

test('registered API modules expose their declared routes', async t => {
  const { app, assets } = await buildRootApp({ modules, dbPath: ':memory:', serveStatic: false });
  t.after(() => app.close());
  await app.ready();
  for (const module of assets.modules) {
    for (const resource of module.resources.filter(item => item.kind === 'route')) {
      const [method, url] = resource.key.split(' ');
      assert.ok(app.hasRoute({ method: method as 'GET' | 'POST', url }), resource.key);
    }
  }
});
