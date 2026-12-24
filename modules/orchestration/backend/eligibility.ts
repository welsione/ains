export const HEARTBEAT_INTERVAL_MS = 5_000;
export const HEARTBEAT_ONLINE_TTL_MS = 15_000;
export const HEARTBEAT_EXPIRE_TTL_MS = 30_000;

export type SessionRuntimeState =
  | 'STARTING'
  | 'ONLINE'
  | 'STALE'
  | 'EXPIRED'
  | 'REPLACED'
  | 'CLOSED';

export interface SessionRuntime {
  state: SessionRuntimeState;
  online: boolean;
  ageMs: number;
  lastActivityAt: string;
}

export interface SessionLivenessRecord {
  status: string;
  registeredAt: string;
  lastSeenAt: string | null;
}

export function sessionRuntimeState(
  session: SessionLivenessRecord,
  nowMs: number,
  options: { onlineTtlMs?: number; expireTtlMs?: number } = {},
): SessionRuntime {
  const onlineTtlMs = options.onlineTtlMs ?? HEARTBEAT_ONLINE_TTL_MS;
  const expireTtlMs = options.expireTtlMs ?? HEARTBEAT_EXPIRE_TTL_MS;
  const lastActivityAt = session.lastSeenAt ?? session.registeredAt;
  const lastMs = Date.parse(lastActivityAt);
  const ageMs = Number.isFinite(lastMs) ? Math.max(0, nowMs - lastMs) : expireTtlMs;

  if (session.status === 'REPLACED') {
    return { state: 'REPLACED', online: false, ageMs, lastActivityAt };
  }
  if (session.status === 'CLOSED') {
    return { state: 'CLOSED', online: false, ageMs, lastActivityAt };
  }
  if (session.status === 'EXPIRED') {
    return { state: 'EXPIRED', online: false, ageMs, lastActivityAt };
  }
  if (session.lastSeenAt === null) {
    if (ageMs >= expireTtlMs) {
      return { state: 'EXPIRED', online: false, ageMs, lastActivityAt };
    }
    return { state: 'STARTING', online: false, ageMs, lastActivityAt };
  }
  if (ageMs >= expireTtlMs) {
    return { state: 'EXPIRED', online: false, ageMs, lastActivityAt };
  }
  if (ageMs >= onlineTtlMs) {
    return { state: 'STALE', online: false, ageMs, lastActivityAt };
  }
  return { state: 'ONLINE', online: true, ageMs, lastActivityAt };
}

export type EligibilityReadiness = 'UNKNOWN' | 'READY' | 'NOT_READY';

export interface EligibilityBinding {
  ref: string;
  key: string;
  version: number;
  digestFormat: string;
  contractDigest: string;
  readiness: EligibilityReadiness;
  reason: string | null;
  localConcurrency: number | null;
}

export interface EligibilitySession {
  sessionId: string;
  instanceId: string;
  generation: number;
  status: string;
  registeredAt: string;
  lastSeenAt: string | null;
  freeSlots: number;
  maxConcurrency: number;
  draining?: boolean;
  policy?: CapabilityPolicySnapshot;
  bindings: EligibilityBinding[];
}

export interface EligibilityLease {
  instanceId: string;
  ref: string;
}

export interface CapabilityPolicySnapshot {
  paused?: boolean;
  reason?: string | null;
}

export interface SessionEligibility {
  sessionId: string;
  instanceId: string;
  state: SessionRuntimeState;
  online: boolean;
  eligible: boolean;
  reasons: string[];
  remainingSlots: number;
}

export interface CapabilityEligibility {
  ref: string;
  dispatchable: boolean;
  reason: string | null;
  onlineInstances: number;
  readyInstances: number;
  availableSlots: number;
  excluded: Array<{ reason: string; count: number }>;
  sessions: SessionEligibility[];
}

