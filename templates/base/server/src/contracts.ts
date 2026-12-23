import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv, { type ErrorObject } from 'ajv';
import addFormats from 'ajv-formats';
import { contractError } from './errors.js';
import type { WorkflowDefinition } from './types.js';

const contractsRoot = fileURLToPath(new URL('../../contracts', import.meta.url));

export interface ValidationFailure {
  instancePath: string;
  message: string;
  keyword: string;
}

function formatErrors(errors: ErrorObject[] | null | undefined): ValidationFailure[] {
  return (errors ?? []).map((e) => ({
    instancePath: e.instancePath || '/',
    message: e.message ?? 'validation failed',
    keyword: e.keyword,
  }));
}

export class ContractRegistry {
  private readonly ajv: Ajv;
  private readonly ids = new Map<string, string>();

  constructor(schemasDir = path.join(contractsRoot, 'schemas')) {
    this.ajv = new Ajv({ allErrors: true, strict: false });
    addFormats(this.ajv);

    const files = fs
      .readdirSync(schemasDir)
      .filter((f) => f.endsWith('.schema.json'))
      .sort();

    for (const file of files) {
      const schema = JSON.parse(fs.readFileSync(path.join(schemasDir, file), 'utf8')) as {
        $id?: string;
      };
      const name = file.replace(/\.schema\.json$/, '');
      const id = schema.$id ?? `https://demo.local/schemas/${name}.json`;
      if (this.ajv.getSchema(id)) continue;
      this.ajv.addSchema({ ...schema, $id: id });
      this.ids.set(name, id);
    }
  }

  has(name: string): boolean {
    return this.ids.has(name);
  }

  validate(name: string, data: unknown): ValidationFailure[] {
    const id = this.ids.get(name);
    if (!id) {
      throw contractError('SCHEMA_NOT_FOUND', `Unknown contract schema: ${name}`);
    }
    const validate = this.ajv.getSchema(id);
    if (!validate) {
      throw contractError('SCHEMA_NOT_COMPILED', `Schema not compiled: ${name}`);
    }
    const ok = validate(data);
    return ok ? [] : formatErrors(validate.errors);
  }

  assertValid(name: string, data: unknown, label = name): void {
    const failures = this.validate(name, data);
    if (failures.length > 0) {
      throw contractError('CONTRACT_VIOLATION', `${label} violates schema ${name}`, failures);
    }
  }
}

export function validateWorkflowDefinition(
  definition: WorkflowDefinition,
  contracts: ContractRegistry,
): void {
  contracts.assertValid('workflow-definition', definition, 'workflow definition');

  if (!contracts.has(definition.inputSchema)) {
    throw contractError(
      'CONTRACT_VIOLATION',
      `Unknown inputSchema: ${definition.inputSchema}`,
    );
  }

  const ids = new Set<string>();
  for (const step of definition.steps) {
    if (ids.has(step.id)) {
      throw contractError(
        'WORKFLOW_DEFINITION_INVALID',
        `Duplicate step id: ${step.id}`,
      );
    }
    ids.add(step.id);
    if (!contracts.has(step.outputSchema)) {
      throw contractError(
        'WORKFLOW_DEFINITION_INVALID',
        `Step ${step.id} references unknown outputSchema: ${step.outputSchema}`,
      );
    }
  }

  for (const step of definition.steps) {
    if (step.next !== null && !ids.has(step.next)) {
      throw contractError(
        'WORKFLOW_DEFINITION_INVALID',
        `Step ${step.id} points to unknown next step: ${step.next}`,
      );
    }
  }

  const terminals = definition.steps.filter((s) => s.next === null);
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

  constructor(contracts: ContractRegistry, definitions: WorkflowDefinition[] = []) {
    this.contracts = contracts;
    for (const definition of definitions) {
      this.register(definition);
    }
  }

  register(definition: WorkflowDefinition): void {
    validateWorkflowDefinition(definition, this.contracts);
    this.definitions.set(`${definition.id}@${definition.version}`, definition);
  }

  get(id: string, version?: number): WorkflowDefinition {
    const resolvedVersion =
      version ??
      Math.max(
        ...Array.from(this.definitions.values())
          .filter((d) => d.id === id)
          .map((d) => d.version),
      );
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
  workflowsDir = path.join(contractsRoot, 'workflows'),
): WorkflowDefinition[] {
  return fs
    .readdirSync(workflowsDir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((file) => {
      const definition = JSON.parse(
        fs.readFileSync(path.join(workflowsDir, file), 'utf8'),
      ) as WorkflowDefinition;
      validateWorkflowDefinition(definition, contracts);
      return definition;
    });
}

export function readPageSchema(pageId: string): { pageId: string; schemaVersion: number; schema: unknown } {
  const pagesDir = path.join(contractsRoot, 'pages');
  const file = path.join(pagesDir, `${pageId}.page.v1.json`);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    pageId: string;
    schemaVersion: number;
    schema: unknown;
  };
  return raw;
}
