import type { ServerContribution } from '../../../foundation/runtime/server/contribution.js';
import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import { badRequest } from '../../../foundation/runtime/core/errors.js';
import {
  contextFromRequest,
  installHttpErrorHandler,
  ok,
} from '../../../foundation/runtime/server/http.js';
import {
  openDatabaseConnection,
  type DatabaseConnection,
} from '../../../foundation/runtime/server/database.js';
import {
  legacyDataConflictMessage,
  resolveAppPaths,
} from '../../../foundation/runtime/server/paths.js';
import {
  ContractRegistry,
  loadGeneratedModuleAssets,
  readPageSchema,
  type GeneratedModuleAssets,
} from '../../../foundation/runtime/contracts/index.js';
import type {
  CapabilityRegistry as GovernanceCapabilityRegistry,
  HeartbeatStore,
  GovernanceRoutesRegistrar,
  ServiceNodeView,
  TaskStatsProvider,
} from '../../../modules/governance/backend/public.js';
import type {
  RegisterOrchestrationRoutes,
  WorkflowRegistry,
  WorkflowRuntime,
} from '../../../modules/orchestration/backend/public.js';
import type { WorkflowContext } from '../../../foundation/runtime/core/context.js';

export interface RegistryModuleEntry {
  id: string;
  requires?: readonly string[];
  entry: Record<string, unknown>;
}

export interface RootAppOptions {
  rootDir?: string;
  dbPath?: string;
  serveStatic?: boolean;
  logger?: boolean | { level: string };
  distDir?: string;
  modelTokenBudgets?: Record<string, number>;
  defaultModelTokenBudget?: number;
  now?: () => Date;
  modules: readonly RegistryModuleEntry[];
}

export interface RootApp {
  app: FastifyInstance;
  db: DatabaseConnection;
  dbPath: string;
  contracts: ContractRegistry;
  capabilities: GovernanceCapabilityRegistry;
  registry: WorkflowRegistry;
  runtime: WorkflowRuntime;
  heartbeatStore: HeartbeatStore;
  taskStats: TaskStatsProvider;
  assets: GeneratedModuleAssets;
}

function moduleEntry(modules: readonly RegistryModuleEntry[], id: string): Record<string, unknown> {
  const found = modules.find((module) => module.id === id);
  if (!found) throw new Error(`已启用的服务端模块缺少入口: ${id}`);
  return found.entry;
}

