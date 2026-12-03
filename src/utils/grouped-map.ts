export class GroupedMap<K, V, G = string> extends Map<K, V> {
  private groups = new Map<G, { entries: Map<K, V>; revision: number }>();
  private memberships = new Map<K, readonly G[]>();
  revision = 0;

  constructor(
    private readonly groupsFor: (value: V) => readonly G[],
    private readonly changed?: (group: G) => void,
  ) {
    super();
  }

  group(group: G): ReadonlyMap<K, V> {
    return this.groups.get(group)?.entries ?? empty;
  }

  groupRevision(group: G): number {
    return this.groups.get(group)?.revision ?? 0;
  }

  touch(group?: G): void {
    this.revision++;
    if (group === undefined) return;
    const bucket = this.groups.get(group);
    if (bucket) bucket.revision = this.revision;
  }

  override set(key: K, value: V): this {
    const next = this.groupsFor(value);
    this.revision++;
    for (const group of this.memberships.get(key) ?? []) {
      if (!next.includes(group)) this.removeMember(group, key);
    }
    this.memberships.set(key, next);
    super.set(key, value);
    for (const group of next) {
      const bucket = this.groups.get(group) ?? {
        entries: new Map<K, V>(),
        revision: 0,
      };
      bucket.entries.set(key, value);
      bucket.revision = this.revision;
      this.groups.set(group, bucket);
      this.changed?.(group);
    }
    return this;
  }

  private removeMember(group: G, key: K): void {
    const bucket = this.groups.get(group);
    if (!bucket) return;
    bucket.entries.delete(key);
    bucket.revision = this.revision;
    if (!bucket.entries.size) this.groups.delete(group);
    this.changed?.(group);
  }

  override delete(key: K): boolean {
    if (!super.delete(key)) return false;
    this.revision++;
    for (const group of this.memberships.get(key) ?? [])
      this.removeMember(group, key);
    this.memberships.delete(key);
    return true;
  }

  override clear(): void {
    for (const key of this.keys()) this.delete(key);
  }
}

const empty: ReadonlyMap<never, never> = new Map<never, never>();
