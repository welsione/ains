import { randomUUID } from 'node:crypto';
import type { TenantContext } from '../../../foundation/runtime/core/context.js';
import { badRequest, conflict, HttpError, notFound } from '../../../foundation/runtime/core/errors.js';
import { stableJson } from '../../../foundation/runtime/core/stable-json.js';
import type { DatabaseConnection } from '../../../foundation/runtime/server/database.js';
import { runInTransaction } from '../../../foundation/runtime/server/database.js';
import { normalizeEnvironmentName } from '../database/schema.js';
import { sha256Hex } from '../../../foundation/runtime/contracts/digest.js';
import {
  isCapabilityStep,
  type CapabilityDefinition,
  type WorkflowDefinition,
} from './types.js';
import type { RuntimePolicies, LifecycleState, PauseLayer } from './policies.js';
import type { WorkerSessionService } from './sessions.js';
import type { WorkflowManagementResponseV1 } from '../../../.ains/generated/modules/orchestration/contracts/workflow-management-response/v1.js';
import type { WorkflowManagementItemV1 } from '../../../.ains/generated/modules/orchestration/contracts/workflow-management-item/v1.js';
import type { WorkflowManagementStepViewV1 } from '../../../.ains/generated/modules/orchestration/contracts/workflow-management-step-view/v1.js';
import type { WorkflowServiceViewV1 } from '../../../.ains/generated/modules/orchestration/contracts/workflow-service-view/v1.js';
import type { WorkflowInstanceSummaryV1 } from '../../../.ains/generated/modules/orchestration/contracts/workflow-instance-summary/v1.js';
import type { ServiceStatusV1 } from '../../../.ains/generated/modules/governance/contracts/service-status/v1.js';

export interface ServiceNodeProjectionItem {
  serviceId: string;
  title: string;
  status: ServiceStatusV1;
  capabilities?: Array<{ ref: string; online: boolean }>;
}

export interface ServiceNodeProjection {
  items: ServiceNodeProjectionItem[];
}

export interface CapabilityLookup {
  getByRef(ref: string): CapabilityDefinition;
}

export interface WorkflowDefinitionSource {
  list(): WorkflowDefinition[];
}

export interface BuildWorkflowManagementOptions {
  db: DatabaseConnection;
  registry: WorkflowDefinitionSource;
  capabilities: CapabilityLookup;
  serviceNodes: ServiceNodeProjection;
  context: TenantContext;
}

const LEGACY_TASK_SERVICE: Record<string, string> = {
  scrape: 'crawler-service',
  analyze: 'agent-service',
  persist: 'business-service',
};

