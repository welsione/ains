import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  listenConsole,
  type ConsoleDevTools,
  type ConsoleServerOptions,
} from '../../../foundation/console/backend/server.js';
import type {
  DevCommandPreview,
  DevCommandResult,
  EngineeringCheckResult,
} from '../../../foundation/console/contracts/adapters.js';
import {
  ConsoleCommandService,
  assertDatabaseEnvironment,
  normalizeDeploymentTimeoutMs,
} from '../../../modules/orchestration/backend/public.js';
import type {
  AttemptMetrics, ConsoleQueries, Metrics, MetricsQuery, MetricsResult, QueueMetrics,
  Snapshot, TaskQuery, WorkflowMetrics,
} from '../../../foundation/console/contracts/snapshot.js';
import {
  normalizeBusyTimeoutMs,
  openDatabaseConnection,
  type DatabaseConnection,
} from '../../../foundation/runtime/server/database.js';
import { buildServiceNodes, createHeartbeatStore } from '../../../modules/governance/backend/public.js';
import {
  buildWorkflowManagement, createTaskStatsProvider, emptyMetricGroup, readActivity, readMetricFacts,
  readProcessObservation, readTaskPage, TaskQueryError,
  type AttemptFacts, type MetricGroupFacts, type QueueFacts, type WorkflowFacts,
} from '../../../modules/orchestration/backend/public.js';
import type { RootApp } from './app.js';

const CONSOLE_WINDOWS: Record<string, number> = {
  '5m': 5 * 60_000,
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '6h': 6 * 60 * 60_000,
  '24h': 24 * 60 * 60_000,
};
const HEARTBEAT_TTL_MS = 15_000;

function fields(schema: unknown) {
  const properties = (schema as { properties?: unknown } | undefined)?.properties;
  return properties && typeof properties === 'object' ? Object.keys(properties) : [];
}

function uniqueSorted(values: string[]): string[] {
  return Array.from(new Set(values)).sort();
}

export interface AssociationInput {
  modules: Array<{ id: string; resources: Array<{ kind: string; key: string }> }>;
  capabilities: Array<{ ref: string; owner: string; consumers: string[] }>;
  workflows: Array<{
    ref: string;
    steps: Array<{ serviceId: string; capabilityRef: string | null }>;
  }>;
}

export interface AssociationIndex {
  modules: Record<string, { services: string[]; capabilities: string[]; workflows: string[] }>;
  services: Record<string, { modules: string[]; capabilities: string[]; workflows: string[] }>;
  capabilities: Record<string, { serviceId: string; modules: string[]; workflows: string[] }>;
  workflows: Record<string, { modules: string[]; services: string[]; capabilities: string[] }>;
}

/**
 * Builds the read-only relation index from complete `key@version` references only.
 * Legacy task names never synthesize a capability version link.
 */
