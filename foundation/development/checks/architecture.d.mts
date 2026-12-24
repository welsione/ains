export interface ArchitectureIssue {
  code: string;
  message: string;
  file?: string;
  target?: string;
  specifier?: string;
  kind?: string;
  chain?: string[];
  files?: string[];
}

export interface ArchitectureResult {
  ok: boolean;
  issues: ArchitectureIssue[];
  filesChecked: number;
  rootDir: string;
}

export function checkArchitecture(options?: {
  rootDir?: string;
  sourceRoots?: string[];
  tsconfig?: string;
}): ArchitectureResult;

export function formatArchitectureIssues(result: ArchitectureResult): string;

export function assertArchitecture(options?: {
  rootDir?: string;
  sourceRoots?: string[];
  tsconfig?: string;
}): ArchitectureResult;