export function buildWorkflowManagement(
  options: BuildWorkflowManagementOptions,
): WorkflowManagementResponseV1 {
  const { db, registry, capabilities, serviceNodes, context } = options;
  const statusById = new Map(serviceNodes.items.map((node) => [node.serviceId, node.status]));
  const titleById = new Map(serviceNodes.items.map((node) => [node.serviceId, node.title]));
  const capabilityOnline = new Map<string, boolean>();
  for (const node of serviceNodes.items) {
    for (const capability of node.capabilities ?? []) {
      capabilityOnline.set(capability.ref, capability.online);
    }
  }
  const serviceStatus = (serviceId: string): ServiceStatusV1 =>
    statusById.get(serviceId) ?? 'OFFLINE';
  const serviceTitle = (serviceId: string): string =>
    titleById.get(serviceId) ?? serviceId;
  const stepStatus = (ref: string, serviceId: string): ServiceStatusV1 => {
    const online = capabilityOnline.get(ref);
    if (online === undefined) return serviceStatus(serviceId);
    return online ? 'ONLINE' : 'OFFLINE';
  };

  const definitions = registry.list();
  const latestById = new Map<string, number>();
  for (const definition of definitions) {
    latestById.set(
      definition.id,
      Math.max(latestById.get(definition.id) ?? 0, definition.version),
    );
  }

  const instanceRows = db
    .prepare(
      `SELECT workflow_id, workflow_version, state, COUNT(*) AS count FROM processes
       WHERE tenant_id = ? AND app_id = ?
       GROUP BY workflow_id, workflow_version, state`,
    )
    .all(context.tenantId, context.appId) as Array<{
    workflow_id: string;
    workflow_version: number;
    state: string;
    count: number;
  }>;
  const countsByRef = new Map<string, WorkflowInstanceSummaryV1>();
  for (const row of instanceRows) {
    const ref = `${row.workflow_id}@${row.workflow_version}`;
    const counts = countsByRef.get(ref) ?? {
      total: 0,
      running: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    };
    const count = Number(row.count);
    counts.total += count;
    if (row.state === 'RUNNING' || row.state === 'PENDING_RECONCILIATION') counts.running += count;
    if (row.state === 'COMPLETED') counts.completed += count;
    if (row.state === 'FAILED') counts.failed += count;
    if (row.state === 'CANCELLED') counts.cancelled += count;
    countsByRef.set(ref, counts);
  }

  const items: WorkflowManagementItemV1[] = definitions.map((definition) => {
    const ref = `${definition.id}@${definition.version}`;
    const steps: WorkflowManagementStepViewV1[] = definition.steps.map((step) => {
      if (isCapabilityStep(step)) {
        const contract = capabilities.getByRef(step.use);
        const owner = contract.owner;
        return {
          id: step.id,
          title: contract.title,
          serviceId: owner,
          serviceTitle: serviceTitle(owner),
          serviceStatus: stepStatus(`${contract.key}@${contract.version}`, owner),
          capabilityRef: `${contract.key}@${contract.version}`,
          capabilityTitle: contract.title,
          taskType: contract.key,
          timeoutMs: step.timeoutMs,
          retry: step.retry,
          next: step.next,
        };
      }
      const serviceId = LEGACY_TASK_SERVICE[step.task] ?? 'unknown-service';
      return {
        id: step.id,
        title: step.title ?? step.id,
        serviceId,
        serviceTitle: serviceTitle(serviceId),
        serviceStatus: serviceStatus(serviceId),
        capabilityRef: null,
        capabilityTitle: null,
        taskType: step.task,
        timeoutMs: step.timeoutMs,
        retry: step.retry,
        next: step.next,
      };
    });

    const services: WorkflowServiceViewV1[] = [];
    const seen = new Set<string>();
    for (const step of steps) {
      if (seen.has(step.serviceId)) continue;
      seen.add(step.serviceId);
      services.push({
        serviceId: step.serviceId,
        serviceTitle: step.serviceTitle,
        status: step.serviceStatus,
      });
    }

    const latest = latestById.get(definition.id) ?? definition.version;
    return {
      ref,
      id: definition.id,
      version: definition.version,
      title: definition.title ?? definition.id,
      lifecycle: definition.version === latest ? 'CURRENT' : 'HISTORY',
      inputSchema: definition.inputSchema,
      services,
      steps,
      instances: countsByRef.get(ref) ?? {
        total: 0,
        running: 0,
        completed: 0,
        failed: 0,
        cancelled: 0,
      },
    };
  });

  return {
    items: items.sort((left, right) =>
      left.id === right.id ? right.version - left.version : left.id.localeCompare(right.id),
    ),
    summary: {
      workflowCount: items.length,
      currentVersions: items.filter((item) => item.lifecycle === 'CURRENT').length,
      historyVersions: items.filter((item) => item.lifecycle === 'HISTORY').length,
      instances: items.reduce((total, item) => total + item.instances.total, 0),
      running: items.reduce((total, item) => total + item.instances.running, 0),
      completed: items.reduce((total, item) => total + item.instances.completed, 0),
      failed: items.reduce((total, item) => total + item.instances.failed, 0),
    },
  };
}

export type ChangeAction =
  | 'pause'
  | 'resume'
  | 'drain'
  | 'undrain'
  | 'deprecate'
  | 'retire';

export interface CapabilityCatalogLookup extends CapabilityLookup {
  list(): CapabilityDefinition[];
  has(ref: string): boolean;
}

export interface PolicyManagementOptions {
  db: DatabaseConnection;
  environment?: string;
  now?: () => Date;
  policies: RuntimePolicies;
  capabilities: CapabilityCatalogLookup;
  registry: WorkflowDefinitionSource;
  sessions?: WorkerSessionService;
}

interface FutureStep {
  processId: string;
  businessKey: string;
  workflowId: string;
  workflowVersion: number;
  stepId: string;
  capabilityRef: string;
  currentStep: string | null;
  processState: string;
}

interface RetireBlocker {
  code: string;
  message: string;
  details?: unknown;
}

