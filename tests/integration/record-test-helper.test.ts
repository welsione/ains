import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Fastify from 'fastify';
import { buildRootApp } from '../../apps/server/src/app.js';
import { modules } from '../../.ains/generated/registry/server.js';
import { assertRecordInvariants, recordRoutes } from '../../foundation/runtime/server/index.js';

function makeSchemaFixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ains-helper-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['foundation/runtime/contracts/schemas', 'modules/governance', 'modules/orchestration']) {
    fs.cpSync(dir, path.join(root, dir), { recursive: true });
  }
  const schemaDir = path.join(root, 'modules/sample/contracts/schemas');
  fs.mkdirSync(schemaDir, { recursive: true });
  fs.writeFileSync(
    path.join(root, 'modules/sample/module.json'),
    JSON.stringify({ id: 'sample', requires: [] }),
  );
  fs.writeFileSync(
    path.join(schemaDir, 'sample-input.v1.schema.json'),
    JSON.stringify({
      $schema: 'http://json-schema.org/draft-07/schema#',
      $id: 'https://ains.local/records/sample-input.v1.json',
      title: 'SampleInputV1',
      'x-ains': { id: 'sample', title: '样例记录' },
      type: 'object',
      additionalProperties: false,
      required: ['name', 'status'],
      properties: {
        name: { title: '名称', type: 'string', minLength: 1, maxLength: 100, pattern: '\\S' },
        status: { title: '状态', type: 'string', enum: ['启用', '停用'] },
        notes: { title: '备注', type: 'string', maxLength: 300 },
      },
    }),
  );
  fs.writeFileSync(
    path.join(root, 'ains.config.json'),
    JSON.stringify({ moduleRoots: ['modules'], modules: ['governance', 'orchestration', 'sample'] }),
  );
  const generated = spawnSync(
    process.execPath,
    [path.resolve('foundation/development/generators/contracts-cli.mjs'), 'generate'],
    { cwd: root, encoding: 'utf8' },
  );
  assert.equal(generated.status, 0, generated.stderr || generated.stdout);
  return root;
}

test('assertRecordInvariants passes on standard recordRoutes with optional keys and search', async (t) => {
  const root = makeSchemaFixture(t);
  const { app } = await buildRootApp({
    rootDir: root,
    modules: [
      ...modules.filter((m) => ['governance', 'orchestration'].includes(m.id)),
      { id: 'sample', entry: { registerServer: recordRoutes('sample-input.v1') } },
    ],
    dbPath: ':memory:',
    serveStatic: false,
  });
  t.after(() => app.close());

  await assertRecordInvariants({
    app,
    url: '/api/records/sample',
    create: { name: '初始记录', status: '启用' },
    update: { name: '更新记录', status: '停用' },
    optionalKeys: ['notes'],
    searchTerm: '更新记录',
  });
});

test('assertRecordInvariants fails when isolation or stale revision 409 is broken', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const rows = new Map<string, { id: string; revision: number; values: Record<string, unknown> }>();
  let seq = 0;

  app.get('/api/records/broken', async (req) => {
    const q = String((req.query as Record<string, string>).q ?? '');
    const items = Array.from(rows.values()).filter((row) => !q || JSON.stringify(row.values).includes(q));
    return { status: 0, msg: 'ok', data: { total: items.length, items } };
  });
  app.get('/api/records/broken/:id', async (req, reply) => {
    const row = rows.get((req.params as { id: string }).id);
    if (!row) return reply.code(404).send({ status: 404, code: 'NOT_FOUND', msg: 'missing' });
    return { status: 0, msg: 'ok', data: row };
  });
  app.post('/api/records/broken', async (req, reply) => {
    const body = req.body as Record<string, unknown>;
    if ('__ainsUnknownField__' in body) return reply.code(422).send({ status: 422, code: 'CONTRACT_VIOLATION', msg: 'bad' });
    const id = `r-${++seq}`;
    const row = { id, revision: 1, values: body };
    rows.set(id, row);
    return reply.code(201).send({ status: 0, msg: 'ok', data: row });
  });
  app.post('/api/records/broken/:id/update', async (req, reply) => {
    const row = rows.get((req.params as { id: string }).id);
    if (!row) return reply.code(404).send({ status: 404, code: 'NOT_FOUND', msg: 'missing' });
    const body = req.body as { values: Record<string, unknown> };
    row.revision += 1;
    row.values = body.values;
    return { status: 0, msg: 'ok', data: row };
  });
  app.post('/api/records/broken/:id/delete', async (req, reply) => {
    rows.delete((req.params as { id: string }).id);
    return { status: 0, msg: 'ok', data: { deleted: true } };
  });

  await assert.rejects(
    () => assertRecordInvariants({
      app,
      url: '/api/records/broken',
      create: { name: 'A', status: '启用' },
    }),
    /隔离下列表 total 应为 0/,
  );
});
