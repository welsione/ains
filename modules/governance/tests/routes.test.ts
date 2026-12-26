import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { ContractRegistry } from '../../../foundation/runtime/contracts/schema-registry.ts';
import {
  CapabilityRegistry,
  createHeartbeatStore,
  ensureGovernanceSchema,
  registerGovernanceRoutes,
  type CatalogWorkflowDefinitionLike,
  type CatalogWorkflowSource,
} from '../backend/public.ts';
import { openDatabaseConnection } from '../../../foundation/runtime/server/database.ts';
import {
  createAuthTokenService,
  installAuthContext,
} from '../../../foundation/runtime/server/http.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const ordersDir = path.join(root, 'examples/order-analysis/modules/orders/contracts');
const auth = createAuthTokenService({ secret: 'governance-routes-test-secret' });
const headers = {
  'content-type': 'application/json',
  ...auth.authHeaders({
    sub: 'route-user',
    tenantId: 'route-tenant',
    appId: 'route-app',
    roles: ['user'],
  }),
};

test('governance routes serve service nodes and catalog through an injected host', async () => {
  const contracts = new ContractRegistry();
  const capabilities = new CapabilityRegistry(contracts, path.join(ordersDir, 'capabilities'));
  const db = openDatabaseConnection(':memory:');
  ensureGovernanceSchema(db);
  const heartbeatStore = createHeartbeatStore(db);
  const taskStats = {
    activeTasksByCapability: (context: { tenantId: string }) =>
      context.tenantId === 'route-tenant'
        ? new Map([['crawler.fetch@1', 1]])
        : new Map<string, number>(),
  };
  const workflowDefinitions: CatalogWorkflowDefinitionLike[] = [
    {
      id: 'scrape-analyze-persist',
      version: 2,
      title: '能力绑定版',
      inputSchema: 'workflow-input@1',
      steps: [
        {
          id: 'fetch',
          use: 'crawler.fetch@1',
          input: { sourceUrl: '$input.sourceUrl' },
          next: 'analyze',
        },
        {
          id: 'analyze',
          use: 'agent.analyze@1',
          input: { contentRef: '$fetch.contentRef' },
          next: 'save',
        },
        {
          id: 'save',
          use: 'business.persist@1',
          input: {
            orderId: '$input.orderId',
            analysisRef: '$analyze.analysisRef',
            summary: '$analyze.summary',
            score: '$analyze.score',
          },
          next: null,
        },
      ],
    },
  ];
  const workflows: CatalogWorkflowSource = { list: () => workflowDefinitions };
  const app = Fastify({ logger: false });
  installAuthContext(app, auth);
  registerGovernanceRoutes(app, {
    capabilities,
    taskStats,
    heartbeatStore,
    workflows,
    now: () => new Date('2026-01-01T00:00:05.000Z'),
  });
  try {
    heartbeatStore.touch(
      { tenantId: 'route-tenant', appId: 'route-app' },
      'route-worker',
      ['crawler.fetch'],
      '2026-01-01T00:00:00.000Z',
    );
    const nodes = await app.inject({ method: 'GET', url: '/api/service-nodes', headers });
    assert.equal(nodes.statusCode, 200);
    const nodeData = nodes.json().data;
    assert.equal(nodeData.items.length, 3);
    assert.equal(nodeData.items[0].status, 'ONLINE');
    assert.equal(nodeData.items[0].activeTasks, 1);
    assert.equal(nodeData.summary.activeTasks, 1);

    const other = await app.inject({
      method: 'GET',
      url: '/api/service-nodes',
      headers: {
        ...headers,
        ...auth.authHeaders({
          sub: 'route-user',
          tenantId: 'other-tenant',
          appId: 'route-app',
          roles: ['user'],
        }),
      },
    });
    assert.equal(other.json().data.summary.activeTasks, 0);

    const catalog = await app.inject({
      method: 'GET',
      url: '/api/catalog?q=contentRef',
      headers,
    });
    assert.equal(catalog.statusCode, 200);
    assert.equal(catalog.json().data.summary.capabilityCount, 3);
    assert.ok(
      catalog.json().data.fieldUsages.some(
        (usage: { source: string; target: string }) =>
          usage.source === 'crawler.fetch@1.output.contentRef' &&
          usage.target === 'agent.analyze@1.input.contentRef',
      ),
    );
  } finally {
    await app.close();
    db.close();
  }
});
