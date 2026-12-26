import { createHmac, timingSafeEqual } from 'node:crypto';
import type { TenantContext } from '../../../foundation/runtime/core/context.js';
import type { DatabaseConnection } from '../../../foundation/runtime/server/database.js';

// These projections intentionally bypass runtime accessors which may expire leases.
const processColumns = `id, workflow_id AS workflowId, workflow_version AS workflowVersion,
  state, current_step AS currentStep, updated_at AS updatedAt`;
const taskColumns = `id, process_id AS processId, step_id AS stepId, task_type AS taskType,
  capability_key AS capabilityKey, capability_version AS capabilityVersion,
  CASE WHEN capability_key IS NOT NULL AND capability_version IS NOT NULL
    THEN capability_key || '@' || capability_version ELSE NULL END AS capabilityRef,
  attempt, state, worker_id AS workerId, deadline_at AS deadlineAt, created_at AS createdAt, updated_at AS updatedAt`;
const scope = 'tenant_id = ? AND app_id = ?';
const recent = 'ORDER BY updated_at DESC, id DESC LIMIT ?';

const TASK_STATES = new Set(['QUEUED', 'LEASED', 'SUCCEEDED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);
const TASK_PAGE_DEFAULT_LIMIT = 50;
const TASK_PAGE_MAX_LIMIT = 100;
const CAPABILITY_REF = /^([a-z][a-z0-9-]*\.[a-z][a-z0-9-]*)@([1-9][0-9]{0,5})$/;

export interface ProcessObservation {
  id: string; workflowId: string; workflowVersion: number;
  state: string; currentStep: string | null; updatedAt: string;
}
export interface TaskObservation {
  id: string; processId: string; stepId: string; taskType: string;
  capabilityKey: string | null; capabilityVersion: number | null;
  capabilityRef: string | null;
  attempt: number;
  state: string; workerId: string | null; deadlineAt: string | null;
  createdAt: string; updatedAt: string;
}
export interface EventObservation { id: number; type: string; occurredAt: string }

export interface HistoricalStep {
  id: string;
  title: string;
  next: string | null;
  capabilityRef: string | null;
  taskType: string | null;
  serviceId: string | null;
  executed: boolean;
  current: boolean;
  attempted: boolean;
}
export interface HistoricalEdge { from: string; to: string }
export interface ProcessHistoryView {
  available: boolean;
  reason: 'DEFINITION_MISSING' | 'DEFINITION_INVALID' | null;
  steps: HistoricalStep[];
  edges: HistoricalEdge[];
}

function unavailableHistory(reason: 'DEFINITION_MISSING' | 'DEFINITION_INVALID'): ProcessHistoryView {
  return { available: false, reason, steps: [], edges: [] };
}

function safeJson(raw: string | null): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function resolvedOwners(raw: string | null): Map<string, string> {
  const owners = new Map<string, string>();
  const parsed = safeJson(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return owners;
  const capabilities = (parsed as { capabilities?: unknown }).capabilities;
  if (!Array.isArray(capabilities)) return owners;
  for (const pin of capabilities) {
    if (!pin || typeof pin !== 'object') continue;
    const record = pin as Record<string, unknown>;
    const contract = record.contract && typeof record.contract === 'object'
      ? record.contract as Record<string, unknown> : undefined;
    if (typeof record.stepId === 'string' && typeof record.ref === 'string' &&
        typeof contract?.owner === 'string') {
      owners.set(record.stepId + '|' + record.ref, contract.owner);
    }
  }
  return owners;
}

function buildHistory(
  definitionRaw: string | null,
  resolvedRaw: string | null,
  process: ProcessObservation,
  succeeded: Set<string>,
  attempted: Set<string>,
): ProcessHistoryView {
  if (!definitionRaw || !definitionRaw.trim()) return unavailableHistory('DEFINITION_MISSING');
  const parsed = safeJson(definitionRaw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return unavailableHistory('DEFINITION_INVALID');
  }
  const definition = parsed as Record<string, unknown>;
  if (!Array.isArray(definition.steps) || definition.steps.length === 0) {
    return unavailableHistory('DEFINITION_INVALID');
  }
  const rawSteps: Array<Record<string, unknown>> = [];
  const ids = new Set<string>();
  for (const item of definition.steps) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return unavailableHistory('DEFINITION_INVALID');
    }
    const step = item as Record<string, unknown>;
    if (typeof step.id !== 'string' || !step.id || step.id.length > 128 || ids.has(step.id)) {
      return unavailableHistory('DEFINITION_INVALID');
    }
    ids.add(step.id);
    rawSteps.push(step);
  }
  const owners = resolvedOwners(resolvedRaw);
  const steps: HistoricalStep[] = [];
  for (const step of rawSteps) {
    const id = step.id as string;
    let next: string | null = null;
    if (step.next !== null) {
      if (typeof step.next !== 'string' || !ids.has(step.next)) {
        return unavailableHistory('DEFINITION_INVALID');
      }
      next = step.next;
    }
    const title = typeof step.title === 'string' && step.title.trim()
      ? step.title.slice(0, 200) : id;
    let capabilityRef: string | null = null;
    let taskType: string | null = null;
    let serviceId: string | null = null;
    if (typeof step.use === 'string') {
      if (!CAPABILITY_REF.test(step.use)) return unavailableHistory('DEFINITION_INVALID');
      capabilityRef = step.use;
      taskType = step.use.slice(0, step.use.lastIndexOf('@'));
      serviceId = owners.get(id + '|' + step.use) ?? null;
    } else if (typeof step.task === 'string' && step.task) {
      taskType = step.task.slice(0, 128);
    } else {
      return unavailableHistory('DEFINITION_INVALID');
    }
    steps.push({
      id, title, next, capabilityRef, taskType, serviceId,
      executed: succeeded.has(id),
      current:
        (process.state === 'RUNNING' || process.state === 'PENDING_RECONCILIATION') &&
        process.currentStep === id,
      attempted: attempted.has(id),
    });
  }
  const edges = steps
    .filter(step => step.next !== null)
    .map(step => ({ from: step.id, to: step.next as string }))
    .sort((left, right) => left.from.localeCompare(right.from) || left.to.localeCompare(right.to));
  return { available: true, reason: null, steps, edges };
}

export interface TaskQueryInput {
  state?: string; capability?: string; workerId?: string;
  limit?: string | number; cursor?: string;
}
export interface TaskPage {
  items: TaskObservation[];
  nextCursor: string | null;
  limit: number;
}
export type TaskQueryErrorCode = 'INVALID_QUERY' | 'INVALID_CURSOR';
export class TaskQueryError extends Error {
  constructor(readonly code: TaskQueryErrorCode) {
    super(code);
    this.name = 'TaskQueryError';
  }
}

interface TaskCursorPayload {
  v: 1;
  s: [string, string];
  f: [string, string, string];
  k: [string, string];
}

function cursorSignature(secret: string | Uint8Array, payload: string): Buffer {
  return createHmac('sha256', secret).update(payload).digest();
}

function encodeTaskCursor(secret: string | Uint8Array, payload: TaskCursorPayload): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return body + '.' + cursorSignature(secret, body).toString('base64url');
}

