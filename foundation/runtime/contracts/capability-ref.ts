import { contractError } from '../core/errors.js';

export interface CapabilityRefParts {
  key: string;
  version: number;
  ref: string;
}

export function parseCapabilityRef(ref: string): CapabilityRefParts {
  const match = ref.match(/^([a-z][a-z0-9-]*\.[a-z][a-z0-9-]*)@([1-9][0-9]*)$/);
  if (!match) {
    throw contractError('CAPABILITY_REF_INVALID', `Invalid capability reference: ${ref}`);
  }
  return { key: match[1], version: Number(match[2]), ref };
}
