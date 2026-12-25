import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { badRequest, conflict, notFound } from '../core/errors.js';
import type { ServerContribution } from './contribution.js';
import { contextFromRequest, ok } from './http.js';

interface Row {
  id: string;
  revision: number;
  payload: string;
}

function project(row: Row) {
  return { id: row.id, revision: row.revision, values: JSON.parse(row.payload) };
}

function expectedRevision(body: unknown): number {
  const revision = (body as { revision?: number } | null)?.revision;
  if (!revision || !Number.isSafeInteger(revision) || revision < 1) {
    throw badRequest('INVALID_REVISION', '请提供记录版本');
  }
  return revision;
}

/** A small JSON record store for simple modules. Domain transactions belong in custom handlers. */
export function recordRoutes<T extends object>(
  contract: string,
  beforeSave?: (values: Readonly<T>) => void | Promise<void>,
): ServerContribution {
  return ({ id, app, db, contracts }) => {
    if (!contracts.has(contract)) throw new Error('Missing record contract: ' + contract);
    const url = '/api/records/' + id;
    db.exec(`CREATE TABLE IF NOT EXISTS ains_records (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id TEXT NOT NULL, app_id TEXT NOT NULL, module_id TEXT NOT NULL,
      id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL,
      UNIQUE (tenant_id, app_id, module_id, id)
    );
    CREATE INDEX IF NOT EXISTS ains_records_page ON ains_records(tenant_id, app_id, module_id, seq);`);
    const scope = 'tenant_id = ? AND app_id = ? AND module_id = ?';
    function keys(request: FastifyRequest) {
      const ctx = contextFromRequest(request);
      return [ctx.tenantId, ctx.appId, id];
    }
    async function encode(value: unknown): Promise<string> {
      contracts.assertValid(contract, value);
      await beforeSave?.(value as T);
      return JSON.stringify(value);
    }
    const select = db.prepare('SELECT id, revision, payload FROM ains_records WHERE ' + scope + ' AND id = ?');
    function requireRow(key: string[]) {
      const row = select.get(...key);
      if (!row) throw notFound('Record');
      return project(row as unknown as Row);
    }
    app.get(url, async (request) => {
      const { q = '', page = '1' } = request.query as Record<string, string>;
      if (typeof q !== 'string' || q.length > 100 || typeof page !== 'string' || !/^[1-9]\d{0,6}$/.test(page)) {
        throw badRequest('INVALID_QUERY', '查询条件或页码无效');
      }
      const filter = scope + ' AND (? = \'\' OR EXISTS (SELECT 1 FROM json_each(payload) WHERE instr(lower(CAST(value AS TEXT)), lower(?)) > 0))';
      const args = [...keys(request), q.trim(), q.trim()];
      const count = db.prepare('SELECT count(*) AS total FROM ains_records WHERE ' + filter).get(...args);
      const rows = db.prepare('SELECT id, revision, payload FROM ains_records WHERE ' + filter +
        ' ORDER BY seq DESC LIMIT 20 OFFSET ?').all(...args, (Number(page) - 1) * 20);
      return ok({ total: Number(count?.total), items: (rows as unknown as Row[]).map(project) });
    });
    app.get(url + '/:id', async request => ok(requireRow([...keys(request), (request.params as { id: string }).id])));
    app.post(url, async (request, reply) => {
      const key = [...keys(request), randomUUID()];
      const payload = await encode(request.body);
      db.prepare('INSERT INTO ains_records (tenant_id, app_id, module_id, id, payload) VALUES (?, ?, ?, ?, ?)')
        .run(...key, payload);
      reply.code(201);
      return ok(requireRow(key));
    });
    for (const action of ['update', 'delete']) {
      app.post(url + '/:id/' + action, async request => {
        const key = [...keys(request), (request.params as { id: string }).id];
        const revision = expectedRevision(request.body);
        const where = ' WHERE ' + scope + ' AND id = ? AND revision = ?';
        if (action === 'delete') {
          const result = db.prepare('DELETE FROM ains_records' + where).run(...key, revision);
          if (!result.changes) {
            requireRow(key);
            throw conflict('STALE_RECORD', '记录已更新，请刷新后重试');
          }
          return ok({ deleted: true });
        }
        const payload = await encode((request.body as { values: unknown }).values);
        const result = db.prepare('UPDATE ains_records SET payload = ?, revision = revision + 1' + where)
          .run(payload, ...key, revision);
        if (!result.changes) {
          requireRow(key);
          throw conflict('STALE_RECORD', '记录已更新，请刷新后重试');
        }
        return ok(requireRow(key));
      });
    }
  };
}
