import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { buildRootApp } from '../../apps/server/src/app.js';
import { modules } from '../../.ains/generated/registry/server.js';
import { startConsole } from '../../apps/server/src/console.js';
import type { ProcessDetail, Snapshot } from '../../foundation/console/contracts/snapshot.js';

const token = randomBytes(32).toString('base64url');
const headers = { authorization: 'Bearer ' + token, 'x-tenant-id': 'other', 'x-app-id': 'other' };
async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  server.close();
  await once(server, 'close');
  return String(address.port);
}
async function setup(t: TestContext) {
  const root = await buildRootApp({ modules, dbPath: ':memory:', serveStatic: false });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-test-'));
  root.assets.rootDir = dir;
  const main = await root.app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await root.app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const env = { AINS_CONSOLE_ENABLED: 'true', AINS_CONSOLE_TOKEN: token,
    AINS_CONSOLE_PORT: new URL(main).port };
  return { root, env, main, file: path.join(dir, 'ains.config.json') };
}

test('console stays off by default and fails independently of business listener', async (t) => {
  const { root, env, main, file } = await setup(t);
  assert.equal(await startConsole(root, {}), undefined);
  fs.writeFileSync(file, JSON.stringify({ console: { enabled: true } }));
  assert.equal(await startConsole(root, { AINS_CONSOLE_ENABLED: 'false' }), undefined);
  for (const option of [{ AINS_CONSOLE_PORT: '65536' }, { AINS_CONSOLE_PATH: '/x/..' },
    { AINS_CONSOLE_MODE: 'management' }, { AINS_CONSOLE_TOKEN: 'short' }, { AINS_CONSOLE_ENABLED: '1' }]) {
    assert.equal(await startConsole(root, { ...env, AINS_CONSOLE_PORT: await freePort(), ...option }), undefined);
  }
  assert.equal(await startConsole(root, env), undefined);
  for (const invalid of [{ token }, { mode: null }, { port: 'auto' }, { host: '0.0.0.0' }]) {
    fs.writeFileSync(file, JSON.stringify({ console: { enabled: true, ...invalid } }));
    assert.equal(await startConsole(root, { AINS_CONSOLE_PORT: await freePort() }), undefined);
  }
  assert.equal((await fetch(main + '/api/health')).status, 200);
  assert.equal((await fetch(main + '/_ains/api/v1/snapshot')).status, 404);
});

test('private generated credential, strict origin and host, no mutations, cleanup', async (t) => {
  const { root, file } = await setup(t);
  fs.writeFileSync(file, JSON.stringify({ console: { enabled: true, path: '/inspect' } }));
  const handle = await startConsole(root, { AINS_CONSOLE_PORT: await freePort() }, {
    sampleIntervalMs: 15, maxSampleIntervalMs: 30, minRefreshIntervalMs: 15, staleAfterMs: 100,
  });
  assert.ok(handle?.tokenFile);
  t.after(() => handle.close());
  const { tokenFile, address, app } = handle;
  const secret = fs.readFileSync(tokenFile, 'utf8').trim();
  assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
  assert.match(secret, /^[\w-]{32,}$/);
  const shell = await fetch(address);
  assert.ok(shell.headers.get('content-security-policy'));
  assert.doesNotMatch(await shell.text(), /demo-tenant|crawler-service/);
  const api = address + 'api/v1/snapshot';
  const auth = { authorization: 'Bearer ' + secret };
  assert.equal((await fetch(api)).status, 401);
  assert.equal((await fetch(api, { headers })).status, 401);
  assert.equal((await fetch(api + '?token=ignored')).status, 401);
  assert.equal((await fetch(api, { headers: { ...auth, origin: 'https://other.invalid' } })).status, 403);
  assert.equal((await app.inject({ url: '/inspect/api/v1/snapshot', headers: { ...auth, host: 'wrong' } })).statusCode, 403);
  assert.equal((await fetch(api, { method: 'POST', headers: auth })).status, 404);
  const res = await fetch(api, { headers: auth });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  assert.ok(!(await res.text()).includes(secret));
  root.registry.list = () => { throw new Error('private-database-message'); };
  const started = Date.now();
  let failure = await fetch(api, { headers: auth });
  while (failure.status !== 503 && Date.now() - started < 1500) {
    await new Promise(resolve => setTimeout(resolve, 10));
    failure = await fetch(api, { headers: auth });
  }
  assert.equal(failure.status, 503);
  assert.deepEqual(await failure.json(), { code: 'UNAVAILABLE' });
  await handle.close();
  assert.equal(fs.existsSync(tokenFile), false);
  assert.equal(app.server.listening, false);
});

