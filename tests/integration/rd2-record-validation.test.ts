import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { ContractRegistry } from '../../foundation/runtime/contracts/index.js';
import { badRequest } from '../../foundation/runtime/core/errors.js';
import { openDatabaseConnection, type DatabaseConnection } from '../../foundation/runtime/server/database.js';
import {
  createAuthTokenService,
  installAuthContext,
  installHttpErrorHandler,
} from '../../foundation/runtime/server/http.js';
import { recordRoutes } from '../../foundation/runtime/server/records.js';

const CONTRACT = 'rd2-probe-input.v1';
const auth = createAuthTokenService({ secret: 'rd2-record-validation-test-secret' });
const jsonHeaders = {
  'content-type': 'application/json',
  ...auth.authHeaders({
    sub: 'probe-user',
    tenantId: 'probe-tenant',
    appId: 'probe-app',
    roles: ['user'],
  }),
};
type RowValues = Record<string, unknown>;
type BeforeSave = (values: Readonly<RowValues>) => void | Promise<void>;
interface RecordView { id: string; revision: number; values: RowValues }
interface Gate { promise: Promise<void>; open(): void }
interface ProbeFixture {
  app: FastifyInstance;
  db: DatabaseConnection;
  gate(): Gate;
  setRule(rule: BeforeSave): void;
  get(url: string, headers?: Record<string, string>): Promise<LightMyRequestResponse>;
  post(url: string, payload?: RowValues, headers?: Record<string, string>): Promise<LightMyRequestResponse>;
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const rejectBlocked = (): never => { throw badRequest('NAME_BLOCKED', '客户名称不允许'); };
async function rejectBlockedLater(): Promise<void> {
  await wait(5);
  rejectBlocked();
}

function countRows(db: DatabaseConnection, moduleId = 'probe'): number {
  const row = db.prepare('SELECT count(*) AS total FROM ains_records WHERE module_id = ?').get(moduleId) as { total: number };
  return Number(row.total);
}
function rawRecord(db: DatabaseConnection, id: string): { revision: number; values: RowValues } {
  const row = db.prepare('SELECT revision, payload FROM ains_records WHERE id = ?').get(id) as { revision: number; payload: string };
  return { revision: Number(row.revision), values: JSON.parse(row.payload) as RowValues };
}

async function startProbeApp(t: TestContext, initialRule?: BeforeSave): Promise<ProbeFixture> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-rd2-records-'));
  const schemaDir = path.join(root, 'schemas');
  fs.mkdirSync(schemaDir, { recursive: true });
  fs.writeFileSync(path.join(schemaDir, `${CONTRACT}.schema.json`), JSON.stringify({
    $id: 'https://demo.local/schemas/rd2-probe-input.v1.json',
    title: 'rd2ProbeInput',
    type: 'object',
    properties: { name: { type: 'string', minLength: 1 }, status: { type: 'string' } },
    required: ['name'],
    additionalProperties: true,
  }));
  const contracts = new ContractRegistry([schemaDir]);
  const db = openDatabaseConnection(':memory:');
  const app = Fastify({ logger: false });
  installAuthContext(app, auth);
  installHttpErrorHandler(app);
  let currentRule = initialRule;
  try {
    await recordRoutes<RowValues>(CONTRACT, (values) => currentRule?.(values))({ id: 'probe', app, db, contracts });
    await recordRoutes<RowValues>(CONTRACT)({ id: 'probe2', app, db, contracts });
    await app.ready();
  } catch (error) {
    await app.close().catch(() => undefined);
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }

  const pending = new Set<Promise<LightMyRequestResponse>>();
  const openGates = new Set<() => void>();
  const track = (promise: Promise<LightMyRequestResponse>) => {
    pending.add(promise);
    const clear = () => { pending.delete(promise); };
    promise.then(clear, clear);
    return promise;
  };
  const request = (method: 'GET' | 'POST', url: string, payload?: RowValues, headers?: Record<string, string>) =>
    track(app.inject({ method, url, payload, headers: headers ?? jsonHeaders }));

  t.after(async () => {
    for (const open of [...openGates]) {
      try { open(); } catch { /* 继续释放其他等待中的校验 */ }
    }
    openGates.clear();
    await Promise.allSettled([...pending]);
    try { await app.close(); } catch { /* 清理阶段继续释放资源 */ }
    try { db.close(); } catch { /* 清理阶段继续删除临时目录 */ }
    fs.rmSync(root, { recursive: true, force: true });
  });

