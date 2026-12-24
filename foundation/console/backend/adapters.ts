import type {
  ObservationSource,
  ObservationView,
} from '../contracts/adapters.js';
import type { ConsoleScope } from '../contracts/commands.js';

const DEFAULT_TIMEOUT_MS = 1_500;
const DEFAULT_MAX_STALE_MS = 15_000;
const DEFAULT_MAX_BYTES = 64 * 1024;

function sameScope(left: ConsoleScope, right: ConsoleScope): boolean {
  return left.tenantId === right.tenantId && left.appId === right.appId;
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  controller: AbortController,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('OBSERVATION_TIMEOUT'));
      }, timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function collectObservations(
  sources: ObservationSource[],
  options: {
    scope: ConsoleScope;
    now: () => Date;
    maxBytes?: number;
  },
): Promise<{ sampledAt: string; items: ObservationView[] }> {
  const sampledAt = options.now().toISOString();
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const visible = sources.filter(
    (source) => !source.scope || sameScope(source.scope, options.scope),
  );
  const items = await Promise.all(
    visible.map(async (source): Promise<ObservationView> => {
      const started = Date.now();
      const controller = new AbortController();
      const timeoutMs = Math.max(1, source.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      const maxStaleMs = Math.max(0, source.maxStaleMs ?? DEFAULT_MAX_STALE_MS);
      const base = {
        sourceId: source.sourceId,
        schemaVersion: source.schemaVersion,
        receivedAt: sampledAt,
      };
      try {
        const value = await withTimeout(
          Promise.resolve(source.observe({ scope: options.scope, signal: controller.signal })),
          timeoutMs,
          controller,
        );
        if (
          !value ||
          typeof value !== 'object' ||
          typeof value.observedAt !== 'string' ||
          Number.isNaN(Date.parse(value.observedAt))
        ) {
          return {
            ...base,
            status: 'INVALID',
            observedAt: null,
            durationMs: Date.now() - started,
            data: null,
            errorCode: 'INVALID_OBSERVATION',
          };
        }
        const bytes = Buffer.byteLength(JSON.stringify(value.data ?? null));
        if (bytes > maxBytes) {
          return {
            ...base,
            status: 'INVALID',
            observedAt: value.observedAt,
            durationMs: Date.now() - started,
            data: null,
            errorCode: 'OBSERVATION_TOO_LARGE',
          };
        }
        const age = options.now().getTime() - Date.parse(value.observedAt);
        return {
          ...base,
          status: age > maxStaleMs ? 'STALE' : 'OK',
          observedAt: value.observedAt,
          durationMs: Date.now() - started,
          data: value.data ?? null,
          errorCode: null,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        return {
          ...base,
          status: message === 'OBSERVATION_TIMEOUT' ? 'TIMEOUT' : 'UNAVAILABLE',
          observedAt: null,
          durationMs: Date.now() - started,
          data: null,
          errorCode: message === 'OBSERVATION_TIMEOUT' ? 'SOURCE_TIMEOUT' : 'SOURCE_UNAVAILABLE',
        };
      }
    }),
  );
  return { sampledAt, items };
}
