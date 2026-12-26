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
  createAuthTokenService,
  installAuthContext,
  resolveAuthSecret,
  type AuthTokenService,
} from '../../../foundation/runtime/server/auth.js';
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
  ServiceCatalog,
  ServiceNodeView,
  TaskStatsProvider,
} from '../../../modules/governance/backend/public.js';
import type {
  LocalWorkerIdentityConfig,
  PolicyManagementService as PlatformPolicyManagementService,
  RegisterOrchestrationRoutes,
  ReleaseManifest,
  RuntimePolicies as PlatformRuntimePolicies,
  TaskQueueNotifier,
  WorkerSessionService,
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
  environment?: string;
  queueWaitMs?: number;
  sweepIntervalMs?: number | false;
  releases?: ReleaseManifest[];
  workerIdentity?: LocalWorkerIdentityConfig;
  authSecret?: string;
  corsOrigins?: string[] | false;
  webAuthToken?: string;
  apiBaseUrl?: string;
  modules: readonly RegistryModuleEntry[];
}

export interface RootApp {
  app: FastifyInstance;
  db: DatabaseConnection;
  dbPath: string;
  contracts: ContractRegistry;
  capabilities: GovernanceCapabilityRegistry;
  registry: WorkflowRegistry;
  notifier: TaskQueueNotifier;
  runtime: WorkflowRuntime;
  heartbeatStore: HeartbeatStore;
  taskStats: TaskStatsProvider;
  assets: GeneratedModuleAssets;
  sessions: WorkerSessionService;
  policies: PlatformRuntimePolicies;
  management: PlatformPolicyManagementService;
  environment: string;
  auth: AuthTokenService;
  close(): Promise<void>;
}

function moduleEntry(modules: readonly RegistryModuleEntry[], id: string): Record<string, unknown> {
  const found = modules.find((module) => module.id === id);
  if (!found) throw new Error(`已启用的服务端模块缺少入口: ${id}`);
  return found.entry;
}

function normalizeEnvironmentName(value: string | undefined): string {
  const normalized = (value ?? 'local').trim().toLowerCase();
  return normalized || 'local';
}

function resolveCorsOrigins(configured: string[] | false | undefined): string[] | false {
  if (configured === false) return false;
  if (Array.isArray(configured)) {
    const origins = configured.map((origin) => origin.trim()).filter(Boolean);
    return origins.length > 0 ? origins : false;
  }
  const raw = process.env.AINS_CORS_ORIGINS;
  if (!raw) return false;
  const origins = raw
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  return origins.length > 0 ? origins : false;
}

function normalizeSweepIntervalMs(value: number | false | undefined): number {
  if (value === false || value === 0) return 0;
  if (value === undefined) return 5_000;
  if (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 10 &&
    value <= 2_147_483_647
  ) {
    return value;
  }
  console.warn('[AINS] invalid sweepIntervalMs configuration; using default 5000ms');
  return 5_000;
}

