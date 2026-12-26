export type TaskWaitOutcome = 'notified' | 'timeout' | 'aborted' | 'closed';

interface Waiter {
  settle(outcome: TaskWaitOutcome): void;
}

/**
 * Lightweight in-process wakeup hub keyed by tenant/app scope.
 *
 * Worker long-polls register a waiter instead of sleeping against the database.
 * Enqueueing a task wakes every waiter for the same scope; shutting the server
 * down wakes them with "closed" (no DB writes are involved).
 */
export class TaskQueueNotifier {
  private closed = false;
  private readonly waiters = new Map<string, Set<Waiter>>();
  private readonly delayed = new Set<ReturnType<typeof setTimeout>>();

  private key(tenantId: string, appId: string): string {
    return `${tenantId}:${appId}`;
  }

  notify(tenantId: string, appId: string): void {
    if (this.closed) return;
    const key = this.key(tenantId, appId);
    const pending = this.waiters.get(key);
    if (!pending || pending.size === 0) return;
    this.waiters.delete(key);
    for (const waiter of Array.from(pending)) {
      waiter.settle('notified');
    }
  }

  notifyAt(tenantId: string, appId: string, delayMs: number): void {
    if (this.closed) return;
    if (!(delayMs > 0)) {
      this.notify(tenantId, appId);
      return;
    }
    const timer = setTimeout(() => {
      this.delayed.delete(timer);
      this.notify(tenantId, appId);
    }, Math.floor(delayMs));
    timer.unref?.();
    this.delayed.add(timer);
  }

  waitForWork(
    tenantId: string,
    appId: string,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<TaskWaitOutcome> {
    if (this.closed) return Promise.resolve('closed');
    if (signal?.aborted) return Promise.resolve('aborted');
    if (!(waitMs > 0)) return Promise.resolve('timeout');

    const key = this.key(tenantId, appId);
    return new Promise<TaskWaitOutcome>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal?.removeEventListener('abort', onAbort);
        const pending = this.waiters.get(key);
        if (pending) {
          pending.delete(waiter);
          if (pending.size === 0) this.waiters.delete(key);
        }
      };

      const settle = (outcome: TaskWaitOutcome) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(outcome);
      };

      const onAbort = () => settle('aborted');
      const waiter: Waiter = { settle };

      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => settle('timeout'), Math.floor(waitMs));

      let pending = this.waiters.get(key);
      if (!pending) {
        pending = new Set<Waiter>();
        this.waiters.set(key, pending);
      }
      pending.add(waiter);
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const timer of this.delayed) clearTimeout(timer);
    this.delayed.clear();
    const scopes = Array.from(this.waiters.values());
    this.waiters.clear();
    for (const pending of scopes) {
      for (const waiter of Array.from(pending)) {
        waiter.settle('closed');
      }
    }
  }
}
