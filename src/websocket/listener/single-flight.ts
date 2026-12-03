export class SingleFlight<T> {
  private readonly pending = new WeakMap<object, Map<string, Promise<T>>>();

  run(owner: object, key: string, load: () => Promise<T>): Promise<T> {
    let calls = this.pending.get(owner);
    if (!calls) {
      calls = new Map();
      this.pending.set(owner, calls);
    }
    const existing = calls.get(key);
    if (existing) return existing;
    const result = load().finally(() => calls.delete(key));
    calls.set(key, result);
    return result;
  }
}