  return {
    app,
    db,
    gate(): Gate {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => { resolve = done; });
      let opened = false;
      const open = () => {
        if (opened) return;
        opened = true;
        openGates.delete(open);
        resolve();
      };
      openGates.add(open);
      return { promise, open };
    },
    setRule(rule: BeforeSave) { currentRule = rule; },
    get(url, headers) { return request('GET', url, undefined, headers); },
    post(url, payload, headers) { return request('POST', url, payload, headers); },
  };
}

async function listRecords(fx: ProbeFixture, url = '/api/records/probe', headers?: Record<string, string>) {
  const response = await fx.get(url, headers);
  assert.equal(response.statusCode, 200, response.body);
  return response.json().data as { total: number; items: RecordView[] };
}
async function readRecord(fx: ProbeFixture, url: string, headers?: Record<string, string>): Promise<RecordView> {
  const response = await fx.get(url, headers);
  assert.equal(response.statusCode, 200, response.body);
  return response.json().data as RecordView;
}
function expectError(response: LightMyRequestResponse, status: number, code: string, msg?: string) {
  assert.equal(response.statusCode, status, response.body);
  const body = response.json() as { code: string; msg: string };
  assert.equal(body.code, code, response.body);
  if (msg !== undefined) assert.equal(body.msg, msg, response.body);
  return body;
}
function expectRecord(
  response: LightMyRequestResponse, status: number, revision: number, values: RowValues,
): RecordView {
  assert.equal(response.statusCode, status, response.body);
  const data = response.json().data as RecordView;
  assert.equal(data.revision, revision);
  assert.deepEqual(data.values, values);
  return data;
}
async function createRecord(
  fx: ProbeFixture, payload: RowValues, url = '/api/records/probe', headers?: Record<string, string>,
): Promise<string> {
  return expectRecord(await fx.post(url, payload, headers), 201, 1, payload).id;
}

test('延迟放行的异步校验成功前没有写入，等待期间不持有数据库写事务', async (t) => {
  const fx = await startProbeApp(t);
  const entered = fx.gate();
  const release = fx.gate();
  fx.setRule((values) => {
    if (values.name !== 'slow-create') return undefined;
    entered.open();
    return release.promise;
  });

  let settled = false;
  const slow = fx.post('/api/records/probe', { name: 'slow-create', status: 'waiting' });
  slow.then(() => { settled = true; }, () => { settled = true; });
  await entered.promise;
  await nextTurn();

  assert.equal(settled, false);
  assert.equal(fx.db.isTransaction, false);
  assert.equal(countRows(fx.db), 0);
  assert.deepEqual(await listRecords(fx), { total: 0, items: [] });

  expectRecord(await fx.post('/api/records/probe', { name: 'during-wait', status: 'fast' }), 201, 1,
    { name: 'during-wait', status: 'fast' });
  assert.equal(settled, false);
  assert.equal(countRows(fx.db), 1);
  const during = await listRecords(fx);
  assert.equal(during.total, 1);
  assert.equal(during.items[0].values.name, 'during-wait');

  release.open();
  expectRecord(await slow, 201, 1, { name: 'slow-create', status: 'waiting' });
  assert.equal(countRows(fx.db), 2);
  assert.deepEqual((await listRecords(fx)).items.map((item) => item.values.name), ['slow-create', 'during-wait']);
});