interface PolicyImpact {
  action: ChangeAction;
  targetType: 'service' | 'capability' | 'instance';
  targetId: string;
  observedAt: string;
  current: {
    lifecycle: LifecycleState | null;
    paused: boolean;
    draining: boolean;
    pauseLayers: Array<{
      targetType: string;
      targetId: string;
      code: string;
      reason: string | null;
      actor: string;
      updatedAt: string;
    }>;
  };
  after: {
    lifecycle: LifecycleState | null;
    paused: boolean;
    draining: boolean;
  };
  affected: {
    services: string[];
    capabilities: string[];
    workflows: Array<{
      workflowId: string;
      version: number;
      title: string;
      stepId: string;
      runningInstances: number;
    }>;
    instances: Array<{
      instanceId: string;
      state: string;
      services: string[];
      activeLeases: number;
    }>;
    activeLeases: number;
    queuedTasks: number;
    activeTasks: { queued: number; leased: number };
  };
  futureSteps: FutureStep[];
  blockers: RetireBlocker[];
  pendingConfirmation: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseJsonValue(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function asLifecycle(value: string): LifecycleState {
  return value === 'RETIRED' ? 'RETIRED' : value === 'DEPRECATED' ? 'DEPRECATED' : 'ACTIVE';
}

export class PolicyManagementService {
  private readonly db: DatabaseConnection;
  private readonly environment: string;
  private readonly now: () => Date;
  private readonly policies: RuntimePolicies;
  private readonly capabilities: CapabilityCatalogLookup;
  private readonly registry: WorkflowDefinitionSource;
  private readonly sessions: WorkerSessionService | undefined;
  private readonly previewTtlMs: number;

  constructor(options: PolicyManagementOptions) {
    this.db = options.db;
    this.environment = normalizeEnvironmentName(options.environment ?? 'local');
    this.now = options.now ?? (() => new Date());
    this.policies = options.policies;
    this.capabilities = options.capabilities;
    this.registry = options.registry;
    this.sessions = options.sessions;
    this.previewTtlMs = 300_000;
  }

  private refOf(contract: CapabilityDefinition): string {
    return `${contract.key}@${contract.version}`;
  }

  private ownedContracts(serviceId: string): CapabilityDefinition[] {
    return this.capabilities.list().filter((contract) => contract.owner === serviceId);
  }

  private runningProcesses(context: TenantContext): Array<{
    id: string;
    businessKey: string;
    workflowId: string;
    workflowVersion: number;
    currentStep: string | null;
    state: string;
    definitionJson: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, business_key, workflow_id, workflow_version, current_step, state, definition_json
         FROM processes WHERE tenant_id = ? AND app_id = ?
           AND state IN ('RUNNING', 'PENDING_RECONCILIATION')`,
      )
      .all(context.tenantId, context.appId) as Array<{
      id: string;
      business_key: string;
      workflow_id: string;
      workflow_version: number;
      current_step: string | null;
      state: string;
      definition_json: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      businessKey: row.business_key,
      workflowId: row.workflow_id,
      workflowVersion: Number(row.workflow_version),
      currentStep: row.current_step,
      state: row.state,
      definitionJson: row.definition_json,
    }));
  }

  private succeededSteps(context: TenantContext): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT process_id, step_id FROM tasks
         WHERE tenant_id = ? AND app_id = ? AND state = 'SUCCEEDED'`,
      )
      .all(context.tenantId, context.appId) as Array<{ process_id: string; step_id: string }>;
    return new Set(rows.map((row) => `${row.process_id}:${row.step_id}`));
  }

  private futureStepsFor(
    refs: Set<string>,
    context: TenantContext,
    running: ReturnType<PolicyManagementService['runningProcesses']>,
    succeeded: Set<string>,
  ): FutureStep[] {
    const result: FutureStep[] = [];
    for (const process of running) {
      const definition = parseJsonValue(process.definitionJson) as WorkflowDefinition | null;
      if (!definition || !Array.isArray(definition.steps)) continue;
      for (const step of definition.steps) {
        if (!isCapabilityStep(step) || !refs.has(step.use)) continue;
        if (succeeded.has(`${process.id}:${step.id}`)) continue;
        result.push({
          processId: process.id,
          businessKey: process.businessKey,
          workflowId: process.workflowId,
          workflowVersion: process.workflowVersion,
          stepId: step.id,
          capabilityRef: step.use,
          currentStep: process.currentStep,
          processState: process.state,
        });
      }
    }
    return result;
  }

  private taskRows(
    context: TenantContext,
    refs: Set<string>,
    instanceId: string | null,
  ): Array<{
    id: string;
    processId: string;
    capabilityKey: string | null;
    capabilityVersion: number | null;
    state: string;
    attempt: number;
    workerId: string | null;
    deadlineAt: string | null;
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, process_id, capability_key, capability_version, state, attempt,
                worker_id, deadline_at
         FROM tasks WHERE tenant_id = ? AND app_id = ?
           AND state IN ('QUEUED', 'LEASED')`,
      )
      .all(context.tenantId, context.appId) as Array<{
      id: string;
      process_id: string;
      capability_key: string | null;
      capability_version: number | null;
      state: string;
      attempt: number;
      worker_id: string | null;
      deadline_at: string | null;
    }>;
    return rows
      .filter((row) => {
        const ref =
          row.capability_key && row.capability_version !== null
            ? `${row.capability_key}@${row.capability_version}`
            : null;
        if (ref && refs.has(ref)) return true;
        return instanceId !== null && row.worker_id === instanceId;
      })
      .map((row) => ({
        id: row.id,
        processId: row.process_id,
        capabilityKey: row.capability_key,
        capabilityVersion: row.capability_version,
        state: row.state,
        attempt: Number(row.attempt),
        workerId: row.worker_id,
        deadlineAt: row.deadline_at,
      }));
  }

  buildImpact(
    action: ChangeAction,
    targetType: 'service' | 'capability' | 'instance',
    targetId: string,
    context: TenantContext,
  ): PolicyImpact {
    const allowedTargets: Record<ChangeAction, string[]> = {
      pause: ['service', 'capability', 'instance'],
      resume: ['service', 'capability', 'instance'],
      drain: ['instance'],
      undrain: ['instance'],
      deprecate: ['capability'],
      retire: ['capability'],
    };
    if (!allowedTargets[action]?.includes(targetType)) {
      throw badRequest(
        'INVALID_CHANGE',
        `Action ${action} is not supported for target type ${targetType}`,
      );
    }
    const now = this.now();
    const nowIso = now.toISOString();
    let refs: string[] = [];
    let services: string[] = [];
    let ownerByRef = new Map<string, string>();
    let instance: {
      instanceId: string;
      state: string;
      serviceIds: string[];
      activeLeases: number;
      bindings: Array<{ ref: string; serviceId: string | null }>;
    } | null = null;
    let contract: CapabilityDefinition | null = null;

    if (targetType === 'capability') {
      if (!this.capabilities.has(targetId)) throw notFound('capability');
      contract = this.capabilities.getByRef(targetId);
      refs = [targetId];
      services = [contract.owner];
      ownerByRef.set(targetId, contract.owner);
    } else if (targetType === 'service') {
      const owned = this.ownedContracts(targetId);
      if (owned.length === 0) throw notFound('service');
      services = [targetId];
      refs = owned.map((item) => this.refOf(item));
      ownerByRef = new Map(owned.map((item) => [this.refOf(item), item.owner]));
    } else {
      if (!this.sessions) {
        throw badRequest('INVALID_CHANGE', 'Instance targets require worker sessions support');
      }
      const listed = this.sessions.listInstances(context);
      const found = listed.items.find((item) => item.instanceId === targetId);
      if (!found) throw notFound('instance');
      const bindings = found.bindings.map((binding) => {
        const item = this.capabilities.has(binding.ref)
          ? this.capabilities.getByRef(binding.ref)
          : null;
        return { ref: binding.ref, serviceId: item?.owner ?? null };
      });
      instance = {
        instanceId: found.instanceId,
        state: found.state,
        serviceIds: found.serviceIds,
        activeLeases: found.activeLeases,
        bindings,
      };
      refs = Array.from(new Set(bindings.map((binding) => binding.ref))).sort();
      services = Array.from(
        new Set(bindings.map((binding) => binding.serviceId).filter((id): id is string => Boolean(id))),
      ).sort();
      ownerByRef = new Map(
        bindings
          .filter((binding) => binding.serviceId !== null)
          .map((binding) => [binding.ref, binding.serviceId as string]),
      );
    }
    const refSet = new Set(refs);

    const allPolicyRows = this.policies.listPolicies(context);
    const activeRows = allPolicyRows.filter((row) => row.paused || row.draining);
    const keyOf = (type: string, id: string) => `${type}:${id}`;
    const currentMap = new Map(activeRows.map((row) => [keyOf(row.targetType, row.targetId), row]));
    const simulatedMap = new Map(currentMap);
    if (action === 'pause' || action === 'resume') {
      const key = keyOf(targetType, targetId);
      if (action === 'pause') {
        const existing = simulatedMap.get(key);
        simulatedMap.set(key, {
          targetType,
          targetId,
          paused: true,
          draining: existing?.draining ?? false,
          updatedRevision: existing?.updatedRevision ?? 0,
          actor: existing?.actor ?? '',
          reason: existing?.reason ?? null,
          updatedAt: existing?.updatedAt ?? nowIso,
        });
      } else {
        simulatedMap.delete(key);
      }
    } else if (action === 'drain') {
      const key = keyOf('drain', targetId);
      simulatedMap.set(key, {
        targetType: 'drain',
        targetId,
        paused: false,
        draining: true,
        updatedRevision: 0,
        actor: '',
        reason: null,
        updatedAt: nowIso,
      });
    } else if (action === 'undrain') {
      simulatedMap.delete(keyOf('drain', targetId));
    }

    const pauseLayersFor = (
      rows: Map<string, { targetType: string; targetId: string; paused: boolean; draining: boolean; reason: string | null; actor: string; updatedAt: string; updatedRevision: number }>,
      ref: string,
      owner: string,
      instanceId: string | null,
    ) => {
      const layers: Array<{
        targetType: PauseLayer['targetType'];
        targetId: string;
        code: PauseLayer['code'];
        reason: string | null;
        actor: string;
        updatedAt: string;
        updatedRevision: number;
      }> = [];
      for (const row of rows.values()) {
        if (!row.paused) continue;
        if (
          (row.targetType === 'capability' && row.targetId === ref) ||
          (row.targetType === 'service' && row.targetId === owner) ||
          (row.targetType === 'instance' &&
            instanceId !== null &&
            row.targetId === instanceId)
        ) {
          layers.push({
            targetType: row.targetType as PauseLayer['targetType'],
            targetId: row.targetId,
            code: (row.targetType === 'capability'
              ? 'CAPABILITY_PAUSED'
              : row.targetType === 'service'
                ? 'SERVICE_PAUSED'
                : 'INSTANCE_PAUSED') as PauseLayer['code'],
            reason: row.reason,
            actor: row.actor,
            updatedAt: row.updatedAt,
            updatedRevision: row.updatedRevision,
          });
        }
      }
      return layers;
    };
    const dedupeLayers = (layers: PauseLayer[]) => {
      const seen = new Set<string>();
      return layers
        .filter((layer) => {
          const key = `${layer.targetType}:${layer.targetId}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .map((layer) => ({
          targetType: layer.targetType,
          targetId: layer.targetId,
          code: layer.code,
          reason: layer.reason,
          actor: layer.actor,
          updatedAt: layer.updatedAt,
          updatedRevision: layer.updatedRevision,
        }));
    };
    const layersForTarget = (
      rows: Map<string, { targetType: string; targetId: string; paused: boolean; draining: boolean; reason: string | null; actor: string; updatedAt: string; updatedRevision: number }>,
    ) => {
      const combined: PauseLayer[] = [];
      for (const ref of refs) {
        combined.push(
          ...pauseLayersFor(
            rows,
            ref,
            ownerByRef.get(ref) ?? '',
            targetType === 'instance' ? targetId : null,
          ),
        );
      }
      return dedupeLayers(combined);
    };

    const currentLayers = layersForTarget(currentMap);
    const afterMap = action === 'deprecate' || action === 'retire' ? currentMap : simulatedMap;
    const afterLayers = layersForTarget(afterMap);
    const drainingFor = (rows: Map<string, { targetType: string; targetId: string; draining: boolean }>) =>
      targetType === 'instance' && rows.has(keyOf('drain', targetId))
        ? Boolean(rows.get(keyOf('drain', targetId))?.draining)
        : false;

    const currentLifecycle: LifecycleState | null =
      targetType === 'capability' && contract
        ? this.policies.lifecycleOf(context, targetId, contract.status)
        : null;
    const afterLifecycle: LifecycleState | null =
      action === 'deprecate'
        ? 'DEPRECATED'
        : action === 'retire'
          ? 'RETIRED'
          : currentLifecycle;

    const running = this.runningProcesses(context);
    const succeeded = this.succeededSteps(context);
    const futureSteps = this.futureStepsFor(refSet, context, running, succeeded);

    const runningByWorkflow = new Map<string, number>();
    for (const process of running) {
      const key = `${process.workflowId}@${process.workflowVersion}`;
      runningByWorkflow.set(key, (runningByWorkflow.get(key) ?? 0) + 1);
    }
    const workflows: PolicyImpact['affected']['workflows'] = [];
    for (const definition of this.registry.list()) {
      for (const step of definition.steps) {
        if (!isCapabilityStep(step) || !refSet.has(step.use)) continue;
        workflows.push({
          workflowId: definition.id,
          version: definition.version,
          title: definition.title ?? definition.id,
          stepId: step.id,
          runningInstances:
            runningByWorkflow.get(`${definition.id}@${definition.version}`) ?? 0,
        });
      }
    }

    const tasks = this.taskRows(context, refSet, instance?.instanceId ?? null);
    const activeTasks = {
      queued: tasks.filter((task) => task.state === 'QUEUED').length,
      leased: tasks.filter(
        (task) =>
          task.state === 'LEASED' &&
          (task.deadlineAt === null || task.deadlineAt > nowIso),
      ).length,
    };
    const activeLeases =
      targetType === 'instance' && instance
        ? instance.activeLeases
        : activeTasks.leased;
    const queuedTasks = activeTasks.queued;

    const listedInstances = this.sessions?.listInstances(context).items ?? [];
    const instances = listedInstances
      .filter((item) => {
        if (targetType === 'instance') return item.instanceId === targetId;
        return item.bindings.some((binding) => refSet.has(binding.ref));
      })
      .map((item) => ({
        instanceId: item.instanceId,
        state: item.state,
        services: item.serviceIds,
        activeLeases: item.activeLeases,
      }));

    const blockers: RetireBlocker[] = [];
    if (action === 'retire' && targetType === 'capability') {
      for (const step of futureSteps) {
        blockers.push({
          code: 'FUTURE_STEP',
          message: `Running process ${step.processId} still has future step ${step.stepId} using ${step.capabilityRef}`,
          details: step,
        });
      }
      for (const task of tasks) {
        blockers.push({
          code: 'ACTIVE_TASKS',
          message: `Task ${task.id} is ${task.state} and still references ${targetId}`,
          details: {
            taskId: task.id,
            processId: task.processId,
            state: task.state,
            attempt: task.attempt,
            capabilityRef: `${targetId}`,
          },
        });
      }
      for (const workflow of workflows) {
        blockers.push({
          code: 'WORKFLOW_REFERENCE',
          message: `Workflow ${workflow.workflowId}@${workflow.version} step ${workflow.stepId} still binds ${targetId}`,
          details: {
            workflowId: workflow.workflowId,
            version: workflow.version,
            stepId: workflow.stepId,
          },
        });
      }
    }
    return {
      action,
      targetType,
      targetId,
      observedAt: nowIso,
      current: {
        lifecycle: currentLifecycle,
        paused: currentLayers.length > 0,
        draining: drainingFor(currentMap),
        pauseLayers: currentLayers,
      },
      after: {
        lifecycle: afterLifecycle,
        paused: afterLayers.length > 0,
        draining:
          action === 'drain'
            ? true
            : action === 'undrain'
              ? false
              : drainingFor(simulatedMap),
      },
      affected: {
        services,
        capabilities: refs,
        workflows,
        instances,
        activeLeases,
        queuedTasks,
        activeTasks,
      },
      futureSteps,
      blockers,
      pendingConfirmation: ['EXTERNAL_CONSUMERS'],
    };
  }

