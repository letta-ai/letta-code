interface SessionCreation<T> {
  controller: AbortController;
  promise: Promise<T>;
  waiters: number;
}

export class SessionCreations<T> {
  private readonly pending = new Map<string, SessionCreation<T>>();

  async getOrCreate(
    threadId: string,
    signal: AbortSignal | undefined,
    create: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    signal?.throwIfAborted();
    let entry = this.pending.get(threadId);
    if (!entry || entry.controller.signal.aborted) {
      const controller = new AbortController();
      const promise = create(controller.signal).finally(() => {
        if (this.pending.get(threadId) === entry) this.pending.delete(threadId);
      });
      entry = { controller, promise, waiters: 0 };
      this.pending.set(threadId, entry);
    }
    entry.waiters++;
    if (!signal) return entry.promise;
    const cancelled = Promise.withResolvers<never>();
    const abort = () => {
      cancelled.reject(signal.reason);
      entry.waiters--;
      if (entry.waiters === 0) entry.controller.abort(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    try {
      return await Promise.race([entry.promise, cancelled.promise]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  clear(): void {
    for (const entry of this.pending.values()) entry.controller.abort();
    this.pending.clear();
  }
}
