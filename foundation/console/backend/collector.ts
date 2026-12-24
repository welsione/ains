import type {
  ConsoleQueries, Metrics, SamplingInfo, Snapshot,
} from '../contracts/snapshot.js';

export interface CollectorOptions {
  now?: () => Date;
  sampleIntervalMs?: number;
  staleAfterMs?: number;
  sampleBudgetMs?: number;
  maxSampleIntervalMs?: number;
  minRefreshIntervalMs?: number;
}

export interface CollectorStats {
  samples: number;
  metricSamples: number;
  failures: number;
  slowSamples: number;
  lastDurationMs: number;
  lastCycleDurationMs: number;
  lastBytes: number;
  lastError: string | null;
  consecutiveFailures: number;
  currentIntervalMs: number;
  closed: boolean;
}

interface CacheEntry<T> {
  value?: T;
  sampledAt?: string;
  durationMs: number;
  bytes: number;
  ok: boolean;
  error: string | null;
  consecutiveFailures: number;
  lastAttemptAtMs: number;
  slow: boolean;
}

export type SnapshotQueryResult =
  | { status: 'ok'; data: Snapshot & { sampling: SamplingInfo } }
  | { status: 'unavailable' }
  | { status: 'failed' };

export type MetricsQueryResult =
  | { ok: true; data: Metrics & { sampling: SamplingInfo } }
  | { ok: false; code: 'INVALID_QUERY' | 'UNAVAILABLE' };

function classifyError(error: unknown): string {
  const record = typeof error === 'object' && error !== null
    ? error as { code?: unknown; errcode?: unknown; message?: unknown }
    : {};
  const errcode = typeof record.errcode === 'number' ? record.errcode : undefined;
  const code = typeof record.code === 'string' ? record.code : '';
  const message = typeof record.message === 'string' ? record.message : '';
  if ((errcode !== undefined && (errcode & 0xff) === 5) || /SQLITE_BUSY/i.test(code) ||
      /busy|locked/i.test(message)) {
    return 'DATABASE_BUSY';
  }
  return 'SNAPSHOT_FAILED';
}

