import { createHash } from 'node:crypto';
import { stableJson } from '../core/stable-json.js';

export type DigestFormat = 'full-v1' | 'execution-v2';

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function stableDigest(value: unknown): string {
  return sha256Hex(stableJson(value));
}

/**
 * Execution digest covers business semantics and runtime constraints. Display
 * metadata (title/description/examples), publication status and concrete
 * implementation versions are intentionally excluded.
 */
export function executionContractDigest(contract: unknown): string {
  const c = contract as Record<string, unknown>;
  return stableDigest({
    key: c.key,
    version: c.version,
    permissions: c.permissions,
    effects: c.effects,
    resources: c.resources ?? null,
    inputSchema: c.inputSchema,
    outputSchema: c.outputSchema,
    errors: c.errors,
  });
}

export function fullContractDigest(contract: unknown): string {
  return stableDigest(contract);
}

export function contractDigestFor(
  contract: unknown,
  format: string,
): string | null {
  if (format === 'execution-v2') return executionContractDigest(contract);
  if (format === 'full-v1') return fullContractDigest(contract);
  return null;
}
