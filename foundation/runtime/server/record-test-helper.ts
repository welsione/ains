import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import {
  getAuthTokenService,
  type AuthRole,
  type AuthTokenClaims,
  type AuthTokenService,
} from './auth.js';

export interface RecordInvariantsOptions<T extends Record<string, unknown>> {
  app: FastifyInstance;
  url: string;
  create: T;
  update?: T;
  optionalKeys?: readonly string[];
  searchTerm?: string;
  auth?: AuthTokenService;
  authHeaders?: Record<string, string>;
  tenantHeaders?: Record<string, string>;
  appHeaders?: Record<string, string>;
  tenantId?: string;
  appId?: string;
  userId?: string;
  roles?: readonly AuthRole[];
}

interface RecordResponseData {
  id: string;
  revision: number;
  values: Record<string, unknown>;
}

interface RecordListData {
  total: number;
  items: RecordResponseData[];
}

function defaultUpdate<T extends Record<string, unknown>>(create: T): T {
  if (typeof create.name === 'string') {
    return { ...create, name: '更新后示例' };
  }
  return { ...create };
}

function assertOmittedKeysAbsent(
  values: Record<string, unknown>,
  payload: Record<string, unknown>,
  optionalKeys: readonly string[],
  label: string,
): void {
  for (const key of optionalKeys) {
    if (!Object.hasOwn(payload, key)) {
      assert.equal(
        Object.hasOwn(values, key),
        false,
        `${label}: 省略的可选字段 ${key} 不应出现在返回对象中`,
      );
    }
  }
}