function bytesOf(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

export function createCollector(queries: ConsoleQueries, options: CollectorOptions = {}) {
  const now = options.now ?? (() => new Date());
  const sampleIntervalMs = Math.max(1, options.sampleIntervalMs ?? 5_000);
  const staleAfterMs = Math.max(0, options.staleAfterMs ?? 15_000);
  const sampleBudgetMs = options.sampleBudgetMs ?? 1_000;
  const maxSampleIntervalMs = Math.max(sampleIntervalMs, options.maxSampleIntervalMs ?? 60_000);
  const minRefreshIntervalMs = Math.max(1, options.minRefreshIntervalMs ?? sampleIntervalMs);

  let snapshotEntry: CacheEntry<Snapshot> | undefined;
  const metricsEntries = new Map<string, CacheEntry<Metrics>>();
  const stats: CollectorStats = {
    samples: 0,
    metricSamples: 0,
    failures: 0,
    slowSamples: 0,
    lastDurationMs: 0,
    lastCycleDurationMs: 0,
    lastBytes: 0,
    lastError: null,
    consecutiveFailures: 0,
    currentIntervalMs: sampleIntervalMs,
    closed: false,
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let started = false;

  function backoff(): void {
    stats.currentIntervalMs = Math.min(
      maxSampleIntervalMs,
      Math.max(sampleIntervalMs, stats.currentIntervalMs * 2),
    );
  }

  function sampleSnapshot(at: Date): void {
    const startedAt = performance.now();
    const previous = snapshotEntry;
    try {
      const value = queries.snapshot();
      const durationMs = performance.now() - startedAt;
      const bytes = bytesOf(value);
      const slow = durationMs > sampleBudgetMs;
      snapshotEntry = {
        value,
        sampledAt: value.sampledAt,
        durationMs,
        bytes,
        ok: true,
        error: null,
        consecutiveFailures: 0,
        lastAttemptAtMs: at.getTime(),
        slow,
      };
      stats.samples += 1;
      stats.lastDurationMs = durationMs;
      stats.lastBytes = bytes;
      stats.lastError = null;
      stats.consecutiveFailures = 0;
      if (slow) {
        stats.slowSamples += 1;
        backoff();
      } else {
        stats.currentIntervalMs = sampleIntervalMs;
      }
    } catch (error) {
      const durationMs = performance.now() - startedAt;
      const consecutiveFailures = (previous?.consecutiveFailures ?? 0) + 1;
      const errorCode = classifyError(error);
      snapshotEntry = {
        value: previous?.value,
        sampledAt: previous?.sampledAt,
        durationMs,
        bytes: previous?.bytes ?? 0,
        ok: false,
        error: errorCode,
        consecutiveFailures,
        lastAttemptAtMs: at.getTime(),
        slow: durationMs > sampleBudgetMs,
      };
      stats.samples += 1;
      stats.failures += 1;
      stats.lastDurationMs = durationMs;
      stats.lastError = errorCode;
      stats.consecutiveFailures = consecutiveFailures;
      backoff();
    }
  }

  function sampleMetrics(
    windowKey: string,
    at: Date,
    countCycle = false,
  ): 'ok' | 'invalid' | 'failed' {
    const startedAt = performance.now();
    const previous = metricsEntries.get(windowKey);
    try {
      const result = queries.metrics({ window: windowKey });
      if (!result.ok) return 'invalid';
      const durationMs = performance.now() - startedAt;
      const bytes = bytesOf(result.metrics);
      metricsEntries.set(windowKey, {
        value: result.metrics,
        sampledAt: result.metrics.sampledAt,
        durationMs,
        bytes,
        ok: true,
        error: null,
        consecutiveFailures: 0,
        lastAttemptAtMs: at.getTime(),
        slow: durationMs > sampleBudgetMs,
      });
      stats.metricSamples += 1;
      if (durationMs > sampleBudgetMs) {
        stats.slowSamples += 1;
        if (countCycle) backoff();
      }
      return 'ok';
    } catch (error) {
      const durationMs = performance.now() - startedAt;
      const rounds = (previous?.consecutiveFailures ?? 0) + 1;
      metricsEntries.set(windowKey, {
        value: previous?.value,
        sampledAt: previous?.sampledAt,
        durationMs,
        bytes: previous?.bytes ?? 0,
        ok: false,
        error: classifyError(error),
        consecutiveFailures: rounds,
        lastAttemptAtMs: at.getTime(),
        slow: durationMs > sampleBudgetMs,
      });
      stats.failures += 1;
      stats.lastError = classifyError(error);
      if (countCycle) backoff();
      return 'failed';
    }
  }

  function backgroundSample(): void {
    if (stats.closed) return;
    const at = now();
    const cycleStartedAt = performance.now();
    sampleSnapshot(at);
    sampleMetrics('15m', at, true);
    stats.lastCycleDurationMs = performance.now() - cycleStartedAt;
  }

  function schedule(): void {
    if (stats.closed) return;
    timer = setTimeout(() => {
      timer = undefined;
      backgroundSample();
      schedule();
    }, stats.currentIntervalMs);
    timer.unref?.();
  }

  function start(): void {
    if (started || stats.closed) return;
    started = true;
    backgroundSample();
    schedule();
  }

  function stop(): void {
    stats.closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  function decorate<T extends { sampledAt: string }>(
    entry: CacheEntry<T>,
    at: Date,
  ): T & { sampling: SamplingInfo } {
    const ageMs = Math.max(0, at.getTime() - Date.parse(entry.sampledAt ?? ''));
    const stale = !entry.ok || !Number.isFinite(ageMs) || ageMs > staleAfterMs;
    return {
      ...entry.value as T,
      sampling: {
        sampledAt: entry.sampledAt ?? '',
        ageMs: Number.isFinite(ageMs) ? ageMs : 0,
        stale,
        durationMs: entry.durationMs,
        bytes: entry.bytes,
        ok: entry.ok,
        error: entry.error,
        consecutiveFailures: entry.consecutiveFailures,
        sampleIntervalMs,
        staleAfterMs,
        slow: entry.slow,
      },
    };
  }

  function snapshot(): SnapshotQueryResult {
    const at = now();
    if (!snapshotEntry?.value || !snapshotEntry.sampledAt) return { status: 'unavailable' };
    if (!snapshotEntry.ok) return { status: 'failed' };
    return { status: 'ok', data: decorate(snapshotEntry, at) };
  }

  function metrics(windowKey: string): MetricsQueryResult {
    const at = now();
    let entry = metricsEntries.get(windowKey);
    if (!stats.closed && (!entry ||
        at.getTime() - entry.lastAttemptAtMs >= minRefreshIntervalMs)) {
      const result = sampleMetrics(windowKey, at);
      if (result === 'invalid') return { ok: false, code: 'INVALID_QUERY' };
      entry = metricsEntries.get(windowKey);
    }
    if (!entry?.value || !entry.sampledAt || !entry.ok) return { ok: false, code: 'UNAVAILABLE' };
    return { ok: true, data: decorate(entry, at) as Metrics & { sampling: SamplingInfo } };
  }

  return {
    start,
    stop,
    snapshot,
    metrics,
    stats: (): CollectorStats => ({ ...stats }),
  };
}
