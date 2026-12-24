import { contractError } from '../../../foundation/runtime/core/errors.js';
import type { ContractRegistry, ValidationFailure } from '../../../foundation/runtime/contracts/index.js';
import type { CapabilityDefinition, JsonSchema, WorkflowDefinition } from './types.js';

export interface CapabilityContractResolver {
  getByRef(ref: string): CapabilityDefinition;
}

function propertiesOf(schema: JsonSchema): Record<string, JsonSchema> {
  const properties = schema.properties;
  return properties && typeof properties === 'object'
    ? (properties as Record<string, JsonSchema>)
    : {};
}

function requiredOf(schema: JsonSchema): Set<string> {
  return new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
}
interface WorkflowIssue {
  path: string;
  code: string;
  message: string;
}

export interface CapabilityStep {
  id: string;
  use: string;
  input: Record<string, string>;
  next: string | null;
  timeoutMs?: number;
  retry?: { maxAttempts: number; backoffMs: number };
}

function asCapabilitySteps(definition: WorkflowDefinition): CapabilityStep[] {
  return definition.steps as unknown as CapabilityStep[];
}

interface ResolvedField {
  schema?: JsonSchema;
  exists: boolean;
  optional: boolean;
}

function resolveField(root: JsonSchema, fieldPath: string): ResolvedField {
  let current = root;
  let optional = false;
  for (const segment of fieldPath.split('.')) {
    const property = propertiesOf(current)[segment];
    if (!property) return { exists: false, optional };
    if (!requiredOf(current).has(segment)) optional = true;
    current = property;
  }
  return { exists: true, schema: current, optional };
}

function typesOf(schema: JsonSchema): string[] {
  if (typeof schema.type === 'string') return [schema.type];
  if (Array.isArray(schema.type)) return schema.type.filter((value): value is string => typeof value === 'string');
  return ['unknown'];
}

function typeAssignable(source: string, target: string): boolean {
  if (source === target || source === 'unknown' || target === 'unknown') return true;
  if (source === 'integer' && target === 'number') return true;
  return false;
}

function compareSchemas(source: JsonSchema, target: JsonSchema): string | null {
  const sourceTypes = typesOf(source);
  const targetTypes = typesOf(target);
  if (!targetTypes.includes('unknown')) {
    for (const sourceType of sourceTypes) {
      if (!targetTypes.some((targetType) => typeAssignable(sourceType, targetType))) {
        return `type ${sourceTypes.join('|')} is not assignable to ${targetTypes.join('|')}`;
      }
    }
  }

  if (Array.isArray(target.enum)) {
    const targetValues = new Set(target.enum as unknown[]);
    if (!Array.isArray(source.enum) || (source.enum as unknown[]).some((value) => !targetValues.has(value))) {
      return 'source enum is not a subset of target enum';
    }
  }

  const sourceNumeric = sourceTypes.some((type) => type === 'number' || type === 'integer');
  const targetNumeric = targetTypes.some((type) => type === 'number' || type === 'integer');
  if (sourceNumeric && targetNumeric) {
    for (const [keyword, direction] of [
      ['minimum', 'min'],
      ['maximum', 'max'],
      ['exclusiveMinimum', 'min'],
      ['exclusiveMaximum', 'max'],
    ] as const) {
      const targetBound = target[keyword];
      const sourceBound = source[keyword];
      if (typeof targetBound === 'number') {
        if (typeof sourceBound !== 'number') return `source has no ${keyword} bound`;
        if (direction === 'min' && sourceBound < targetBound) return `source ${keyword} is weaker than target`;
        if (direction === 'max' && sourceBound > targetBound) return `source ${keyword} is weaker than target`;
      }
    }
  }

  if (sourceTypes.includes('string') && targetTypes.includes('string')) {
    for (const keyword of ['minLength', 'maxLength'] as const) {
      const targetBound = target[keyword];
      const sourceBound = source[keyword];
      if (typeof targetBound === 'number') {
        if (typeof sourceBound !== 'number') return `source has no ${keyword} bound`;
        if (keyword === 'minLength' && sourceBound < targetBound) return `source ${keyword} is weaker than target`;
        if (keyword === 'maxLength' && sourceBound > targetBound) return `source ${keyword} is weaker than target`;
      }
    }
    if (typeof target.format === 'string' && source.format !== target.format) {
      return `source format does not satisfy ${target.format}`;
    }
    if (typeof target.pattern === 'string' && source.pattern !== target.pattern) {
      return 'source pattern is not proven compatible with target pattern';
    }
  }
  return null;
}