test('延迟放行的异步编辑在成功前保持原值和版本，并允许等待期间写入', async (t) => {
  const fx = await startProbeApp(t);
  const id = await createRecord(fx, { name: 'initial', status: 'draft' });
  const entered = fx.gate();
  const release = fx.gate();
  fx.setRule((values) => {
    if (values.name !== 'slow-update') return undefined;
    entered.open();
    return release.promise;
  });

  let settled = false;
  const slow = fx.post(`/api/records/probe/${id}/update`, {
    revision: 1, values: { name: 'slow-update', status: 'pending' },
  });
  slow.then(() => { settled = true; }, () => { settled = true; });
  await entered.promise;
  await nextTurn();
  assert.equal(settled, false);
  assert.equal(fx.db.isTransaction, false);
  const during = await readRecord(fx, `/api/records/probe/${id}`);
  assert.equal(during.revision, 1);
  assert.deepEqual(during.values, { name: 'initial', status: 'draft' });
  assert.deepEqual(rawRecord(fx.db, id), { revision: 1, values: { name: 'initial', status: 'draft' } });

  expectRecord(await fx.post('/api/records/probe', { name: 'fast-during-update' }), 201, 1,
    { name: 'fast-during-update' });
  assert.equal(settled, false);
  assert.equal(countRows(fx.db), 2);

  release.open();
  expectRecord(await slow, 200, 2, { name: 'slow-update', status: 'pending' });
  const after = await readRecord(fx, `/api/records/probe/${id}`);
  assert.equal(after.revision, 2);
  assert.deepEqual(after.values, { name: 'slow-update', status: 'pending' });
});

test('同步抛错保留业务错误码，拒绝新增不写入，拒绝编辑原值和版本不变', async (t) => {
  const fx = await startProbeApp(t, (values) => { if (values.name === 'blocked') rejectBlocked(); });

  expectError(await fx.post('/api/records/probe', { name: 'blocked', status: 'new' }),
    400, 'NAME_BLOCKED', '客户名称不允许');
  assert.equal(countRows(fx.db), 0);
  assert.deepEqual(await listRecords(fx), { total: 0, items: [] });

  const original = { name: 'original', status: 'draft' };
  const id = await createRecord(fx, original);
  expectError(await fx.post(`/api/records/probe/${id}/update`, {
    revision: 1, values: { name: 'blocked', status: 'changed' },
  }), 400, 'NAME_BLOCKED');
  const after = await readRecord(fx, `/api/records/probe/${id}`);
  assert.equal(after.revision, 1);
  assert.deepEqual(after.values, original);
  assert.deepEqual(rawRecord(fx.db, id), { revision: 1, values: original });
  assert.equal(countRows(fx.db), 1);
});

test('异步拒绝保留业务错误码，拒绝新增不写入，拒绝编辑原值和版本不变，无未处理拒绝', async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const fx = await startProbeApp(t, (values) => (values.name === 'blocked' ? rejectBlockedLater() : undefined));
  expectError(await fx.post('/api/records/probe', { name: 'blocked', status: 'new' }),
    400, 'NAME_BLOCKED', '客户名称不允许');
  assert.equal(countRows(fx.db), 0);
  assert.equal((await listRecords(fx)).total, 0);

  const original = { name: 'original', status: 'draft' };
  const id = await createRecord(fx, original);
  expectError(await fx.post(`/api/records/probe/${id}/update`, {
    revision: 1, values: { name: 'blocked', status: 'changed' },
  }), 400, 'NAME_BLOCKED');
  const after = await readRecord(fx, `/api/records/probe/${id}`);
  assert.equal(after.revision, 1);
  assert.deepEqual(after.values, original);
  assert.equal(countRows(fx.db), 1);
  await nextTurn();
  assert.deepEqual(unhandled, []);
});

test('先校验 Schema 再等待业务规则，异步成功后才执行 SQL', async (t) => {
  let calls = 0;
  const fx = await startProbeApp(t, async (values) => {
    calls += 1;
    await wait(5);
    if (values.name === 'blocked') rejectBlocked();
  });

  expectError(await fx.post('/api/records/probe', { status: 'missing-name' }), 422, 'CONTRACT_VIOLATION');
  assert.equal(calls, 0);
  assert.equal(countRows(fx.db), 0);

  const created = expectRecord(await fx.post('/api/records/probe', { name: 'async-created', status: 'draft' }),
    201, 1, { name: 'async-created', status: 'draft' });
  assert.equal(calls, 1);
  expectRecord(await fx.post(`/api/records/probe/${created.id}/update`, {
    revision: 1, values: { name: 'async-updated', status: 'done' },
  }), 200, 2, { name: 'async-updated', status: 'done' });
  assert.equal(calls, 2);
  assert.equal(countRows(fx.db), 1);
});

