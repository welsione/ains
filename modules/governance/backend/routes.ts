import type { FastifyInstance } from 'fastify';
import { contextFromRequest, ok } from '../../../foundation/runtime/server/http.js';
import type { CapabilityRegistry } from './capabilities.js';
import { buildCatalog, searchCatalog, type CatalogWorkflowSource } from './catalog.js';
import type { HeartbeatStore } from './heartbeats.js';
import { buildServiceNodes, type TaskStatsProvider } from './service-nodes.js';

export interface GovernanceRouteDependencies {
  capabilities: CapabilityRegistry;
  taskStats: TaskStatsProvider;
  heartbeatStore: HeartbeatStore;
  workflows: CatalogWorkflowSource;
  now?: () => Date;
}

export type GovernanceRoutesRegistrar = (
  app: FastifyInstance,
  dependencies: GovernanceRouteDependencies,
) => void;

export function registerGovernanceRoutes(
  app: FastifyInstance,
  dependencies: GovernanceRouteDependencies,
): void {
  app.get('/api/service-nodes', async (request) => {
    const context = contextFromRequest(request);
    return ok(
      buildServiceNodes({
        capabilities: dependencies.capabilities,
        taskStats: dependencies.taskStats,
        heartbeatStore: dependencies.heartbeatStore,
        context,
        now: dependencies.now?.(),
      }),
    );
  });

  app.get('/api/catalog', async (request) => {
    const query = request.query as { q?: string };
    const catalog = buildCatalog(dependencies.capabilities, dependencies.workflows);
    return ok(searchCatalog(catalog, query.q ?? ''));
  });
}
