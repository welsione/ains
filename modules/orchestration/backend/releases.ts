import { contractDigestFor } from '../../../foundation/runtime/contracts/digest.js';
import { resolveFullCapabilityRef } from '../../governance/backend/public.js';
import type { CapabilityDefinition } from './types.js';

export type ReleaseDigestFormat = 'full-v1' | 'execution-v2';

export interface ReleaseBinding {
  ref: string;
  digestFormat: ReleaseDigestFormat;
  contractDigest: string;
}

export interface ReleaseManifest {
  releaseId: string;
  build: string;
  bindings: ReleaseBinding[];
}

export interface ReleaseCapabilityLookup {
  has(ref: string): boolean;
  getByRef(ref: string): CapabilityDefinition;
  list(): CapabilityDefinition[];
}

export interface RequestedReleaseBinding {
  ref: string;
  digestFormat: string;
  contractDigest: string;
  localConcurrency?: number;
}

export type ReleaseBindingResolution =
  | {
      ok: true;
      ref: string;
      key: string;
      version: number;
      digestFormat: ReleaseDigestFormat;
      contractDigest: string;
      localConcurrency: number | null;
    }
  | { ok: false; status: number; code: string; message: string };

export function buildLocalReleaseManifest(
  capabilities: CapabilityDefinition[],
  options: { releaseId?: string; build?: string; digestFormat?: ReleaseDigestFormat } = {},
): ReleaseManifest {
  const digestFormat = options.digestFormat ?? 'execution-v2';
  return {
    releaseId: options.releaseId ?? 'local-build',
    build: options.build ?? 'local',
    bindings: capabilities
      .map((contract) => ({
        ref: `${contract.key}@${contract.version}`,
        digestFormat,
        contractDigest: contractDigestFor(contract, digestFormat) as string,
      }))
      .sort((left, right) => left.ref.localeCompare(right.ref)),
  };
}

export function resolveReleaseBinding(
  release: ReleaseManifest,
  requested: RequestedReleaseBinding,
  capabilities: ReleaseCapabilityLookup,
): ReleaseBindingResolution {
  const parsed = resolveFullCapabilityRef(requested.ref, (ref) => capabilities.has(ref));
  if (!parsed) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_BINDINGS',
      message: `Unknown or malformed capability reference: ${requested.ref}`,
    };
  }
  const declared = release.bindings.find((binding) => binding.ref === parsed.ref);
  if (!declared) {
    return {
      ok: false,
      status: 403,
      code: 'CAPABILITY_NOT_AUTHORIZED',
      message: `Release ${release.releaseId} does not authorize ${parsed.ref}`,
    };
  }
  if (declared.digestFormat !== requested.digestFormat) {
    return {
      ok: false,
      status: 422,
      code: 'CONTRACT_MISMATCH',
      message: `Digest format for ${parsed.ref} must be ${declared.digestFormat}`,
    };
  }
  const contract = capabilities.getByRef(parsed.ref);
  const computed = contractDigestFor(contract, declared.digestFormat);
  if (!computed) {
    return {
      ok: false,
      status: 422,
      code: 'CONTRACT_MISMATCH',
      message: `Unsupported digest format: ${declared.digestFormat}`,
    };
  }
  if (
    computed !== declared.contractDigest ||
    computed !== requested.contractDigest
  ) {
    return {
      ok: false,
      status: 422,
      code: 'CONTRACT_MISMATCH',
      message: `Contract digest mismatch for ${parsed.ref}`,
    };
  }
  return {
    ok: true,
    ref: parsed.ref,
    key: parsed.key,
    version: parsed.version,
    digestFormat: declared.digestFormat,
    contractDigest: computed,
    localConcurrency: requested.localConcurrency ?? null,
  };
}