function decodeTaskCursor(
  secret: string | Uint8Array,
  raw: string,
  context: TenantContext,
  filters: [string, string, string],
): { createdAt: string; id: string } {
  if (typeof raw !== 'string' || raw.length > 512) throw new TaskQueryError('INVALID_CURSOR');
  const parts = raw.split('.');
  if (parts.length !== 2) throw new TaskQueryError('INVALID_CURSOR');
  const [body, signature] = parts;
  if (!body || !signature) throw new TaskQueryError('INVALID_CURSOR');
  const actual = Buffer.from(signature, 'base64url');
  const expected = cursorSignature(secret, body);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new TaskQueryError('INVALID_CURSOR');
  }
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throw new TaskQueryError('INVALID_CURSOR');
  }
  if (!payload || typeof payload !== 'object') throw new TaskQueryError('INVALID_CURSOR');
  const value = payload as Partial<TaskCursorPayload>;
  if (value.v !== 1 || !Array.isArray(value.s) || !Array.isArray(value.f) || !Array.isArray(value.k) ||
      value.s.length !== 2 || value.f.length !== 3 || value.k.length !== 2 ||
      value.s.some(item => typeof item !== 'string') ||
      value.f.some(item => typeof item !== 'string') ||
      value.k.some(item => typeof item !== 'string')) {
    throw new TaskQueryError('INVALID_CURSOR');
  }
  if (value.s[0] !== context.tenantId || value.s[1] !== context.appId ||
      value.f[0] !== filters[0] || value.f[1] !== filters[1] || value.f[2] !== filters[2]) {
    throw new TaskQueryError('INVALID_CURSOR');
  }
  const [createdAt, id] = value.k;
  if (!createdAt || !id || createdAt.length > 64 || id.length > 128) throw new TaskQueryError('INVALID_CURSOR');
  return { createdAt, id };
}