export function evaluateCapabilityEligibility(input: {
  ref: string;
  expectedDigests?: Partial<Record<string, string>>;
  policy?: CapabilityPolicySnapshot;
  sessions: EligibilitySession[];
  leases: EligibilityLease[];
  nowMs: number;
  requestFreeSlots?: number;
}): CapabilityEligibility {
  const { ref, policy, sessions, leases, nowMs } = input;
  const evaluated: SessionEligibility[] = [];
  let onlineInstances = 0;
  let readyInstances = 0;
  let availableSlots = 0;

  for (const session of sessions) {
    const runtime = sessionRuntimeState(session, nowMs);
    const reasons: string[] = [];
    if (runtime.state === 'STARTING') reasons.push('SESSION_NOT_STARTED');
    else if (runtime.state === 'EXPIRED') reasons.push('HEARTBEAT_EXPIRED');
    else if (runtime.state === 'STALE') reasons.push('HEARTBEAT_STALE');
    else if (runtime.state === 'REPLACED') reasons.push('SESSION_REPLACED');
    else if (runtime.state === 'CLOSED') reasons.push('SESSION_CLOSED');

    if (runtime.state === 'ONLINE') {
      const binding = session.bindings.find((candidate) => candidate.ref === ref);
      if (!binding) {
        reasons.push('NO_SUPPORTED_BINDING');
      } else {
        const expected = input.expectedDigests?.[binding.digestFormat];
        if (expected !== undefined && binding.contractDigest !== expected) {
          reasons.push('CONTRACT_MISMATCH');
        }
        const effectivePolicy = session.policy ?? policy;
        if (effectivePolicy?.paused) {
          reasons.push(effectivePolicy.reason ?? 'CAPABILITY_PAUSED');
        }
        if (session.draining) reasons.push('DRAINING');
        if (binding.readiness === 'UNKNOWN') {
          reasons.push('READINESS_UNKNOWN');
        } else if (binding.readiness === 'NOT_READY') {
          reasons.push(binding.reason ?? 'NOT_READY');
        }

        const instanceLeases = leases.filter(
          (lease) => lease.instanceId === session.instanceId,
        );
        const refLeases = instanceLeases.filter((lease) => lease.ref === ref);
        const sharedRemaining = Math.max(0, session.maxConcurrency - instanceLeases.length);
        const bindingLimit = binding.localConcurrency ?? session.maxConcurrency;
        const versionRemaining = Math.max(0, bindingLimit - refLeases.length);
        const reportedRemaining = Math.max(
          0,
          Math.min(
            session.freeSlots,
            input.requestFreeSlots === undefined
              ? Number.MAX_SAFE_INTEGER
              : input.requestFreeSlots,
          ),
        );
        const remaining = Math.max(
          0,
          Math.min(sharedRemaining, versionRemaining, reportedRemaining),
        );
        if (remaining <= 0) reasons.push('NO_CAPACITY');

        onlineInstances += 1;
        if (reasons.every((reason) => reason === 'NO_CAPACITY')) {
          readyInstances += 1;
          availableSlots += remaining;
        }
        evaluated.push({
          sessionId: session.sessionId,
          instanceId: session.instanceId,
          state: runtime.state,
          online: runtime.online,
          eligible: reasons.length === 0,
          reasons,
          remainingSlots: remaining,
        });
        continue;
      }
    }

    evaluated.push({
      sessionId: session.sessionId,
      instanceId: session.instanceId,
      state: runtime.state,
      online: runtime.online,
      eligible: false,
      reasons,
      remainingSlots: 0,
    });
  }

  const excludedMap = new Map<string, number>();
  for (const session of evaluated) {
    if (session.eligible) continue;
    const primary = session.reasons[0];
    if (!primary) continue;
    excludedMap.set(primary, (excludedMap.get(primary) ?? 0) + 1);
  }
  const excluded = Array.from(excludedMap.entries()).map(([reason, count]) => ({
    reason,
    count,
  }));
  const dispatchable = evaluated.some((session) => session.eligible);
  let reason: string | null = null;
  if (!dispatchable) {
    const allPaused =
      evaluated.length > 0 &&
      evaluated.every((session) => {
        const first = session.reasons[0];
        return (
          first === 'CAPABILITY_PAUSED' ||
          first === 'SERVICE_PAUSED' ||
          first === 'INSTANCE_PAUSED'
        );
      });
    if (policy?.paused) reason = policy.reason ?? 'CAPABILITY_PAUSED';
    else if (allPaused) reason = evaluated[0].reasons[0];
    else if (readyInstances > 0) reason = 'NO_CAPACITY';
    else if (sessions.length === 0) reason = 'NO_PROVIDER';
    else reason = 'NO_READY_PROVIDER';
  }

  return {
    ref,
    dispatchable,
    reason,
    onlineInstances,
    readyInstances,
    availableSlots,
    excluded,
    sessions: evaluated,
  };
}