export function buildAssociations(input: AssociationInput): AssociationIndex {
  const capabilities: AssociationIndex['capabilities'] = {};
  const workflows: AssociationIndex['workflows'] = {};
  const modules: AssociationIndex['modules'] = {};
  const services: AssociationIndex['services'] = {};

  const moduleCapabilities = new Map<string, string[]>();
  const moduleWorkflows = new Map<string, string[]>();
  for (const module of input.modules) {
    const ownedCapabilities = uniqueSorted(
      module.resources.filter(resource => resource.kind === 'capability').map(resource => resource.key));
    const ownedWorkflows = uniqueSorted(
      module.resources.filter(resource => resource.kind === 'workflow').map(resource => resource.key));
    moduleCapabilities.set(module.id, ownedCapabilities);
    moduleWorkflows.set(module.id, ownedWorkflows);
  }

  for (const capability of input.capabilities) {
    const owners = input.modules
      .filter(module => moduleCapabilities.get(module.id)?.includes(capability.ref))
      .map(module => module.id);
    const consumers = input.workflows
      .filter(workflow => workflow.steps.some(step => step.capabilityRef === capability.ref))
      .map(workflow => workflow.ref);
    capabilities[capability.ref] = {
      serviceId: capability.owner,
      modules: uniqueSorted(owners),
      workflows: uniqueSorted(consumers.length ? consumers : capability.consumers),
    };
  }

  for (const workflow of input.workflows) {
    const owners = input.modules
      .filter(module => moduleWorkflows.get(module.id)?.includes(workflow.ref))
      .map(module => module.id);
    workflows[workflow.ref] = {
      modules: uniqueSorted(owners),
      services: uniqueSorted(workflow.steps.map(step => step.serviceId)),
      capabilities: uniqueSorted(
        workflow.steps.flatMap(step => step.capabilityRef ? [step.capabilityRef] : [])),
    };
  }

  const serviceIds = uniqueSorted([
    ...input.capabilities.map(capability => capability.owner),
    ...input.workflows.flatMap(workflow => workflow.steps.map(step => step.serviceId)),
  ]);
  for (const serviceId of serviceIds) {
    const serviceCapabilities = uniqueSorted(
      input.capabilities.filter(capability => capability.owner === serviceId).map(capability => capability.ref));
    const serviceWorkflows = uniqueSorted(
      input.workflows
        .filter(workflow => workflow.steps.some(step => step.serviceId === serviceId))
        .map(workflow => workflow.ref));
    const serviceModules = uniqueSorted([
      ...serviceCapabilities.flatMap(ref => capabilities[ref]?.modules ?? []),
      ...serviceWorkflows.flatMap(ref => workflows[ref]?.modules ?? []),
    ]);
    services[serviceId] = {
      modules: serviceModules,
      capabilities: serviceCapabilities,
      workflows: serviceWorkflows,
    };
  }

  for (const module of input.modules) {
    const ownedCapabilities = moduleCapabilities.get(module.id) ?? [];
    const ownedWorkflows = moduleWorkflows.get(module.id) ?? [];
    modules[module.id] = {
      capabilities: ownedCapabilities,
      workflows: ownedWorkflows,
      services: uniqueSorted([
        ...ownedCapabilities.flatMap(ref => capabilities[ref] ? [capabilities[ref].serviceId] : []),
        ...ownedWorkflows.flatMap(ref => workflows[ref]?.services ?? []),
      ]),
    };
  }

  return { modules, services, capabilities, workflows };
}

function queueMetrics(queue: QueueFacts): QueueMetrics {
  return {
    waiting: queue.waiting, backoff: queue.backoff,
    leased: queue.leased, expired: queue.expired,
    queueDeadline: { value: null, unknownReason: 'QUEUE_DEADLINE_NOT_RECORDED' },
  };
}

function attemptMetrics(attempts: AttemptFacts): AttemptMetrics {
  const numerator = attempts.succeeded;
  const denominator = attempts.succeeded + attempts.failed + attempts.timedOut;
  return {
    succeeded: attempts.succeeded, failed: attempts.failed,
    timedOut: attempts.timedOut, cancelled: attempts.cancelled,
    numerator, denominator,
    rate: denominator > 0 ? numerator / denominator : null,
    unknownReason: denominator > 0 ? null : 'NO_SAMPLES',
    businessRejected: { value: null, unknownReason: 'BUSINESS_REJECTION_NOT_RECORDED' },
  };
}

function workflowMetrics(facts: WorkflowFacts): WorkflowMetrics {
  const numerator = facts.completed;
  const denominator = facts.completed + facts.failed;
  return {
    completed: facts.completed, failed: facts.failed, cancelled: facts.cancelled,
    numerator, denominator,
    rate: denominator > 0 ? numerator / denominator : null,
    unknownReason: denominator > 0 ? null : 'NO_SAMPLES',
  };
}

function sumGroups(groups: MetricGroupFacts[]): MetricGroupFacts {
  const total = emptyMetricGroup();
  for (const group of groups) {
    total.queue.waiting += group.queue.waiting;
    total.queue.backoff += group.queue.backoff;
    total.queue.leased += group.queue.leased;
    total.queue.expired += group.queue.expired;
    total.attempts.succeeded += group.attempts.succeeded;
    total.attempts.failed += group.attempts.failed;
    total.attempts.timedOut += group.attempts.timedOut;
    total.attempts.cancelled += group.attempts.cancelled;
  }
  return total;
}