function normalizeTaskQuery(query: TaskQueryInput) {
  if (!query || typeof query !== 'object' || Array.isArray(query)) throw new TaskQueryError('INVALID_QUERY');
  const allowed = ['state', 'capability', 'workerId', 'limit', 'cursor'];
  if (Object.keys(query).some(key => !allowed.includes(key))) throw new TaskQueryError('INVALID_QUERY');
  const pick = (value: unknown) => {
    if (value === undefined) return undefined;
    if (typeof value !== 'string') throw new TaskQueryError('INVALID_QUERY');
    return value;
  };
  const state = pick(query.state);
  const capability = pick(query.capability);
  const workerId = pick(query.workerId);
  const cursor = pick(query.cursor);
  const rawLimit = query.limit;
  let limit = TASK_PAGE_DEFAULT_LIMIT;
  if (rawLimit !== undefined) {
    if (typeof rawLimit === 'number') {
      if (!Number.isInteger(rawLimit)) throw new TaskQueryError('INVALID_QUERY');
      limit = rawLimit;
    } else if (typeof rawLimit === 'string' && /^[1-9][0-9]{0,3}$/.test(rawLimit)) {
      limit = Number(rawLimit);
    } else {
      throw new TaskQueryError('INVALID_QUERY');
    }
    if (limit < 1 || limit > TASK_PAGE_MAX_LIMIT) throw new TaskQueryError('INVALID_QUERY');
  }
  if (state !== undefined && !TASK_STATES.has(state)) throw new TaskQueryError('INVALID_QUERY');
  const capabilityMatch = capability === undefined ? null : CAPABILITY_REF.exec(capability);
  if (capability !== undefined && !capabilityMatch) throw new TaskQueryError('INVALID_QUERY');
  if (workerId !== undefined && (!workerId || workerId.length > 128 || /[\u0000-\u001f\u007f]/.test(workerId))) {
    throw new TaskQueryError('INVALID_QUERY');
  }
  if (cursor !== undefined && (!cursor || cursor.length > 512)) throw new TaskQueryError('INVALID_CURSOR');
  return {
    state,
    capability,
    capabilityKey: capabilityMatch?.[1],
    capabilityVersion: capabilityMatch ? Number(capabilityMatch[2]) : undefined,
    workerId,
    cursor,
    limit,
    filters: [state ?? '', capability ?? '', workerId ?? ''] as [string, string, string],
  };
}

/* ---------- time-window read-only metric facts ---------- */

export interface QueueFacts { waiting: number; backoff: number; leased: number; expired: number }
export interface AttemptFacts { succeeded: number; failed: number; timedOut: number; cancelled: number }
export interface MetricGroupFacts { queue: QueueFacts; attempts: AttemptFacts }
export interface WorkflowFacts { completed: number; failed: number; cancelled: number }
export interface MetricFacts {
  capabilities: Record<string, MetricGroupFacts>;
  unbound: MetricGroupFacts & { byTaskType: Record<string, MetricGroupFacts> };
  workflows: Record<string, WorkflowFacts>;
  totals: MetricGroupFacts;
  workflowTotals: WorkflowFacts;
}

export function emptyMetricGroup(): MetricGroupFacts {
  return {
    queue: { waiting: 0, backoff: 0, leased: 0, expired: 0 },
    attempts: { succeeded: 0, failed: 0, timedOut: 0, cancelled: 0 },
  };
}

function addGroup(target: MetricGroupFacts, source: MetricGroupFacts): void {
  target.queue.waiting += source.queue.waiting;
  target.queue.backoff += source.queue.backoff;
  target.queue.leased += source.queue.leased;
  target.queue.expired += source.queue.expired;
  target.attempts.succeeded += source.attempts.succeeded;
  target.attempts.failed += source.attempts.failed;
  target.attempts.timedOut += source.attempts.timedOut;
  target.attempts.cancelled += source.attempts.cancelled;
}

