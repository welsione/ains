export const GENERATOR_VERSION: string;
export const DEFAULT_OUT_DIR: string;
export const DEFAULT_MANIFEST_FILE: string;

export class ContractGenerationError extends Error {
  code: string;
  details: Record<string, unknown>;
  constructor(code: string, message: string, details?: Record<string, unknown>);
}

export interface ContractManifest {
  format: number;
  generator: string;
  inputs: Array<{ file: string; sha256: string }>;
  capabilities: Array<{
    module: string;
    ref: string;
    source: string;
    file: string;
    inputType: string;
    outputType: string;
  }>;
  schemas: Array<{
    module: string;
    source: string;
    file: string;
    typeName: string;
    id: string | null;
  }>;
  outputs: Record<string, string>;
}

export interface ContractsOptions {
  rootDir?: string;
  moduleRoots?: string[];
  enabled?: string[] | null;
  outDir?: string;
  manifestFile?: string;
  baseSchemaDirs?: string[];
}

export function renderContracts(options: ContractsOptions): {
  root: string;
  modules: string[];
  outputs: Record<string, string>;
  manifest: ContractManifest;
  manifestContent: string;
};

export function generateContracts(options: ContractsOptions): {
  changed: boolean;
  files: string[];
  manifest: ContractManifest;
  manifestFile: string;
};

export interface ContractCheckIssue {
  code: string;
  file: string;
  message: string;
}

export function checkContracts(options: ContractsOptions): {
  ok: boolean;
  issues: ContractCheckIssue[];
  expectedFiles: string[];
};
