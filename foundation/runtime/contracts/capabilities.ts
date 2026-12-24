import fs from 'node:fs';
import path from 'node:path';
import Ajv, { type ErrorObject, type ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';
import { contractError } from '../core/errors.js';
import { parseCapabilityRef } from './capability-ref.js';
import type { CapabilityDefinition, JsonSchema } from './protocol.js';
import type { ContractRegistry, ValidationFailure } from './schema-registry.js';

export type CapabilityContract = CapabilityDefinition;

function failures(errors: ErrorObject[] | null | undefined): ValidationFailure[] {
  return (errors ?? []).map((error) => ({
    instancePath: error.instancePath || '/',
    message: error.message || 'validation failed',
    keyword: error.keyword,
  }));
}

export class CapabilityRegistry {
  private readonly contracts: ContractRegistry;
  private readonly ajv: Ajv;
  private readonly definitions = new Map<string, CapabilityContract>();
  private readonly compiled = new WeakMap<object, ValidateFunction>();

  constructor(
    contracts: ContractRegistry,
    capabilitiesDirs: string | string[] = [],
  ) {
    this.contracts = contracts;
    this.ajv = new Ajv({ allErrors: true, strict: false });
    addFormats(this.ajv);
    const dirs = typeof capabilitiesDirs === 'string' ? [capabilitiesDirs] : capabilitiesDirs;
    const seenFiles = new Map<string, string>();

    for (const dir of dirs) {
      if (!fs.existsSync(dir)) {
        throw contractError(
          'CAPABILITY_DIRECTORY_NOT_FOUND',
          `Capability directory not found: ${dir}`,
        );
      }
      const files = fs
        .readdirSync(dir)
        .filter((name) => name.endsWith('.json'))
        .sort();
      for (const file of files) {
        const filePath = path.join(dir, file);
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as CapabilityDefinition;
        this.contracts.assertValid('capability-definition', raw, `capability ${file}`);
        const contract: CapabilityContract = {
          ...raw,
          inputSchema: raw.inputSchema as JsonSchema,
          outputSchema: raw.outputSchema as JsonSchema,
        };
        const ref = `${contract.key}@${contract.version}`;
        const prior = seenFiles.get(ref);
        if (prior) {
          throw contractError(
            'CAPABILITY_DUPLICATE',
            `Duplicate capability contract: ${ref} (${prior} and ${filePath})`,
          );
        }
        seenFiles.set(ref, filePath);
        const inputFailures = this.validateSchema(contract.inputSchema, contract.examples.input);
        if (inputFailures.length > 0) {
          throw contractError(
            'CAPABILITY_EXAMPLE_INVALID',
            `${ref} input example does not match its inputSchema`,
            inputFailures,
          );
        }
        const outputFailures = this.validateSchema(contract.outputSchema, contract.examples.output);
        if (outputFailures.length > 0) {
          throw contractError(
            'CAPABILITY_EXAMPLE_INVALID',
            `${ref} output example does not match its outputSchema`,
            outputFailures,
          );
        }
        this.definitions.set(ref, contract);
      }
    }
  }

  list(): CapabilityContract[] {
    return Array.from(this.definitions.values()).sort((a, b) =>
      a.key === b.key ? a.version - b.version : a.key.localeCompare(b.key),
    );
  }

  getByRef(ref: string): CapabilityContract {
    const { key, version } = parseCapabilityRef(ref);
    const contract = this.definitions.get(`${key}@${version}`);
    if (!contract) {
      throw contractError('CAPABILITY_NOT_FOUND', `Capability ${ref} is not registered`);
    }
    return contract;
  }

  resolve(key: string, version?: number): CapabilityContract {
    const matches = Array.from(this.definitions.values()).filter(
      (contract) => contract.key === key,
    );
    if (matches.length === 0) {
      throw contractError('CAPABILITY_NOT_FOUND', `Capability ${key} is not registered`);
    }
    const resolvedVersion = version ?? Math.max(...matches.map((contract) => contract.version));
    return this.getByRef(`${key}@${resolvedVersion}`);
  }

  has(ref: string): boolean {
    try {
      this.getByRef(ref);
      return true;
    } catch {
      return false;
    }
  }

  validateSchema(schema: JsonSchema, data: unknown): ValidationFailure[] {
    let validate = this.compiled.get(schema);
    if (!validate) {
      validate = this.ajv.compile(schema);
      this.compiled.set(schema, validate);
    }
    const ok = validate(data);
    return ok ? [] : failures(validate.errors);
  }

  validateInput(contract: CapabilityContract, data: unknown): ValidationFailure[] {
    return this.validateSchema(contract.inputSchema, data);
  }

  validateOutput(contract: CapabilityContract, data: unknown): ValidationFailure[] {
    return this.validateSchema(contract.outputSchema, data);
  }

  assertInput(contract: CapabilityContract, data: unknown, label = 'capability input'): void {
    const issues = this.validateInput(contract, data);
    if (issues.length > 0) {
      throw contractError(
        'CONTRACT_VIOLATION',
        `${label} violates ${contract.key}@${contract.version} inputSchema`,
        issues,
      );
    }
  }

  assertOutput(contract: CapabilityContract, data: unknown, label = 'capability output'): void {
    const issues = this.validateOutput(contract, data);
    if (issues.length > 0) {
      throw contractError(
        'CONTRACT_VIOLATION',
        `${label} violates ${contract.key}@${contract.version} outputSchema`,
        issues,
      );
    }
  }

  declaredError(ref: string, code: string): CapabilityContract['errors'][number] | undefined {
    return this.getByRef(ref).errors.find((error) => error.code === code);
  }
}