function metricsFor(
  root: RootApp,
  db: DatabaseConnection,
  scope: Snapshot['scope'],
  now: Date,
  windowKey: string,
): Metrics {
  const durationMs = CONSOLE_WINDOWS[windowKey];
  const facts = readMetricFacts(db, scope, { now, windowMs: durationMs });
  const heartbeats = createHeartbeatStore(db).list(scope);
  const taskStats = createTaskStatsProvider(db);
  const serviceNodes = buildServiceNodes({
    capabilities: root.capabilities, taskStats, heartbeats, context: scope, now,
    extraOnlineRefs: root.sessions.onlineRefs(scope),
    extraOnlineWorkers: root.sessions.onlineWorkers(scope),
  });
  const declared = root.capabilities.list().map(contract => ({
    ref: contract.key + '@' + contract.version,
    owner: contract.owner,
  }));
  const declaredRefs = new Set(declared.map(item => item.ref));
  const capabilities: Metrics['capabilities'] = declared.map(item => {
    const group = facts.capabilities[item.ref] ?? emptyMetricGroup();
    return {
      ref: item.ref, serviceId: item.owner,
      queue: queueMetrics(group.queue), attempts: attemptMetrics(group.attempts),
    };
  });
  for (const [ref, group] of Object.entries(facts.capabilities)) {
    if (declaredRefs.has(ref)) continue;
    capabilities.push({
      ref, serviceId: 'unregistered',
      queue: queueMetrics(group.queue), attempts: attemptMetrics(group.attempts),
    });
  }
  const services: Metrics['services'] = serviceNodes.items.map(node => {
    const group = sumGroups(node.capabilities
      .map(capability => facts.capabilities[capability.ref])
      .filter((value): value is MetricGroupFacts => Boolean(value)));
    return {
      serviceId: node.serviceId, status: node.status,
      queue: queueMetrics(group.queue), attempts: attemptMetrics(group.attempts),
    };
  });
  const workflowRefs = new Set<string>();
  for (const definition of root.registry.list()) workflowRefs.add(definition.id + '@' + definition.version);
  for (const ref of Object.keys(facts.workflows)) workflowRefs.add(ref);
  const byWorkflow: Metrics['byWorkflow'] = Array.from(workflowRefs).sort().map(ref => ({
    ref,
    ...workflowMetrics(facts.workflows[ref] ?? { completed: 0, failed: 0, cancelled: 0 }),
  }));
  const unboundByTaskType: Metrics['unbound']['byTaskType'] = Object.entries(facts.unbound.byTaskType)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([taskType, group]) => ({
      taskType,
      queue: queueMetrics(group.queue), attempts: attemptMetrics(group.attempts),
    }));
  const nowMs = now.getTime();
  const online = heartbeats.filter(heartbeat => {
    const seen = Date.parse(heartbeat.lastSeenAt);
    return Number.isFinite(seen) && nowMs - seen <= HEARTBEAT_TTL_MS;
  }).length;
  const latestHeartbeatAt = heartbeats.map(heartbeat => heartbeat.lastSeenAt)
    .filter(Boolean).sort().at(-1) ?? null;
  const finished = facts.totals.attempts.succeeded + facts.totals.attempts.failed +
    facts.totals.attempts.timedOut + facts.totals.attempts.cancelled;
  const throughput = {
    finished,
    perMinute: Math.round((finished / (durationMs / 60_000)) * 1000) / 1000,
    windowMs: durationMs,
  };
  const unknown = [
    { metric: 'queue.nextDeadline', unknownReason: 'QUEUE_DEADLINE_NOT_RECORDED' },
    { metric: 'attempts.businessRejected', unknownReason: 'BUSINESS_REJECTION_NOT_RECORDED' },
    { metric: 'latency.p95', unknownReason: 'ATTEMPT_START_TIME_NOT_RECORDED' },
  ];
  return {
    version: 1,
    sampledAt: now.toISOString(),
    updatedAt: now.toISOString(),
    scope,
    window: {
      key: windowKey, durationMs,
      from: new Date(now.getTime() - durationMs).toISOString(),
      to: now.toISOString(),
    },
    queue: queueMetrics(facts.totals.queue),
    attempts: attemptMetrics(facts.totals.attempts),
    workflow: workflowMetrics(facts.workflowTotals),
    byWorkflow,
    services,
    capabilities,
    unbound: {
      queue: queueMetrics(facts.unbound.queue),
      attempts: attemptMetrics(facts.unbound.attempts),
      byTaskType: unboundByTaskType,
    },
    workers: {
      total: heartbeats.length, online, offline: heartbeats.length - online,
      heartbeatTtlMs: HEARTBEAT_TTL_MS, latestHeartbeatAt,
    },
    latency: { p95Ms: null, value: null, unknownReason: 'ATTEMPT_START_TIME_NOT_RECORDED' },
    throughput,
    unknown,
  };
}

