import type { TenantContext } from '../../../foundation/runtime/core/context.js';
import type { CapabilityContract } from './capabilities.js';
import type { HeartbeatRecord, HeartbeatStore } from './heartbeats.js';
import type { ServiceNodesResponseV1 } from '../../../.ains/generated/modules/governance/contracts/service-nodes-response/v1.js';
import type { ServiceStatusV1 } from '../../../.ains/generated/modules/governance/contracts/service-status/v1.js';
import { resolveDeclaredCapabilityRef } from './capability-resolution.js';
import type { ServiceCatalog } from './service-descriptions.js';

export type ServiceStatus = ServiceStatusV1;
export type ServiceNodeView = ServiceNodesResponseV1['items'][number];
export type ServiceCapabilityView = ServiceNodeView['capabilities'][number];

export interface TaskStateCounts {
  queuedTasks: number;
  backoffTasks: number;
  leasedTasks: number;
  expiredTasks: number;
  activeTasks: number;
}

export interface TaskStatsProvider {
  activeTasksByCapability(context: TenantContext): Map<string, number>;
  taskStateCountsByCapability?(
    context: TenantContext,
    observedAt: string,
  ): Map<string, TaskStateCounts>;
}

export interface BuildServiceNodesOptions {
  capabilities: { list(): CapabilityContract[] };
  taskStats: TaskStatsProvider;
  heartbeatStore?: Pick<HeartbeatStore, 'list'>;
  heartbeats?: HeartbeatRecord[];
  context: TenantContext;
  now?: Date;
  heartbeatTtlMs?: number;
  services?: ServiceCatalog;
  extraOnlineRefs?: string[];
  extraOnlineWorkers?: Array<{
    workerId: string;
    lastSeenAt: string;
    refs: string[];
  }>;
}

interface ServiceMeta {
  title: string;
  description: string;
}

const SERVICE_META: Record<string, ServiceMeta> = {
  'crawler-service': {
    title: '内容抓取服务',
    description: '抓取来源页面，保存原始内容并返回受控引用。',
  },
  'agent-service': {
    title: '智能分析服务',
    description: '读取内容，生成摘要与 0 到 100 的内容评分。',
  },
  'business-service': {
    title: '业务归档服务',
    description: '按业务订单保存分析结果，并返回稳定保存回执。',
  },
};

const SERVICE_ORDER = ['crawler-service', 'agent-service', 'business-service'];

export function serviceMeta(owner: string): ServiceMeta {
  return (
    SERVICE_META[owner] ?? {
      title: owner,
      description: '提供流程中声明的业务能力。',
    }
  );
}

function propertyCount(schema: unknown): number {
  if (!schema || typeof schema !== 'object') return 0;
  const properties = (schema as { properties?: unknown }).properties;
  return properties && typeof properties === 'object'
    ? Object.keys(properties as Record<string, unknown>).length
    : 0;
}

