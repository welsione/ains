export type Cleanup = () => void | Promise<void>;

export class Lifecycle {
  private readonly cleanups: Cleanup[] = [];
  private stopped = false;

  onStop(cleanup: Cleanup): () => void {
    if (this.stopped) {
      void Promise.resolve(cleanup()).catch(() => undefined);
      return () => undefined;
    }
    this.cleanups.push(cleanup);
    return () => {
      const index = this.cleanups.indexOf(cleanup);
      if (index >= 0) this.cleanups.splice(index, 1);
    };
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    const pending = this.cleanups.splice(0).reverse();
    for (const cleanup of pending) {
      await cleanup();
    }
  }

  get isStopped(): boolean {
    return this.stopped;
  }
}
