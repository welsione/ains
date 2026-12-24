import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv, { type ErrorObject } from 'ajv';
import addFormats from 'ajv-formats';
import { contractError } from '../core/errors.js';

export interface ValidationFailure {
  instancePath: string;
  message: string;
  keyword: string;
}

export interface ContractRegistryOptions {
  schemasDirs?: string[];
  ajvOptions?: ConstructorParameters<typeof Ajv>[0];
}

const builtinSchemasDir = fileURLToPath(new URL('./schemas', import.meta.url));

function formatErrors(errors: ErrorObject[] | null | undefined): ValidationFailure[] {
  return (errors ?? []).map((error) => ({
    instancePath: error.instancePath || '/',
    message: error.message ?? 'validation failed',
    keyword: error.keyword,
  }));
}

function normalizeDirs(input?: string | string[] | ContractRegistryOptions): string[] {
  if (input === undefined) return [builtinSchemasDir];
  if (typeof input === 'string') return [input];
  if (Array.isArray(input)) return input;
  if (input.schemasDirs && input.schemasDirs.length > 0) return input.schemasDirs;
  return [builtinSchemasDir];
}

export class ContractRegistry {
  private readonly ajv: Ajv;
  private readonly ids = new Map<string, string>();
  private readonly rawSchemas = new Map<string, Record<string, unknown>>();
  private readonly schemaIds = new Map<string, string>();

  constructor(input?: string | string[] | ContractRegistryOptions) {
    const options: ContractRegistryOptions =
      input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    this.ajv = new Ajv({ allErrors: true, strict: false, ...(options.ajvOptions ?? {}) });
    addFormats(this.ajv);

    const seenNames = new Map<string, string>();
    for (const dir of normalizeDirs(input)) {
      if (!fs.existsSync(dir)) {
        throw contractError('SCHEMA_DIRECTORY_NOT_FOUND', `Schema directory not found: ${dir}`);
      }
      const files = fs
        .readdirSync(dir)
        .filter((file) => file.endsWith('.schema.json'))
        .sort();
      for (const file of files) {
        const name = file.replace(/\.schema\.json$/, '');
        const filePath = path.join(dir, file);
        const prior = seenNames.get(name);
        if (prior) {
          throw contractError(
            'SCHEMA_DUPLICATE',
            `Duplicate contract schema ${name}: ${prior} and ${filePath}`,
          );
        }
        seenNames.set(name, filePath);
        const schema = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
          $id?: string;
          'x-contract-id'?: string;
          title?: string;
        };
        const id = schema.$id ?? `https://demo.local/schemas/${name}.json`;
        const existing = this.schemaIds.get(id);
        if (existing) {
          throw contractError(
            'SCHEMA_DUPLICATE_ID',
            `Duplicate schema $id ${id}: ${existing} and ${filePath}`,
          );
        }
        this.schemaIds.set(id, filePath);
        if (!this.ajv.getSchema(id)) {
          this.ajv.addSchema({ ...schema, $id: id });
        }
        this.ids.set(name, id);
        this.ids.set(schema.title ?? name, id);
        if (schema['x-contract-id']) this.ids.set(schema['x-contract-id'], id);
        const versioned = name.match(/^(.+)\.v(\d+)$/);
        if (versioned) this.ids.set(`${versioned[1]}@${versioned[2]}`, id);
        this.rawSchemas.set(name, schema as unknown as Record<string, unknown>);
        if (schema.title) {
          this.rawSchemas.set(schema.title, schema as unknown as Record<string, unknown>);
        }
        if (schema['x-contract-id']) {
          this.rawSchemas.set(
            schema['x-contract-id'],
            schema as unknown as Record<string, unknown>,
          );
        }
        if (versioned) {
          this.rawSchemas.set(
            `${versioned[1]}@${versioned[2]}`,
            schema as unknown as Record<string, unknown>,
          );
        }
      }
    }
  }

  has(name: string): boolean {
    return this.ids.has(name);
  }

  getSchema(name: string): Record<string, unknown> | undefined {
    return this.rawSchemas.get(name);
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