export function readMetricFacts(
  db: DatabaseConnection,
  context: TenantContext,
  options: { now: Date; windowMs: number },
): MetricFacts {
  const toIso = options.now.toISOString();
  const fromIso = new Date(options.now.getTime() - options.windowMs).toISOString();
  const scopeArgs = [context.tenantId, context.appId];
  const queueRows = db.prepare(
    `SELECT capability_key AS capabilityKey, capability_version AS capabilityVersion,
            task_type AS taskType,
            SUM(CASE WHEN state = 'QUEUED' AND available_at <= ? THEN 1 ELSE 0 END) AS waiting,
            SUM(CASE WHEN state = 'QUEUED' AND available_at > ? THEN 1 ELSE 0 END) AS backoff,
            SUM(CASE WHEN state = 'LEASED' AND (deadline_at IS NULL OR deadline_at > ?) THEN 1 ELSE 0 END) AS leased,
            SUM(CASE WHEN state = 'LEASED' AND deadline_at IS NOT NULL AND deadline_at <= ? THEN 1 ELSE 0 END) AS expired
     FROM tasks WHERE tenant_id = ? AND app_id = ? AND state IN ('QUEUED', 'LEASED')
     GROUP BY capability_key, capability_version, task_type`,
  ).all(toIso, toIso, toIso, toIso, ...scopeArgs) as Array<{
    capabilityKey: string | null; capabilityVersion: number | null; taskType: string;
    waiting: number; backoff: number; leased: number; expired: number;
  }>;
  const attemptRows = db.prepare(
    `SELECT capability_key AS capabilityKey, capability_version AS capabilityVersion,
            task_type AS taskType,
            SUM(CASE WHEN state = 'SUCCEEDED' THEN 1 ELSE 0 END) AS succeeded,
            SUM(CASE WHEN state = 'FAILED' THEN 1 ELSE 0 END) AS failed,
            SUM(CASE WHEN state = 'TIMED_OUT' THEN 1 ELSE 0 END) AS timedOut,
            SUM(CASE WHEN state = 'CANCELLED' THEN 1 ELSE 0 END) AS cancelled
     FROM tasks WHERE tenant_id = ? AND app_id = ?
       AND state IN ('SUCCEEDED', 'FAILED', 'TIMED_OUT', 'CANCELLED')
       AND updated_at >= ? AND updated_at <= ?
     GROUP BY capability_key, capability_version, task_type`,
  ).all(...scopeArgs, fromIso, toIso) as Array<{
    capabilityKey: string | null; capabilityVersion: number | null; taskType: string;
    succeeded: number; failed: number; timedOut: number; cancelled: number;
  }>;
  const workflowRows = db.prepare(
    `SELECT workflow_id AS workflowId, workflow_version AS workflowVersion,
            SUM(CASE WHEN state = 'COMPLETED' THEN 1 ELSE 0 END) AS completed,
            SUM(CASE WHEN state = 'FAILED' THEN 1 ELSE 0 END) AS failed,
            SUM(CASE WHEN state = 'CANCELLED' THEN 1 ELSE 0 END) AS cancelled
     FROM processes WHERE tenant_id = ? AND app_id = ?
       AND state IN ('COMPLETED', 'FAILED', 'CANCELLED')
       AND updated_at >= ? AND updated_at <= ?
     GROUP BY workflow_id, workflow_version`,
  ).all(...scopeArgs, fromIso, toIso) as Array<{
    workflowId: string; workflowVersion: number; completed: number; failed: number; cancelled: number;
  }>;

  const totals = emptyMetricGroup();
  const capabilities: Record<string, MetricGroupFacts> = {};
  const unbound: MetricFacts['unbound'] = { ...emptyMetricGroup(), byTaskType: {} };
  const applyUnbound = (group: MetricGroupFacts) => {
    unbound.queue.waiting += group.queue.waiting;
    unbound.queue.backoff += group.queue.backoff;
    unbound.queue.leased += group.queue.leased;
    unbound.queue.expired += group.queue.expired;
    unbound.attempts.succeeded += group.attempts.succeeded;
    unbound.attempts.failed += group.attempts.failed;
    unbound.attempts.timedOut += group.attempts.timedOut;
    unbound.attempts.cancelled += group.attempts.cancelled;
  };

  for (const row of queueRows) {
    const key = row.capabilityKey;
    const version = row.capabilityVersion === null ? null : Number(row.capabilityVersion);
    const queue: QueueFacts = {
      waiting: Number(row.waiting ?? 0), backoff: Number(row.backoff ?? 0),
      leased: Number(row.leased ?? 0), expired: Number(row.expired ?? 0),
    };
    if (key !== null && version !== null) {
      const ref = key + '@' + version;
      const group = capabilities[ref] ?? emptyMetricGroup();
      capabilities[ref] = group;
      addGroup(group, { queue, attempts: { succeeded: 0, failed: 0, timedOut: 0, cancelled: 0 } });
    } else {
      const typeKey = row.taskType ?? '';
      const byType = unbound.byTaskType[typeKey] ?? emptyMetricGroup();
      byType.queue.waiting += queue.waiting;
      byType.queue.backoff += queue.backoff;
      byType.queue.leased += queue.leased;
      byType.queue.expired += queue.expired;
      unbound.byTaskType[typeKey] = byType;
      applyUnbound({ queue, attempts: { succeeded: 0, failed: 0, timedOut: 0, cancelled: 0 } });
    }
    totals.queue.waiting += queue.waiting;
    totals.queue.backoff += queue.backoff;
    totals.queue.leased += queue.leased;
    totals.queue.expired += queue.expired;
  }
  for (const row of attemptRows) {
    const key = row.capabilityKey;
    const version = row.capabilityVersion === null ? null : Number(row.capabilityVersion);
    const attempts: AttemptFacts = {
      succeeded: Number(row.succeeded ?? 0), failed: Number(row.failed ?? 0),
      timedOut: Number(row.timedOut ?? 0), cancelled: Number(row.cancelled ?? 0),
    };
    if (key !== null && version !== null) {
      const ref = key + '@' + version;
      const group = capabilities[ref] ?? emptyMetricGroup();
      capabilities[ref] = group;
      group.attempts.succeeded += attempts.succeeded;
      group.attempts.failed += attempts.failed;
      group.attempts.timedOut += attempts.timedOut;
      group.attempts.cancelled += attempts.cancelled;
    } else {
      const typeKey = row.taskType ?? '';
      const byType = unbound.byTaskType[typeKey] ?? emptyMetricGroup();
      byType.attempts.succeeded += attempts.succeeded;
      byType.attempts.failed += attempts.failed;
      byType.attempts.timedOut += attempts.timedOut;
      byType.attempts.cancelled += attempts.cancelled;
      unbound.byTaskType[typeKey] = byType;
      applyUnbound({ queue: { waiting: 0, backoff: 0, leased: 0, expired: 0 }, attempts });
    }
    totals.attempts.succeeded += attempts.succeeded;
    totals.attempts.failed += attempts.failed;
    totals.attempts.timedOut += attempts.timedOut;
    totals.attempts.cancelled += attempts.cancelled;
  }
  const workflows: Record<string, WorkflowFacts> = {};
  const workflowTotals: WorkflowFacts = { completed: 0, failed: 0, cancelled: 0 };
  for (const row of workflowRows) {
    const ref = row.workflowId + '@' + Number(row.workflowVersion);
    const facts: WorkflowFacts = {
      completed: Number(row.completed ?? 0), failed: Number(row.failed ?? 0), cancelled: Number(row.cancelled ?? 0),
    };
    workflows[ref] = facts;
    workflowTotals.completed += facts.completed;
    workflowTotals.failed += facts.failed;
    workflowTotals.cancelled += facts.cancelled;
  }
  return { capabilities, unbound, workflows, totals, workflowTotals };
}

