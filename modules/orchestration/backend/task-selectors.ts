import { badRequest } from '../../../foundation/runtime/core/errors.js';
import {
  resolveFullCapabilityRef,
  resolveTaskSelector,
  selectorCanonicalName,
  type CapabilityRefParts,
  type TaskSelector,
} from '../../governance/backend/public.js';

export interface SelectorLookup {
  has(ref: string): boolean;
}

export function validateLegacyTaskTypes(
  value: unknown,
  lookup: SelectorLookup,
): TaskSelector[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw badRequest(
      'INVALID_TASK_TYPES',
      'taskTypes must be a non-empty array of capability references or legacy task types',
    );
  }
  const seenRaw = new Set<string>();
  const seenCanonical = new Set<string>();
  const selectors: TaskSelector[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.trim() !== entry) {
      throw badRequest(
        'INVALID_TASK_TYPES',
        'taskTypes entries must be non-empty strings without surrounding whitespace',
      );
    }
    if (seenRaw.has(entry)) {
      throw badRequest('DUPLICATE_TASK_TYPE', `Duplicate task type: ${entry}`);
    }
    seenRaw.add(entry);
    const selector = resolveTaskSelector(entry, (ref) => lookup.has(ref));
    if (!selector) {
      throw badRequest('UNKNOWN_TASK_TYPE', `Unknown task type: ${entry}`);
    }
    const canonical = selectorCanonicalName(selector);
    if (seenCanonical.has(canonical)) {
      throw badRequest(
        'DUPLICATE_TASK_TYPE',
        `Duplicate task type after version resolution: ${entry}`,
      );
    }
    seenCanonical.add(canonical);
    selectors.push(selector);
  }
  return selectors;
}

export function validateFullCapabilityRefs(
  value: unknown,
  lookup: SelectorLookup,
): CapabilityRefParts[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw badRequest(
      'INVALID_BINDINGS',
      'bindings must be a non-empty array of complete capability references',
    );
  }
  const seen = new Set<string>();
  const refs: CapabilityRefParts[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.trim() !== entry) {
      throw badRequest('INVALID_BINDINGS', 'Capability binding must be a non-empty reference string');
    }
    const parsed = resolveFullCapabilityRef(entry, (ref) => lookup.has(ref));
    if (!parsed) {
      throw badRequest('INVALID_BINDINGS', `Unknown or malformed capability reference: ${entry}`);
    }
    if (seen.has(parsed.ref)) {
      throw badRequest('INVALID_BINDINGS', `Duplicate capability binding: ${parsed.ref}`);
    }
    seen.add(parsed.ref);
    refs.push(parsed);
  }
  return refs;
}

export function legacyMatch(
  task: { capability_key: string | null; capability_version: number | null; task_type: string },
  selector: TaskSelector,
): boolean {
  if (selector.kind === 'legacy') {
    return (
      task.capability_key === null &&
      task.capability_version === null &&
      task.task_type === selector.taskType
    );
  }
  return (
    task.capability_key === selector.key &&
    Number(task.capability_version) === selector.version
  );
}
