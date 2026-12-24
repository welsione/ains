import type { TenantContext } from '../../../foundation/runtime/core/context.js';
import type { CapabilityContract } from './capabilities.js';
import type { TaskStateCounts, TaskStatsProvider } from './service-nodes.js';
import { serviceMeta } from './service-nodes.js';
import type { ServiceCatalog } from './service-descriptions.js';
import type { ServicesResponseV2 } from '../../../.ains/generated/modules/governance/contracts/services-response/v2.js';
import type { ServiceViewV2 } from '../../../.ains/generated/modules/governance/contracts/service-view/v2.js';
import type { ServiceVersionViewV2 } from '../../../.ains/generated/modules/governance/contracts/service-version-view/v2.js';

export interface BuildServicesV2Options {
  capabilities: { list(): CapabilityContract[] };
  taskStats: TaskStatsProvider;
  context: TenantContext;
  now?: Date;
  services?: ServiceCatalog;
}

const SERVICE_ORDER = ['crawler-service', 'agent-service', 'business-service'];

function zeroCounts(): TaskStateCounts {
  return {
    queuedTasks: 0,
    backoffTasks: 0,
    leasedTasks: 0,
    expiredTasks: 0,
    activeTasks: 0,
  };
}

function addCounts(target: TaskStateCounts, source: TaskStateCounts): void {
  target.queuedTasks += source.queuedTasks;
  target.backoffTasks += source.backoffTasks;
  target.leasedTasks += source.leasedTasks;
  target.expiredTasks += source.expiredTasks;
  target.activeTasks += source.activeTasks;
}

function ownerOrder(owners: string[], services?: ServiceCatalog): string[] {
  return owners.sort((left, right) => {
    const leftOrder = services?.get(left)?.order;
    const rightOrder = services?.get(right)?.order;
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
}

function taskCountsFor(
  taskStats: TaskStatsProvider,
  context: TenantContext,
  observedAt: string,
): Map<string, TaskStateCounts> {
  if (taskStats.taskStateCountsByCapability) {
    return taskStats.taskStateCountsByCapability(context, observedAt);
  }
  // Hosts with the older provider still get a truthful active count; without
  // state details the tasks are reported as queued rather than dropped.
  const active = taskStats.activeTasksByCapability(context);
  const result = new Map<string, TaskStateCounts>();
  for (const [ref, count] of active) {
    result.set(ref, { ...zeroCounts(), queuedTasks: count, activeTasks: count });
  }
  return result;
}

export function buildServicesV2(options: BuildServicesV2Options): ServicesResponseV2 {
  const { capabilities, taskStats, context } = options;
  const observedAt = (options.now ?? new Date()).toISOString();
  const countsByRef = taskCountsFor(taskStats, context, observedAt);

  const grouped = new Map<string, CapabilityContract[]>();
  for (const contract of capabilities.list()) {
    const list = grouped.get(contract.owner) ?? [];
    list.push(contract);
    grouped.set(contract.owner, list);
  }

  const items: ServiceViewV2[] = ownerOrder(
    Array.from(grouped.keys()),
    options.services,
  ).map((owner) => {
    const contracts = grouped.get(owner) ?? [];
    const serviceCounts = zeroCounts();
    const versions: ServiceVersionViewV2[] = contracts.map((contract) => {
      const ref = `${contract.key}@${contract.version}`;
      const counts = countsByRef.get(ref) ?? zeroCounts();
      addCounts(serviceCounts, counts);
      return {
        ref,
        key: contract.key,
        version: contract.version,
        title: contract.title,
        description: contract.description,
        status: contract.status,
        queuedTasks: counts.queuedTasks,
        backoffTasks: counts.backoffTasks,
        leasedTasks: counts.leasedTasks,
        expiredTasks: counts.expiredTasks,
        activeTasks: counts.activeTasks,
      };
    });
    const described = options.services?.get(owner);
    const meta = described ?? serviceMeta(owner);
    return {
      serviceId: owner,
      title: meta.title,
      description: meta.description,
      queuedTasks: serviceCounts.queuedTasks,
      backoffTasks: serviceCounts.backoffTasks,
      leasedTasks: serviceCounts.leasedTasks,
      expiredTasks: serviceCounts.expiredTasks,
      activeTasks: serviceCounts.activeTasks,
      capabilities: versions,
    };
  });

  const summary = zeroCounts();
  for (const item of items) {
    const itemCounts: TaskStateCounts = {
      queuedTasks: item.queuedTasks,
      backoffTasks: item.backoffTasks,
      leasedTasks: item.leasedTasks,
      expiredTasks: item.expiredTasks,
      activeTasks: item.activeTasks,
    };
    addCounts(summary, itemCounts);
  }

  return {
    observedAt,
    items,
    summary: {
      serviceCount: items.length,
      queuedTasks: summary.queuedTasks,
      backoffTasks: summary.backoffTasks,
      leasedTasks: summary.leasedTasks,
      expiredTasks: summary.expiredTasks,
      activeTasks: summary.activeTasks,
    },
  };
}