export function readTaskPage(
  db: DatabaseConnection,
  context: TenantContext,
  query: TaskQueryInput,
  options: { cursorSecret: string | Uint8Array },
): TaskPage {
  const normalized = normalizeTaskQuery(query);
  const clause = [scope];
  const args: Array<string | number> = [context.tenantId, context.appId];
  if (normalized.state !== undefined) {
    clause.push('state = ?');
    args.push(normalized.state);
  }
  if (normalized.capabilityKey !== undefined && normalized.capabilityVersion !== undefined) {
    clause.push('capability_key = ? AND capability_version = ?');
    args.push(normalized.capabilityKey, normalized.capabilityVersion);
  }
  if (normalized.workerId !== undefined) {
    clause.push('worker_id = ?');
    args.push(normalized.workerId);
  }
  if (normalized.cursor !== undefined) {
    const { createdAt, id } = decodeTaskCursor(
      options.cursorSecret, normalized.cursor, context, normalized.filters);
    clause.push('(created_at < ? OR (created_at = ? AND id < ?))');
    args.push(createdAt, createdAt, id);
  }
  const rows = db.prepare(
    `SELECT ${taskColumns} FROM tasks WHERE ${clause.join(' AND ')}
     ORDER BY created_at DESC, id DESC LIMIT ?`,
  ).all(...args, normalized.limit + 1) as unknown as TaskObservation[];
  const hasMore = rows.length > normalized.limit;
  const items = hasMore ? rows.slice(0, normalized.limit) : rows;
  const last = items.at(-1);
  const nextCursor = hasMore && last
    ? encodeTaskCursor(options.cursorSecret, {
        v: 1,
        s: [context.tenantId, context.appId],
        f: normalized.filters,
        k: [last.createdAt, last.id],
      })
    : null;
  return { items, nextCursor, limit: normalized.limit };
}

