import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { buildRootApp } from '../../apps/server/src/app.js';
import { modules } from '../../.ains/generated/registry/server.js';
import { recordRoutes } from '../../foundation/runtime/server/records.js';

test('an app can replace both demo modules with a generated module and reopen its records', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-rapid-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const copy = (p: string) => fs.cpSync(p, path.join(root, p), { recursive: true });
  for (const dir of ['foundation/runtime/contracts/schemas', 'modules/governance', 'modules/orchestration']) copy(dir);
  const config = { moduleRoots: ['modules'], modules: ['governance', 'orchestration'] };
  fs.writeFileSync(path.join(root, 'ains.config.json'), JSON.stringify(config));
  const create = (id: string) => spawnSync(process.execPath, [
    path.resolve('foundation/development/generators/module-cli.mjs'), 'create', id,
  ], { cwd: root, encoding: 'utf8' });
  assert.notEqual(create('../escape').status, 0);
  const created = create('contacts');
  assert.equal(created.status, 0, created.stderr);
  assert.notEqual(create('contacts').status, 0);
  const entries = [
    ...modules.filter(m => ['governance', 'orchestration'].includes(m.id)),
    { id: 'contacts', entry: { registerServer: recordRoutes('contacts-input.v1') } },
  ];
  const start = () => buildRootApp({ rootDir: root, modules: entries, dbPath: path.join(root, 'test.db'), serveStatic: false });
  const first = await start();
  try {
    const headers = first.auth.authHeaders({
      sub: 'rapid-user',
      tenantId: 'rapid-tenant',
      appId: 'rapid-app',
      roles: ['user'],
    });
    assert.equal(
      (await first.app.inject({ method: 'GET', url: '/api/profile', headers })).statusCode,
      404,
    );
    const result = await first.app.inject({
      method: 'POST',
      url: '/api/records/contacts',
      headers,
      payload: { name: '张三', status: '启用' },
    });
    assert.equal(result.statusCode, 201, result.body);
  } finally {
    await first.app.close();
  }
  const second = await start();
  t.after(() => second.app.close());
  const response = await second.app.inject({
    method: 'GET',
    url: '/api/records/contacts',
    headers: second.auth.authHeaders({
      sub: 'rapid-user',
      tenantId: 'rapid-tenant',
      appId: 'rapid-app',
      roles: ['user'],
    }),
  });
  assert.equal(response.json().data.items[0].values.name, '张三');
});
