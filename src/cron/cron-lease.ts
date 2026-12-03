import type {
  CronDraft,
  CronFileData,
  CronSchedulerScope,
  SchedulerOwner,
} from "./cron-task-data";
export function ownerMatches(
  owner: SchedulerOwner | null | undefined,
  token: string,
): owner is SchedulerOwner {
  return (
    owner !== null &&
    owner !== undefined &&
    owner.pid === process.pid &&
    owner.token === token
  );
}

export function leaseRules(
  isLiveOwner: (
    owner: SchedulerOwner | null | undefined,
  ) => owner is SchedulerOwner,
) {
  function liveScopedOwners(data: CronFileData): SchedulerOwner[] {
    return Object.values(data.scheduler_owners).filter(isLiveOwner);
  }

  function hasLiveSchedulerOwner(
    data: {
      scheduler_owner: SchedulerOwner | null;
      scheduler_owners?: Partial<
        Record<Exclude<CronSchedulerScope, "all">, SchedulerOwner>
      >;
    },
    backend: Exclude<CronSchedulerScope, "all">,
  ): boolean {
    const scoped = data.scheduler_owners ?? {};
    const hasTrueAllOwner =
      isLiveOwner(data.scheduler_owner) &&
      !isLiveOwner(scoped.local) &&
      !isLiveOwner(scoped.cloud);
    return hasTrueAllOwner || isLiveOwner(scoped[backend]);
  }

  function throwIfLiveAllLease(
    owner: SchedulerOwner | null | undefined,
    allowSelf: boolean,
  ): void {
    if (!isLiveOwner(owner)) return;
    if (allowSelf && owner.pid === process.pid) return;
    throw new Error(
      `Scheduler lease held by PID ${owner.pid} (token ${owner.token}). Cannot claim.`,
    );
  }

  function throwIfLiveScopedLease(
    existingOwner: SchedulerOwner | undefined,
    scope: Exclude<CronSchedulerScope, "all">,
  ): void {
    if (
      existingOwner &&
      existingOwner.pid !== process.pid &&
      isLiveOwner(existingOwner)
    ) {
      throw new Error(
        `${scope} scheduler lease held by PID ${existingOwner.pid} (token ${existingOwner.token}). Cannot claim.`,
      );
    }
  }

  function claim(
    draft: CronDraft,
    scope: CronSchedulerScope,
    owner: SchedulerOwner,
  ) {
    const { data } = draft;
    const liveScoped = liveScopedOwners(data);
    const liveLegacy = isLiveOwner(data.scheduler_owner)
      ? data.scheduler_owner
      : null;

    if (scope === "all") {
      for (const existingOwner of liveScoped) {
        throw new Error(
          `Scoped scheduler lease held by PID ${existingOwner.pid}. Cannot claim all schedules.`,
        );
      }
      throwIfLiveAllLease(liveLegacy, true);
      data.scheduler_owners = {};
      data.scheduler_owner = owner;
    } else {
      if (liveScoped.length === 0) {
        throwIfLiveAllLease(liveLegacy, false);
      }
      throwIfLiveScopedLease(data.scheduler_owners[scope], scope);
      data.scheduler_owners[scope] = owner;
      if (!liveLegacy) data.scheduler_owner = owner;
    }
    draft.changed = true;
    return owner.token;
  }
  function refresh(
    draft: CronDraft,
    token: string,
    scope: CronSchedulerScope,
    knownTombstoneToken?: string,
    restore?: () => SchedulerOwner,
  ): boolean | "restore" {
    const { data } = draft;
    if (scope === "all") {
      return (
        ownerMatches(data.scheduler_owner, token) &&
        isLiveOwner(data.scheduler_owner)
      );
    }
    const owner = data.scheduler_owners[scope];
    if (ownerMatches(owner, token) && isLiveOwner(owner)) {
      if (!isLiveOwner(data.scheduler_owner)) {
        if (!restore) return "restore";
        data.scheduler_owner = owner;
        draft.changed = true;
      }
      return true;
    }
    if (isLiveOwner(owner)) return false;
    const tombstone = data.scheduler_owner;
    if (
      isLiveOwner(tombstone) &&
      tombstone.token !== knownTombstoneToken &&
      !ownerMatches(tombstone, token)
    ) {
      return false;
    }
    if (!restore) return "restore";
    const restored = restore();
    data.scheduler_owners[scope] = restored;
    if (!isLiveOwner(data.scheduler_owner)) {
      data.scheduler_owner = restored;
    }
    draft.changed = true;
    return true;
  }
  function release(draft: CronDraft, token: string, scope: CronSchedulerScope) {
    const { data } = draft;
    const owner =
      scope === "all" ? data.scheduler_owner : data.scheduler_owners[scope];
    if (!ownerMatches(owner, token)) return;
    if (scope === "all") {
      data.scheduler_owner = null;
    } else {
      delete data.scheduler_owners[scope];
      if (ownerMatches(data.scheduler_owner, token)) {
        data.scheduler_owner = liveScopedOwners(data)[0] ?? null;
      }
    }
    draft.changed = true;
  }
  return { hasLiveSchedulerOwner, claim, refresh, release };
}