  previewChange(
    actor: string,
    context: TenantContext,
    input: unknown,
  ): Record<string, unknown> {
    if (!isRecord(input)) throw badRequest('INVALID_CHANGE', 'Change request is required');
    const action = input.action;
    const targetType = input.targetType;
    const targetId = input.targetId;
    if (
      typeof action !== 'string' ||
      typeof targetType !== 'string' ||
      typeof targetId !== 'string' ||
      targetId.length === 0 ||
      typeof input.reason !== 'string' && input.reason !== undefined
    ) {
      throw badRequest('INVALID_CHANGE', 'action, targetType and targetId are required');
    }
    const params = input.params === undefined ? {} : input.params;
    if (!isRecord(params)) throw badRequest('INVALID_CHANGE', 'params must be an object');
    const impact = this.buildImpact(
      action as ChangeAction,
      targetType as 'service' | 'capability' | 'instance',
      targetId,
      context,
    );
    const createdAt = this.now().toISOString();
    const expiresAt = new Date(this.now().getTime() + this.previewTtlMs).toISOString();
    const revision = this.policies.getRevision(context);
    const previewId = randomUUID();
    this.db
      .prepare(
        `INSERT INTO change_previews
          (preview_id, environment, tenant_id, app_id, actor, action, target_type,
           target_id, params_json, base_revision, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        previewId,
        this.environment,
        context.tenantId,
        context.appId,
        actor,
        action,
        targetType,
        targetId,
        stableJson({ params, reason: typeof input.reason === 'string' ? input.reason : null }),
        revision,
        expiresAt,
        createdAt,
      );
    return {
      previewId,
      action,
      targetType,
      targetId,
      reason: typeof input.reason === 'string' ? input.reason : null,
      params,
      revision,
      expiresAt,
      allowed: impact.blockers.length === 0,
      impact,
    };
  }

  applyChange(
    actor: string,
    context: TenantContext,
    input: unknown,
  ): Record<string, unknown> {
    if (!isRecord(input)) throw badRequest('INVALID_CHANGE', 'Change confirmation is required');
    const previewId = input.previewId;
    const requestId = input.requestId;
    const reason = input.reason;
    if (
      typeof previewId !== 'string' ||
      previewId.length === 0 ||
      typeof requestId !== 'string' ||
      requestId.length === 0 ||
      (reason !== undefined && typeof reason !== 'string')
    ) {
      throw badRequest(
        'INVALID_CHANGE',
        'previewId and requestId are required; reason must be a string',
      );
    }
    const outcome = runInTransaction<
      { value: Record<string, unknown> } | { error: HttpError }
    >(this.db, () => {
      const preview = this.db
        .prepare('SELECT * FROM change_previews WHERE preview_id = ?')
        .get(previewId) as
        | {
            preview_id: string;
            environment: string;
            tenant_id: string;
            app_id: string;
            actor: string;
            action: ChangeAction;
            target_type: 'service' | 'capability' | 'instance';
            target_id: string;
            params_json: string;
            base_revision: number;
            expires_at: string;
            created_at: string;
          }
        | undefined;
      if (
        !preview ||
        preview.environment !== this.environment ||
        preview.tenant_id !== context.tenantId ||
        preview.app_id !== context.appId
      ) {
        return { error: notFound('change preview') };
      }
      if (preview.actor !== actor) {
        return {
          error: new HttpError(
            403,
            'PREVIEW_FORBIDDEN',
            'Change preview belongs to another operator',
          ),
        };
      }
      const requestDigest = sha256Hex(stableJson({ previewId, reason: reason ?? null }));
      const receipt = this.db
        .prepare(
          `SELECT request_digest, response_json FROM request_receipts
           WHERE environment = ? AND tenant_id = ? AND app_id = ? AND principal_id = ?
             AND action = 'change.apply' AND request_id = ?`,
        )
        .get(
          this.environment,
          context.tenantId,
          context.appId,
          actor,
          requestId,
        ) as { request_digest: string; response_json: string } | undefined;
      if (receipt) {
        if (receipt.request_digest !== requestDigest) {
          return {
            error: conflict(
              'REQUEST_CONFLICT',
              'Change request id was already used with different parameters',
            ),
          };
        }
        return { value: JSON.parse(receipt.response_json) as Record<string, unknown> };
      }
      const now = this.now();
      const nowIso = now.toISOString();
      const reject = (error: HttpError, detail?: unknown) => {
        this.policies.audit(context, {
          actor,
          type: 'change.rejected',
          targetType: preview.target_type,
          targetId: preview.target_id,
          reason: error.code,
          after: detail === undefined ? { previewId, requestId } : { previewId, requestId, detail },
          at: nowIso,
        });
        return { error };
      };
      if (preview.expires_at <= nowIso) {
        return reject(conflict('PREVIEW_STALE', 'Change preview has expired'));
      }
      const currentRevision = this.policies.getRevision(context);
      if (currentRevision !== Number(preview.base_revision)) {
        return reject(
          conflict(
            'PREVIEW_STALE',
            'Policy revision changed after this preview; preview again before applying',
            { previewRevision: Number(preview.base_revision), currentRevision },
          ),
          { previewRevision: Number(preview.base_revision), currentRevision },
        );
      }
      let impact: PolicyImpact;
      try {
        impact = this.buildImpact(
          preview.action,
          preview.target_type,
          preview.target_id,
          context,
        );
      } catch (error) {
        if (error instanceof HttpError) {
          return { error };
        }
        throw error;
      }
      if (preview.action === 'retire' && impact.blockers.length > 0) {
        return reject(
          conflict('POLICY_BLOCKED', 'Capability retirement is blocked', {
            blockers: impact.blockers,
          }),
          { blockers: impact.blockers },
        );
      }
      const params = parseJsonValue(preview.params_json) as {
        params?: Record<string, unknown>;
        reason?: string | null;
      } | null;
      const storedReason =
        reason ?? (params && typeof params.reason === 'string' ? params.reason : null);
      const newRevision = this.policies.nextRevision(context);
      const meta = {
        actor,
        reason: storedReason,
        revision: newRevision,
        at: nowIso,
      };
      let before: unknown = null;
      let after: unknown = null;
      if (preview.action === 'pause' || preview.action === 'resume') {
        const written = this.policies.writePolicy(
          context,
          preview.target_type,
          preview.target_id,
          { paused: preview.action === 'pause' },
          meta,
        );
        before =
          written.before ?? {
            targetType: preview.target_type,
            targetId: preview.target_id,
            paused: false,
            draining: false,
            updatedRevision: currentRevision,
            actor: null,
            reason: null,
            updatedAt: null,
          };
        after = written.after;
      } else if (preview.action === 'drain' || preview.action === 'undrain') {
        const written = this.policies.writePolicy(
          context,
          'drain',
          preview.target_id,
          { draining: preview.action === 'drain' },
          meta,
        );
        before =
          written.before ?? {
            targetType: 'drain',
            targetId: preview.target_id,
            paused: false,
            draining: false,
            updatedRevision: currentRevision,
            actor: null,
            reason: null,
            updatedAt: null,
          };
        after = written.after;
      } else {
        const written = this.policies.writeLifecycle(
          context,
          preview.target_id,
          preview.action === 'deprecate' ? 'DEPRECATED' : 'RETIRED',
          meta,
        );
        before =
          written.before ?? {
            ref: preview.target_id,
            lifecycle: impact.current.lifecycle ?? 'ACTIVE',
            updatedRevision: currentRevision,
            actor: null,
            reason: null,
            updatedAt: null,
          };
        after = written.after;
      }
      const auditEventId = this.policies.audit(context, {
        actor,
        type:
          preview.action === 'deprecate' || preview.action === 'retire'
            ? 'capability.lifecycle_changed'
            : 'policy.changed',
        targetType: preview.target_type,
        targetId: preview.target_id,
        reason: storedReason,
        before,
        after,
        at: nowIso,
      });
      const response: Record<string, unknown> = {
        applied: true,
        previewId,
        requestId,
        action: preview.action,
        targetType: preview.target_type,
        targetId: preview.target_id,
        reason: storedReason,
        revision: newRevision,
        auditEventId,
        before,
        after,
        effective: {
          paused: impact.after.paused,
          draining: impact.after.draining,
          lifecycle: impact.after.lifecycle,
        },
        impactAfter: impact.after,
      };
      this.db
        .prepare(
          `INSERT INTO request_receipts
            (environment, tenant_id, app_id, principal_id, action, request_id,
             request_digest, response_json, expires_at, created_at)
           VALUES (?, ?, ?, ?, 'change.apply', ?, ?, ?, ?, ?)`,
        )
        .run(
          this.environment,
          context.tenantId,
          context.appId,
          actor,
          requestId,
          requestDigest,
          stableJson(response),
          new Date(now.getTime() + 3_600_000).toISOString(),
          nowIso,
        );
      return { value: response };
    });
    if ('error' in outcome) throw outcome.error;
    return outcome.value;
  }

  listCapabilities(
    context: TenantContext,
    query?: string,
  ): Array<Record<string, unknown>> {
    const workflows = this.registry.list();
    const lifecycleMap = this.policies.listLifecycles(context);
    const items = this.capabilities.list().map((contract) => {
      const ref = this.refOf(contract);
      const lifecycleRecord = lifecycleMap.get(ref);
      const lifecycle =
        lifecycleRecord?.lifecycle ??
        (contract.status === 'DEPRECATED' ? 'DEPRECATED' : 'ACTIVE');
      const paused = this.policies.isPaused(context, ref, contract.owner, null);
      const consumers = workflows.flatMap((definition) =>
        definition.steps
          .filter((step) => isCapabilityStep(step) && step.use === ref)
          .map((step) => ({
            workflowId: definition.id,
            version: definition.version,
            stepId: step.id,
            title: definition.title ?? definition.id,
          })),
      );
      const eligibility = this.sessions?.diagnoseCapability(ref, context) ?? null;
      const bindable = lifecycle === 'ACTIVE';
      return {
        ref,
        key: contract.key,
        version: contract.version,
        title: contract.title,
        description: contract.description,
        serviceId: contract.owner,
        owner: contract.owner,
        status: contract.status,
        runtime: contract.runtime,
        lifecycle,
        lifecycleRecord: lifecycleRecord ?? null,
        bindable,
        bindableReason: bindable ? null : `LIFECYCLE_${lifecycle}`,
        paused: paused.paused,
        pauseReasons: paused.reasons.map((layer) => ({
          code: layer.code,
          targetType: layer.targetType,
          targetId: layer.targetId,
          reason: layer.reason,
          actor: layer.actor,
          updatedAt: layer.updatedAt,
        })),
        consumers,
        eligibility,
      };
    });
    const needle = query?.trim().toLowerCase();
    if (!needle) return items;
    return items.filter((item) =>
      [item.ref, item.key, item.title, item.description, item.serviceId]
        .map((value) => String(value).toLowerCase())
        .some((value) => value.includes(needle)),
    );
  }

  getCapability(ref: string, context: TenantContext): Record<string, unknown> {
    const item = this.listCapabilities(context).find(
      (candidate) => candidate.ref === ref,
    );
    if (!item) throw notFound('capability');
    const impact = this.buildImpact('retire', 'capability', ref, context);
    return {
      ...item,
      impact: {
        workflowConsumers: impact.affected.workflows,
        futureSteps: impact.futureSteps,
        activeTasks: impact.affected.activeTasks,
        activeLeases: impact.affected.activeLeases,
        instances: impact.affected.instances,
        retireBlockers: impact.blockers,
        pendingConfirmation: impact.pendingConfirmation,
      },
    };
  }

  capabilityImpact(ref: string, context: TenantContext): Record<string, unknown> {
    if (!this.capabilities.has(ref)) throw notFound('capability');
    const impact = this.buildImpact('retire', 'capability', ref, context);
    const item = this.listCapabilities(context).find(
      (candidate) => candidate.ref === ref,
    );
    return {
      ref,
      observedAt: impact.observedAt,
      lifecycle: item?.lifecycle ?? impact.current.lifecycle,
      bindable: item?.bindable ?? false,
      paused: impact.current.paused,
      pauseLayers: impact.current.pauseLayers,
      eligibility: item?.eligibility ?? null,
      consumers: impact.affected.workflows,
      futureSteps: impact.futureSteps,
      activeTasks: impact.affected.activeTasks,
      activeLeases: impact.affected.activeLeases,
      instances: impact.affected.instances,
      retireBlockers: impact.blockers,
      pendingConfirmation: impact.pendingConfirmation,
    };
  }

  describeTarget(
    targetType: string | null | undefined,
    targetId: string | null | undefined,
    scope: { tenantId: string; appId: string },
  ): string | undefined {
    if (!targetType || !targetId) return undefined;
    if (targetType === 'process') {
      const row = this.db
        .prepare(
          `SELECT workflow_id, workflow_version, business_key
           FROM processes WHERE id = ? AND tenant_id = ? AND app_id = ?`,
        )
        .get(targetId, scope.tenantId, scope.appId) as
        | { workflow_id: string; workflow_version: number; business_key: string }
        | undefined;
      if (!row) return '流程实例';
      const definition = this.registry.list().find(
        (item) => item.id === row.workflow_id && item.version === Number(row.workflow_version),
      );
      const title = definition?.title || '流程实例';
      const key = row.business_key?.trim();
      return key ? `${title} · ${key}` : title;
    }
    if (
      targetType === 'capability' ||
      targetType === 'deployment' ||
      targetType === 'instance' ||
      targetType === 'service' ||
      targetType === 'workflow'
    ) {
      return targetId;
    }
    return undefined;
  }

  listAuditEvents(
    context: TenantContext,
    filters: {
      targetType?: string;
      targetId?: string;
      type?: string;
      actor?: string;
      limit?: number;
    } = {},
  ): Array<Record<string, unknown>> {
    const clauses = ['environment = ?', 'tenant_id = ?', 'app_id = ?'];
    const values: Array<string | number> = [this.environment, context.tenantId, context.appId];
    if (filters.targetType) {
      clauses.push('target_type = ?');
      values.push(filters.targetType);
    }
    if (filters.targetId) {
      clauses.push('target_id = ?');
      values.push(filters.targetId);
    }
    if (filters.type) {
      clauses.push('type = ?');
      values.push(filters.type);
    }
    if (filters.actor) {
      clauses.push('actor = ?');
      values.push(filters.actor);
    }
    const limit =
      Number.isInteger(filters.limit) && (filters.limit as number) > 0
        ? Math.min(200, filters.limit as number)
        : 100;
    const rows = this.db
      .prepare(
        `SELECT event_id, type, actor, target_type, target_id, reason,
                before_json, after_json, trace_id, occurred_at
         FROM management_events
         WHERE ${clauses.join(' AND ')}
         ORDER BY id DESC LIMIT ?`,
      )
      .all(...values, limit) as Array<{
      event_id: string;
      type: string;
      actor: string;
      target_type: string | null;
      target_id: string | null;
      reason: string | null;
      before_json: string | null;
      after_json: string | null;
      trace_id: string;
      occurred_at: string;
    }>;
    return rows.map((row) => ({
      eventId: row.event_id,
      type: row.type,
      actor: row.actor,
      targetType: row.target_type,
      targetId: row.target_id,
      reason: row.reason,
      before: parseJsonValue(row.before_json),
      after: parseJsonValue(row.after_json),
      traceId: row.trace_id,
      occurredAt: row.occurred_at,
    }));
  }
}