function snapshot(
  root: RootApp,
  db: DatabaseConnection,
  scope: Snapshot['scope'],
  now: Date,
): Snapshot {
  const heartbeats = createHeartbeatStore(db).list(scope);
  const taskStats = createTaskStatsProvider(db);
  const serviceNodes = buildServiceNodes({
    capabilities: root.capabilities, taskStats, heartbeats, context: scope, now,
    extraOnlineRefs: root.sessions.onlineRefs(scope),
    extraOnlineWorkers: root.sessions.onlineWorkers(scope),
  });
  const modules: Snapshot['modules'] = root.assets.modules.map(({ id, entries, requires, resources }) => ({
    id, requires, entries: Object.keys(entries),
    resources: resources.map(({ kind, key, file }) => {
      if (kind !== 'schema') return { kind, key };
      const name = path.basename(file, '.schema.json');
      return { kind, key: name, fields: fields(root.contracts.getSchema(name)) };
    }),
    services: [], capabilities: [], workflows: [],
  }));
  const workflows: Snapshot['workflows'] = buildWorkflowManagement({
    db, registry: root.registry, capabilities: root.capabilities, serviceNodes, context: scope,
  }).items.map(({ ref, title, lifecycle, steps, instances }) => ({
    ref, title, lifecycle,
    instances: { total: instances.total, running: instances.running, completed: instances.completed,
      failed: instances.failed, cancelled: instances.cancelled },
    steps: steps.map(({ id, title, next, serviceId, serviceStatus, capabilityRef, taskType }) =>
      ({ id, title, next, serviceId, serviceStatus, capabilityRef, taskType })),
    modules: [], services: [], capabilities: [],
  }));
  const online = new Set(serviceNodes.items.flatMap(s => s.capabilities.filter(c => c.online).map(c => c.ref)));
  const capabilities: Snapshot['capabilities'] = root.capabilities.list().map(({ key, version, title, owner, status, inputSchema, outputSchema }) => {
    const ref = key + '@' + version;
    const consumers = workflows.filter(w => w.steps.some(s => s.capabilityRef === ref)).map(w => w.ref);
    return { ref, title, owner, status, online: online.has(ref),
      inputs: fields(inputSchema), outputs: fields(outputSchema),
      consumers, modules: [], workflows: consumers };
  });
  const services: Snapshot['services'] = serviceNodes.items.map(({ serviceId, title, status, onlineCapabilityCount,
    capabilityCount, activeTasks, workerCount, lastSeenAt }) =>
    ({ serviceId, title, status, onlineCapabilityCount, capabilityCount, activeTasks, workerCount, lastSeenAt,
      modules: [], capabilities: [], workflows: [] }));
  const associations = buildAssociations({ modules, capabilities, workflows });
  for (const module of modules) Object.assign(module, associations.modules[module.id]);
  for (const service of services) Object.assign(service, associations.services[service.serviceId]);
  for (const capability of capabilities) Object.assign(capability, associations.capabilities[capability.ref]);
  for (const workflow of workflows) Object.assign(workflow, associations.workflows[workflow.ref]);
  return {
    version: 1, sampledAt: now.toISOString(), scope,
    modules,
    services,
    workers: heartbeats.map(({ workerId, taskTypes, lastSeenAt }) =>
      ({ workerId, taskTypes, lastSeenAt, online: now.getTime() - Date.parse(lastSeenAt) <= 15_000 })),
    capabilities,
    workflows, ...readActivity(db, scope),
  };
}