export async function buildRootApp(options: RootAppOptions): Promise<RootApp> {
  const rootDir = path.resolve(options.rootDir ?? process.env.AINS_APP_ROOT ?? process.cwd());
  const paths = resolveAppPaths({ appRoot: rootDir, env: process.env });
  const dbPath = options.dbPath ?? paths.dbPath;
  const resolvedDbPath = dbPath === ':memory:' ? ':memory:' : path.resolve(dbPath);
  if (options.dbPath === undefined && !process.env.DEMO_DB) {
    const conflict = legacyDataConflictMessage(paths.dbPath, rootDir);
    if (conflict) throw new Error(conflict);
  }
  const assets = loadGeneratedModuleAssets(rootDir, {
    manifestFile: process.env.AINS_MODULE_MANIFEST,
  });

  const governanceEntry = moduleEntry(options.modules, 'governance');
  const orchestrationEntry = moduleEntry(options.modules, 'orchestration');

  const ensureGovernanceSchema = governanceEntry.ensureGovernanceSchema as (db: DatabaseConnection) => void;
  const createHeartbeatStore = governanceEntry.createHeartbeatStore as (db: DatabaseConnection) => HeartbeatStore;
  const buildServiceNodes = governanceEntry.buildServiceNodes as (options: {
    capabilities: { list(): unknown[] };
    taskStats: TaskStatsProvider;
    heartbeatStore: HeartbeatStore;
    context: WorkflowContext;
  }) => { items: Array<Pick<ServiceNodeView, 'serviceId' | 'title' | 'status'>> };
  const CapabilityRegistryCtor = governanceEntry.CapabilityRegistry as new (
    contracts: ContractRegistry,
    dirs: string | string[],
  ) => GovernanceCapabilityRegistry;

  const ensureOrchestrationSchema = orchestrationEntry.ensureOrchestrationSchema as (db: DatabaseConnection) => void;
  const loadWorkflowDefinitions = orchestrationEntry.loadWorkflowDefinitions as (
    contracts: ContractRegistry,
    capabilities: GovernanceCapabilityRegistry,
    dirs: string | string[],
  ) => never[];
  const WorkflowRegistryCtor = orchestrationEntry.WorkflowRegistry as new (
    contracts: ContractRegistry,
    definitions: never[],
    capabilities: GovernanceCapabilityRegistry,
  ) => WorkflowRegistry;
  const WorkflowRuntimeCtor = orchestrationEntry.WorkflowRuntime as new (options: {
    db: DatabaseConnection;
    registry: WorkflowRegistry;
    contracts: ContractRegistry;
    capabilities: GovernanceCapabilityRegistry;
    heartbeatStore: HeartbeatStore;
    modelTokenBudgets?: Record<string, number>;
    defaultModelTokenBudget?: number;
    now?: () => Date;
  }) => WorkflowRuntime;
  const createTaskStatsProvider = orchestrationEntry.createTaskStatsProvider as (db: DatabaseConnection) => TaskStatsProvider;
  const registerOrchestrationRoutes = orchestrationEntry.registerOrchestrationRoutes as RegisterOrchestrationRoutes;
  const workflowContextForResponse = orchestrationEntry.workflowContextForResponse as (definition: { id: string; version: number }) => unknown;

  const db = openDatabaseConnection(dbPath);
  ensureOrchestrationSchema(db);
  ensureGovernanceSchema(db);

  const contracts = new ContractRegistry(assets.schemaDirs);
  const capabilities = new CapabilityRegistryCtor(contracts, assets.capabilityDirs);
  const registry = new WorkflowRegistryCtor(
    contracts,
    loadWorkflowDefinitions(contracts, capabilities, assets.workflowDirs),
    capabilities,
  );
  const heartbeatStore = createHeartbeatStore(db);
  const taskStats = createTaskStatsProvider(db);
  const runtime = new WorkflowRuntimeCtor({
    db,
    registry,
    contracts,
    capabilities,
    heartbeatStore,
    modelTokenBudgets: options.modelTokenBudgets,
    defaultModelTokenBudget: options.defaultModelTokenBudget,
    now: options.now,
  });

  const app = Fastify({ logger: options.logger ?? false });
  await app.register(cors, {
    origin: true,
    allowedHeaders: ['content-type', 'x-tenant-id', 'x-app-id', 'x-user-id'],
    methods: ['GET', 'POST', 'OPTIONS'],
  });
  installHttpErrorHandler(app);

  app.get('/api/health', async () => ({
    ok: true,
    service: 'platform-demo',
    schema: 'AINS-V1.2',
    now: new Date().toISOString(),
  }));

  app.get('/api/context', async (request) =>
    ok({
      context: contextFromRequest(request),
      workflows: registry.list().map((definition) => workflowContextForResponse(definition)),
      capabilities: capabilities.list().map((contract) => ({
        ref: `${contract.key}@${contract.version}`,
        title: contract.title,
        status: contract.status,
        runtime: contract.runtime,
        resources: contract.resources ?? null,
      })),
    }),
  );

  app.get('/api/pages/:pageId', async (request) => {
    const { pageId } = request.params as { pageId: string };
    if (!/^[a-z0-9-]+$/.test(pageId)) {
      throw badRequest('INVALID_PAGE_ID', 'pageId must be lowercase kebab-case');
    }
    return ok(readPageSchema(pageId, assets.pageDirs));
  });

  const registerGovernanceRoutes = governanceEntry.registerGovernanceRoutes as GovernanceRoutesRegistrar;
  registerGovernanceRoutes(app, { capabilities, taskStats, heartbeatStore, workflows: registry });

  registerOrchestrationRoutes(app, {
    runtime,
    registry,
    contracts,
    capabilities,
    db,
    serviceNodes: (context) => {
      const view = buildServiceNodes({
        capabilities,
        taskStats,
        heartbeatStore,
        context,
      });
      return {
        items: view.items.map((node) => ({
          serviceId: node.serviceId,
          title: node.title,
          status: node.status,
        })),
      };
    },
  });

  for (const { id, entry } of options.modules) {
    if (entry.registerServer === undefined) continue;
    if (typeof entry.registerServer !== 'function') throw new Error('Invalid registerServer: ' + id);
    const register: ServerContribution = entry.registerServer as ServerContribution;
    await register({ id, app, db, contracts });
  }

  if (options.serveStatic !== false) {
    const distDir = options.distDir ?? paths.webDistDir;
    if (fs.existsSync(path.join(distDir, 'index.html'))) {
      await app.register(fastifyStatic, { root: distDir, prefix: '/' });
    } else {
      app.get('/', async (_request, reply) => {
        reply.type('text/html; charset=utf-8').send(
          `<!doctype html><meta charset="utf-8"><title>AINS not built</title>
           <body style="font-family:system-ui;padding:2rem">
           <h1>Web 尚未构建</h1>
           <p>请运行 <code>pnpm build:web</code>，或使用 <code>pnpm dev</code>。</p>
           <p>API：<a href="/api/health">/api/health</a></p></body>`,
        );
      });
    }
  }

  app.addHook('onClose', async () => {
    db.close();
  });

  return {
    app,
    db,
    dbPath: resolvedDbPath,
    contracts,
    capabilities,
    registry,
    runtime,
    heartbeatStore,
    taskStats,
    assets,
  };
}