export function buildServiceNodes(options: BuildServiceNodesOptions): ServiceNodesResponseV1 {
  const { capabilities, taskStats, context } = options;
  const nowMs = (options.now ?? new Date()).getTime();
  const ttlMs = options.heartbeatTtlMs ?? 15_000;
  const heartbeats = options.heartbeats ?? options.heartbeatStore?.list(context) ?? [];
  const alive = heartbeats.filter((heartbeat) => {
    const seen = new Date(heartbeat.lastSeenAt).getTime();
    return Number.isFinite(seen) && nowMs - seen <= ttlMs;
  });
  const activeTasks = taskStats.activeTasksByCapability(context);

  const availableRefs = new Set(
    capabilities.list().map((contract) => `${contract.key}@${contract.version}`),
  );
  const hasRef = (ref: string) => availableRefs.has(ref);
  const refsByHeartbeat = new Map(
    heartbeats.map((heartbeat) => [
      heartbeat,
      new Set(
        heartbeat.taskTypes
          .map((taskType) => resolveDeclaredCapabilityRef(taskType, hasRef)?.ref)
          .filter((ref): ref is string => typeof ref === 'string'),
      ),
    ]),
  );
  const extraOnlineWorkers = options.extraOnlineWorkers ?? [];
  const onlineRefs = new Set<string>();
  for (const heartbeat of alive) {
    for (const ref of refsByHeartbeat.get(heartbeat) ?? []) onlineRefs.add(ref);
  }
  for (const worker of extraOnlineWorkers) {
    for (const ref of worker.refs) {
      if (availableRefs.has(ref)) onlineRefs.add(ref);
    }
  }
  for (const ref of options.extraOnlineRefs ?? []) {
    if (availableRefs.has(ref)) onlineRefs.add(ref);
  }

  const grouped = new Map<string, CapabilityContract[]>();
  for (const contract of capabilities.list()) {
    const list = grouped.get(contract.owner) ?? [];
    list.push(contract);
    grouped.set(contract.owner, list);
  }

  const owners = Array.from(grouped.keys()).sort((left, right) => {
    const leftOrder = options.services?.get(left)?.order;
    const rightOrder = options.services?.get(right)?.order;
    if (leftOrder !== undefined || rightOrder !== undefined) {
      const leftValue = leftOrder ?? Number.MAX_SAFE_INTEGER;
      const rightValue = rightOrder ?? Number.MAX_SAFE_INTEGER;
      if (leftValue !== rightValue) return leftValue - rightValue;
      return left.localeCompare(right);
    }
    const leftIndex = SERVICE_ORDER.indexOf(left);
    const rightIndex = SERVICE_ORDER.indexOf(right);
    if (leftIndex !== -1 || rightIndex !== -1) {
      if (leftIndex === -1) return 1;
      if (rightIndex === -1) return -1;
      return leftIndex - rightIndex;
    }
    return left.localeCompare(right);
  });

  const items: ServiceNodeView[] = owners.map((owner) => {
    const contracts = grouped.get(owner) ?? [];
    const contractRefs = contracts.map((contract) => `${contract.key}@${contract.version}`);
    const contractRefSet = new Set(contractRefs);
    const relevantAlive = alive.filter((heartbeat) =>
      Array.from(refsByHeartbeat.get(heartbeat) ?? []).some((ref) => contractRefSet.has(ref)),
    );
    const relevantAll = heartbeats.filter((heartbeat) =>
      Array.from(refsByHeartbeat.get(heartbeat) ?? []).some((ref) => contractRefSet.has(ref)),
    );
    const relevantExtraWorkers = extraOnlineWorkers.filter((worker) =>
      worker.refs.some((ref) => contractRefSet.has(ref)),
    );
    const lastSeenAt =
      [
        ...relevantAll.map((heartbeat) => heartbeat.lastSeenAt),
        ...relevantExtraWorkers.map((worker) => worker.lastSeenAt),
      ]
        .sort()
        .at(-1) ?? null;
    const onlineCapabilityCount = contractRefs.filter((ref) => onlineRefs.has(ref)).length;
    const status: ServiceStatus =
      onlineCapabilityCount === 0
        ? 'OFFLINE'
        : onlineCapabilityCount === contracts.length
          ? 'ONLINE'
          : 'PARTIAL';
    const described = options.services?.get(owner);
    const meta = described ?? serviceMeta(owner);
    return {
      serviceId: owner,
      title: meta.title,
      description: meta.description,
      status,
      onlineCapabilityCount,
      capabilityCount: contracts.length,
      workerCount: new Set([
        ...relevantAlive.map((heartbeat) => heartbeat.workerId),
        ...relevantExtraWorkers.map((worker) => worker.workerId),
      ]).size,
      activeTasks: contracts.reduce(
        (total, contract) =>
          total + (activeTasks.get(`${contract.key}@${contract.version}`) ?? 0),
        0,
      ),
      lastSeenAt,
      capabilities: contracts.map((contract) => {
        const ref = `${contract.key}@${contract.version}`;
        return {
          ref,
          key: contract.key,
          version: contract.version,
          title: contract.title,
          description: contract.description,
          status: contract.status,
          online: onlineRefs.has(ref),
          inputFieldCount: propertyCount(contract.inputSchema),
          outputFieldCount: propertyCount(contract.outputSchema),
          effects: contract.effects,
          permissions: contract.permissions,
          resources: contract.resources,
          runtime: contract.runtime,
        };
      }),
    };
  });

  return {
    items,
    summary: {
      total: items.length,
      online: items.filter((item) => item.status === 'ONLINE').length,
      partial: items.filter((item) => item.status === 'PARTIAL').length,
      offline: items.filter((item) => item.status === 'OFFLINE').length,
      activeTasks: items.reduce((total, item) => total + item.activeTasks, 0),
    },
  };
}

export const serviceDisplayNames: Record<string, string> = Object.fromEntries(
  Object.entries(SERVICE_META).map(([id, meta]) => [id, meta.title]),
);
