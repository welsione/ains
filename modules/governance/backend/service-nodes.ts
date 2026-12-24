import type { TenantContext } from '../../../foundation/runtime/core/context.js';
import type { CapabilityContract } from './capabilities.js';
import type { HeartbeatRecord, HeartbeatStore } from './heartbeats.js';
import type { ServiceNodesResponseV1 } from '../../../.ains/generated/modules/governance/contracts/service-nodes-response/v1.js';
import type { ServiceStatusV1 } from '../../../.ains/generated/modules/governance/contracts/service-status/v1.js';

export type ServiceStatus = ServiceStatusV1;
export type ServiceNodeView = ServiceNodesResponseV1['items'][number];
export type ServiceCapabilityView = ServiceNodeView['capabilities'][number];

export interface TaskStatsProvider {
  activeTasksByCapability(context: TenantContext): Map<string, number>;
}

export interface BuildServiceNodesOptions {
  capabilities: { list(): CapabilityContract[] };
  taskStats: TaskStatsProvider;
  heartbeatStore?: Pick<HeartbeatStore, 'list'>;
  heartbeats?: HeartbeatRecord[];
  context: TenantContext;
  now?: Date;
  heartbeatTtlMs?: number;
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

function serviceMeta(owner: string): ServiceMeta {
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

  const grouped = new Map<string, CapabilityContract[]>();
  for (const contract of capabilities.list()) {
    const list = grouped.get(contract.owner) ?? [];
    list.push(contract);
    grouped.set(contract.owner, list);
  }

  const owners = Array.from(grouped.keys()).sort((left, right) => {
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
    const keys = new Set(contracts.map((contract) => contract.key));
    const relevantAlive = alive.filter((heartbeat) =>
      heartbeat.taskTypes.some((taskType) => keys.has(taskType)),
    );
    const onlineKeys = new Set(relevantAlive.flatMap((heartbeat) => heartbeat.taskTypes));
    const relevantAll = heartbeats.filter((heartbeat) =>
      heartbeat.taskTypes.some((taskType) => keys.has(taskType)),
    );
    const lastSeenAt =
      relevantAll
        .map((heartbeat) => heartbeat.lastSeenAt)
        .sort()
        .at(-1) ?? null;
    const onlineCapabilityCount = contracts.filter((contract) => onlineKeys.has(contract.key)).length;
    const status: ServiceStatus =
      onlineCapabilityCount === 0
        ? 'OFFLINE'
        : onlineCapabilityCount === contracts.length
          ? 'ONLINE'
          : 'PARTIAL';
    const meta = serviceMeta(owner);
    return {
      serviceId: owner,
      title: meta.title,
      description: meta.description,
      status,
      onlineCapabilityCount,
      capabilityCount: contracts.length,
      workerCount: new Set(relevantAlive.map((heartbeat) => heartbeat.workerId)).size,
      activeTasks: contracts.reduce(
        (total, contract) =>
          total + (activeTasks.get(`${contract.key}@${contract.version}`) ?? 0),
        0,
      ),
      lastSeenAt,
      capabilities: contracts.map((contract) => ({
        ref: `${contract.key}@${contract.version}`,
        key: contract.key,
        version: contract.version,
        title: contract.title,
        description: contract.description,
        status: contract.status,
        online: onlineKeys.has(contract.key),
        inputFieldCount: propertyCount(contract.inputSchema),
        outputFieldCount: propertyCount(contract.outputSchema),
        effects: contract.effects,
        permissions: contract.permissions,
        resources: contract.resources,
        runtime: contract.runtime,
      })),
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