test('慢校验结束后，另一个请求已更新的旧版本仍返回 409 STALE_RECORD', async (t) => {
  const fx = await startProbeApp(t);
  const id = await createRecord(fx, { name: 'initial' });
  const entered = fx.gate();
  const release = fx.gate();
  fx.setRule((values) => {
    if (values.name !== 'slow-first') return undefined;
    entered.open();
    return release.promise;
  });

  let settled = false;
  const slow = fx.post(`/api/records/probe/${id}/update`, { revision: 1, values: { name: 'slow-first' } });
  slow.then(() => { settled = true; }, () => { settled = true; });
  await entered.promise;
  await nextTurn();
  assert.equal(settled, false);

  expectRecord(await fx.post(`/api/records/probe/${id}/update`, {
    revision: 1, values: { name: 'fast-second' },
  }), 200, 2, { name: 'fast-second' });
  release.open();
  expectError(await slow, 409, 'STALE_RECORD');
  const after = await readRecord(fx, `/api/records/probe/${id}`);
  assert.equal(after.revision, 2);
  assert.deepEqual(after.values, { name: 'fast-second' });
  assert.deepEqual(rawRecord(fx.db, id), { revision: 2, values: { name: 'fast-second' } });
});

test('删除不触发保存校验，直接删除当前版本记录', async (t) => {
  let rejectAll = false;
  let calls = 0;
  const fx = await startProbeApp(t, () => {
    calls += 1;
    if (rejectAll) rejectBlocked();
  });

  const id = await createRecord(fx, { name: 'to-delete', status: 'draft' });
  assert.equal(calls, 1);
  calls = 0;
  rejectAll = true;
  const deleted = await fx.post(`/api/records/probe/${id}/delete`, { revision: 1 });
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.deepEqual(deleted.json().data, { deleted: true });
  assert.equal(calls, 0);
  assert.equal(countRows(fx.db), 0);
  expectError(await fx.get(`/api/records/probe/${id}`), 404, 'NOT_FOUND');
});

test('租户、应用、模块隔离保持不变', async (t) => {
  const fx = await startProbeApp(t, () => undefined);
  const tenantA = {
    'content-type': 'application/json',
    ...auth.authHeaders({ sub: 'probe-user', tenantId: 'tenant-a', appId: 'app-a', roles: ['user'] }),
  };
  const tenantB = {
    'content-type': 'application/json',
    ...auth.authHeaders({ sub: 'probe-user', tenantId: 'tenant-b', appId: 'app-a', roles: ['user'] }),
  };
  const appB = {
    'content-type': 'application/json',
    ...auth.authHeaders({ sub: 'probe-user', tenantId: 'tenant-a', appId: 'app-b', roles: ['user'] }),
  };
  const id = await createRecord(fx, { name: 'alpha' }, '/api/records/probe', tenantA);

  assert.equal((await listRecords(fx, '/api/records/probe', tenantB)).total, 0);
  expectError(await fx.get(`/api/records/probe/${id}`, tenantB), 404, 'NOT_FOUND');
  assert.equal((await listRecords(fx, '/api/records/probe', appB)).total, 0);
  expectError(await fx.get(`/api/records/probe/${id}`, appB), 404, 'NOT_FOUND');
  assert.equal((await listRecords(fx, '/api/records/probe2', tenantA)).total, 0);
  expectError(await fx.get(`/api/records/probe2/${id}`, tenantA), 404, 'NOT_FOUND');

  expectError(await fx.post(`/api/records/probe/${id}/update`, {
    revision: 1, values: { name: 'intrusion' },
  }, tenantB), 404, 'NOT_FOUND');
  expectError(await fx.post(`/api/records/probe/${id}/delete`, { revision: 1 }, appB), 404, 'NOT_FOUND');
  expectError(await fx.post(`/api/records/probe2/${id}/delete`, { revision: 1 }, tenantA), 404, 'NOT_FOUND');

  expectRecord(await fx.post('/api/records/probe2', { name: 'beta' }, tenantA), 201, 1, { name: 'beta' });
  const probe = await listRecords(fx, '/api/records/probe', tenantA);
  assert.equal(probe.total, 1);
  assert.equal(probe.items[0].values.name, 'alpha');
  const probe2 = await listRecords(fx, '/api/records/probe2', tenantA);
  assert.equal(probe2.total, 1);
  assert.equal(probe2.items[0].values.name, 'beta');
  const original = await readRecord(fx, `/api/records/probe/${id}`, tenantA);
  assert.equal(original.revision, 1);
  assert.deepEqual(original.values, { name: 'alpha' });
});