test('console projections are scoped, bounded and never sweep expired leases', async (t) => {
  const { root, env } = await setup(t);
  const context = { tenantId: 't', appId: 'a' };
  const start = (scope = context, n = 0) => root.runtime.startProcess({
    workflowId: 'scrape-analyze-persist', version: 2, context: scope,
    businessKey: 'private-key-' + n, input: { orderId: 'private-order', sourceUrl: 'https://private.invalid/' },
  }).process.id;
  const hidden = [start({ tenantId: 'other', appId: 'a' }), start({ tenantId: 't', appId: 'other' })];
  const id = start();
  for (let i = 1; i <= 51; i++) start(context, i);
  root.heartbeatStore.touch(context, 'fixture', ['crawler.fetch', 'agent.analyze'], new Date().toISOString());
  root.heartbeatStore.touch({ ...context, appId: 'other' }, 'private-worker', [], new Date().toISOString());
  root.db.prepare("UPDATE tasks SET state='LEASED', deadline_at='2001-01-01T00:00:00Z' WHERE process_id=?").run(id);
  for (let i = 0; i < 101; i++) {
    root.db.prepare("INSERT INTO events(process_id,tenant_id,app_id,type,payload_json,created_at) VALUES(?,'t','a','TEST','private-payload','')").run(id);
  }
  root.db.prepare(`WITH RECURSIVE series(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM series WHERE i < 101)
    INSERT INTO tasks(id,process_id,tenant_id,app_id,step_id,task_type,attempt,state,input_json,
      available_at,timeout_ms,created_at,updated_at)
    SELECT 'history-'||i,?,'t','a','fetch','crawler.fetch',i,'FAILED','{}','2000',1000,'2000','2000'
    FROM series`).run(id);
  const handle = await startConsole(root, { ...env, AINS_CONSOLE_PORT: await freePort(), DEMO_TENANT_ID: 't', DEMO_APP_ID: 'a' });
  assert.ok(handle);
  t.after(() => handle.close());
  const read = (resource: string) => fetch(handle.address + 'api/v1/' + resource, { headers });
  const changes = () => root.db.prepare('SELECT total_changes() AS n').get()?.n;
  const before = changes();
  for (const other of [...hidden, 'missing']) assert.equal((await read('processes/' + other)).status, 404);
  for (let i = 0; i < 2; i++) {
    const snapshot = await (await read('snapshot?tenantId=other&appId=other')).json() as Snapshot;
    const detail = await (await read('processes/' + id)).json() as ProcessDetail;
    const body = JSON.stringify([snapshot, detail]);
    assert.doesNotMatch(body, /private-|private\.|payload_json|input_json|error_json/);
    assert.ok(!body.includes(process.cwd()) && !hidden.some((key) => body.includes(key)));
    assert.deepEqual(snapshot.scope, context);
    assert.equal(snapshot.workers.length, 1);
    assert.equal(snapshot.services.find(s => s.serviceId === 'crawler-service')?.status, 'ONLINE');
    assert.ok(snapshot.workflows.some(w => w.ref.endsWith('@2') && w.steps.some(s => s.capabilityRef === 'crawler.fetch@1')));
    assert.deepEqual(snapshot.modules.map(m => m.id), root.assets.modules.map(m => m.id));
    assert.equal(snapshot.tasks.items.length, 50);
    assert.equal(snapshot.processes.truncated, true);
    assert.equal(snapshot.taskCounts.QUEUED, 51);
    assert.equal(detail.process.workflowVersion, 2);
    assert.equal(detail.tasks.items[0].state, 'LEASED');
    assert.equal(detail.tasks.items.length, 100);
    assert.equal(detail.tasks.truncated, true);
    assert.equal(detail.events.items.length, 100);
    assert.ok(detail.events.items[0].id < detail.events.items.at(-1)!.id);
    assert.equal(detail.events.truncated, true);
  }
  assert.equal(changes(), before);
});