function engineeringChecksFor(root: RootApp): EngineeringCheckResult[] {
  const items: EngineeringCheckResult[] = [];
  const emptyModules = root.assets.modules
    .filter((module) => !module.entries || Object.keys(module.entries).length === 0)
    .map((module) => module.id);
  items.push({
    name: 'module-manifest',
    status: emptyModules.length > 0 ? 'FAIL' : 'PASS',
    summary:
      emptyModules.length > 0
        ? `有 ${emptyModules.length} 个模块缺少入口`
        : `${root.assets.modules.length} 个模块入口完整`,
    ...(emptyModules.length > 0 ? { details: { modules: emptyModules } } : {}),
  });
  const missing: string[] = [];
  let references = 0;
  for (const definition of root.registry.list()) {
    for (const step of definition.steps) {
      if (!('use' in step)) continue;
      references += 1;
      if (!root.capabilities.has(step.use)) {
        missing.push(`${definition.id}@${definition.version}/${step.id} -> ${step.use}`);
      }
    }
  }
  items.push({
    name: 'capability-references',
    status: missing.length > 0 ? 'FAIL' : 'PASS',
    summary:
      missing.length > 0
        ? `${missing.length} 个流程步骤引用了未注册的能力版本`
        : `${references} 个能力步骤都能解析到已注册版本`,
    ...(missing.length > 0 ? { details: { missing } } : {}),
  });
  const capabilities = root.capabilities.list().length;
  items.push({
    name: 'capability-catalog',
    status: capabilities > 0 ? 'PASS' : 'WARN',
    summary:
      capabilities > 0
        ? `${capabilities} 个能力版本可检索`
        : '应用尚未声明能力（空白工程属预期）',
  });
  return items;
}

function moduleCliPath(rootDir: string): string {
  const candidates = [
    path.join(rootDir, 'foundation/development/generators/module-cli.mjs'),
    path.join(rootDir, 'vendor/ains/foundation/development/generators/module-cli.mjs'),
  ];
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error('module generator is unavailable');
  return found;
}

function extractBalancedJsonObject(
  text: string,
  start: number,
): { raw: string; end: number } | undefined {
  if (text[start] !== '{') return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) return { raw: text.slice(start, index + 1), end: index };
      if (depth < 0) return undefined;
    }
  }
  return undefined;
}

function isModulePlanOutput(value: unknown): value is { moduleId: string; files: string[] } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.moduleId === 'string' &&
    record.moduleId.trim().length > 0 &&
    Array.isArray(record.files) &&
    record.files.every((item) => typeof item === 'string')
  );
}

function parseModulePlanOutput(stdout: string): { moduleId: string; files: string[] } {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error('module plan output is empty');
  let matched: { moduleId: string; files: string[] } | undefined;
  let cursor = 0;
  while (cursor < trimmed.length) {
    const start = trimmed.indexOf('{', cursor);
    if (start === -1) break;
    const candidate = extractBalancedJsonObject(trimmed, start);
    if (!candidate) {
      cursor = start + 1;
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate.raw);
    } catch {
      cursor = start + 1;
      continue;
    }
    if (isModulePlanOutput(parsed)) matched = parsed;
    cursor = candidate.end + 1;
  }
  if (matched) return matched;
  throw new Error('module plan output does not contain a valid module plan');
}

function devToolsFor(root: RootApp): ConsoleDevTools {
  const rootDir = root.assets.rootDir;
  const plan = (moduleId: string): string[] => {
    const cli = moduleCliPath(rootDir);
    const result = spawnSync(process.execPath, [cli, 'plan', moduleId], {
      cwd: rootDir,
      encoding: 'utf8',
      timeout: 30_000,
    });
    if (result.status !== 0) throw new Error('module plan failed');
    const parsed = parseModulePlanOutput(result.stdout);
    return parsed.files;
  };
  return {
    enabled: true,
    sourceWrite: true,
    planCreateModule(moduleId) {
      return plan(moduleId);
    },
    createModule(moduleId, title) {
      const cli = moduleCliPath(rootDir);
      const files = plan(moduleId);
      const argv = [cli, 'create', moduleId, ...(title ? ['--title', title] : [])];
      const result = spawnSync(process.execPath, argv, {
        cwd: rootDir,
        encoding: 'utf8',
        timeout: 60_000,
      });
      return {
        created: result.status === 0,
        files: result.status === 0 ? files : [],
        message: result.status === 0 ? '模块已创建并重新生成契约' : '模块创建失败',
      };
    },
  };
}

