// Verify the shipped runtime and the generated app's own registry after the README field change.
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

assert.ok(process.argv[2], 'Pass the generated application directory');
const rootDir = path.resolve(process.argv[2]);
const load = file => import(pathToFileURL(path.join(rootDir, file)).href);
const { buildRootApp } = await load('vendor/ains/apps/server/src/app.js');
const { modules } = await load('.ains/generated/registry/server.ts');
const { recordRoutes } = await load('vendor/ains/foundation/runtime/server/records.js');
const { badRequest } = await load('vendor/ains/foundation/runtime/core/errors.js');
const url = '/api/records/customer';
const values = { name: '示例', status: '启用' };
const city = '杭'.repeat(64);

async function check(entries, run) {
  const root = await buildRootApp({
    rootDir, modules: entries, dbPath: ':memory:', serveStatic: false, sweepIntervalMs: false,
  });
  try {
    await run(root.app, root.auth);
  } finally {
    await root.close();
  }
}

await check(modules, async (app, auth) => {
  const headers = auth.authHeaders({
    sub: 'rd2-customer',
    tenantId: 'demo-tenant',
    appId: 'demo-app',
    roles: ['user'],
  });
  const create = fields => app.inject({ method: 'POST', url, headers, payload: { ...values, ...fields } });
  assert.equal((await create({})).statusCode, 201);
  const accepted = await create({ city });
  assert.equal(accepted.statusCode, 201, accepted.body);
  assert.equal((await create({ city: city + '市' })).statusCode, 422);
  const list = (await app.inject({ method: 'GET', url, headers, query: { q: '杭' } })).json().data;
  assert.equal(list.total, 1);
  assert.deepEqual(list.items[0], accepted.json().data);
  assert.equal(list.items[0].values.city, city);
  const contacts = await app.inject({ method: 'GET', url: '/api/records/contacts', headers });
  assert.equal(contacts.json().data.total, 0);
});

// Only swap the in-memory registration. No vendor or application sources are rewritten.
const reject = recordRoutes('customer-input.v1', async () => {
  await new Promise(resolve => setImmediate(resolve));
  throw badRequest('BLOCKED', '本次建档已拒绝');
});
await check(modules.map(m => m.id === 'customer' ? { ...m, entry: { registerServer: reject } } : m), async (app, auth) => {
  const headers = auth.authHeaders({
    sub: 'rd2-customer',
    tenantId: 'demo-tenant',
    appId: 'demo-app',
    roles: ['user'],
  });
  const response = await app.inject({ method: 'POST', url, headers, payload: values });
  assert.equal(response.statusCode, 400, response.body);
  assert.equal(response.json().code, 'BLOCKED');
  assert.equal((await app.inject({ method: 'GET', url, headers })).json().data.total, 0);
});
console.log('RD2_CUSTOMER_API_PASS');