export async function assertRecordInvariants<T extends Record<string, unknown>>(
  options: RecordInvariantsOptions<T>,
): Promise<void> {
  const { app, url, create, optionalKeys = [] } = options;
  const auth = options.auth ?? getAuthTokenService(app);
  const baseClaims: Omit<AuthTokenClaims, 'iat'> = {
    sub: options.userId ?? 'demo-user',
    tenantId: options.tenantId ?? 'demo-tenant',
    appId: options.appId ?? 'demo-app',
    roles: options.roles ? [...options.roles] : ['user'],
  };
  const baseHeaders =
    options.authHeaders ?? (auth ? auth.authHeaders(baseClaims) : undefined);
  const scopedClaims = (overrides: Partial<Omit<AuthTokenClaims, 'iat'>>): Omit<AuthTokenClaims, 'iat'> => {
    let claims = baseClaims;
    const rawAuthorization = baseHeaders?.authorization;
    if (auth && rawAuthorization) {
      const match = /^Bearer\s+(.+)$/i.exec(rawAuthorization);
      if (match?.[1]) {
        try {
          const verified = auth.verify(match[1].trim());
          claims = {
            sub: verified.userId ?? baseClaims.sub,
            tenantId: verified.tenantId,
            appId: verified.appId,
            roles: [...verified.roles],
            ...(verified.principalId !== undefined ? { principalId: verified.principalId } : {}),
            ...(verified.releases !== undefined ? { releases: [...verified.releases] } : {}),
            ...(verified.storageScope !== undefined ? { storageScope: verified.storageScope } : {}),
          };
        } catch {
          // Fall back to the default base claims if an external header is not verifiable.
        }
      }
    }
    return { ...claims, ...overrides };
  };
  const tenantHeaders =
    options.tenantHeaders ??
    (auth
      ? auth.authHeaders(scopedClaims({ tenantId: 'other-tenant' }))
      : undefined);
  const appHeaders =
    options.appHeaders ??
    (auth ? auth.authHeaders(scopedClaims({ appId: 'other-app' })) : undefined);
  const withHeaders = (headers?: Record<string, string>): Record<string, string> | undefined => {
    if (!baseHeaders && !headers) return undefined;
    return { ...(baseHeaders ?? {}), ...(headers ?? {}) };
  };
  const updatePayload = options.update ?? defaultUpdate(create);

  const listTotal = async (headers?: Record<string, string>): Promise<number> => {
    const res = await app.inject({
      method: 'GET',
      url: `${url}?page=1&q=`,
      headers: withHeaders(headers),
    });
    assert.equal(res.statusCode, 200, `list failed: ${res.body}`);
    const body = res.json() as { status: number; data: RecordListData };
    assert.equal(body.status, 0);
    return body.data.total;
  };

  // 1. Create and readback with omitted optional keys absent.
  const createdRes = await app.inject({
    method: 'POST',
    url,
    payload: create,
    headers: withHeaders(),
  });
  assert.equal(createdRes.statusCode, 201, createdRes.body);
  const createdBody = createdRes.json() as { status: number; msg: string; data: RecordResponseData };
  assert.equal(createdBody.status, 0);
  assert.equal(createdBody.msg, 'ok');
  assert.equal(createdBody.data.revision, 1);
  assert.deepEqual(createdBody.data.values, create);
  assertOmittedKeysAbsent(createdBody.data.values, create, optionalKeys, 'create');

  const itemUrl = `${url}/${encodeURIComponent(createdBody.data.id)}`;
  const readAfterCreate = await app.inject({ method: 'GET', url: itemUrl, headers: withHeaders() });
  assert.equal(readAfterCreate.statusCode, 200, readAfterCreate.body);
  const readCreateBody = readAfterCreate.json() as { status: number; data: RecordResponseData };
  assert.equal(readCreateBody.status, 0);
  assert.equal(readCreateBody.data.revision, 1);
  assert.deepEqual(readCreateBody.data.values, create);
  assertOmittedKeysAbsent(readCreateBody.data.values, create, optionalKeys, 'readback after create');

  // 2. Unknown field rejected with 422 without persisting.
  const totalBeforeInvalid = await listTotal();
  const invalidRes = await app.inject({
    method: 'POST',
    url,
    payload: { ...create, __ainsUnknownField__: 1 },
    headers: withHeaders(),
  });
  assert.equal(invalidRes.statusCode, 422, invalidRes.body);
  assert.equal(await listTotal(), totalBeforeInvalid, '422 拒绝后记录总数不得变化');

  // 3. Missing record returns 404.
  const missingRes = await app.inject({
    method: 'GET',
    url: `${url}/non-existent-id`,
    headers: withHeaders(),
  });
  assert.equal(missingRes.statusCode, 404, missingRes.body);

  // 4. Tenant and app scope isolation.
  for (const [label, headers] of [
    ['tenant', tenantHeaders],
    ['app', appHeaders],
  ] as const) {
    assert.equal(await listTotal(headers), 0, `${label} 隔离下列表 total 应为 0`);
    assert.equal(
      (await app.inject({ method: 'GET', url: itemUrl, headers: withHeaders(headers) })).statusCode,
      404,
      `${label} 隔离下 GET 应返回 404`,
    );
    assert.equal(
      (await app.inject({
        method: 'POST',
        url: `${itemUrl}/update`,
        headers: withHeaders(headers),
        payload: { revision: 1, values: updatePayload },
      })).statusCode,
      404,
      `${label} 隔离下 update 应返回 404`,
    );
    assert.equal(
      (await app.inject({
        method: 'POST',
        url: `${itemUrl}/delete`,
        headers: withHeaders(headers),
        payload: { revision: 1 },
      })).statusCode,
      404,
      `${label} 隔离下 delete 应返回 404`,
    );
  }
  const intactAfterIsolation = await app.inject({ method: 'GET', url: itemUrl, headers: withHeaders() });
  assert.equal(intactAfterIsolation.statusCode, 200);
  assert.equal((intactAfterIsolation.json() as { data: RecordResponseData }).data.revision, 1);

  // 5. Update increments revision to 2 and omits optional keys absent in updatePayload.
  const updateRes = await app.inject({
    method: 'POST',
    url: `${itemUrl}/update`,
    payload: { revision: 1, values: updatePayload },
    headers: withHeaders(),
  });
  assert.equal(updateRes.statusCode, 200, updateRes.body);
  const updateBody = updateRes.json() as { status: number; data: RecordResponseData };
  assert.equal(updateBody.status, 0);
  assert.equal(updateBody.data.revision, 2);
  assert.deepEqual(updateBody.data.values, updatePayload);
  assertOmittedKeysAbsent(updateBody.data.values, updatePayload, optionalKeys, 'update');

  const readAfterUpdate = await app.inject({ method: 'GET', url: itemUrl, headers: withHeaders() });
  assert.equal(readAfterUpdate.statusCode, 200, readAfterUpdate.body);
  const readUpdateBody = readAfterUpdate.json() as { data: RecordResponseData };
  assert.equal(readUpdateBody.data.revision, 2);
  assert.deepEqual(readUpdateBody.data.values, updatePayload);
  assertOmittedKeysAbsent(readUpdateBody.data.values, updatePayload, optionalKeys, 'readback after update');

  // 6. Search matches updated record.
  const effectiveSearch = options.searchTerm !== undefined
    ? options.searchTerm
    : typeof updatePayload.name === 'string'
      ? updatePayload.name
      : '';
  if (effectiveSearch) {
    const searchRes = await app.inject({
      method: 'GET',
      url: `${url}?page=1&q=${encodeURIComponent(effectiveSearch)}`,
      headers: withHeaders(),
    });
    assert.equal(searchRes.statusCode, 200, searchRes.body);
    const searchBody = searchRes.json() as { status: number; data: RecordListData };
    assert.equal(searchBody.status, 0);
    assert.ok(searchBody.data.total >= 1, `搜索 "${effectiveSearch}" 应至少命中 1 条记录`);
    assert.ok(
      searchBody.data.items.some((item) => item.id === createdBody.data.id),
      `搜索 "${effectiveSearch}" 应命中更新后的记录`,
    );
  }

  // 7. Stale revision update/delete return 409 STALE_RECORD without mutating the record.
  const staleUpdate = await app.inject({
    method: 'POST',
    url: `${itemUrl}/update`,
    payload: { revision: 1, values: create },
    headers: withHeaders(),
  });
  assert.equal(staleUpdate.statusCode, 409, staleUpdate.body);
  assert.equal((staleUpdate.json() as { code?: string }).code, 'STALE_RECORD');

  const staleDelete = await app.inject({
    method: 'POST',
    url: `${itemUrl}/delete`,
    payload: { revision: 1 },
    headers: withHeaders(),
  });
  assert.equal(staleDelete.statusCode, 409, staleDelete.body);
  assert.equal((staleDelete.json() as { code?: string }).code, 'STALE_RECORD');

  const readAfterStale = await app.inject({ method: 'GET', url: itemUrl, headers: withHeaders() });
  assert.equal(readAfterStale.statusCode, 200);
  const readStaleBody = readAfterStale.json() as { data: RecordResponseData };
  assert.equal(readStaleBody.data.revision, 2);
  assert.deepEqual(readStaleBody.data.values, updatePayload);

  // 8. Valid delete removes the record.
  const deleteRes = await app.inject({
    method: 'POST',
    url: `${itemUrl}/delete`,
    payload: { revision: 2 },
    headers: withHeaders(),
  });
  assert.equal(deleteRes.statusCode, 200, deleteRes.body);
  assert.equal(
    (await app.inject({ method: 'GET', url: itemUrl, headers: withHeaders() })).statusCode,
    404,
  );
}