export function validateCapabilityWorkflow(
  definition: WorkflowDefinition,
  contracts: ContractRegistry,
  capabilities: CapabilityContractResolver,
): void {
  const issues: WorkflowIssue[] = [];
  const add = (path: string, code: string, message: string): void => {
    issues.push({ path, code, message });
  };
  const steps = asCapabilitySteps(definition);
  const inputSchema = contracts.getSchema(definition.inputSchema);
  if (!inputSchema) {
    add('inputSchema', 'SCHEMA_NOT_FOUND', `Unknown input schema: ${definition.inputSchema}`);
  }

  const byId = new Map<string, CapabilityStep>();
  for (const [index, step] of steps.entries()) {
    if (byId.has(step.id)) {
      add(`steps.${index}.id`, 'DUPLICATE_STEP_ID', `Duplicate step id: ${step.id}`);
    }
    byId.set(step.id, step);
  }

  // V2 contracts are intentionally linear: every declared step is reachable once
  // from the entry and there is exactly one terminal step.
  const chain: CapabilityStep[] = [];
  const visited = new Set<string>();
  let cursor: string | null = steps[0]?.id ?? null;
  while (cursor !== null) {
    if (visited.has(cursor)) {
      add(`steps.${chain.length}.next`, 'WORKFLOW_CYCLE', `Workflow cycle reaches step ${cursor}`);
      break;
    }
    const step = byId.get(cursor);
    if (!step) {
      add(`steps.${chain.length}.next`, 'UNKNOWN_NEXT', `Unknown next step: ${cursor}`);
      break;
    }
    chain.push(step);
    visited.add(cursor);
    cursor = step.next;
  }
  if (chain.length !== steps.length) {
    for (const step of steps) {
      if (!visited.has(step.id)) {
        add(`steps.${step.id}`, 'UNREACHABLE_STEP', `Step ${step.id} is not reachable from the entry`);
      }
    }
  }
  const terminals = steps.filter((step) => step.next === null);
  if (terminals.length !== 1) {
    add('steps', 'INVALID_TERMINAL', `Workflow must have exactly one terminal step, got ${terminals.length}`);
  }

  const stepOutputs = new Map<string, JsonSchema>();
  for (const [index, step] of chain.entries()) {
    let contract: CapabilityDefinition;
    try {
      contract = capabilities.getByRef(step.use);
    } catch (error) {
      add(
        `steps.${step.id}.use`,
        'CAPABILITY_NOT_FOUND',
        error instanceof Error ? error.message : String(error),
      );
      continue;
    }
    const targetProps = propertiesOf(contract.inputSchema);
    const targetRequired = requiredOf(contract.inputSchema);
    for (const target of requiredOf(contract.inputSchema)) {
      if (!Object.hasOwn(step.input, target)) {
        add(
          `${step.id}.input.${target}`,
          'MISSING_REQUIRED_INPUT',
          `Required input ${target} is not mapped for ${contract.key}@${contract.version}`,
        );
      }
    }
    for (const [target, sourceRef] of Object.entries(step.input)) {
      const targetSchema = targetProps[target];
      if (!targetSchema) {
        add(
          `${step.id}.input.${target}`,
          'UNKNOWN_INPUT_FIELD',
          `${contract.key}@${contract.version} does not declare input field ${target}`,
        );
        continue;
      }
      const match = sourceRef.match(/^\$(input|[a-z][a-z0-9-]*)\.([A-Za-z_][A-Za-z0-9_.-]*)$/);
      if (!match) {
        add(`${step.id}.input.${target}`, 'INVALID_BINDING', `Invalid binding expression: ${sourceRef}`);
        continue;
      }
      const [, sourceName, sourcePath] = match;
      let sourceSchema: JsonSchema | undefined;
      let sourceOptional = false;
      if (sourceName === 'input') {
        if (!inputSchema) continue;
        const field = resolveField(inputSchema, sourcePath);
        if (!field.exists) {
          add(
            `${step.id}.input.${target}`,
            'REFERENCE_NOT_FOUND',
            `$input.${sourcePath} is not declared by ${definition.inputSchema}`,
          );
          continue;
        }
        sourceSchema = field.schema;
        sourceOptional = field.optional;
      } else {
        const sourceStep = chain.slice(0, index).reverse().find((candidate) => candidate.id === sourceName);
        if (!sourceStep) {
          add(
            `${step.id}.input.${target}`,
            'SOURCE_STEP_NOT_AVAILABLE',
            `${sourceRef} must reference a step that completes before ${step.id}`,
          );
          continue;
        }
        const outputSchema = stepOutputs.get(sourceStep.id);
        if (!outputSchema) continue;
        const field = resolveField(outputSchema, sourcePath);
        if (!field.exists) {
          add(
            `${step.id}.input.${target}`,
            'REFERENCE_NOT_FOUND',
            `${sourceStep.id} does not output field ${sourcePath}`,
          );
          continue;
        }
        sourceSchema = field.schema;
        sourceOptional = field.optional;
      }
      if (!sourceSchema) continue;
      if (sourceOptional && targetRequired.has(target)) {
        add(
          `${step.id}.input.${target}`,
          'OPTIONAL_SOURCE_FOR_REQUIRED_INPUT',
          `Required input ${target} reads optional source ${sourceRef}`,
        );
      }
      const incompatibility = compareSchemas(sourceSchema, targetSchema);
      if (incompatibility) {
        add(`${step.id}.input.${target}`, 'INCOMPATIBLE_TYPES', incompatibility);
      }
    }
    stepOutputs.set(step.id, contract.outputSchema);
  }

  if (issues.length > 0) {
    throw contractError(
      'WORKFLOW_DEFINITION_INVALID',
      'Capability workflow binding check failed',
      { issues },
    );
  }
}
