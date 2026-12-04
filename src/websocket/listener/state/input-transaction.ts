import { isDeepStrictEqual } from "node:util";

export class InputTransaction<T extends object> {
  private readonly draft = new Map<string, T | undefined>();
  readonly record: Record<string, T>;
  constructor(
    private base: ReadonlyMap<string, T>,
    private copy: (value: T) => T,
    private keys: () => Iterable<string> = () => base.keys(),
  ) {
    const get = (key: string): T | undefined => {
      if (this.draft.has(key)) return this.draft.get(key);
      const prior = this.base.get(key);
      if (!prior) return undefined;
      const value = this.copy(prior);
      this.draft.set(key, value);
      return value;
    };
    this.record = new Proxy(Object.create(null) as Record<string, T>, {
      get: (_target, key) => (typeof key === "string" ? get(key) : undefined),
      set: (_target, key, value: T) => {
        this.draft.set(String(key), value);
        return true;
      },
      deleteProperty: (_target, key) => {
        this.draft.set(String(key), undefined);
        return true;
      },
      ownKeys: () =>
        Array.from(new Set([...this.keys(), ...this.draft.keys()])).filter(
          (key) =>
            this.draft.has(key) ? this.draft.get(key) !== undefined : true,
        ),
      getOwnPropertyDescriptor: (_target, key) =>
        typeof key === "string" &&
        (this.draft.has(key)
          ? this.draft.get(key) !== undefined
          : this.base.has(key))
          ? { configurable: true, enumerable: true }
          : undefined,
    });
  }

  *changes(): IterableIterator<[string, T | undefined]> {
    for (const [key, value] of this.draft)
      if (!isDeepStrictEqual(value, this.base.get(key))) yield [key, value];
  }
}
