import fs from 'node:fs';
import path from 'node:path';
import { contractError } from '../../../foundation/runtime/core/errors.js';
import type { ContractRegistry } from '../../../foundation/runtime/contracts/schema-registry.js';
import {
  isCapabilityStep,
  type WorkflowDefinition,
} from './types.js';
import {
  validateCapabilityWorkflow,
  type CapabilityContractResolver,
} from './workflow-binding.js';

export function isCapabilityWorkflow(definition: unknown): boolean {
  if (!definition || typeof definition !== 'object') return false;
  const steps = (definition as { steps?: unknown }).steps;
  return (
    Array.isArray(steps) &&
    steps.some((step) => step && typeof step === 'object' && 'use' in step)
  );
}

export function validateWorkflowDefinition(
  definition: WorkflowDefinition,
  contracts: ContractRegistry,
  capabilities?: CapabilityContractResolver,
): void {
  if (isCapabilityWorkflow(definition)) {
    contracts.assertValid('workflow-definition-v2', definition, 'workflow definition');
    if (!capabilities) {
      throw contractError(
        'WORKFLOW_DEFINITION_INVALID',
        'Capability workflow requires a capability registry for validation',
      );
    }
    validateCapabilityWorkflow(definition, contracts, capabilities);
    return;
  }

  contracts.assertValid('workflow-definition', definition, 'workflow definition');

  if (!contracts.has(definition.inputSchema)) {
    throw contractError(
      'CONTRACT_VIOLATION',
      `Unknown inputSchema: ${definition.inputSchema}`,
    );
  }

  const ids = new Set<string>();
  for (const step of definition.steps) {
    if (isCapabilityStep(step)) {
      throw contractError(
        'WORKFLOW_DEFINITION_INVALID',
        'Capability steps cannot be mixed with legacy v1 steps',
      );
    }
    if (ids.has(step.id)) {
      throw contractError(
        'WORKFLOW_DEFINITION_INVALID',
        `Duplicate step id: ${step.id}`,
      );
    }
    ids.add(step.id);
    if (!step.outputSchema || !contracts.has(step.outputSchema)) {
      throw contractError(
        'WORKFLOW_DEFINITION_INVALID',
        `Step ${step.id} references unknown outputSchema: ${step.outputSchema ?? ''}`,
      );
    }
  }

  for (const step of definition.steps) {
    if (isCapabilityStep(step)) continue;
    if (step.next !== null && !ids.has(step.next)) {
      throw contractError(
        'WORKFLOW_DEFINITION_INVALID',
        `Step ${step.id} points to unknown next step: ${step.next}`,
      );
    }
  }

  const terminals = definition.steps.filter((step) => step.next === null);
  if (terminals.length !== 1) {
    throw contractError(
      'WORKFLOW_DEFINITION_INVALID',
      `Workflow must have exactly one terminal step, got ${terminals.length}`,
    );
  }
}

export class WorkflowRegistry {
  private readonly definitions = new Map<string, WorkflowDefinition>();
  private readonly contracts: ContractRegistry;
  private readonly capabilities: CapabilityContractResolver | undefined;

  constructor(
    contracts: ContractRegistry,
    definitions: WorkflowDefinition[] = [],
    capabilities?: CapabilityContractResolver,
  ) {
    this.contracts = contracts;
    this.capabilities = capabilities;
    for (const definition of definitions) {
      this.register(definition);
    }
  }

  register(definition: WorkflowDefinition): void {
    validateWorkflowDefinition(definition, this.contracts, this.capabilities);
    this.definitions.set(`${definition.id}@${definition.version}`, definition);
  }

  get(id: string, version?: number): WorkflowDefinition {
    const matching = Array.from(this.definitions.values()).filter(
      (definition) => definition.id === id,
    );
    if (matching.length === 0) {
      throw contractError('WORKFLOW_NOT_FOUND', `Workflow ${id} not found`);
    }
    const resolvedVersion =
      version ?? Math.max(...matching.map((definition) => definition.version));
    const match = this.definitions.get(`${id}@${resolvedVersion}`);
    if (!match) {
      throw contractError(
        'WORKFLOW_NOT_FOUND',
        `Workflow ${id}${version ? ` v${version}` : ''} not found`,
      );
    }
    return match;
  }

  list(): WorkflowDefinition[] {
    return Array.from(this.definitions.values()).sort((a, b) =>
      a.id === b.id ? a.version - b.version : a.id.localeCompare(b.id),
    );
  }
}

export function loadWorkflowDefinitions(
  contracts: ContractRegistry,
  capabilities?: CapabilityContractResolver,
  workflowsDirs: string | string[] = [],
): WorkflowDefinition[] {
  const dirs = typeof workflowsDirs === 'string' ? [workflowsDirs] : workflowsDirs;
  const definitions: WorkflowDefinition[] = [];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    const files = fs
      .readdirSync(dir)
      .filter((file) => file.endsWith('.json'))
      .sort();
    for (const file of files) {
      const definition = JSON.parse(
        fs.readFileSync(path.join(dir, file), 'utf8'),
      ) as WorkflowDefinition;
      validateWorkflowDefinition(definition, contracts, capabilities);
      definitions.push(definition);
    }
  }
  return definitions;
}