export interface ConsoleOptions extends Omit<ConsoleServerOptions, 'onClose' | 'storage'> {
  dbTimeoutMs?: number;
  deploymentTimeoutMs?: number;
}

export function startConsole(
  root: RootApp,
  env: NodeJS.ProcessEnv = process.env,
  options: ConsoleOptions = {},
) {
  const scope = { tenantId: env.DEMO_TENANT_ID ?? 'demo-tenant', appId: env.DEMO_APP_ID ?? 'demo-app' };
  const cursorSecret = randomBytes(32);
  const clock = options.now ?? (() => new Date());
  let readOnly: DatabaseConnection | undefined;
  const readOnlyTimeoutMs = normalizeBusyTimeoutMs(options.dbTimeoutMs, 250);
  const getDb = (): DatabaseConnection => {
    if (root.dbPath === ':memory:') return root.db;
    if (!readOnly) {
      readOnly = openDatabaseConnection(root.dbPath, {
        readOnly: true,
        timeoutMs: readOnlyTimeoutMs,
      });
    }
    return readOnly;
  };
  const closeQueries = () => {
    if (!readOnly) return;
    try {
      if (readOnly.isOpen) readOnly.close();
    } catch {
      // Closing an already closed read-only handle is safe to ignore.
    }
    readOnly = undefined;
  };
  const { dbTimeoutMs: _dbTimeoutMs, deploymentTimeoutMs, ...serverOptions } = options;
  const environment = options.environment ?? env.AINS_ENVIRONMENT ?? root.environment ?? 'local';
  if (root.dbPath !== ':memory:') {
    const probe = openDatabaseConnection(root.dbPath, {
      readOnly: true,
      timeoutMs: readOnlyTimeoutMs,
    });
    try {
      assertDatabaseEnvironment(probe, environment);
    } finally {
      probe.close();
    }
  }
  const commands =
    options.commands ??
    new ConsoleCommandService({
      db: root.db,
      environment,
      now: clock,
      scope,
      policies: root.policies,
      management: root.management,
      runtime: root.runtime,
      deploymentAdapters: options.deployments,
      deploymentTimeoutMs: normalizeDeploymentTimeoutMs(deploymentTimeoutMs),
    });
  const engineeringChecks = options.engineeringChecks ?? (() => engineeringChecksFor(root));
  const devTools =
    options.devTools ??
    (env.AINS_CONSOLE_DEV_TOOLS === 'true' ? devToolsFor(root) : undefined);
  const queries: ConsoleQueries = {
    snapshot: () => snapshot(root, getDb(), scope, clock()),
    process: id => readProcessObservation(getDb(), scope, id),
    tasks: (query: TaskQuery) => {
      try {
        return { ok: true, page: readTaskPage(getDb(), scope, query, { cursorSecret }) };
      } catch (error) {
        if (error instanceof TaskQueryError) return { ok: false, code: error.code };
        throw error;
      }
    },
    metrics: (query: MetricsQuery): MetricsResult => {
      const windowKey = query.window ?? '15m';
      if (!Object.hasOwn(CONSOLE_WINDOWS, windowKey)) return { ok: false, code: 'INVALID_QUERY' };
      return { ok: true, metrics: metricsFor(root, getDb(), scope, clock(), windowKey) };
    },
    close: closeQueries,
  };
  return listenConsole(root.assets.rootDir, env, queries, {
    ...serverOptions,
    environment: options.environment,
    rootEnvironment: [root.environment, options.rootEnvironment],
    scope,
    commands,
    engineeringChecks,
    devTools,
    storage: root.dbPath === ':memory:' ? 'shared-memory' : 'readonly',
  });
}
