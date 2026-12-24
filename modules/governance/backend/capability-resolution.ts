import { parseCapabilityRef } from '../../../foundation/runtime/contracts/capability-ref.js';

export interface CapabilityRefParts {
  key: string;
  version: number;
  ref: string;
}

export type TaskSelector =
  | (CapabilityRefParts & { kind: 'capability'; bare: boolean })
  | { kind: 'legacy'; taskType: string };

export const LEGACY_TASK_TYPES = ['scrape', 'analyze', 'persist'] as const;

// Transitional compatibility for the original demo worker protocol. Bare keys
// only ever resolve to the original @1 contract; they must never follow the
// highest published version.
export const LEGACY_CAPABILITY_ALIASES: Readonly<Record<string, string>> = {
  'crawler.fetch': 'crawler.fetch@1',
  'agent.analyze': 'agent.analyze@1',
  'business.persist': 'business.persist@1',
};

const FULL_REF_PATTERN = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*@[1-9][0-9]*$/;

function parseFullRef(value: string): CapabilityRefParts | null {
  if (!FULL_REF_PATTERN.test(value)) return null;
  try {
    const parsed = parseCapabilityRef(value);
    return { key: parsed.key, version: parsed.version, ref: parsed.ref };
  } catch {
    return null;
  }
}

export function resolveFullCapabilityRef(
  value: string,
  has: (ref: string) => boolean,
): CapabilityRefParts | null {
  const parsed = parseFullRef(value);
  if (!parsed || !has(parsed.ref)) return null;
  return parsed;
}

export function resolveTaskSelector(
  value: string,
  has: (ref: string) => boolean,
): TaskSelector | null {
  if ((LEGACY_TASK_TYPES as readonly string[]).includes(value)) {
    return { kind: 'legacy', taskType: value };
  }
  if (value.includes('@')) {
    const parsed = resolveFullCapabilityRef(value, has);
    return parsed ? { kind: 'capability', ...parsed, bare: false } : null;
  }
  const alias = LEGACY_CAPABILITY_ALIASES[value];
  if (!alias) return null;
  const parsed = resolveFullCapabilityRef(alias, has);
  return parsed ? { kind: 'capability', ...parsed, bare: true } : null;
}

export function selectorCanonicalName(selector: TaskSelector): string {
  return selector.kind === 'legacy'
    ? `legacy:${selector.taskType}`
    : `capability:${selector.ref}`;
}

export function resolveDeclaredCapabilityRef(
  value: string,
  has: (ref: string) => boolean,
): CapabilityRefParts | null {
  const selector = resolveTaskSelector(value, has);
  return selector?.kind === 'capability'
    ? { key: selector.key, version: selector.version, ref: selector.ref }
    : null;
}