function sanitizedSweepFailureCode(error: unknown): string {
  const candidate = (error as { code?: unknown } | null)?.code;
  if (typeof candidate === 'string' && /^[A-Z0-9_]{1,64}$/.test(candidate)) {
    return candidate;
  }
  return 'UNKNOWN';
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
  const loadServiceDescriptions = governanceEntry.loadServiceDescriptions as (dirs: string | string[]) => ServiceCatalog;
  const buildServiceNodes = governanceEntry.buildServiceNodes as (options: {
    capabilities: { list(): unknown[] };
    taskStats: TaskStatsProvider;
    heartbeatStore: HeartbeatStore;
    context: WorkflowContext;
    now?: Date;
    services?: ServiceCatalog;
    extraOnlineRefs?: string[];
    extraOnlineWorkers?: Array<{
      workerId: string;
      lastSeenAt: string;
      refs: string[];
    }>;
  }) => {
    items: Array<
      Pick<ServiceNodeView, 'serviceId' | 'title' | 'status'> & {
        capabilities: Array<{ ref: string; online: boolean }>;
      }
    >;
  };
  const CapabilityRegistryCtor = governanceEntry.CapabilityRegistry as new (
    contracts: ContractRegistry,
    dirs: string | string[],
  ) => GovernanceCapabilityRegistry;

  const ensureOrchestrationSchema = orchestrationEntry.ensureOrchestrationSchema as (
    db: DatabaseConnection,
    options?: { environment?: string; now?: () => Date },
  ) => void;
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
  const TaskQueueNotifierCtor = orchestrationEntry.TaskQueueNotifier as new () => TaskQueueNotifier;
  const WorkflowRuntimeCtor = orchestrationEntry.WorkflowRuntime as new (options: {
    db: DatabaseConnection;
    registry: WorkflowRegistry;
    contracts: ContractRegistry;
    capabilities: GovernanceCapabilityRegistry;
    heartbeatStore: HeartbeatStore;
    modelTokenBudgets?: Record<string, number>;
    defaultModelTokenBudget?: number;
    queueWaitMs?: number;
    environment?: string;
    policies?: PlatformRuntimePolicies;
    notifier?: TaskQueueNotifier;
    now?: () => Date;
  }) => WorkflowRuntime;
  const createTaskStatsProvider = orchestrationEntry.createTaskStatsProvider as (db: DatabaseConnection) => TaskStatsProvider;
  const registerOrchestrationRoutes = orchestrationEntry.registerOrchestrationRoutes as RegisterOrchestrationRoutes;
  const WorkerSessionServiceCtor = orchestrationEntry.WorkerSessionService as new (options: {
    db: DatabaseConnection;
    contracts: ContractRegistry;
    capabilities: GovernanceCapabilityRegistry;
    environment?: string;
    now?: () => Date;
    identity?: LocalWorkerIdentityConfig;
    releases?: ReleaseManifest[];
    policies?: PlatformRuntimePolicies;
    runtime?: WorkflowRuntime;
    notifier?: TaskQueueNotifier;
  }) => WorkerSessionService;
  const RuntimePoliciesCtor = orchestrationEntry.RuntimePolicies as new (options: {
    db: DatabaseConnection;
    environment?: string;
    now?: () => Date;
  }) => PlatformRuntimePolicies;
  const PolicyManagementServiceCtor = orchestrationEntry.PolicyManagementService as new (options: {
    db: DatabaseConnection;
    environment?: string;
    now?: () => Date;
    policies: PlatformRuntimePolicies;
    capabilities: GovernanceCapabilityRegistry;
    registry: WorkflowRegistry;
    sessions?: WorkerSessionService;
  }) => PlatformPolicyManagementService;
  const buildLocalReleaseManifest = orchestrationEntry.buildLocalReleaseManifest as (
    capabilities: unknown[],
    options?: { releaseId?: string; build?: string },
  ) => ReleaseManifest;
  const workflowContextForResponse = orchestrationEntry.workflowContextForResponse as (definition: { id: string; version: number }) => unknown;

  const environment = normalizeEnvironmentName(options.environment ?? process.env.AINS_ENVIRONMENT);
  const db = openDatabaseConnection(dbPath);
  try {
    ensureOrchestrationSchema(db, { environment, now: options.now });
    ensureGovernanceSchema(db);
  } catch (error) {
    try {
      db.close();
    } catch {
      // Closing a partially initialized database is best effort.
    }
    throw error;
  }

  const contracts = new ContractRegistry(assets.schemaDirs);
  const capabilities = new CapabilityRegistryCtor(contracts, assets.capabilityDirs);
  const registry = new WorkflowRegistryCtor(
    contracts,
    loadWorkflowDefinitions(contracts, capabilities, assets.workflowDirs),
    capabilities,
  );
  const heartbeatStore = createHeartbeatStore(db);
  const taskStats = createTaskStatsProvider(db);
  const policies = new RuntimePoliciesCtor({
    db,
    environment,
    now: options.now,
  });
  const notifier = new TaskQueueNotifierCtor();
  const runtime = new WorkflowRuntimeCtor({
    db,
    registry,
    contracts,
    capabilities,
    heartbeatStore,
    modelTokenBudgets: options.modelTokenBudgets,
    defaultModelTokenBudget: options.defaultModelTokenBudget,
    queueWaitMs: options.queueWaitMs,
    environment,
    policies,
    notifier,
    now: options.now,
  });
  const serviceCatalog = loadServiceDescriptions(assets.serviceDirs);
  const releases = options.releases ?? [buildLocalReleaseManifest(capabilities.list())];
  const sessions = new WorkerSessionServiceCtor({
    db,
    contracts,
    capabilities,
    environment,
    now: options.now,
    releases,
    policies,
    runtime,
    notifier,
  });
  const management = new PolicyManagementServiceCtor({
    db,
    environment,
    now: options.now,
    policies,
    capabilities,
    registry,
    sessions,
  });

  const auth = createAuthTokenService({
    secret: resolveAuthSecret(options.authSecret),
    now: options.now,
  });
  const app = Fastify({ logger: options.logger ?? false });
  installAuthContext(app, auth);
  await app.register(cors, {
    origin: resolveCorsOrigins(options.corsOrigins),
    allowedHeaders: ['content-type', 'authorization'],
    methods: ['GET', 'POST', 'PUT', 'OPTIONS'],
  });
  installHttpErrorHandler(app);

  const webConfig = {
    apiBaseUrl: options.apiBaseUrl ?? process.env.AINS_API_BASE_URL ?? '',
    ...(options.webAuthToken ? { authToken: options.webAuthToken } : {}),
  };
  app.get('/config.js', async (_request, reply) => {
    reply
      .type('application/javascript; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(`window.__AINS_CONFIG__ = ${JSON.stringify(webConfig)};\n`);
  });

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
    return ok(readPageSchema(pageId, assets.pageDirs, assets.pageValidationOptionsForPage(pageId)));
  });

  const registerGovernanceRoutes = governanceEntry.registerGovernanceRoutes as GovernanceRoutesRegistrar;
  registerGovernanceRoutes(app, {
    capabilities,
    taskStats,
    heartbeatStore,
    workflows: registry,
    now: options.now,
    services: serviceCatalog,
    onlineRefs: (context) => sessions.onlineRefs(context),
    onlineWorkers: (context) => sessions.onlineWorkers(context),
  });

  registerOrchestrationRoutes(app, {
    runtime,
    registry,
    contracts,
    capabilities,
    db,
    sessions,
    management,
    serviceNodes: (context) => {
      const view = buildServiceNodes({
        capabilities,
        taskStats,
        heartbeatStore,
        context,
        now: options.now?.(),
        services: serviceCatalog,
        extraOnlineRefs: sessions.onlineRefs(context),
        extraOnlineWorkers: sessions.onlineWorkers(context),
      });
      return {
        items: view.items.map((node) => ({
          serviceId: node.serviceId,
          title: node.title,
          status: node.status,
          capabilities: node.capabilities.map((capability) => ({
            ref: capability.ref,
            online: capability.online,
          })),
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

  let janitorTimer: ReturnType<typeof setInterval> | undefined;
  let janitorStopped = false;
  let appClosed = false;
  const stopJanitor = () => {
    janitorStopped = true;
    if (janitorTimer !== undefined) {
      clearInterval(janitorTimer);
      janitorTimer = undefined;
    }
  };
  const sweepIntervalMs = normalizeSweepIntervalMs(options.sweepIntervalMs);
  if (sweepIntervalMs > 0) {
    janitorTimer = setInterval(() => {
      if (janitorStopped) return;
      try {
        runtime.sweepTimeouts();
      } catch (error) {
        console.warn(
          `[AINS] background timeout sweep failed (${sanitizedSweepFailureCode(error)})`,
        );
      }
      try {
        sessions.cleanupExpired();
      } catch (error) {
        console.warn(
          `[AINS] background expired cleanup failed (${sanitizedSweepFailureCode(error)})`,
        );
      }
    }, sweepIntervalMs);
    janitorTimer.unref?.();
  }

  app.addHook('onClose', async () => {
    notifier.close();
    stopJanitor();
    appClosed = true;
    db.close();
  });

  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    notifier.close();
    stopJanitor();
    if (!appClosed) {
      closePromise ??= app.close().finally(() => {
        closePromise = undefined;
      });
      return closePromise;
    }
    return Promise.resolve();
  };

  return {
    app,
    db,
    dbPath: resolvedDbPath,
    contracts,
    capabilities,
    registry,
    notifier,
    runtime,
    heartbeatStore,
    taskStats,
    assets,
    sessions,
    policies,
    management,
    environment,
    auth,
    close,
  };
}
