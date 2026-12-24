import type { CapabilityContract } from './capabilities.js';
import type { CapabilityCatalogV1 } from '../../../.ains/generated/modules/governance/contracts/capability-catalog/v1.js';
import type { CatalogCapabilityV1 } from '../../../.ains/generated/modules/governance/contracts/catalog-capability/v1.js';
import type { CatalogWorkflowV1 } from '../../../.ains/generated/modules/governance/contracts/catalog-workflow/v1.js';
import type { CatalogFieldUsageV1 } from '../../../.ains/generated/modules/governance/contracts/catalog-field-usage/v1.js';

export type CatalogCapability = CatalogCapabilityV1;
export type CatalogWorkflow = CatalogWorkflowV1;
export type CatalogFieldUsage = CatalogFieldUsageV1;
export type CapabilityCatalog = CapabilityCatalogV1;
type CatalogWorkflowStep = CatalogWorkflowV1['steps'][number];

export interface CatalogWorkflowStepLike {
  id: string;
  title?: string;
  use?: string;
  task?: string;
  input?: Record<string, string>;
  timeoutMs?: number;
  retry?: { maxAttempts: number; backoffMs: number };
  next: string | null;
}

export interface CatalogWorkflowDefinitionLike {
  id: string;
  version: number;
  title?: string;
  inputSchema: string;
  steps: CatalogWorkflowStepLike[];
}

export interface CatalogWorkflowSource {
  list(): CatalogWorkflowDefinitionLike[];
}

function isCapabilityStep(step: CatalogWorkflowStepLike): step is CatalogWorkflowStepLike & {
  use: string;
  input: Record<string, string>;
} {
  return typeof step.use === 'string' && Boolean(step.input);
}

function capRef(contract: CapabilityContract): string {
  return `${contract.key}@${contract.version}`;
}

function sourceLabel(
  definition: CatalogWorkflowDefinitionLike,
  chain: Array<CatalogWorkflowStepLike & { use: string; input: Record<string, string> }>,
  sourceName: string,
  sourcePath: string,
  capabilities: { getByRef(ref: string): CapabilityContract },
): string {
  if (sourceName === 'input') return `${definition.inputSchema}.input.${sourcePath}`;
  const sourceStep = chain.find((candidate) => candidate.id === sourceName);
  if (!sourceStep) return `unresolved.${sourceName}.output.${sourcePath}`;
  return `${capRef(capabilities.getByRef(sourceStep.use))}.output.${sourcePath}`;
}

export function buildCatalog(
  capabilities: { list(): CapabilityContract[]; getByRef(ref: string): CapabilityContract },
  workflows: CatalogWorkflowSource,
): CapabilityCatalogV1 {
  const capabilityItems = new Map<string, CatalogCapabilityV1>();
  for (const contract of capabilities.list()) {
    const ref = capRef(contract);
    capabilityItems.set(ref, {
      ref,
      key: contract.key,
      version: contract.version,
      title: contract.title,
      description: contract.description,
      owner: contract.owner,
      status: contract.status,
      permissions: contract.permissions,
      effects: contract.effects,
      resources: contract.resources,
      inputSchema: contract.inputSchema,
      outputSchema: contract.outputSchema,
      errors: contract.errors,
      examples: contract.examples,
      runtime: contract.runtime,
      consumers: [],
    });
  }

  const catalogWorkflows: CatalogWorkflowV1[] = [];
  const fieldUsages: CatalogFieldUsageV1[] = [];

  for (const definition of workflows.list()) {
    const workflowRef = `${definition.id}@${definition.version}`;
    if (!definition.steps.some((step) => isCapabilityStep(step))) {
      catalogWorkflows.push({
        ref: workflowRef,
        id: definition.id,
        version: definition.version,
        title: definition.title,
        mode: 'legacy',
        inputSchema: definition.inputSchema,
        steps: definition.steps.map((step) => ({
          id: step.id,
          title: step.title,
          taskType: step.task,
          timeoutMs: step.timeoutMs,
          retry: step.retry,
          next: step.next,
        })),
      });
      continue;
    }

    const chain = definition.steps.filter(
      (step): step is CatalogWorkflowStepLike & { use: string; input: Record<string, string> } =>
        isCapabilityStep(step),
    );
    const steps: CatalogWorkflowStep[] = [];
    for (const step of chain) {
      const contract = capabilities.getByRef(step.use);
      const ref = capRef(contract);
      const consumer = capabilityItems.get(ref)?.consumers;
      if (consumer) consumer.push({ workflowRef, stepId: step.id });
      steps.push({
        id: step.id,
        title: step.title,
        capabilityRef: ref,
        taskType: contract.key,
        input: step.input,
        timeoutMs: step.timeoutMs,
        retry: step.retry,
        next: step.next,
      });
      for (const [field, expression] of Object.entries(step.input)) {
        const match = expression.match(/^\$(input|[a-z][a-z0-9-]*)\.([A-Za-z_][A-Za-z0-9_.-]*)$/);
        if (!match) continue;
        const [, sourceName, sourcePath] = match;
        fieldUsages.push({
          workflowRef,
          stepId: step.id,
          source: sourceLabel(definition, chain, sourceName, sourcePath, capabilities),
          target: `${ref}.input.${field}`,
          expression,
        });
      }
    }
    catalogWorkflows.push({
      ref: workflowRef,
      id: definition.id,
      version: definition.version,
      title: definition.title,
      mode: 'capabilities',
      inputSchema: definition.inputSchema,
      steps,
    });
  }

  return {
    capabilities: Array.from(capabilityItems.values()),
    workflows: catalogWorkflows,
    fieldUsages,
    summary: {
      capabilityCount: capabilityItems.size,
      workflowCount: catalogWorkflows.length,
      fieldUsageCount: fieldUsages.length,
    },
  };
}

export function searchCatalog(catalog: CapabilityCatalogV1, query: string): CapabilityCatalogV1 {
  const needle = query.trim().toLowerCase();
  if (!needle) return catalog;
  return {
    capabilities: catalog.capabilities.filter((capability) =>
      JSON.stringify(capability).toLowerCase().includes(needle),
    ),
    workflows: catalog.workflows.filter((workflow) =>
      JSON.stringify(workflow).toLowerCase().includes(needle),
    ),
    fieldUsages: catalog.fieldUsages.filter((usage) =>
      `${usage.source} ${usage.target} ${usage.expression} ${usage.workflowRef} ${usage.stepId}`
        .toLowerCase()
        .includes(needle),
    ),
    summary: catalog.summary,
  };
}