function windowOf<T>(rows: unknown[], limit: number) {
  return { items: rows.slice(0, limit) as T[], truncated: rows.length > limit };
}

export function readActivity(db: DatabaseConnection, context: TenantContext) {
  const args = [context.tenantId, context.appId];
  const limit = 50;
  function counts(table: 'tasks' | 'processes'): Record<string, number> {
    const rows = db.prepare(`SELECT state, COUNT(*) AS n FROM ${table} WHERE ${scope} GROUP BY state`).all(...args);
    return Object.fromEntries(rows.map(row => [String(row.state), Number(row.n)]));
  }
  return {
    taskCounts: counts('tasks'),
    processCounts: counts('processes'),
    processes: windowOf<ProcessObservation>(db.prepare(
      `SELECT ${processColumns} FROM processes WHERE ${scope} ${recent}`).all(...args, limit + 1), limit),
    tasks: windowOf<TaskObservation>(db.prepare(
      `SELECT ${taskColumns} FROM tasks WHERE ${scope} ${recent}`).all(...args, limit + 1), limit),
  };
}

export function readProcessObservation(db: DatabaseConnection, context: TenantContext, id: string) {
  const args = [context.tenantId, context.appId, id];
  const process = db.prepare(`SELECT ${processColumns} FROM processes WHERE ${scope} AND id = ?`)
    .get(...args) as unknown as ProcessObservation | undefined;
  if (!process) return;
  const limit = 100;
  const tasks = windowOf<TaskObservation>(db.prepare(
    `SELECT ${taskColumns} FROM tasks WHERE ${scope} AND process_id = ? ${recent}`).all(...args, limit + 1), limit);
  const events = windowOf<EventObservation>(db.prepare(
    `SELECT id, type, occurred_at AS occurredAt FROM events WHERE ${scope} AND process_id = ?
     ORDER BY id DESC LIMIT ?`).all(...args, limit + 1), limit);
  events.items.reverse();
  const rawDefinition = db.prepare(
    `SELECT definition_json AS definitionJson, resolved_json AS resolvedJson
     FROM processes WHERE ${scope} AND id = ?`).get(...args) as
    | { definitionJson: string | null; resolvedJson: string | null } | undefined;
  const stepRows = db.prepare(
    `SELECT DISTINCT step_id AS stepId, state FROM tasks WHERE ${scope} AND process_id = ?`)
    .all(...args) as Array<{ stepId: string; state: string }>;
  const succeeded = new Set<string>();
  const attempted = new Set<string>();
  for (const row of stepRows) {
    attempted.add(row.stepId);
    if (row.state === 'SUCCEEDED') succeeded.add(row.stepId);
  }
  const history = buildHistory(
    rawDefinition?.definitionJson ?? null,
    rawDefinition?.resolvedJson ?? null,
    process, succeeded, attempted,
  );
  return { process, history, tasks, events };
}
